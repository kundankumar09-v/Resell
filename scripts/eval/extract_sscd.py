"""
Extract 512-dim Meta SSCD (ResNet-50) descriptors for all benchmark images.
Uses batch_size=16 and torch.set_num_threads(4).
Caches per split so progress is preserved across runs.
Saves final merged array to eval/results/embeddings/sscd_features.npz.
"""

import os
import json
import time
import numpy as np
from PIL import Image
import torch
from torchvision import transforms

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
MANIFEST_PATH = os.path.join(EVAL_DIR, "manifest.json")
EMB_DIR = os.path.join(EVAL_DIR, "results", "embeddings")
OUT_PATH = os.path.join(EMB_DIR, "sscd_features.npz")
MODEL_PATH = os.path.join(EVAL_DIR, "models", "sscd_disc_mixup.torchscript.pt")

os.makedirs(EMB_DIR, exist_ok=True)
torch.set_num_threads(4)

sscd_transform = transforms.Compose([
    transforms.Resize((320, 320)),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
])


def extract_sscd_batches(items, model, name="", batch_size=16):
    cache_file = os.path.join(EMB_DIR, f"temp_sscd_{name.lower().replace(' ', '_')}.npy")
    if os.path.exists(cache_file):
        print(f"Loading cached {name} SSCD descriptors from {cache_file}...", flush=True)
        return np.load(cache_file)

    print(f"Extracting SSCD descriptors for {name} ({len(items)} images, batch_size={batch_size})...", flush=True)
    embeddings = []
    t0 = time.time()

    for i in range(0, len(items), batch_size):
        batch_items = items[i : i + batch_size]
        batch_tensors = []
        for it in batch_items:
            full_path = os.path.join(BASE_DIR, it["file_path"])
            pil_img = Image.open(full_path).convert("RGB")
            batch_tensors.append(sscd_transform(pil_img))

        batch_tensor = torch.stack(batch_tensors, dim=0)
        with torch.no_grad():
            batch_out = model(batch_tensor).numpy()

        # L2 Normalize
        norms = np.linalg.norm(batch_out, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        batch_normed = (batch_out / norms).astype(np.float32)
        embeddings.append(batch_normed)

        processed = min(i + batch_size, len(items))
        if processed % 48 == 0 or processed == len(items):
            rate = processed / max(0.1, time.time() - t0)
            print(f"  {name}: {processed}/{len(items)} processed ({time.time()-t0:.1f}s, {rate:.1f} img/s)", flush=True)

    arr = np.vstack(embeddings)
    np.save(cache_file, arr)
    return arr


def main():
    if os.path.exists(OUT_PATH):
        print(f"SSCD descriptors already exist at {OUT_PATH}.")
        return

    print("Loading SSCD ResNet-50 TorchScript model...", flush=True)
    model = torch.jit.load(MODEL_PATH, map_location="cpu")
    model.eval()

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    db_items = manifest["database_index"]
    tune_items = [v for v in manifest["variants"] if v["split"] == "tuning"]
    test_items = [v for v in manifest["variants"] if v["split"] == "test"]
    neg_items = manifest["negatives"]

    t0 = time.time()
    db_sscd = extract_sscd_batches(db_items, model, "Database", batch_size=16)
    tune_sscd = extract_sscd_batches(tune_items, model, "Tuning", batch_size=16)
    test_sscd = extract_sscd_batches(test_items, model, "Test", batch_size=16)
    neg_sscd = extract_sscd_batches(neg_items, model, "Negatives", batch_size=16)

    np.savez_compressed(
        OUT_PATH,
        db=db_sscd,
        tune=tune_sscd,
        test=test_sscd,
        neg=neg_sscd,
    )
    print(f"\nSaved all SSCD descriptors to {OUT_PATH} in {time.time()-t0:.2f}s total.", flush=True)


if __name__ == "__main__":
    main()
