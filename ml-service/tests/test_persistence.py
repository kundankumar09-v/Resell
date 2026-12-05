"""Regression coverage for durable duplicate and live-ANN mutations."""
import os
import sys

import numpy as np
import pytest
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
pytest.importorskip("imagehash", reason="ml-service runtime dependencies are required")

from pipeline.dupdetect.pipeline import DuplicatePipeline


def test_dupdetect_state_restores_tombstone(tmp_path):
    state = tmp_path / "dupdetect_state.pkl"
    image = Image.new("RGB", (64, 64), "navy")
    pipeline = DuplicatePipeline(model="sscd")
    pipeline._vec = lambda _image: np.ones(8, dtype=np.float32)
    pipeline.add_listing("listing-1", "seller-1", image, title="camera")
    pipeline.delete_listing("listing-1")
    pipeline.save_state(str(state))

    restored = DuplicatePipeline(model="sscd")
    assert restored.load_state(str(state)) is True
    assert restored.store.records["listing-1"].status == "tombstone"
    assert restored.ann is not None


def test_ann_add_endpoint_validates_dimension(monkeypatch):
    # Importing the module must not initialize CLIP; the endpoint is directly
    # callable and the singleton is mocked to keep this unit test deterministic.
    import main

    monkeypatch.setattr(main.ann_index, "add", lambda item: item["id"] == "p-1")
    monkeypatch.setattr(main.ann_index, "stats", lambda: {"global_items": 1})
    request = main.ANNAddRequest(id="p-1", embedding=[0.1] * 512)
    assert main.ann_add_endpoint(request)["success"] is True


def test_ann_index_live_add_survives_reload(tmp_path, monkeypatch):
    from pipeline.ann_index import CategoryANNIndex, _FAISS_AVAILABLE
    from pipeline import config

    if not _FAISS_AVAILABLE:
        pytest.skip("faiss-cpu is not installed")
    state = tmp_path / "ann_index.pkl"
    monkeypatch.setattr(config, "MODEL_DIR", str(tmp_path))
    vector = np.zeros(512, dtype=np.float32)
    vector[0] = 1.0
    index = CategoryANNIndex()
    assert index.add({"id": "listing-1", "category": "phones", "sellerId": "seller-1", "embedding": vector.tolist()})
    assert state.exists()

    restored = CategoryANNIndex()
    assert restored.load(str(state))
    hits = restored.search(vector, category="phones")
    assert hits and hits[0][0]["id"] == "listing-1"
