"""
Train Phase 1 real-data price model (quantile LightGBM on log1p(price)).

Uses real resale listings from:
- real_eval/data/listings_clean.json (if present)
- real_eval/pricing_test.csv (present in this repo)
(+ any other Kaggle/ReCell-like price CSV/JSON found in repo)

Leakage controls:
- stratified split by category+condition into train/val/test
- encoders fit on TRAIN only
- group/comparable median stats computed on TRAIN only
- conformal delta calibrated on VAL only
- test split used only for final reporting
"""

import argparse
import json
import math
import os
import re
from typing import Dict, List, Tuple

import numpy as np

try:
    import lightgbm as lgb
except Exception as e:
    raise SystemExit(f"LightGBM is required: {e}")

# Ensure ml-service package imports resolve when run as script
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
import sys
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from pipeline.price_features import (  # noqa: E402
    FEATURE_NAMES,
    build_feature_vector,
    compute_group_stats,
    make_encoders,
    norm_text,
    safe_float,
)

REPO_ROOT = os.path.dirname(ROOT)
MODELS_DIR = os.path.join(ROOT, "models_saved")
RANDOM_SEED = 42


def infer_brand(title: str) -> str:
    t = norm_text(title)
    brands = [
        "apple", "samsung", "google", "oneplus", "xiaomi", "motorola", "lg",
        "dell", "hp", "lenovo", "asus", "acer", "msi", "razer", "microsoft",
    ]
    for b in brands:
        if b in t:
            return "HP" if b == "hp" else b.title()
    return ""


def normalize_row(r: Dict) -> Dict:
    # map common schema variants
    def get(*keys):
        for k in keys:
            if k in r and r[k] not in (None, ""):
                return r[k]
        return None

    title = get("title", "name", "product_title", "model_name") or ""
    category = get("category", "category_name", "type") or ""
    brand = get("brand", "brand_name", "make") or ""
    condition = get("condition", "condition_name", "item_condition") or "good"
    age = get("age_years", "yearsUsed", "years_used", "age", "used_years")
    original = get("original_price", "originalPrice", "base_price", "mrp", "retail_price")
    price = get("actual_resale_price", "price", "soldPrice", "sold_price", "resale_price", "selling_price")
    if price is None:
        return None
    price_f = safe_float(price, 0.0)
    if price_f <= 0:
        return None
    original_f = safe_float(original, 0.0)
    age_f = safe_float(age, 0.0)

    cat_n = norm_text(category)
    if cat_n in ("smartphones", "phone", "phones", "mobile", "mobile phone"):
        cat_n = "smartphone"
    if cat_n in ("laptops", "notebook", "computers", "computer"):
        cat_n = "laptop"
    if not cat_n:
        t = norm_text(title)
        if any(k in t for k in ["iphone", "galaxy", "pixel", "phone", "oneplus", "xiaomi"]):
            cat_n = "smartphone"
        elif any(k in t for k in ["macbook", "laptop", "thinkpad", "xps", "inspiron", "pavilion", "zenbook", "ideapad", "vivobook"]):
            cat_n = "laptop"
    brand_n = str(brand).strip() or infer_brand(str(title))
    return {
        "title": str(title).strip(),
        "category": cat_n or "unknown",
        "brand": brand_n or "Unknown",
        "condition": str(condition).strip() or "Good",
        "age_years": max(0.0, age_f),
        "original_price": max(0.0, original_f),
        "price": price_f,
        "specifications": get("specifications", "specs") or "",
    }


def load_any_price_file(path: str) -> List[Dict]:
    rows = []
    if path.lower().endswith(".json"):
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            data = data.get("listings") or data.get("data") or data.get("rows") or []
        if isinstance(data, list):
            for r in data:
                if isinstance(r, dict):
                    nr = normalize_row(r)
                    if nr:
                        rows.append(nr)
    else:
        import csv
        with open(path, "r", encoding="utf-8-sig", newline="") as f:
            for r in csv.DictReader(f):
                nr = normalize_row(r)
                if nr:
                    rows.append(nr)
    return rows


def load_real_rows() -> Tuple[List[Dict], List[str]]:
    rows: List[Dict] = []
    sources: List[str] = []
    candidates = [
        os.path.join(REPO_ROOT, "real_eval", "data", "listings_clean.json"),
        os.path.join(REPO_ROOT, "real_eval", "pricing_test.csv"),
    ]
    # discover ReCell/Kaggle-like files
    for root, _, files in os.walk(REPO_ROOT):
        root_l = root.lower()
        if any(x in root_l for x in [".venv", "node_modules", ".git", "__pycache__", "real_eval\\images", "real_eval\\raw"]):
            continue
        for name in files:
            p = os.path.join(root, name)
            nl = name.lower()
            if not (nl.endswith(".csv") or nl.endswith(".json")):
                continue
            if ("recell" in nl or (("kaggle" in nl) and ("price" in nl or "laptop" in nl or "phone" in nl))):
                candidates.append(p)

    seen_paths = set()
    for p in candidates:
        ap = os.path.abspath(p)
        if ap in seen_paths or not os.path.exists(ap):
            continue
        seen_paths.add(ap)
        try:
            loaded = load_any_price_file(ap)
        except Exception:
            loaded = []
        if loaded:
            rows.extend(loaded)
            sources.append(f"{os.path.relpath(ap, REPO_ROOT)} ({len(loaded)} rows)")

    # dedupe
    out = []
    seen = set()
    for r in rows:
        key = (
            norm_text(r["title"]), norm_text(r["category"]), norm_text(r["brand"]), norm_text(r["condition"]),
            round(float(r["age_years"]), 3), round(float(r["original_price"]), 2), round(float(r["price"]), 2),
        )
        if key in seen:
            continue
        seen.add(key)
        out.append(r)
    if not out:
        raise SystemExit("No real pricing rows found. Expected real_eval/data/listings_clean.json or real_eval/pricing_test.csv")
    return out, sources


def stratified_split(rows: List[Dict], test_frac=0.2, val_frac=0.2, seed=RANDOM_SEED):
    # Stratify by category+condition to keep phones/laptops/conditions represented.
    rng = np.random.RandomState(seed)
    buckets: Dict[str, List[int]] = {}
    for i, r in enumerate(rows):
        key = f"{norm_text(r['category'])}|{norm_text(r['condition'])}"
        buckets.setdefault(key, []).append(i)
    train_idx, val_idx, test_idx = [], [], []
    for _, idxs in buckets.items():
        arr = np.array(idxs)
        rng.shuffle(arr)
        n = len(arr)
        n_test = max(1, int(round(n * test_frac))) if n >= 5 else (1 if n >= 3 else 0)
        n_val = max(1, int(round(n * val_frac))) if n >= 5 else 0
        if n_test + n_val >= n:
            n_test = max(0, min(n_test, n - 1))
            n_val = max(0, min(n_val, n - 1 - n_test))
        test_idx.extend(arr[:n_test].tolist())
        val_idx.extend(arr[n_test:n_test + n_val].tolist())
        train_idx.extend(arr[n_test + n_val:].tolist())
    if not val_idx or not test_idx or not train_idx:
        idx = np.arange(len(rows))
        rng.shuffle(idx)
        n = len(idx)
        n_test = max(1, int(n * test_frac))
        n_val = max(1, int(n * val_frac))
        test_idx = idx[:n_test].tolist()
        val_idx = idx[n_test:n_test + n_val].tolist()
        train_idx = idx[n_test + n_val:].tolist()
    return train_idx, val_idx, test_idx


def vectorize(rows: List[Dict], encoders, group_stats) -> Tuple[np.ndarray, np.ndarray]:
    X, y = [], []
    for r in rows:
        X.append(build_feature_vector(r, encoders, group_stats))
        y.append(math.log1p(max(1.0, float(r["price"]))))
    return np.array(X, dtype=np.float32), np.array(y, dtype=np.float32)


def metrics(y_true_price: np.ndarray, y_pred_price: np.ndarray, low: np.ndarray = None, high: np.ndarray = None) -> Dict[str, float]:
    y_true_price = np.array(y_true_price, dtype=np.float64)
    y_pred_price = np.clip(np.array(y_pred_price, dtype=np.float64), 1.0, None)
    abs_err = np.abs(y_true_price - y_pred_price)
    pct_err = abs_err / np.clip(y_true_price, 1.0, None)
    out = {
        "count": int(len(y_true_price)),
        "mae": float(np.mean(abs_err)),
        "medae": float(np.median(abs_err)),
        "mape_pct": float(np.mean(pct_err) * 100.0),
    }
    if low is not None and high is not None:
        low = np.array(low, dtype=np.float64)
        high = np.array(high, dtype=np.float64)
        covered = (y_true_price >= low) & (y_true_price <= high)
        out["interval_coverage_pct"] = float(np.mean(covered) * 100.0)
        out["interval_mean_width"] = float(np.mean(np.maximum(0.0, high - low)))
    return out


def print_metrics(name: str, m: Dict[str, float]):
    cov = m.get("interval_coverage_pct")
    cov_s = f"{cov:6.2f}%" if cov is not None else "   n/a "
    print(f"{name:<32} n={m['count']:<4d} MAPE={m['mape_pct']:7.2f}%  MedAE={m['medae']:8.2f}  MAE={m['mae']:8.2f}  Cov={cov_s}")


def fit_quantile_models(X_train, y_train, X_val, y_val, seed=RANDOM_SEED):
    params_base = {
        "objective": "quantile",
        "learning_rate": 0.03,
        "num_leaves": 31,
        "min_data_in_leaf": 10,
        "feature_fraction": 0.9,
        "bagging_fraction": 0.9,
        "bagging_freq": 1,
        "verbosity": -1,
        "seed": seed,
    }
    models = {}
    for alpha, name in [(0.15, "low"), (0.50, "mid"), (0.85, "high")]:
        params = dict(params_base)
        params["alpha"] = alpha
        train_set = lgb.Dataset(X_train, label=y_train)
        val_set = lgb.Dataset(X_val, label=y_val, reference=train_set)
        model = lgb.train(
            params,
            train_set,
            num_boost_round=1200,
            valid_sets=[train_set, val_set],
            valid_names=["train", "val"],
            callbacks=[lgb.early_stopping(stopping_rounds=60, verbose=False), lgb.log_evaluation(period=0)],
        )
        models[name] = model
    return models


def predict_interval(models, X, conformal_delta_log: float):
    p10_log = models["low"].predict(X)
    p50_log = models["mid"].predict(X)
    p90_log = models["high"].predict(X)
    lo_log = np.minimum(p10_log, p90_log)
    hi_log = np.maximum(p10_log, p90_log)
    mid_log = np.clip(p50_log, lo_log, hi_log)
    lo_log = lo_log - conformal_delta_log
    hi_log = hi_log + conformal_delta_log
    pred = np.expm1(mid_log)
    low = np.expm1(lo_log)
    high = np.expm1(hi_log)
    low = np.maximum(1.0, np.minimum(low, pred))
    high = np.maximum(pred, high)
    return pred, low, high


def main():
    parser = argparse.ArgumentParser(description="Train real-data LightGBM quantile price model (Phase 1)")
    parser.add_argument("--output", default=MODELS_DIR, help="Output directory for model artifacts")
    parser.add_argument("--test-frac", type=float, default=0.2)
    parser.add_argument("--val-frac", type=float, default=0.2)
    parser.add_argument("--seed", type=int, default=RANDOM_SEED)
    args = parser.parse_args()

    rows, sources = load_real_rows()
    if len(rows) < 40:
        raise SystemExit(f"Not enough real rows to train safely ({len(rows)}). Need at least 40.")

    train_idx, val_idx, test_idx = stratified_split(rows, test_frac=args.test_frac, val_frac=args.val_frac, seed=args.seed)
    train_rows = [rows[i] for i in train_idx]
    val_rows = [rows[i] for i in val_idx]
    test_rows = [rows[i] for i in test_idx]
    if len(train_rows) < 20 or len(val_rows) < 10 or len(test_rows) < 10:
        raise SystemExit(f"Split too small: train={len(train_rows)} val={len(val_rows)} test={len(test_rows)}")

    encoders = make_encoders(train_rows)  # fit encoders on train only (leakage-safe)
    group_stats = compute_group_stats(train_rows)  # train-only target stats

    X_train, y_train = vectorize(train_rows, encoders, group_stats)
    X_val, y_val = vectorize(val_rows, encoders, group_stats)
    X_test, y_test = vectorize(test_rows, encoders, group_stats)

    models = fit_quantile_models(X_train, y_train, X_val, y_val, seed=args.seed)

    # Conformal calibration on validation residuals (symmetric in log space)
    val_p50_log = models["mid"].predict(X_val)
    resid = np.abs(y_val - val_p50_log)
    conformal_delta_log = float(np.quantile(resid, 0.85))
    p10_val = models["low"].predict(X_val)
    p90_val = models["high"].predict(X_val)
    lo = np.minimum(p10_val, p90_val)
    hi = np.maximum(p10_val, p90_val)
    nonconform = np.maximum(lo - y_val, y_val - hi)
    conformal_delta_log = max(conformal_delta_log, float(np.quantile(nonconform, 0.80)))

    def eval_split(name, X, y_log, split_rows):
        pred, low, high = predict_interval(models, X, conformal_delta_log)
        y_true = np.expm1(y_log)
        m = metrics(y_true, pred, low, high)
        print_metrics(name, m)
        # breakdowns
        cats = [
            ("phones/electronics", lambda r: norm_text(r.get("category")) == "smartphone"),
            ("laptops/computers", lambda r: norm_text(r.get("category")) in ("laptop", "computer")),
        ]
        for label, fn in cats:
            idxs = [i for i, r in enumerate(split_rows) if fn(r)]
            if idxs:
                mm = metrics(y_true[idxs], pred[idxs], low[idxs], high[idxs])
                print_metrics(f"  - {label}", mm)
        return m

    print("\n=== Phase 1: Real-data price model training ===")
    print("Data sources:")
    for s in sources:
        print(f" - {s}")
    cats = {}
    for r in rows:
        cats[norm_text(r.get("category"))] = cats.get(norm_text(r.get("category")), 0) + 1
    print(f"Rows total={len(rows)} train={len(train_rows)} val={len(val_rows)} test={len(test_rows)} categories={cats}")
    print("Features:", ", ".join(FEATURE_NAMES))
    print(f"Conformal delta (log): {conformal_delta_log:.4f}")
    print()
    val_m = eval_split("Validation", X_val, y_val, val_rows)
    print()
    test_m = eval_split("TEST (held-out)", X_test, y_test, test_rows)

    # Baselines on test (for comparison table)
    y_test_price = np.expm1(y_test)
    train_median = float(np.median(np.expm1(y_train)))
    baseline_pred = np.full_like(y_test_price, train_median)
    base_global = metrics(y_test_price, baseline_pred)
    gm_preds = []
    for r in test_rows:
        key = (norm_text(r["category"]), norm_text(r["brand"]), norm_text(r["condition"]))
        gs = group_stats.get(key) or group_stats.get((norm_text(r["category"]), norm_text(r["brand"]), "__any__")) or group_stats.get((norm_text(r["category"]), "__any__", "__any__"))
        gm_preds.append(math.expm1(gs["median_log_price"]) if gs else train_median)
    base_group = metrics(y_test_price, np.array(gm_preds))

    print("\n=== Comparison (TEST split) ===")
    print(f"{'Model':<32} {'MAPE %':>10} {'MedAE':>10} {'MAE':>10} {'Cov % [low,high]':>18}")
    def row(name, m):
        cov = m.get('interval_coverage_pct')
        cov_s = f"{cov:,.2f}%" if cov is not None else "n/a"
        print(f"{name:<32} {m['mape_pct']:>10.2f} {m['medae']:>10.2f} {m['mae']:>10.2f} {cov_s:>18}")
    row("Baseline: train median", base_global)
    row("Baseline: group median(train)", base_group)
    row("LightGBM quantile (real-data)", test_m)

    # Save artifacts
    os.makedirs(args.output, exist_ok=True)
    models["low"].save_model(os.path.join(args.output, "lightgbm_price_low.txt"))
    models["mid"].save_model(os.path.join(args.output, "lightgbm_price_mid.txt"))
    models["high"].save_model(os.path.join(args.output, "lightgbm_price_high.txt"))

    calibrator = {
        "version": "real-data-v1",
        "target_transform": "log1p_price",
        "conformal_delta_log": conformal_delta_log,
        "quantiles": {"low": 0.15, "mid": 0.50, "high": 0.85},
        "feature_names": FEATURE_NAMES,
        "encoders": encoders,
        "group_stats": {f"{k[0]}||{k[1]}||{k[2]}": v for k, v in group_stats.items()},
        "train_rows": len(train_rows),
        "val_rows": len(val_rows),
        "test_rows": len(test_rows),
        "seed": args.seed,
        "data_sources": sources,
    }
    with open(os.path.join(args.output, "price_calibrator.pkl"), "w", encoding="utf-8") as f:
        json.dump(calibrator, f, indent=2)
    with open(os.path.join(args.output, "price_v2_conformal.json"), "w", encoding="utf-8") as f:
        json.dump({
            "width": conformal_delta_log,
            "alpha": 0.2,
            "n_calib": len(val_rows),
            "n_train": len(train_rows),
            "n_test": len(test_rows),
            "data_source": "real_eval",
            "quantiles": [0.15, 0.5, 0.85],
        }, f, indent=2)
    with open(os.path.join(args.output, "price_metrics.json"), "w", encoding="utf-8") as f:
        json.dump({
            "validation": val_m,
            "test": test_m,
            "baselines": {"train_median": base_global, "group_median_train": base_group},
            "data_sources": sources,
            "rows_total": len(rows),
            "split": {"train": len(train_rows), "val": len(val_rows), "test": len(test_rows)},
            "categories": cats,
        }, f, indent=2)

    print(f"\nSaved models to {args.output}")
    print(" - lightgbm_price_low.txt (q=0.15)")
    print(" - lightgbm_price_mid.txt (q=0.50)")
    print(" - lightgbm_price_high.txt (q=0.85)")
    print(" - price_calibrator.pkl (JSON calibrator metadata/encoders/group stats)")
    print(" - price_metrics.json")


if __name__ == "__main__":
    main()
