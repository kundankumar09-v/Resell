import itertools
import json
import math
import random
import time
from pathlib import Path

import imagehash
import numpy as np
import open_clip
import torch
from PIL import Image, ImageOps
from sklearn.metrics import average_precision_score, roc_auc_score
from torchvision import models

ROOT = Path(__file__).resolve().parents[2]
SEED = ROOT / "backend/public/seed-images"
REAL_DIRS = [ROOT / "real_eval/images", ROOT / "real_eval/v4", ROOT / "real_eval/v6_v7", SEED]

SPECS = [
    ("iphone13a", "iphone-13-midnight.jpg", "apple iphone 13 midnight 128gb smartphone", "phone", "iphone13"),
    ("iphone13b", "iphone-13-midnight-rephotograph.jpg", "apple iphone 13 midnight 128gb smartphone", "phone", "iphone13"),
    ("iphone13c", "iphone-13-midnight-mirror.jpg", "apple iphone 13 midnight black phone", "phone", "iphone13"),
    ("iphone12", "iphone-12-blue.jpg", "apple iphone 12 blue 128gb smartphone", "phone", "iphone12"),
    ("dumbbellsa", "dumbbells-pair.jpg", "pair of dumbbells fitness weights", "fitness", "dumbbells"),
    ("dumbbellsb", "dumbbells-pair-rephotograph.jpg", "pair of dumbbells fitness weights", "fitness", "dumbbells"),
    ("dumbbellsc", "dumbbells-alt.jpg", "dumbbells gym weights", "fitness", "dumbbells_alt"),
    ("sneakera", "sneakers-demo-case3a.jpg", "nike sneakers shoes pair", "shoes", "sneakers"),
    ("sneakerb", "sneakers-demo-case3b.jpg", "nike sneakers shoes pair", "shoes", "sneakers"),
    ("nike1", "nike-af1-white.jpg", "nike air force 1 white sneakers", "shoes", "nike_af1"),
    ("nike2", "nike-running-9.jpg", "nike running shoes size 9", "shoes", "nike_run"),
    ("bottle1", "milton-flask-teal.jpg", "milton teal stainless steel flask bottle", "kitchen", "milton"),
    ("bottle2", "bottle-teal-alt.jpg", "teal water bottle stainless steel", "kitchen", "bottle_alt"),
    ("macbook", "macbook-pro-14.jpg", "apple macbook pro 14 laptop", "laptop", "macbook"),
    ("hp", "hp-pavilion-gaming.jpg", "hp pavilion gaming laptop", "laptop", "hp"),
    ("sony", "sony-wh1000xm4.jpg", "sony wh1000xm4 wireless headphones", "audio", "sony"),
    ("boat", "boat-rockerz.jpg", "boat rockerz wireless headphones", "audio", "boat"),
    ("watch", "apple-watch-se.jpg", "apple watch se smartwatch", "wearable", "watch"),
    ("chair", "office-chair-mesh.jpg", "mesh office chair ergonomic", "furniture", "chair"),
    ("desk", "office-desk-oak.jpg", "oak office desk wooden table", "furniture", "desk"),
    ("books", "harry-potter-books.jpg", "harry potter book set", "books", "potter"),
    ("ncert", "ncert-physics-set.jpg", "ncert physics book set", "books", "ncert"),
    ("lamp", "desk-lamp-led.jpg", "led desk lamp", "home", "lamp"),
    ("yoga", "yoga-mat-6mm.jpg", "6mm yoga mat fitness", "fitness", "yoga"),
    ("bag", "leather-office-bag.jpg", "leather office laptop bag", "fashion", "bag"),
    ("jacket", "leather-jacket-camel.jpg", "camel leather jacket", "fashion", "jacket"),
    ("monitor", "samsung-monitor-32.jpg", "samsung 32 inch monitor", "electronics", "monitor"),
    ("bookshelf", "bookshelf-3tier.jpg", "3 tier bookshelf wooden", "furniture", "bookshelf"),
]


def load_items():
    for d in REAL_DIRS:
        print(f"{d.relative_to(ROOT)}: {'present' if d.exists() else 'missing'}")
    items = []
    for ident, filename, title, category, item in SPECS:
        path = SEED / filename
        if path.exists():
            items.append({"id": ident, "path": path, "title": title, "cat": category, "item": item})
    return items


def ngrams(text):
    text = " ".join(text.lower().split())
    return {text[i:i + 3] for i in range(max(1, len(text) - 2))}


def jaccard(a, b):
    a, b = ngrams(a), ngrams(b)
    return len(a & b) / len(a | b) if a | b else 1.0


def hash_variants(img):
    return [imagehash.phash(im.rotate(90 * k, expand=True)) for im in (img, ImageOps.mirror(img)) for k in range(4)]


def extract(items):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    mn = models.mobilenet_v2(weights=models.MobileNet_V2_Weights.DEFAULT).to(device).eval()
    mn.classifier = torch.nn.Identity()
    mn_pre = models.MobileNet_V2_Weights.DEFAULT.transforms()
    clip, _, clip_pre = open_clip.create_model_and_transforms("ViT-B-32", "laion2b_s34b_b79k", device=device)
    clip.eval()
    tokenizer = open_clip.get_tokenizer("ViT-B-32")
    with torch.no_grad():
        for item in items:
            img = Image.open(item["path"]).convert("RGB")
            item["ph"] = hash_variants(img)
            start = time.perf_counter()
            me = mn(mn_pre(img).unsqueeze(0).to(device)).squeeze().cpu().numpy()
            ce = clip.encode_image(clip_pre(img).unsqueeze(0).to(device)).squeeze().cpu().numpy()
            te = clip.encode_text(tokenizer([item["title"]]).to(device)).squeeze().cpu().numpy()
            item["ms"] = (time.perf_counter() - start) * 1000
            for key, vec in (("mn", me), ("clip", ce), ("text", te)):
                item[key] = vec / (np.linalg.norm(vec) + 1e-9)


def build_pairs(items):
    pairs = []
    for a, b in itertools.combinations(items, 2):
        same = a["item"] == b["item"]
        label = "positive" if same else ("hard" if a["cat"] == b["cat"] else "easy")
        dist = int(min(x - y for x in a["ph"] for y in b["ph"]))
        row = {"a": a["id"], "b": b["id"], "label": label, "y": int(same), "phash_dist": dist}
        row["phash"] = 1 - dist / 64
        row["mobilenet"] = float(np.dot(a["mn"], b["mn"]))
        row["clip_img"] = float(np.dot(a["clip"], b["clip"]))
        row["jaccard"] = jaccard(a["title"], b["title"])
        row["clip_text"] = float(np.dot(a["text"], b["text"]))
        row["fused"] = float(dist <= 8 or row["clip_img"] >= 0.93 or (row["mobilenet"] >= 0.92 and row["jaccard"] >= 0.45))
        row["meta"] = 0.45 * row["clip_img"] + 0.25 * row["mobilenet"] + 0.15 * row["phash"] + 0.10 * row["clip_text"] + 0.05 * row["jaccard"]
        pairs.append(row)
    return pairs


def calibrate(pairs):
    random.seed(42)
    positives = [p for p in pairs if p["y"]]
    negatives = [p for p in pairs if not p["y"]]
    random.shuffle(negatives)
    chosen = {(p["a"], p["b"]) for p in positives[:1] + negatives[:len(negatives) // 2]}
    best = (0.75, -1)
    for threshold in np.linspace(0.5, 0.99, 50):
        tp = fp = fn = 0
        for p in pairs:
            if (p["a"], p["b"]) not in chosen:
                continue
            pred = p["meta"] >= threshold
            tp += pred and p["y"]
            fp += pred and not p["y"]
            fn += not pred and p["y"]
        precision = tp / (tp + fp) if tp + fp else 0
        recall = tp / (tp + fn) if tp + fn else 0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0
        if f1 > best[1]:
            best = (threshold, f1)
    return best[0]


def metric_row(name, pairs, pred_key, score_key, latency):
    y = np.array([p["y"] for p in pairs])
    pred = np.array([p[pred_key] for p in pairs])
    tp = int(((pred == 1) & (y == 1)).sum())
    fp = int(((pred == 1) & (y == 0)).sum())
    fn = int(((pred == 0) & (y == 1)).sum())
    easy = [p for p in pairs if p["label"] == "easy"]
    hard = [p for p in pairs if p["label"] == "hard"]
    scores = np.array([p[score_key] for p in pairs]) if score_key else None
    return [name, tp / (tp + fn) if tp + fn else 0, tp / (tp + fp) if tp + fp else 0,
            sum(p[pred_key] for p in easy) / len(easy), sum(p[pred_key] for p in hard) / len(hard),
            roc_auc_score(y, scores) if scores is not None else math.nan,
            average_precision_score(y, scores) if scores is not None else math.nan, latency]


def main():
    items = load_items()
    extract(items)
    pairs = build_pairs(items)
    threshold = calibrate(pairs)
    for p in pairs:
        p["phash_pred"] = float(p["phash_dist"] <= 8)
        p["mn_pred"] = float(p["mobilenet"] >= 0.85)
        p["clip_pred"] = float(p["clip_img"] >= 0.90)
        p["jac_pred"] = float(p["jaccard"] >= 0.45)
        p["text_pred"] = float(p["clip_text"] >= 0.90)
        p["meta_pred"] = float(p["meta"] >= threshold)
    latency = sum(i["ms"] for i in items) / len(items)
    specs = [
        ("Dihedral pHash", "phash_pred", "phash"),
        ("MobileNetV2", "mn_pred", "mobilenet"),
        ("CLIP image", "clip_pred", "clip_img"),
        ("3gram Jaccard", "jac_pred", "jaccard"),
        ("CLIP text", "text_pred", "clip_text"),
        ("Fused rule", "fused", None),
        ("Calibrated meta-scorer", "meta_pred", "meta"),
    ]
    counts = {label: sum(p["label"] == label for p in pairs) for label in ("positive", "hard", "easy")}
    print(f"images={len(items)} pairs={len(pairs)} positives={counts['positive']} hard_negatives={counts['hard']} easy_negatives={counts['easy']}")
    print(f"meta_threshold={threshold:.3f}")
    print("Method\tRecall\tPrecision\tEasy_FPR\tHard_FPR\tROC_AUC\tPR_AUC\tLatency_ms")
    for name, pred, score in specs:
        row = metric_row(name, pairs, pred, score, latency)
        print("\t".join([row[0]] + ["nan" if isinstance(x, float) and math.isnan(x) else f"{x:.4f}" for x in row[1:]]))


if __name__ == "__main__":
    main()
