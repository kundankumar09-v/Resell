import json
import os
import sys
import tempfile

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from pipeline.price_v2 import QuantilePriceModelV2


def _write_corrupted(path: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write("not a valid lightgbm model file\n")


def _write_valid_legacy(path: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write(
            "tree\nversion=v4\nnum_class=1\nnum_tree_per_iteration=1\n"
            "label_index=0\nmax_feature_idx=1\nobjective=quantile\n"
            "feature_names=Column_0 Column_1\n"
            "feature_infos=[0:1] [1:1]\n"
            "tree_sizes=10\n\nTree=0\nnum_leaves=2\nnum_cat=0\n"
            "split_feature=0\nsplit_gain=1.0\nthreshold=0.5\n"
            "decision_type=2\nleft_child=-1\nright_child=-2\n"
            "leaf_value=0.1 0.2\nleaf_weight=1 1\nleaf_count=10 10\n"
            "internal_value=0.15\ninternal_weight=20\ninternal_count=20\n"
            "is_linear=0\nshrinkage=1\n"
        )


def test_load_falls_back_to_legacy_when_new_artifacts_corrupted(tmp_path: str) -> None:
    new_dir = tmp_path / "new_corrupted"
    new_dir.mkdir()
    _write_corrupted(str(new_dir / "lightgbm_price_low.txt"))
    _write_corrupted(str(new_dir / "lightgbm_price_mid.txt"))
    _write_corrupted(str(new_dir / "lightgbm_price_high.txt"))
    _write_valid_legacy(str(new_dir / "price_v2_p10.txt"))
    _write_valid_legacy(str(new_dir / "price_v2_p50.txt"))
    _write_valid_legacy(str(new_dir / "price_v2_p90.txt"))
    with open(str(new_dir / "price_v2_conformal.json"), "w", encoding="utf-8") as f:
        json.dump({"width": 0.1}, f)

    model = QuantilePriceModelV2(model_dir=str(new_dir))
    assert model.source == "legacy-v2-p10p50p90"
    assert model.is_available() is True


def test_load_falls_back_to_heuristic_when_all_artifacts_corrupted(tmp_path: str) -> None:
    bad_dir = tmp_path / "all_corrupted"
    bad_dir.mkdir()
    _write_corrupted(str(bad_dir / "lightgbm_price_low.txt"))
    _write_corrupted(str(bad_dir / "lightgbm_price_mid.txt"))
    _write_corrupted(str(bad_dir / "lightgbm_price_high.txt"))
    _write_corrupted(str(bad_dir / "price_v2_p10.txt"))
    _write_corrupted(str(bad_dir / "price_v2_p50.txt"))
    _write_corrupted(str(bad_dir / "price_v2_p90.txt"))

    model = QuantilePriceModelV2(model_dir=str(bad_dir))
    assert model.source == "none"
    assert model.is_available() is False


def test_load_succeeds_with_valid_new_artifacts(tmp_path: str) -> None:
    good_dir = tmp_path / "all_valid"
    good_dir.mkdir()
    _write_valid_legacy(str(good_dir / "lightgbm_price_low.txt"))
    _write_valid_legacy(str(good_dir / "lightgbm_price_mid.txt"))
    _write_valid_legacy(str(good_dir / "lightgbm_price_high.txt"))

    model = QuantilePriceModelV2(model_dir=str(good_dir))
    assert model.source == "real-data-log1p"
    assert model.is_available() is True


def test_predict_returns_none_when_unavailable(tmp_path: str) -> None:
    bad_dir = tmp_path / "unavailable"
    bad_dir.mkdir()
    _write_corrupted(str(bad_dir / "lightgbm_price_low.txt"))
    _write_corrupted(str(bad_dir / "lightgbm_price_mid.txt"))
    _write_corrupted(str(bad_dir / "lightgbm_price_high.txt"))
    _write_corrupted(str(bad_dir / "price_v2_p10.txt"))
    _write_corrupted(str(bad_dir / "price_v2_p50.txt"))
    _write_corrupted(str(bad_dir / "price_v2_p90.txt"))

    model = QuantilePriceModelV2(model_dir=str(bad_dir))
    assert model.predict({}, []) is None
