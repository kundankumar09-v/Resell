"""
Extract query-time variants for Strategies (b) and (c) using Meta SSCD ResNet-50.
For each query, computes:
  - 5 geometric variants: h-flip (mirror), v-flip, r90, r180, r270
  - 4 overlapping 2x2 quadrant tiles (65% width/height bounding boxes)
Saves to eval/results/embeddings/sscd_query_variants.npz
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
RESULTS_DIR = os.path.join(EVAL_DIR, "results")
EMB_DIR = os.path.join(RESULTS_DIR, "embeddings")
MODELS_DIR = os.path.join(EVAL_DIR, "models")
MODEL_PATH = os.path.join(MODELS_DIR, "sscd_disc_mixup.torchscript.pt")
OUT_PATH = os.path.join(EMB_DIR, "sscd_query_variants.npz")

os.makedirs(EMB_DIR, exist_ok=True)
torch.set_num_threads(4)

sscd_transform = transforms.Compose([
    transforms.Resize((320, 320)),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
])


def normalize_l2(arr):
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return (arr / norms).astype(np.float32)


def generate_variants_for_image(pil_img):
    """
    Returns 5 geometric variants and 4 overlapping 2x2 tile crops for a PIL image.
    """
    w, h = pil_img.size

    # 5 Geometric variants
    v_hflip = pil_img.transpose(Image.FLIP_LEFT_RIGHT)
    v_vflip = pil_img.transpose(Image.FLIP_TOP_BOTTOM)
    v_r90 = pil_img.transpose(Image.ROTATE_270)  # Clockwise 90
    v_r180 = pil_img.transpose(Image.ROTATE_180)
    v_r270 = pil_img.transpose(Image.ROTATE_90)  # Clockwise 270

    geo_list = [v_hflip, v_vflip, v_r90, v_r180, v_r270]

    # 4 Overlapping 2x2 quadrant tiles (65% box for 30% center overlap)
    box_tl = (0, 0, int(w * 0.65), int(h * 0.65))
    box_tr = (int(w * 0.35), 0, w, int(h * 0.65))
    box_bl = (0, int(h * 0.35), int(w * 0.65), h)
    box_br = (int(w * 0.35), int(h * 0.35), w, h)

    tile_list = [
        pil_img.crop(box_tl),
        pil_img.crop(box_tr),
        pil_img.crop(box_bl),
        pil_img.crop(box_br),
    ]

    return geo_list, tile_list


def extract_query_variants_for_split(items, model, name="", batch_size=16):
    """
    Extracts geometric (N, 5, 512) and tile (N, 4, 512) descriptors for a list of items.
    """
    cache_geo = os.path.join(EMB_DIR, f"temp_var_geo_{name.lower()}.npy")
    cache_tiles = os.path.join(EMB_DIR, f"temp_var_tiles_{name.lower()}.npy")

    if os.path.exists(cache_geo) and os.path.exists(cache_tiles):
        print(f"Loading cached {name} query variants...", flush=True)
        return np.load(cache_geo), np.load(cache_tiles)

    print(f"Extracting query variants for {name} ({len(items)} queries)...", flush=True)
    all_geo_tensors = []
    all_tile_tensors = []

    for it in items:
        full_path = os.path.join(BASE_DIR, it["file_path"])
        pil_img = Image.open(full_path).convert("RGB")
        geo_imgs, tile_imgs = generate_variants_for_image(pil_img)

        geo_t = torch.stack([sscd_transform(img) for img in geo_imgs], dim=0) # (5, 3, 320, 320)
        tile_t = torch.stack([sscd_transform(img) for img in tile_imgs], dim=0) # (4, 3, 320, 320)

        all_geo_tensors.append(geo_t)
        all_tile_tensors.append(tile_t)

    # Inference in batches for geo (len(items)*5)
    flattened_geo = torch.cat(all_geo_tensors, dim=0) # (N*5, 3, 320, 320)
    flattened_tiles = torch.cat(all_tile_tensors, dim=0) # (N*4, 3, 320, 320)

    print(f"  Inference for {len(flattened_geo)} geometric views...", flush=True)
    geo_embs = []
    for i in range(0, len(flattened_geo), batch_size):
        batch = flattened_geo[i : i + batch_size]
        with torch.no_grad():
            geo_embs.append(normalize_l2(model(batch).numpy()))
    geo_arr = np.vstack(geo_embs).reshape(len(items), 5, 512)

    print(f"  Inference for {len(flattened_tiles)} tile views...", flush=True)
    tile_embs = []
    for i in range(0, len(flattened_tiles), batch_size):
        batch = flattened_tiles[i : i + batch_size]
        with torch.no_grad():
            tile_embs.append(normalize_l2(model(batch).numpy()))
    tile_arr = np.vstack(tile_embs).reshape(len(items), 4, 512)

    np.save(cache_geo, geo_arr)
    np.save(cache_tiles, tile_arr)
    return geo_arr, tile_arr


def main():
    if os.path.exists(OUT_PATH):
        print(f"Query variants already exist at {OUT_PATH}.")
        return

    print("Loading SSCD ResNet-50 TorchScript model for query variant extraction...", flush=True)
    model = torch.jit.load(MODEL_PATH, map_location="cpu")
    model.eval()

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    tune_items = [v for v in manifest["variants"] if v["split"] == "tuning"]
    test_items = [v for v in manifest["variants"] if v["split"] == "test"]
    neg_items = manifest["negatives"]

    t0 = time.time()
    tune_geo, tune_tiles = extract_query_variants_for_split(tune_items, model, "Tuning", batch_size=32)
    test_geo, test_tiles = extract_query_variants_for_split(test_items, model, "Test", batch_size=32)
    neg_geo, neg_tiles = extract_query_variants_for_split(neg_items, model, "Negatives", batch_size=32)

    np.savez_compressed(
        OUT_PATH,
        tune_geo=tune_geo,
        tune_tiles=tune_tiles,
        test_geo=test_geo,
        test_tiles=test_tiles,
        neg_geo=neg_geo,
        neg_tiles=neg_tiles,
    )
    print(f"\nSaved all query variants to {OUT_PATH} in {time.time()-t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
