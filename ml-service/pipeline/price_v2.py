"""
Price pipeline v2 (Phase 1 real-data): LightGBM quantile regression on log1p(price)
with domain features (category/brand/condition/age/original/specs/group median).

This replaces the previous synthetic/kNN-heavy training path for price estimation.
Inference uses saved real-data boosters + calibrator metadata produced by
ml-service/training/train_price.py.

Model artifacts (preferred):
  - models_saved/lightgbm_price_low.txt  (q=0.15)
  - models_saved/lightgbm_price_mid.txt  (q=0.50)
  - models_saved/lightgbm_price_high.txt (q=0.85)
  - models_saved/price_calibrator.pkl    (JSON metadata: encoders/group stats/delta)

Backward-compat fallback:
  - models_saved/price_v2_p10/p50/p90.txt + price_v2_conformal.json
"""

import json
import logging
import math
import os
import time
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from . import config
from .price_features import (
    FEATURE_NAMES,
    build_feature_vector,
    compute_group_stats,
    load_calibrator,
    norm_text,
    safe_float,
)

logger = logging.getLogger("ml-service.pipeline.price_v2")


def _load_json(path: str) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


class QuantilePriceModelV2:
    """Real-data LightGBM quantile model on log1p(price) with calibrator metadata."""

    def __init__(self, model_dir: Optional[str] = None):
        self.model_dir = model_dir or config.MODEL_DIR
        self.models: Dict[str, Any] = {}
        self.feature_names: List[str] = list(FEATURE_NAMES)
        self.encoders: Dict[str, Dict[str, int]] = {}
        self.group_stats: Dict[str, Dict[str, float]] = {}
        self.conformal_delta_log: float = 0.0
        self.source = "none"
        self._load()

    def _load_boosters(self, paths: Dict[str, str]) -> bool:
        try:
            import lightgbm as lgb
        except Exception as e:
            logger.warning(f"LightGBM unavailable: {e}")
            return False
        loaded = {}
        for name, path in paths.items():
            if not os.path.exists(path):
                return False
            if not _is_valid_lightgbm_text(path):
                logger.warning(f"Price model file invalid for {name} ({path}): skipping")
                return False
            try:
                loaded[name] = lgb.Booster(model_file=path)
            except (lgb.basic.LightGBMError, OSError) as e:
                logger.warning(f"Price model load failed for {name} ({path}): {e}")
                return False
        self.models = loaded
        return True

    def _load(self):
        # Preferred real-data artifacts
        calibrator_path = os.path.join(self.model_dir, "price_calibrator.pkl")
        cal = load_calibrator(calibrator_path)
        new_paths = {
            "low": os.path.join(self.model_dir, "lightgbm_price_low.txt"),
            "mid": os.path.join(self.model_dir, "lightgbm_price_mid.txt"),
            "high": os.path.join(self.model_dir, "lightgbm_price_high.txt"),
        }
        if self._load_boosters(new_paths):
            self.source = "real-data-log1p"
            self.feature_names = list(cal.get("feature_names") or FEATURE_NAMES)
            self.encoders = cal.get("encoders") or {}
            # calibrator stores group_stats with keys "cat||brand||cond"
            self.group_stats = cal.get("group_stats") or {}
            self.conformal_delta_log = float(cal.get("conformal_delta_log") or 0.0)
            # fallback to conformal json if present
            if not self.conformal_delta_log:
                cj = _load_json(os.path.join(self.model_dir, "price_v2_conformal.json"))
                self.conformal_delta_log = float(cj.get("width") or 0.0)
            logger.info(f"Loaded real-data price quantile models from {self.model_dir}")
            return

        # Backward-compat old artifacts
        old_paths = {
            "low": os.path.join(self.model_dir, "price_v2_p10.txt"),
            "mid": os.path.join(self.model_dir, "price_v2_p50.txt"),
            "high": os.path.join(self.model_dir, "price_v2_p90.txt"),
        }
        if self._load_boosters(old_paths):
            self.source = "legacy-v2-p10p50p90"
            self.feature_names = [
                "log_original_price",
                "years_used",
                "condition_weight",
                "is_sold_present",
                "knn_median_log_price",
                "knn_spread_log_price",
                "knn_count",
                "category_median_log_price",
            ]
            cj = _load_json(os.path.join(self.model_dir, "price_v2_conformal.json"))
            self.conformal_delta_log = float(cj.get("width") or 0.0)
            logger.info(f"Loaded legacy price_v2 quantile models from {self.model_dir}")
            return

        logger.warning("No price quantile model artifacts found; using heuristic fallback")

    def is_available(self) -> bool:
        return all(k in self.models for k in ("low", "mid", "high"))

    def _vector_from_meta(self, meta: Dict[str, Any], comparables: List[Dict[str, Any]]) -> Tuple[List[float], Dict[str, Any]]:
        # New schema path
        if self.source == "real-data-log1p" or (self.encoders and self.group_stats):
            # compute fallback group stats from comparables when calibrator has no match? no leakage risk (inference-time comps)
            group_stats = dict(self.group_stats)
            if comparables:
                comp_rows = []
                for c in comparables:
                    p = safe_float(c.get("soldPrice") or c.get("price") or 0, 0.0)
                    if p > 0:
                        comp_rows.append({
                            "category": c.get("category") or meta.get("category"),
                            "brand": c.get("brand") or meta.get("brand"),
                            "condition": c.get("condition") or "good",
                            "price": p,
                        })
                # add comparable-derived stats only as fallback keys not present
                comp_stats = compute_group_stats(comp_rows) if comp_rows else {}
                for k, v in comp_stats.items():
                    if k not in group_stats:
                        group_stats[k] = v
            vec = build_feature_vector(meta, self.encoders, group_stats)
            return vec, {"feature_schema": "real_data_v1"}

        # Legacy schema path
        # Keep local import to avoid hard ANN dependency for new path.
        from .price_v2_legacy_features import extract_legacy_features
        feats, _neighbors, timings = extract_legacy_features(meta, comparables)
        vec = [float(feats.get(k, 0.0)) for k in self.feature_names]
        return vec, {"feature_schema": "legacy_v2", "timings": timings}

    def predict(self, meta: Dict[str, Any], comparables: List[Dict[str, Any]]) -> Optional[Dict[str, float]]:
        if not self.is_available():
            return None
        vec, info = self._vector_from_meta(meta, comparables)
        X = np.array([vec], dtype=np.float32)
        q10 = float(self.models["low"].predict(X)[0])
        q50 = float(self.models["mid"].predict(X)[0])
        q90 = float(self.models["high"].predict(X)[0])
        # enforce ordering in log space
        lo = min(q10, q90)
        hi = max(q10, q90)
        mid = min(max(q50, lo), hi)
        delta = float(self.conformal_delta_log or 0.0)
        lo_c = lo - delta
        hi_c = hi + delta
        # invert
        pred = float(np.expm1(mid))
        low = float(np.expm1(lo_c))
        high = float(np.expm1(hi_c))
        pred = max(1.0, pred)
        low = max(1.0, min(low, pred))
        high = max(pred, high)
        return {
            "pred": pred,
            "low": low,
            "high": high,
            "p10_log": q10,
            "p50_log": q50,
            "p90_log": q90,
            "delta_log": delta,
            **info,
        }


# Backward-compat name used by older code paths
class _LegacyFeatureExtractor:
    pass


def extract_legacy_features(meta: Dict[str, Any], comparables: List[Dict[str, Any]]):
    # Minimal legacy feature extraction without ANN dependency.
    cond = norm_text(meta.get("condition") or "good")
    cond_w = {"new": 1.0, "like-new": 0.88, "like new": 0.92, "good": 0.75, "fair": 0.58, "poor": 0.40}.get(cond, 0.75)
    orig = max(0.0, safe_float(meta.get("originalPrice") or meta.get("original_price") or 0))
    years = max(0.0, safe_float(meta.get("yearsUsed") or meta.get("age_years") or meta.get("age") or 0))
    pool = [safe_float(c.get("soldPrice") or c.get("price") or 0) for c in (comparables or [])]
    pool = [p for p in pool if p > 0]
    sold = [safe_float(c.get("soldPrice") or 0) for c in (comparables or []) if safe_float(c.get("soldPrice") or 0) > 0]
    if pool:
        logs = np.log(np.array(pool, dtype=np.float64))
        knn_med = float(np.median(logs))
        knn_spread = float(np.percentile(logs, 75) - np.percentile(logs, 25)) if len(logs) > 2 else 0.35
        cat_med = float(np.median(np.array(pool, dtype=np.float64)))
    else:
        knn_med, knn_spread, cat_med = 0.0, 0.35, 0.0
    feats = {
        "log_original_price": float(np.log1p(orig)),
        "years_used": float(years),
        "condition_weight": float(cond_w),
        "is_sold_present": 1.0 if len(sold) >= 3 else 0.0,
        "knn_median_log_price": knn_med,
        "knn_spread_log_price": knn_spread,
        "knn_count": float(len(pool)),
        "category_median_log_price": float(np.log1p(cat_med)),
    }
    return feats, [], {"total_features_ms": 0.0}


# expose for model loader
import types, sys
_legacy_mod = types.ModuleType("pipeline.price_v2_legacy_features")
_legacy_mod.extract_legacy_features = extract_legacy_features
sys.modules["pipeline.price_v2_legacy_features"] = _legacy_mod


def _is_valid_lightgbm_text(path: str) -> bool:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            head = f.read(4096)
    except OSError:
        return False
    if not head.startswith("tree"):
        return False
    required = ("version=", "Tree=0", "split_feature=", "num_leaves=")
    return all(token in head for token in required)


model_v2 = QuantilePriceModelV2(config.MODEL_DIR)


def _heuristic_estimate(meta: Dict[str, Any], comparables: List[Dict[str, Any]]) -> Dict[str, Any]:
    cond = norm_text(meta.get("condition") or "good")
    cond_w = {"new": 1.0, "like-new": 0.88, "like new": 0.92, "good": 0.75, "fair": 0.58, "poor": 0.40}.get(cond, 0.75)
    orig = max(0.0, safe_float(meta.get("originalPrice") or meta.get("original_price") or 0))
    years = max(0.0, safe_float(meta.get("yearsUsed") or meta.get("age_years") or meta.get("age") or 0))
    if orig > 0:
        dep = max(0.15, 1.0 - years * 0.18)
        base = orig * cond_w * dep
        source = "heuristic-original-price"
    else:
        pool = [safe_float(c.get("soldPrice") or c.get("price") or 0) for c in (comparables or [])]
        pool = [p for p in pool if p > 0]
        base = float(np.median(pool)) if pool else 100.0
        source = "heuristic-comparable-median"
    low = max(1.0, base * 0.82)
    high = max(low, base * 1.18)
    return {
        "suggestedPrice": round(max(1.0, base), 2),
        "priceRange": {"min": round(low, 2), "max": round(high, 2), "p25": round(low, 2), "p75": round(high, 2)},
        "confidence": 0.45,
        "source": source,
        "explanation": "Fallback estimate (model unavailable or insufficient features).",
        "factors": [f"Condition: {cond}", f"Age: {years} years", f"Original price: {orig or 'missing'}"],
        "comparableCount": len(comparables or []),
        "pipelineVersion": "v2",
    }


def evaluate_price_v2(
    target_metadata: Dict[str, Any],
    comparables: List[Dict[str, Any]],
    target_embedding: Optional[List[float]] = None,
    k_neighbors: Optional[int] = None,
) -> Dict[str, Any]:
    t0 = time.perf_counter()
    meta = dict(target_metadata or {})
    if target_embedding and not meta.get("embedding"):
        meta["embedding"] = target_embedding

    pred = None
    try:
        pred = model_v2.predict(meta, comparables or [])
    except Exception as e:
        logger.warning(f"Price model inference failed; falling back to heuristic: {e}")

    timings = {"total_ms": round((time.perf_counter() - t0) * 1000, 2)}
    if pred is None:
        res = _heuristic_estimate(meta, comparables or [])
        res["stageTimingsMs"] = timings
        return res

    # confidence heuristic from interval width
    width_ratio = (pred["high"] - pred["low"]) / max(1.0, pred["pred"])
    confidence = float(max(0.35, min(0.95, 1.0 - width_ratio / 2.5)))
    return {
        "suggestedPrice": round(pred["pred"], 2),
        "priceRange": {
            "min": round(pred["low"], 2),
            "max": round(pred["high"], 2),
            "p25": round(pred["low"], 2),
            "p75": round(pred["high"], 2),
        },
        "confidence": round(confidence, 2),
        "source": f"ml-quantile-v2-{model_v2.source}",
        "explanation": "Quantile LightGBM (log1p price) with train-fold group medians and conformal interval calibration.",
        "factors": [
            f"Category: {meta.get('category', 'unknown')}",
            f"Brand: {meta.get('brand', 'unknown')}",
            f"Condition: {meta.get('condition', 'unknown')}",
            f"Age (years): {meta.get('age_years', meta.get('yearsUsed', 0))}",
            f"Original price: {meta.get('original_price', meta.get('originalPrice', 'missing'))}",
        ],
        "comparableCount": len(comparables or []),
        "intervalCoverageTarget": 0.8,
        "stageTimingsMs": timings,
        "pipelineVersion": "v2",
        "modelSource": model_v2.source,
    }
