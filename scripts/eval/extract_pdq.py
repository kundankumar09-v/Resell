"""
Extract 256-bit Meta PDQ hashes for all benchmark images.
Saves to eval/results/embeddings/pdq_features.npz.
"""

import os
import json
import time
import numpy as np
from PIL import Image
import pdqhash

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
MANIFEST_PATH = os.path.join(EVAL_DIR, "manifest.json")
EMB_DIR = os.path.join(EVAL_DIR, "results", "embeddings")
OUT_PATH = os.path.join(EMB_DIR, "pdq_features.npz")

os.makedirs(EMB_DIR, exist_ok=True)


def extract_pdq_batch(items, name=""):
    print(f"Extracting PDQ hashes for {name} ({len(items)} images)...", flush=True)
    hashes = []
    t0 = time.time()
    for idx, item in enumerate(items):
        full_path = os.path.join(BASE_DIR, item["file_path"])
        pil_img = Image.open(full_path).convert("RGB")
        np_img = np.array(pil_img)
        h, _ = pdqhash.compute(np_img)
        hashes.append(h.astype(np.uint8))
        if (idx + 1) % 50 == 0 or idx + 1 == len(items):
            print(f"  {name}: {idx + 1}/{len(items)} processed ({time.time()-t0:.1f}s)", flush=True)
    return np.array(hashes)


def main():
    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    db_items = manifest["database_index"]
    tune_items = [v for v in manifest["variants"] if v["split"] == "tuning"]
    test_items = [v for v in manifest["variants"] if v["split"] == "test"]
    neg_items = manifest["negatives"]

    t0 = time.time()
    db_pdq = extract_pdq_batch(db_items, "Database")
    tune_pdq = extract_pdq_batch(tune_items, "Tuning Queries")
    test_pdq = extract_pdq_batch(test_items, "Test Queries")
    neg_pdq = extract_pdq_batch(neg_items, "Negative Queries")

    np.savez_compressed(
        OUT_PATH,
        db=db_pdq,
        tune=tune_pdq,
        test=test_pdq,
        neg=neg_pdq,
    )
    print(f"Saved PDQ hashes to {OUT_PATH} in {time.time()-t0:.2f}s total.", flush=True)


if __name__ == "__main__":
    main()
