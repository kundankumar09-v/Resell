"""SCRUM-39 regression coverage for the pipeline benchmark harness."""
import os
import sys
from typing import Any, Dict, List, Optional, Tuple

import pytest

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
_ML_SERVICE_DIR = os.path.dirname(_TESTS_DIR)
_SCRIPTS_DIR = os.path.join(_ML_SERVICE_DIR, "scripts")
for _candidate_path in (_SCRIPTS_DIR, _ML_SERVICE_DIR):
    if _candidate_path not in sys.path:
        sys.path.insert(0, _candidate_path)

from benchmark_pipeline import (
    average_precision,
    brier_score,
    classify_block_signals,
    corroborating_signal_count,
    evaluate_duplicates,
    interval_coverage,
    latency_percentiles,
    median_absolute_percentage_error,
    precision_recall_f1,
    resolve_dupdetect_base_url,
    violates_single_signal_invariant,
)


class _FakeDupClient:
    def __init__(self, results: Dict[str, Dict[str, Any]]) -> None:
        self.results = results
        self.calls: List[Tuple[str, Dict[str, Any]]] = []

    def post_json(
        self,
        path: str,
        payload: Dict[str, Any],
    ) -> Tuple[Optional[Dict[str, Any]], float, Optional[str]]:
        self.calls.append((path, payload))
        if path == "/dup/add":
            return {"listing_id": payload.get("listing_id")}, 1.0, None
        listing_id = str(payload.get("listing_id") or "")
        result = self.results.get(
            listing_id,
            {"decision": "allow", "score": 0.0, "match": None, "reasons": []},
        )
        return {"listing_id": listing_id, "result": result}, 2.0, None


def test_precision_recall_f1_counts_the_confusion_matrix() -> None:
    metrics = precision_recall_f1([1, 1, 0, 0, 1], [1, 0, 1, 0, 1])
    assert metrics["tp"] == 2
    assert metrics["fp"] == 1
    assert metrics["fn"] == 1
    assert metrics["tn"] == 1
    assert metrics["precision"] == pytest.approx(0.6667, abs=1e-4)
    assert metrics["recall"] == pytest.approx(0.6667, abs=1e-4)
    assert metrics["f1"] == pytest.approx(0.6667, abs=1e-4)


def test_precision_recall_f1_handles_an_empty_prediction_set() -> None:
    metrics = precision_recall_f1([1, 0], [0, 0])
    assert metrics["precision"] == 0.0
    assert metrics["recall"] == 0.0
    assert metrics["f1"] == 0.0
    assert metrics["support"] == 1


def test_average_precision_rewards_correct_ranking() -> None:
    good = average_precision([1, 1, 0, 0], [0.9, 0.8, 0.2, 0.1])
    bad = average_precision([1, 1, 0, 0], [0.1, 0.2, 0.8, 0.9])
    assert good == pytest.approx(1.0)
    assert bad < good
    assert average_precision([0, 0], [0.5, 0.4]) == 0.0


def test_brier_score_is_zero_for_a_perfect_calibration() -> None:
    assert brier_score([1, 0], [1.0, 0.0]) == 0.0
    assert brier_score([1, 0], [0.5, 0.5]) == pytest.approx(0.25)
    assert brier_score([1, 0], [0.9, 0.1]) == pytest.approx(0.01)


def test_interval_coverage_counts_values_inside_the_band() -> None:
    coverage = interval_coverage([10.0, 20.0, 30.0], [5.0, 15.0, 0.0], [15.0, 25.0, 5.0])
    assert coverage == pytest.approx(0.6667, abs=1e-4)
    assert interval_coverage([], [], []) == 0.0


def test_median_absolute_percentage_error_uses_the_median() -> None:
    error = median_absolute_percentage_error([100.0, 200.0, 400.0], [110.0, 180.0, 480.0])
    assert error == pytest.approx(10.0)
    assert median_absolute_percentage_error([0.0], [10.0]) == 0.0


def test_latency_percentiles_report_p50_and_p95() -> None:
    latency = latency_percentiles([10.0, 20.0, 30.0, 40.0, 100.0])
    assert latency["count"] == 5
    assert latency["p50_ms"] == pytest.approx(30.0)
    assert latency["p95_ms"] == pytest.approx(88.0)
    empty = latency_percentiles([])
    assert empty["p50_ms"] is None
    assert empty["p95_ms"] is None


def test_classify_block_signals_maps_every_reason() -> None:
    signals = classify_block_signals(
        ["hash_hit", "embedding_above_block", "text=0.9312", "identifier_match"]
    )
    assert signals["hash"] is True
    assert signals["embedding"] is True
    assert signals["text"] is True
    assert signals["identifier"] is True
    assert signals["tombstone"] is False
    assert corroborating_signal_count(signals) == 3


def test_single_signal_cross_seller_block_is_flagged() -> None:
    assert violates_single_signal_invariant(["embedding_solo_ultra"], True) is True
    assert violates_single_signal_invariant(["hash_hit"], True) is True
    assert violates_single_signal_invariant(["embedding_above_block"], True) is True


def test_two_signal_cross_seller_block_is_not_flagged() -> None:
    assert violates_single_signal_invariant(["hash_hit", "embedding_above_block"], True) is False
    assert violates_single_signal_invariant(["hash_hit", "text=0.9500"], True) is False
    assert violates_single_signal_invariant(["embedding_above_block", "text=0.9500"], True) is False


def test_tombstone_and_identifier_blocks_are_not_flagged() -> None:
    assert violates_single_signal_invariant(["repost_after_delete"], True) is False
    assert violates_single_signal_invariant(["identifier_match", "embedding_above_block"], True) is False


def test_same_seller_block_is_not_flagged() -> None:
    assert violates_single_signal_invariant(["embedding_solo_ultra"], False) is False


def test_evaluate_duplicates_flags_a_single_signal_cross_seller_block() -> None:
    corpus = [{"listingId": "anchor-1", "sellerId": "seller-a"}]
    queries = [
        {
            "id": "query-1",
            "sellerId": "seller-b",
            "label": 1,
            "expectedMatch": "anchor-1",
        }
    ]
    client = _FakeDupClient(
        {
            "query-1": {
                "decision": "block",
                "score": 0.95,
                "match": "anchor-1",
                "reasons": ["embedding_solo_ultra"],
            }
        }
    )

    result = evaluate_duplicates(client, corpus, queries)

    assert result["count"] == 1
    assert result["invariant"]["crossSellerBlocks"] == 1
    assert result["invariant"]["singleSignalBlocks"] == 1
    assert result["invariant"]["violationCount"] == 1
    assert result["invariant"]["violations"][0]["id"] == "query-1"
    assert result["blockOnly"]["tp"] == 1
    assert result["reviewOrBlock"]["tp"] == 1
    assert result["latency"]["p95_ms"] == pytest.approx(2.0)


def test_evaluate_duplicates_accepts_a_corroborated_cross_seller_block() -> None:
    corpus = [{"listingId": "anchor-1", "sellerId": "seller-a"}]
    queries = [
        {
            "id": "query-1",
            "sellerId": "seller-b",
            "label": 1,
            "expectedMatch": "anchor-1",
        }
    ]
    client = _FakeDupClient(
        {
            "query-1": {
                "decision": "block",
                "score": 0.97,
                "match": "anchor-1",
                "reasons": ["hash_hit", "embedding_above_block"],
            }
        }
    )

    result = evaluate_duplicates(client, corpus, queries)

    assert result["invariant"]["crossSellerBlocks"] == 1
    assert result["invariant"]["singleSignalBlocks"] == 0
    assert result["invariant"]["violationCount"] == 0


def test_evaluate_duplicates_keeps_same_seller_blocks_out_of_the_audit() -> None:
    corpus = [{"listingId": "anchor-1", "sellerId": "seller-a"}]
    queries = [
        {
            "id": "query-1",
            "sellerId": "seller-a",
            "label": 1,
            "expectedMatch": "anchor-1",
        }
    ]
    client = _FakeDupClient(
        {
            "query-1": {
                "decision": "block",
                "score": 0.99,
                "match": "anchor-1",
                "reasons": ["embedding_solo_ultra"],
            }
        }
    )

    result = evaluate_duplicates(client, corpus, queries)

    assert result["invariant"]["crossSellerBlocks"] == 0
    assert result["invariant"]["violationCount"] == 0


def test_resolve_dupdetect_base_url_prefers_the_dedicated_service() -> None:
    def fetch_health(base_url: str, path: str) -> Optional[Dict[str, Any]]:
        if base_url == "http://127.0.0.1:8100":
            return {"ok": True, "model": "sscd", "signals": ["hash"]}
        return {"status": "healthy", "service": "resell-ml-service"}

    resolved = resolve_dupdetect_base_url(
        "http://127.0.0.1:8000", "http://127.0.0.1:8100", fetch_health
    )
    assert resolved == "http://127.0.0.1:8100"


def test_resolve_dupdetect_base_url_falls_back_to_the_ml_service() -> None:
    def fetch_health(base_url: str, path: str) -> Optional[Dict[str, Any]]:
        if base_url == "http://127.0.0.1:8100":
            return None
        if path == "/health":
            return {"ok": True, "model": "sscd", "signals": ["hash"]}
        return None

    resolved = resolve_dupdetect_base_url(
        "http://127.0.0.1:8000", "http://127.0.0.1:8100", fetch_health
    )
    assert resolved == "http://127.0.0.1:8000"


def test_resolve_dupdetect_base_url_returns_none_when_absent() -> None:
    def fetch_health(base_url: str, path: str) -> Optional[Dict[str, Any]]:
        return None

    resolved = resolve_dupdetect_base_url(
        "http://127.0.0.1:8000", "http://127.0.0.1:8100", fetch_health
    )
    assert resolved is None
