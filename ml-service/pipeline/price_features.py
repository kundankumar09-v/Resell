import json
import math
import os
import re
from typing import Any, Dict, List, Tuple

import numpy as np

CONDITION_MAP = {
    "new": 1.0,
    "like new": 0.92,
    "like_new": 0.92,
    "likenew": 0.92,
    "excellent": 0.88,
    "good": 0.75,
    "fair": 0.58,
    "poor": 0.40,
}

FEATURE_NAMES = [
    "category_code",
    "brand_code",
    "condition_code",
    "age_years",
    "original_price",
    "original_price_missing",
    "ram_gb",
    "storage_gb",
    "spec_count",
    "tier_pro",
    "tier_max",
    "tier_plus_ultra",
    "tier_base",
    "group_median_log_price",
    "group_count",
]


def norm_text(v: Any) -> str:
    return str(v or "").strip().lower()


def safe_float(v: Any, default: float = 0.0) -> float:
    try:
        if v is None or (isinstance(v, str) and not v.strip()):
            return float(default)
        x = float(v)
        if math.isnan(x) or math.isinf(x):
            return float(default)
        return x
    except Exception:
        return float(default)


def condition_score(v: Any) -> float:
    s = norm_text(v).replace("-", " ").replace("_", " ")
    return float(CONDITION_MAP.get(s, CONDITION_MAP.get(s.replace(" ", ""), 0.75)))


def extract_storage_gb(title: str = "", specs_text: str = "") -> float:
    text = f"{title} {specs_text}".lower()
    vals: List[float] = []
    for m in re.finditer(r"(\d+(?:\.\d+)?)\s*(tb|gb)\b", text):
        num = float(m.group(1))
        unit = m.group(2)
        gb = num * 1024.0 if unit == "tb" else num
        if gb >= 16:
            vals.append(gb)
    return float(max(vals)) if vals else 0.0


def extract_ram_gb(title: str = "", specs_text: str = "") -> float:
    text = f"{title} {specs_text}".lower()
    vals: List[float] = []
    for m in re.finditer(r"(\d+(?:\.\d+)?)\s*gb\s*(?:ram|memory|unified memory)\b", text):
        vals.append(float(m.group(1)))
    if not vals:
        for m in re.finditer(r"(\d+(?:\.\d+)?)\s*gb\b", text):
            v = float(m.group(1))
            span = text[max(0, m.start() - 20): m.end() + 20]
            if "ssd" in span or "storage" in span or "rom" in span:
                continue
            if 2 <= v <= 256:
                vals.append(v)
    vals = [v for v in vals if 2 <= v <= 256]
    return float(max(vals)) if vals else 0.0


def extract_tier_flags(title: str = "") -> Tuple[int, int, int, int]:
    t = norm_text(title)
    pro = 1 if re.search(r"\b(pro max|pro)\b", t) else 0
    max_tier = 1 if re.search(r"\b(max|ultra)\b", t) else 0
    plus_ultra = 1 if re.search(r"\b(plus|\+|ultra|prime|air)\b", t) else 0
    base = 1 if (pro == 0 and max_tier == 0 and plus_ultra == 0) else 0
    return pro, max_tier, plus_ultra, base


def specs_to_text(specs: Any) -> str:
    if isinstance(specs, list):
        parts = []
        for s in specs:
            if isinstance(s, dict):
                parts.append(str(s.get("key", "")))
                parts.append(str(s.get("value", "")))
            else:
                parts.append(str(s))
        return " ".join(parts)
    if isinstance(specs, dict):
        return " ".join(f"{k} {v}" for k, v in specs.items())
    return str(specs or "")


def make_encoders(rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, int]]:
    def enc(values: List[str]) -> Dict[str, int]:
        uniq = sorted(set(values))
        return {v: i + 1 for i, v in enumerate(uniq)}  # 0 unknown
    return {
        "category": enc([norm_text(r.get("category", "unknown")) or "unknown" for r in rows]),
        "brand": enc([norm_text(r.get("brand", "unknown")) or "unknown" for r in rows]),
        "condition": enc([norm_text(r.get("condition", "good")) or "good" for r in rows]),
    }


def compute_group_stats(train_rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, float]]:
    buckets: Dict[Tuple[str, str, str], List[float]] = {}
    for r in train_rows:
        price = max(1.0, safe_float(r.get("price", r.get("soldPrice", r.get("actual_resale_price", 0))), 1.0))
        cat = norm_text(r.get("category", "unknown")) or "unknown"
        brand = norm_text(r.get("brand", "unknown")) or "unknown"
        cond = norm_text(r.get("condition", "good")) or "good"
        for key in [(cat, brand, cond), (cat, brand, "__any__"), (cat, "__any__", "__any__")]:
            buckets.setdefault(key, []).append(math.log1p(price))
    out: Dict[str, Dict[str, float]] = {}
    for k, vals in buckets.items():
        arr = np.array(vals, dtype=np.float64)
        out["||".join(k)] = {"median_log_price": float(np.median(arr)), "count": float(len(arr))}
    return out


def _group_stats_lookup(group_stats: Dict[str, Dict[str, float]], category: str, brand: str, condition: str):
    for key in [
        "||".join((category, brand, condition)),
        "||".join((category, brand, "__any__")),
        "||".join((category, "__any__", "__any__")),
    ]:
        if key in group_stats:
            return group_stats[key]
    return None


def build_feature_vector(row: Dict[str, Any], encoders: Dict[str, Dict[str, int]], group_stats: Dict[str, Dict[str, float]]) -> List[float]:
    title = str(row.get("title") or "")
    specs_text = specs_to_text(row.get("specifications"))
    category = norm_text(row.get("category", "unknown")) or "unknown"
    brand = norm_text(row.get("brand", "unknown")) or "unknown"
    condition = norm_text(row.get("condition", "good")) or "good"
    age = max(0.0, safe_float(row.get("age_years", row.get("yearsUsed", row.get("years_used", 0))), 0.0))
    original = max(0.0, safe_float(row.get("original_price", row.get("originalPrice", row.get("mrp", 0))), 0.0))
    original_missing = 1.0 if original <= 0 else 0.0
    storage_gb = extract_storage_gb(title, specs_text)
    ram_gb = extract_ram_gb(title, specs_text)
    pro, max_tier, plus_ultra, base = extract_tier_flags(title)
    spec_count = float(len(re.findall(r"\b\d+\s*(gb|tb|ram|mp|mah|inch|hz|w)\b", f"{title} {specs_text}".lower())))

    gs = _group_stats_lookup(group_stats, category, brand, condition)
    group_median_log = float(gs["median_log_price"]) if gs else math.log1p(100.0)
    group_count = float(gs["count"]) if gs else 0.0

    cat_code = float(encoders.get("category", {}).get(category, 0))
    brand_code = float(encoders.get("brand", {}).get(brand, 0))
    condition_code = float(encoders.get("condition", {}).get(condition, 0))

    return [
        cat_code,
        brand_code,
        condition_code,
        float(age),
        float(original),
        float(original_missing),
        float(ram_gb),
        float(storage_gb),
        float(spec_count),
        float(pro),
        float(max_tier),
        float(plus_ultra),
        float(base),
        group_median_log,
        group_count,
    ]


def load_calibrator(path: str) -> Dict[str, Any]:
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        # backward compat: old pickle may exist; ignore safely
        return {}
