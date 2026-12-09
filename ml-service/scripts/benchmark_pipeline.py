"""SCRUM-39 pipeline benchmark harness for the ReSell ML service.

Evaluates the three ML pipelines that the platform can serve, and verifies
that their operating thresholds are calibrated before any shadow or
enforcement flag is changed:

  price v2      empirical interval coverage against the active artifact
                quantile target, q50 Median Absolute Percentage Error and
                p50/p95 latency
  fraud v2      precision / recall / F1 at a fixed operating threshold,
                PR-AUC and the Brier calibration score across the 14
                engineered features, compared against the legacy heuristic
                score
  dupdetect v2  separate precision / recall / F1 for BLOCK-only and for
                REVIEW+BLOCK decisions, p95 latency, and an explicit audit of
                cross-seller BLOCK decisions that were raised without two
                corroborating signals, a tombstone match, or an identifier
                plus visual match

Usage:
    python ml-service/scripts/benchmark_pipeline.py \
        --suite path/to/validation_suite.json \
        --out path/to/report.json
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np
import requests

ML_SERVICE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ML_SERVICE_DIR not in sys.path:
    sys.path.insert(0, ML_SERVICE_DIR)

DEFAULT_ML_URL = "http://127.0.0.1:8000"
DEFAULT_DUP_URL = "http://127.0.0.1:8100"
DEFAULT_TIMEOUT_S = 60.0
DEFAULT_MODEL_DIR = os.path.join(ML_SERVICE_DIR, "models_saved")

FRAUD_EVALUATION_THRESHOLD = 0.75
LEGACY_FRAUD_FLAG_THRESHOLD = 70.0

V2_FEATURE_ORDER: Tuple[str, ...] = (
    "max_cross_seller_emb_sim",
    "min_cross_phash_dist",
    "cross_phash_exact",
    "max_same_seller_emb_sim",
    "same_seller_relist",
    "clip_image_text_sim",
    "price_zscore_category",
    "log_account_age_hours",
    "listings_per_hour",
    "aspect_ratio",
    "is_stock_dimensions",
    "has_suspicious_software",
    "vision_llm_flag_count",
    "vision_llm_confidence",
)

PRICE_ARTIFACT_FAMILIES: Dict[str, Tuple[float, float]] = {
    "lightgbm_price_low|high": (0.15, 0.85),
    "price_v2_p10|p90": (0.10, 0.90),
}

BLOCK_SIGNAL_KEYS: Tuple[str, ...] = ("hash", "embedding", "text", "identifier", "tombstone")


def _as_float_array(values: Sequence[float]) -> np.ndarray:
    return np.asarray(list(values), dtype=np.float64)


def confusion_counts(y_true: Sequence[int], y_pred: Sequence[int]) -> Dict[str, int]:
    true_arr = np.asarray(list(y_true), dtype=np.int64)
    pred_arr = np.asarray(list(y_pred), dtype=np.int64)
    if true_arr.shape != pred_arr.shape:
        raise ValueError("y_true and y_pred must have the same length")
    true_positive = int(np.sum((true_arr == 1) & (pred_arr == 1)))
    false_positive = int(np.sum((true_arr == 0) & (pred_arr == 1)))
    false_negative = int(np.sum((true_arr == 1) & (pred_arr == 0)))
    true_negative = int(np.sum((true_arr == 0) & (pred_arr == 0)))
    return {
        "tp": true_positive,
        "fp": false_positive,
        "fn": false_negative,
        "tn": true_negative,
    }


def precision_recall_f1(y_true: Sequence[int], y_pred: Sequence[int]) -> Dict[str, float]:
    counts = confusion_counts(y_true, y_pred)
    true_positive = counts["tp"]
    false_positive = counts["fp"]
    false_negative = counts["fn"]
    precision = true_positive / (true_positive + false_positive) if (true_positive + false_positive) else 0.0
    recall = true_positive / (true_positive + false_negative) if (true_positive + false_negative) else 0.0
    f1 = (2.0 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
    return {
        "precision": round(float(precision), 4),
        "recall": round(float(recall), 4),
        "f1": round(float(f1), 4),
        "tp": true_positive,
        "fp": false_positive,
        "fn": false_negative,
        "tn": counts["tn"],
        "support": int(true_positive + false_negative),
    }


def average_precision(y_true: Sequence[int], scores: Sequence[float]) -> float:
    true_arr = np.asarray(list(y_true), dtype=np.float64)
    score_arr = np.asarray(list(scores), dtype=np.float64)
    if true_arr.shape != score_arr.shape:
        raise ValueError("y_true and scores must have the same length")
    positives = int(np.sum(true_arr == 1))
    if positives == 0 or true_arr.size == 0:
        return 0.0
    order = np.argsort(-score_arr, kind="stable")
    ranked = (true_arr[order] == 1).astype(np.float64)
    cumulative_true_positives = np.cumsum(ranked)
    precision_at_rank = cumulative_true_positives / np.arange(1, ranked.size + 1)
    return round(float(np.sum(precision_at_rank * ranked) / positives), 4)


def brier_score(y_true: Sequence[int], probabilities: Sequence[float]) -> float:
    true_arr = np.asarray(list(y_true), dtype=np.float64)
    probability_arr = np.asarray(list(probabilities), dtype=np.float64)
    if true_arr.shape != probability_arr.shape:
        raise ValueError("y_true and probabilities must have the same length")
    if true_arr.size == 0:
        return 0.0
    return round(float(np.mean((probability_arr - true_arr) ** 2)), 4)


def interval_coverage(actual: Sequence[float], lows: Sequence[float], highs: Sequence[float]) -> float:
    actual_arr = _as_float_array(actual)
    low_arr = _as_float_array(lows)
    high_arr = _as_float_array(highs)
    if not (actual_arr.shape == low_arr.shape == high_arr.shape):
        raise ValueError("actual, lows and highs must have the same length")
    if actual_arr.size == 0:
        return 0.0
    return round(float(np.mean((actual_arr >= low_arr) & (actual_arr <= high_arr))), 4)


def median_absolute_percentage_error(actual: Sequence[float], predicted: Sequence[float]) -> float:
    actual_arr = _as_float_array(actual)
    predicted_arr = _as_float_array(predicted)
    if actual_arr.shape != predicted_arr.shape:
        raise ValueError("actual and predicted must have the same length")
    mask = (actual_arr > 0) & np.isfinite(actual_arr) & np.isfinite(predicted_arr)
    if not bool(np.any(mask)):
        return 0.0
    errors = np.abs(predicted_arr[mask] - actual_arr[mask]) / actual_arr[mask]
    return round(float(np.median(errors) * 100.0), 4)


def latency_percentiles(latencies_ms: Sequence[float]) -> Dict[str, Any]:
    array = _as_float_array(latencies_ms)
    array = array[np.isfinite(array)]
    if array.size == 0:
        return {"p50_ms": None, "p95_ms": None, "mean_ms": None, "count": 0}
    return {
        "p50_ms": round(float(np.percentile(array, 50)), 2),
        "p95_ms": round(float(np.percentile(array, 95)), 2),
        "mean_ms": round(float(np.mean(array)), 2),
        "count": int(array.size),
    }


def classify_block_signals(reasons: Sequence[str]) -> Dict[str, bool]:
    signals: Dict[str, bool] = {key: False for key in BLOCK_SIGNAL_KEYS}
    for reason in reasons or []:
        normalized = str(reason or "").strip().lower()
        if normalized == "hash_hit":
            signals["hash"] = True
        elif normalized in ("embedding_above_block", "embedding_solo_ultra", "embedding_in_review_band"):
            signals["embedding"] = True
        elif normalized.startswith("text=") or normalized == "text_near_dup":
            signals["text"] = True
        elif normalized == "identifier_match":
            signals["identifier"] = True
        elif normalized == "repost_after_delete":
            signals["tombstone"] = True
    return signals


def corroborating_signal_count(signals: Dict[str, bool]) -> int:
    return (
        int(bool(signals.get("hash")))
        + int(bool(signals.get("embedding")))
        + int(bool(signals.get("text")))
    )


def violates_single_signal_invariant(reasons: Sequence[str], cross_seller: bool) -> bool:
    if not cross_seller:
        return False
    signals = classify_block_signals(reasons)
    if signals.get("tombstone"):
        return False
    if signals.get("identifier") and signals.get("embedding"):
        return False
    return corroborating_signal_count(signals) < 2


def is_dupdetect_health(payload: Optional[Dict[str, Any]]) -> bool:
    return isinstance(payload, dict) and "model" in payload


def resolve_dupdetect_base_url(
    ml_url: str,
    dup_url: str,
    fetch_health: Callable[[str, str], Optional[Dict[str, Any]]],
) -> Optional[str]:
    candidates: Tuple[Tuple[str, str], ...] = (
        (dup_url.rstrip("/"), "/health"),
        (ml_url.rstrip("/"), "/health"),
        (ml_url.rstrip("/"), "/dup/health"),
    )
    for base_url, path in candidates:
        if is_dupdetect_health(fetch_health(base_url, path)):
            return base_url
    return None


def detect_price_artifact_family(model_dir: str) -> Optional[str]:
    if os.path.exists(os.path.join(model_dir, "lightgbm_price_low.txt")):
        return "lightgbm_price_low|high"
    if os.path.exists(os.path.join(model_dir, "price_v2_p10.txt")):
        return "price_v2_p10|p90"
    return None


def encode_image_b64(image_path: Optional[str]) -> str:
    if not image_path:
        return ""
    with open(image_path, "rb") as handle:
        return base64.b64encode(handle.read()).decode("ascii")


def pearson_correlation(left: Sequence[float], right: Sequence[float]) -> Optional[float]:
    left_arr = _as_float_array(left)
    right_arr = _as_float_array(right)
    if left_arr.shape != right_arr.shape or left_arr.size < 2:
        return None
    if float(np.std(left_arr)) == 0.0 or float(np.std(right_arr)) == 0.0:
        return None
    return round(float(np.corrcoef(left_arr, right_arr)[0, 1]), 4)


def spearman_correlation(left: Sequence[float], right: Sequence[float]) -> Optional[float]:
    left_arr = _as_float_array(left)
    right_arr = _as_float_array(right)
    if left_arr.shape != right_arr.shape or left_arr.size < 2:
        return None
    left_rank = np.argsort(np.argsort(left_arr)).astype(np.float64)
    right_rank = np.argsort(np.argsort(right_arr)).astype(np.float64)
    return pearson_correlation(left_rank, right_rank)


class ServiceClient:
    def __init__(self, base_url: str, timeout_s: float = DEFAULT_TIMEOUT_S) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_s = timeout_s
        self.session = requests.Session()

    def get_json(self, path: str) -> Optional[Dict[str, Any]]:
        try:
            response = self.session.get(f"{self.base_url}{path}", timeout=self.timeout_s)
        except requests.RequestException:
            return None
        if response.status_code != 200:
            return None
        try:
            payload = response.json()
        except ValueError:
            return None
        return payload if isinstance(payload, dict) else None

    def post_json(
        self,
        path: str,
        payload: Dict[str, Any],
    ) -> Tuple[Optional[Dict[str, Any]], float, Optional[str]]:
        start = time.perf_counter()
        try:
            response = self.session.post(
                f"{self.base_url}{path}", json=payload, timeout=self.timeout_s
            )
        except requests.RequestException as error:
            return None, (time.perf_counter() - start) * 1000.0, str(error)
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        if response.status_code != 200:
            return None, elapsed_ms, f"HTTP {response.status_code}"
        try:
            body = response.json()
        except ValueError as error:
            return None, elapsed_ms, f"invalid json: {error}"
        return (body if isinstance(body, dict) else {}), elapsed_ms, None


def compute_legacy_heuristic_score(
    record: Dict[str, Any],
    served_features: Dict[str, Any],
) -> Optional[float]:
    try:
        from services.fraud_detector import evaluate_fraud_risk
    except Exception:
        return None
    similarity = record.get("imageTitleSimilarity")
    if similarity is None:
        similarity = served_features.get("clip_image_text_sim")
    try:
        result = evaluate_fraud_risk(
            listing=record.get("listing") or {},
            candidate_listings=record.get("candidateListings") or [],
            image_title_similarity=similarity,
            category_median_price=record.get("categoryMedianPrice"),
        )
    except Exception:
        return None
    score = result.get("fraudScore")
    return float(score) if isinstance(score, (int, float)) else None


def evaluate_price(
    client: ServiceClient,
    records: Sequence[Dict[str, Any]],
    artifact_family: Optional[str],
) -> Dict[str, Any]:
    actuals: List[float] = []
    predictions: List[float] = []
    lows: List[float] = []
    highs: List[float] = []
    latencies: List[float] = []
    errors: List[str] = []
    model_sources: Dict[str, int] = {}

    for record in records:
        payload = {
            "listing": record.get("listing") or {},
            "embedding": record.get("embedding"),
            "comparables": record.get("comparables") or [],
        }
        body, elapsed_ms, error = client.post_json("/price-estimate", payload)
        if body is None:
            errors.append(f"{record.get('id')}: {error or 'no response'}")
            continue
        latencies.append(elapsed_ms)
        suggested = body.get("suggestedPrice")
        price_range = body.get("priceRange") or {}
        low = price_range.get("min")
        high = price_range.get("max")
        actual = record.get("actualPrice")
        if actual is None or suggested is None or low is None or high is None:
            errors.append(f"{record.get('id')}: incomplete price response")
            continue
        actuals.append(float(actual))
        predictions.append(float(suggested))
        lows.append(float(low))
        highs.append(float(high))
        source = str(body.get("modelSource") or body.get("source") or "unknown")
        model_sources[source] = model_sources.get(source, 0) + 1

    quantiles = PRICE_ARTIFACT_FAMILIES.get(artifact_family or "", (None, None))
    nominal_coverage = None
    if quantiles[0] is not None and quantiles[1] is not None:
        nominal_coverage = round(float(quantiles[1] - quantiles[0]), 4)

    return {
        "artifactFamily": artifact_family,
        "quantileTarget": [quantiles[0], quantiles[1]],
        "nominalCoverage": nominal_coverage,
        "modelSources": model_sources,
        "count": len(actuals),
        "intervalCoverage": interval_coverage(actuals, lows, highs),
        "mdapePct": median_absolute_percentage_error(actuals, predictions),
        "meanIntervalWidth": (
            round(float(np.mean(_as_float_array(highs) - _as_float_array(lows))), 4)
            if len(actuals)
            else None
        ),
        "latency": latency_percentiles(latencies),
        "errors": errors[:10],
    }


def evaluate_fraud(
    client: ServiceClient,
    records: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    labels: List[int] = []
    v2_probabilities: List[float] = []
    heuristic_scores: List[float] = []
    latencies: List[float] = []
    errors: List[str] = []
    served_names: set = set()
    feature_samples: Dict[str, List[float]] = {name: [] for name in V2_FEATURE_ORDER}
    heuristic_source = "suite"

    for record in records:
        payload = {
            "listing": record.get("listing") or {},
            "candidateListings": record.get("candidateListings") or [],
            "categoryMedianPrice": record.get("categoryMedianPrice"),
        }
        body, elapsed_ms, error = client.post_json("/fraud-check", payload)
        if body is None:
            errors.append(f"{record.get('id')}: {error or 'no response'}")
            continue
        latencies.append(elapsed_ms)
        probability = body.get("fraudProbability")
        if probability is None:
            errors.append(f"{record.get('id')}: missing fraudProbability")
            continue
        features = body.get("features") or {}
        if isinstance(features, dict):
            served_names.update(str(key) for key in features.keys())
            for name in V2_FEATURE_ORDER:
                value = features.get(name)
                if isinstance(value, (int, float)):
                    feature_samples[name].append(float(value))
        heuristic = record.get("heuristicScore")
        if heuristic is None:
            heuristic = compute_legacy_heuristic_score(record, features if isinstance(features, dict) else {})
            heuristic_source = "local-legacy-scorer"
        if heuristic is None:
            errors.append(f"{record.get('id')}: missing heuristicScore")
            continue
        labels.append(int(record.get("label", 0)))
        v2_probabilities.append(float(probability))
        heuristic_scores.append(float(heuristic))

    v2_predictions = [1 if value >= FRAUD_EVALUATION_THRESHOLD else 0 for value in v2_probabilities]
    normalized_heuristic = [value / 100.0 for value in heuristic_scores]
    heuristic_predictions = [
        1 if value >= FRAUD_EVALUATION_THRESHOLD else 0 for value in normalized_heuristic
    ]

    feature_summary: Dict[str, Any] = {}
    for name in V2_FEATURE_ORDER:
        samples = feature_samples.get(name) or []
        feature_summary[name] = {
            "present": len(samples),
            "mean": round(float(np.mean(samples)), 6) if samples else None,
            "min": round(float(np.min(samples)), 6) if samples else None,
            "max": round(float(np.max(samples)), 6) if samples else None,
        }

    return {
        "count": len(labels),
        "threshold": FRAUD_EVALUATION_THRESHOLD,
        "heuristicSource": heuristic_source,
        "legacyFlagThreshold": LEGACY_FRAUD_FLAG_THRESHOLD,
        "v2": {
            **precision_recall_f1(labels, v2_predictions),
            "prAuc": average_precision(labels, v2_probabilities),
            "brier": brier_score(labels, v2_probabilities),
            "meanProbability": (
                round(float(np.mean(_as_float_array(v2_probabilities))), 6) if labels else None
            ),
        },
        "heuristic": {
            **precision_recall_f1(labels, heuristic_predictions),
            "prAuc": average_precision(labels, normalized_heuristic),
            "brier": brier_score(labels, normalized_heuristic),
            "meanScore": (
                round(float(np.mean(_as_float_array(heuristic_scores))), 4) if heuristic_scores else None
            ),
        },
        "comparison": {
            "pearson": pearson_correlation(v2_probabilities, normalized_heuristic),
            "spearman": spearman_correlation(v2_probabilities, normalized_heuristic),
            "decisionAgreement": (
                round(
                    float(
                        np.mean(
                            _as_float_array(v2_predictions) == _as_float_array(heuristic_predictions)
                        )
                    ),
                    4,
                )
                if labels
                else None
            ),
        },
        "featureSpace": {
            "expected": list(V2_FEATURE_ORDER),
            "expectedCount": len(V2_FEATURE_ORDER),
            "servedCount": len(served_names),
            "missing": sorted(set(V2_FEATURE_ORDER) - served_names),
            "unexpected": sorted(served_names - set(V2_FEATURE_ORDER)),
            "summary": feature_summary,
        },
        "latency": latency_percentiles(latencies),
        "errors": errors[:10],
    }


def duplicate_confusion(
    outcomes: Sequence[Dict[str, Any]],
    mode: str,
) -> Dict[str, int]:
    true_positive = 0
    false_positive = 0
    false_negative = 0
    true_negative = 0
    for outcome in outcomes:
        label = int(outcome.get("label", 0))
        decision = str(outcome.get("decision") or "allow")
        if mode == "block":
            positive = decision == "block"
        else:
            positive = decision in ("block", "review")
        matched = outcome.get("match")
        expected = outcome.get("expectedMatch")
        correct_match = bool(expected) and bool(matched) and str(expected) in str(matched)
        if label == 1:
            if positive and correct_match:
                true_positive += 1
            else:
                false_negative += 1
        elif positive:
            false_positive += 1
        else:
            true_negative += 1
    return {
        "tp": true_positive,
        "fp": false_positive,
        "fn": false_negative,
        "tn": true_negative,
    }


def metrics_from_counts(counts: Dict[str, int]) -> Dict[str, Any]:
    true_positive = counts["tp"]
    false_positive = counts["fp"]
    false_negative = counts["fn"]
    precision = true_positive / (true_positive + false_positive) if (true_positive + false_positive) else 0.0
    recall = true_positive / (true_positive + false_negative) if (true_positive + false_negative) else 0.0
    f1 = (2.0 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
    return {
        "precision": round(float(precision), 4),
        "recall": round(float(recall), 4),
        "f1": round(float(f1), 4),
        "tp": true_positive,
        "fp": false_positive,
        "fn": false_negative,
        "tn": counts["tn"],
        "support": int(true_positive + false_negative),
    }


def evaluate_duplicates(
    client: ServiceClient,
    corpus: Sequence[Dict[str, Any]],
    queries: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    seller_of: Dict[str, str] = {}
    index_errors: List[str] = []
    for entry in corpus:
        listing_id = str(entry.get("listingId") or "")
        seller_id = str(entry.get("sellerId") or "")
        if not listing_id:
            continue
        seller_of[listing_id] = seller_id
        payload = {
            "listing_id": listing_id,
            "seller_id": seller_id,
            "image_b64": encode_image_b64(entry.get("imagePath")),
            "title": entry.get("title") or "",
            "description": entry.get("description") or "",
        }
        body, _, error = client.post_json("/dup/add", payload)
        if body is None:
            index_errors.append(f"{listing_id}: {error or 'no response'}")

    outcomes: List[Dict[str, Any]] = []
    latencies: List[float] = []
    query_errors: List[str] = []
    cross_seller_blocks = 0
    single_signal_blocks = 0
    violations: List[Dict[str, Any]] = []

    for query in queries:
        payload = {
            "listing_id": str(query.get("id") or query.get("listingId") or ""),
            "seller_id": str(query.get("sellerId") or ""),
            "image_b64": encode_image_b64(query.get("imagePath")),
            "title": query.get("title") or "",
            "description": query.get("description") or "",
        }
        body, elapsed_ms, error = client.post_json("/dup/query", payload)
        if body is None:
            query_errors.append(f"{payload['listing_id']}: {error or 'no response'}")
            continue
        latencies.append(elapsed_ms)
        result = body.get("result") or {}
        decision = str(result.get("decision") or "allow")
        reasons = [str(reason) for reason in (result.get("reasons") or [])]
        matched = result.get("match")
        probe_seller = str(query.get("sellerId") or "")
        matched_seller = seller_of.get(str(matched)) if matched else None
        cross_seller = bool(matched_seller) and matched_seller != probe_seller
        outcome = {
            "label": int(query.get("label", 0)),
            "decision": decision,
            "match": matched,
            "expectedMatch": query.get("expectedMatch"),
            "reasons": reasons,
            "crossSeller": cross_seller,
        }
        outcomes.append(outcome)
        if decision == "block" and cross_seller:
            cross_seller_blocks += 1
            signals = classify_block_signals(reasons)
            if corroborating_signal_count(signals) < 2:
                single_signal_blocks += 1
            if violates_single_signal_invariant(reasons, cross_seller):
                violations.append(
                    {
                        "id": payload["listing_id"],
                        "match": matched,
                        "reasons": reasons,
                        "signals": signals,
                        "corroboratingSignals": corroborating_signal_count(signals),
                    }
                )

    return {
        "count": len(outcomes),
        "corpusSize": len(seller_of),
        "blockOnly": metrics_from_counts(duplicate_confusion(outcomes, "block")),
        "reviewOrBlock": metrics_from_counts(duplicate_confusion(outcomes, "review")),
        "latency": latency_percentiles(latencies),
        "invariant": {
            "rule": "a cross-seller BLOCK needs two corroborating signals, a tombstone match, or an identifier plus visual match",
            "crossSellerBlocks": cross_seller_blocks,
            "singleSignalBlocks": single_signal_blocks,
            "violationCount": len(violations),
            "violations": violations[:20],
        },
        "indexErrors": index_errors[:10],
        "errors": query_errors[:10],
    }


def load_suite(path: str) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as handle:
        suite = json.load(handle)
    if not isinstance(suite, dict):
        raise ValueError("suite must be a JSON object")
    return suite


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Benchmark the ReSell ML pipelines and verify threshold calibration."
    )
    parser.add_argument("--ml-url", default=DEFAULT_ML_URL, help="ML service base URL")
    parser.add_argument(
        "--dup-url",
        default=DEFAULT_DUP_URL,
        help="DupDetect service base URL; falls back to --ml-url when mounted there",
    )
    parser.add_argument("--suite", required=True, help="path to the validation suite JSON")
    parser.add_argument("--out", default=None, help="optional path for the JSON report")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S)
    parser.add_argument("--model-dir", default=DEFAULT_MODEL_DIR)
    return parser


def render_summary(report: Dict[str, Any]) -> str:
    lines: List[str] = []
    price = report.get("price") or {}
    lines.append(
        "price v2: family={family} quantiles={quantiles} nominal={nominal} "
        "coverage={coverage} mdapePct={mdape} p50={p50} p95={p95}".format(
            family=price.get("artifactFamily"),
            quantiles=price.get("quantileTarget"),
            nominal=price.get("nominalCoverage"),
            coverage=price.get("intervalCoverage"),
            mdape=price.get("mdapePct"),
            p50=(price.get("latency") or {}).get("p50_ms"),
            p95=(price.get("latency") or {}).get("p95_ms"),
        )
    )
    fraud = report.get("fraud") or {}
    lines.append(
        "fraud v2: n={count} thr={threshold} v2(p/r/f1)={v2p}/{v2r}/{v2f1} "
        "prAuc={v2ap} brier={v2b} heuristic(p/r/f1)={hgp}/{hgr}/{hgf1}".format(
            count=fraud.get("count"),
            threshold=fraud.get("threshold"),
            v2p=(fraud.get("v2") or {}).get("precision"),
            v2r=(fraud.get("v2") or {}).get("recall"),
            v2f1=(fraud.get("v2") or {}).get("f1"),
            v2ap=(fraud.get("v2") or {}).get("prAuc"),
            v2b=(fraud.get("v2") or {}).get("brier"),
            hgp=(fraud.get("heuristic") or {}).get("precision"),
            hgr=(fraud.get("heuristic") or {}).get("recall"),
            hgf1=(fraud.get("heuristic") or {}).get("f1"),
        )
    )
    duplicates = report.get("duplicates") or {}
    invariant = duplicates.get("invariant") or {}
    lines.append(
        "dupdetect v2: n={count} block(p/r/f1)={bp}/{br}/{bf1} "
        "review+block(p/r/f1)={rp}/{rr}/{rf1} p95={p95} "
        "crossSellerBlocks={csb} violations={violations}".format(
            count=duplicates.get("count"),
            bp=(duplicates.get("blockOnly") or {}).get("precision"),
            br=(duplicates.get("blockOnly") or {}).get("recall"),
            bf1=(duplicates.get("blockOnly") or {}).get("f1"),
            rp=(duplicates.get("reviewOrBlock") or {}).get("precision"),
            rr=(duplicates.get("reviewOrBlock") or {}).get("recall"),
            rf1=(duplicates.get("reviewOrBlock") or {}).get("f1"),
            p95=(duplicates.get("latency") or {}).get("p95_ms"),
            csb=invariant.get("crossSellerBlocks"),
            violations=invariant.get("violationCount"),
        )
    )
    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    suite = load_suite(args.suite)

    ml_client = ServiceClient(args.ml_url, args.timeout)
    health = ml_client.get_json("/health") or {}

    def fetch_health(base_url: str, path: str) -> Optional[Dict[str, Any]]:
        return ServiceClient(base_url, args.timeout).get_json(path)

    dup_base_url = resolve_dupdetect_base_url(args.ml_url, args.dup_url, fetch_health)
    dup_client = ServiceClient(dup_base_url, args.timeout) if dup_base_url else None

    price_records = suite.get("price") or []
    fraud_records = suite.get("fraud") or []
    duplicate_section = suite.get("duplicates") or {}
    corpus = duplicate_section.get("corpus") or []
    queries = duplicate_section.get("queries") or []

    artifact_family = detect_price_artifact_family(args.model_dir)

    report: Dict[str, Any] = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "mlUrl": args.ml_url,
        "dupUrl": args.dup_url,
        "dupBaseUrl": dup_base_url,
        "serviceHealth": health,
        "suite": os.path.abspath(args.suite),
        "price": evaluate_price(ml_client, price_records, artifact_family),
        "fraud": evaluate_fraud(ml_client, fraud_records),
        "duplicates": (
            evaluate_duplicates(dup_client, corpus, queries)
            if dup_client is not None
            else {
                "count": 0,
                "available": False,
                "reason": "dupdetect service unavailable",
                "blockOnly": metrics_from_counts({"tp": 0, "fp": 0, "fn": 0, "tn": 0}),
                "reviewOrBlock": metrics_from_counts({"tp": 0, "fp": 0, "fn": 0, "tn": 0}),
                "latency": latency_percentiles([]),
                "invariant": {
                    "rule": "a cross-seller BLOCK needs two corroborating signals, a tombstone match, or an identifier plus visual match",
                    "crossSellerBlocks": 0,
                    "singleSignalBlocks": 0,
                    "violationCount": 0,
                    "violations": [],
                },
            }
        ),
    }

    report["summary"] = render_summary(report)
    print(report["summary"])

    if args.out:
        output_path = os.path.abspath(args.out)
        os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
        with open(output_path, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2, sort_keys=True)
        print(f"report written to {output_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
