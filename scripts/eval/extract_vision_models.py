"""
Batch extract features for DINOv2, CLIP, and SSCD Large across all benchmark splits.
Uses batch_size=16 and torch.set_num_threads(4) for fast CPU inference.
Caches per split so progress is preserved.
"""

import os
import json
import time
import numpy as np
from PIL import Image
import torch
from torchvision import transforms
from transformers import AutoImageProcessor, AutoModel, CLIPProcessor, CLIPModel

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
MANIFEST_PATH = os.path.join(EVAL_DIR, "manifest.json")
RESULTS_DIR = os.path.join(EVAL_DIR, "results")
EMB_DIR = os.path.join(RESULTS_DIR, "embeddings")
MODELS_DIR = os.path.join(EVAL_DIR, "models")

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


def extract_sscd_large_batches(items, model, name="", batch_size=16):
    cache_file = os.path.join(EMB_DIR, f"temp_sscd_large_{name.lower().replace(' ', '_')}.npy")
    if os.path.exists(cache_file):
        print(f"Loading cached {name} SSCD Large from {cache_file}...", flush=True)
        return np.load(cache_file)

    print(f"Extracting SSCD Large descriptors for {name} ({len(items)} images)...", flush=True)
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
        embeddings.append(normalize_l2(batch_out))
        processed = min(i + batch_size, len(items))
        if processed % 48 == 0 or processed == len(items):
            rate = processed / max(0.1, time.time() - t0)
            print(f"  {name}: {processed}/{len(items)} ({time.time()-t0:.1f}s, {rate:.1f} img/s)", flush=True)

    arr = np.vstack(embeddings)
    np.save(cache_file, arr)
    return arr


def extract_dinov2_batches(items, model, processor, name="", batch_size=16):
    cache_file = os.path.join(EMB_DIR, f"temp_dinov2_{name.lower().replace(' ', '_')}.npy")
    if os.path.exists(cache_file):
        print(f"Loading cached {name} DINOv2 from {cache_file}...", flush=True)
        return np.load(cache_file)

    print(f"Extracting DINOv2 descriptors for {name} ({len(items)} images)...", flush=True)
    embeddings = []
    t0 = time.time()
    for i in range(0, len(items), batch_size):
        batch_items = items[i : i + batch_size]
        pil_images = [Image.open(os.path.join(BASE_DIR, it["file_path"])).convert("RGB") for it in batch_items]
        inputs = processor(images=pil_images, return_tensors="pt")
        with torch.no_grad():
            outputs = model(**inputs)
            batch_out = outputs.last_hidden_state[:, 0, :].numpy()
        embeddings.append(normalize_l2(batch_out))
        processed = min(i + batch_size, len(items))
        if processed % 48 == 0 or processed == len(items):
            rate = processed / max(0.1, time.time() - t0)
            print(f"  {name}: {processed}/{len(items)} ({time.time()-t0:.1f}s, {rate:.1f} img/s)", flush=True)

    arr = np.vstack(embeddings)
    np.save(cache_file, arr)
    return arr


def extract_clip_batches(items, model, processor, name="", batch_size=16):
    cache_file = os.path.join(EMB_DIR, f"temp_clip_{name.lower().replace(' ', '_')}.npy")
    if os.path.exists(cache_file):
        print(f"Loading cached {name} CLIP from {cache_file}...", flush=True)
        return np.load(cache_file)

    print(f"Extracting CLIP descriptors for {name} ({len(items)} images)...", flush=True)
    embeddings = []
    t0 = time.time()
    for i in range(0, len(items), batch_size):
        batch_items = items[i : i + batch_size]
        pil_images = [Image.open(os.path.join(BASE_DIR, it["file_path"])).convert("RGB") for it in batch_items]
        inputs = processor(images=pil_images, return_tensors="pt")
        with torch.no_grad():
            clip_res = model.get_image_features(**inputs)
            clip_tensor = clip_res.pooler_output if hasattr(clip_res, "pooler_output") else (clip_res.image_embeds if hasattr(clip_res, "image_embeds") else clip_res)
            batch_out = clip_tensor.numpy()
        embeddings.append(normalize_l2(batch_out))
        processed = min(i + batch_size, len(items))
        if processed % 48 == 0 or processed == len(items):
            rate = processed / max(0.1, time.time() - t0)
            print(f"  {name}: {processed}/{len(items)} ({time.time()-t0:.1f}s, {rate:.1f} img/s)", flush=True)

    arr = np.vstack(embeddings)
    np.save(cache_file, arr)
    return arr


def main():
    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    db_items = manifest["database_index"]
    tune_items = [v for v in manifest["variants"] if v["split"] == "tuning"]
    test_items = [v for v in manifest["variants"] if v["split"] == "test"]
    neg_items = manifest["negatives"]

    # 1. DINOv2
    dino_path = os.path.join(EMB_DIR, "dinov2_features.npz")
    if not os.path.exists(dino_path):
        print("\nLoading Meta DINOv2 (facebook/dinov2-small)...", flush=True)
        dino_model = AutoModel.from_pretrained("facebook/dinov2-small")
        dino_proc = AutoImageProcessor.from_pretrained("facebook/dinov2-small")
        dino_model.eval()

        t0 = time.time()
        db_d = extract_dinov2_batches(db_items, dino_model, dino_proc, "Database")
        tune_d = extract_dinov2_batches(tune_items, dino_model, dino_proc, "Tuning")
        test_d = extract_dinov2_batches(test_items, dino_model, dino_proc, "Test")
        neg_d = extract_dinov2_batches(neg_items, dino_model, dino_proc, "Negatives")
        np.savez_compressed(dino_path, db=db_d, tune=tune_d, test=test_d, neg=neg_d)
        print(f"Saved DINOv2 features to {dino_path} in {time.time()-t0:.1f}s.", flush=True)
        del dino_model, dino_proc
    else:
        print(f"DINOv2 features already exist at {dino_path}.")

    # 2. CLIP
    clip_path = os.path.join(EMB_DIR, "clip_features.npz")
    if not os.path.exists(clip_path):
        print("\nLoading OpenAI CLIP (openai/clip-vit-base-patch32)...", flush=True)
        clip_model = CLIPModel.from_pretrained("openai/clip-vit-base-patch32")
        clip_proc = CLIPProcessor.from_pretrained("openai/clip-vit-base-patch32")
        clip_model.eval()

        t0 = time.time()
        db_c = extract_clip_batches(db_items, clip_model, clip_proc, "Database")
        tune_c = extract_clip_batches(tune_items, clip_model, clip_proc, "Tuning")
        test_c = extract_clip_batches(test_items, clip_model, clip_proc, "Test")
        neg_c = extract_clip_batches(neg_items, clip_model, clip_proc, "Negatives")
        np.savez_compressed(clip_path, db=db_c, tune=tune_c, test=test_c, neg=neg_c)
        print(f"Saved CLIP features to {clip_path} in {time.time()-t0:.1f}s.", flush=True)
        del clip_model, clip_proc
    else:
        print(f"CLIP features already exist at {clip_path}.")

    # 3. SSCD Large
    sscd_lg_path = os.path.join(EMB_DIR, "sscd_large_features.npz")
    large_model_pt = os.path.join(MODELS_DIR, "sscd_disc_large.torchscript.pt")
    if not os.path.exists(sscd_lg_path) and os.path.exists(large_model_pt):
        print("\nLoading Meta SSCD Large TorchScript model...", flush=True)
        sscd_lg = torch.jit.load(large_model_pt, map_location="cpu")
        sscd_lg.eval()

        t0 = time.time()
        db_l = extract_sscd_large_batches(db_items, sscd_lg, "Database")
        tune_l = extract_sscd_large_batches(tune_items, sscd_lg, "Tuning")
        test_l = extract_sscd_large_batches(test_items, sscd_lg, "Test")
        neg_l = extract_sscd_large_batches(neg_items, sscd_lg, "Negatives")
        np.savez_compressed(sscd_lg_path, db=db_l, tune=tune_l, test=test_l, neg=neg_l)
        print(f"Saved SSCD Large features to {sscd_lg_path} in {time.time()-t0:.1f}s.", flush=True)
        del sscd_lg
    else:
        print(f"SSCD Large features already exist at {sscd_lg_path}.")


if __name__ == "__main__":
    main()
