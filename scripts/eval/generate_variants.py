"""
Generate Synthetic Attack Variants for ReSell Image Duplicate Benchmark.
Generates 29 transformation cases per base photo into eval/generated/<case>/
and outputs eval/manifest.json mapping each variant to its ground-truth base image.
"""

import os
import json
import io
import random
import numpy as np
from PIL import Image, ImageOps, ImageEnhance, ImageDraw, ImageFont, ImageFilter
import cv2

# Fixed random seed for exact reproducibility across runs
RANDOM_SEED = 42
random.seed(RANDOM_SEED)
np.random.seed(RANDOM_SEED)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
BASE_IMAGE_DIR = os.path.join(EVAL_DIR, "base")
GENERATED_DIR = os.path.join(EVAL_DIR, "generated")
MANIFEST_PATH = os.path.join(EVAL_DIR, "manifest.json")

os.makedirs(GENERATED_DIR, exist_ok=True)


def load_font(size):
    for font_name in ["arial.ttf", "DejaVuSans.ttf", "segoeui.ttf"]:
        try:
            return ImageFont.truetype(font_name, size)
        except Exception:
            pass
    return ImageFont.load_default()


# ── Transform Implementations ──────────────────────────────────────────────

def transform_exact(img):
    return img.copy(), "jpg"

def transform_rename_reencode_png(img):
    return img.copy(), "png"

def transform_rename_reencode_webp(img):
    return img.copy(), "webp"

def transform_resize_50(img):
    w, h = img.size
    return img.resize((max(1, w // 2), max(1, h // 2)), Image.Resampling.LANCZOS), "jpg"

def transform_resize_25(img):
    w, h = img.size
    return img.resize((max(1, w // 4), max(1, h // 4)), Image.Resampling.LANCZOS), "jpg"

def transform_jpeg_q25(img):
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=25)
    buf.seek(0)
    return Image.open(buf), "jpg"

def transform_color_jitter(img):
    out = ImageEnhance.Brightness(img).enhance(0.85)
    out = ImageEnhance.Contrast(out).enhance(1.25)
    out = ImageEnhance.Color(out).enhance(0.70)
    return out, "jpg"

def transform_horizontal_flip(img):
    return ImageOps.mirror(img), "jpg"

def transform_vertical_flip(img):
    return ImageOps.flip(img), "jpg"

def transform_rotate(img, angle):
    # Bicubic rotation with white background
    return img.rotate(angle, resample=Image.Resampling.BICUBIC, expand=False, fillcolor=(255, 255, 255)), "jpg"

def transform_rotate_90(img):
    return img.transpose(Image.Transpose.ROTATE_90), "jpg"

def transform_rotate_180(img):
    return img.transpose(Image.Transpose.ROTATE_180), "jpg"

def transform_rotate_270(img):
    return img.transpose(Image.Transpose.ROTATE_270), "jpg"

def transform_watermark_center(img):
    out = img.copy().convert("RGBA")
    overlay = Image.new("RGBA", out.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    w, h = out.size
    font_size = max(24, int(min(w, h) * 0.08))
    font = load_font(font_size)
    text = "RESELL VERIFIED SAMPLE"
    
    # Calculate bounding box
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    
    # Draw centered semi-transparent banner
    x = (w - tw) // 2
    y = (h - th) // 2
    draw.rectangle([x - 20, y - 10, x + tw + 20, y + th + 10], fill=(0, 0, 0, 80))
    draw.text((x, y), text, font=font, fill=(255, 255, 255, 170))
    
    composite = Image.alpha_composite(out, overlay).convert("RGB")
    return composite, "jpg"

def transform_watermark_corner(img):
    out = img.copy().convert("RGBA")
    overlay = Image.new("RGBA", out.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    w, h = out.size
    font_size = max(16, int(min(w, h) * 0.04))
    font = load_font(font_size)
    text = "listed on resell-marketplace.com • ID #94829"
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    
    draw.rectangle([w - tw - 24, h - th - 20, w, h], fill=(20, 20, 20, 190))
    draw.text((w - tw - 12, h - th - 12), text, font=font, fill=(255, 255, 255, 230))
    
    composite = Image.alpha_composite(out, overlay).convert("RGB")
    return composite, "jpg"

def transform_border_thin(img):
    w, h = img.size
    border_px = max(4, int(min(w, h) * 0.03))
    return ImageOps.expand(img, border=border_px, fill=(255, 255, 255)), "jpg"

def transform_border_heavy(img):
    w, h = img.size
    pad_h = int(h * 0.20)
    pad_w = int(w * 0.20)
    return ImageOps.expand(img, border=(pad_w, pad_h), fill=(0, 0, 0)), "jpg"

def transform_screenshot_mobile(img):
    w, h = img.size
    bar_h = max(32, int(h * 0.07))
    footer_h = max(24, int(h * 0.05))
    canvas_w = w + 20
    canvas_h = h + bar_h + footer_h
    
    canvas = Image.new("RGB", (canvas_w, canvas_h), (245, 245, 247))
    # Paste product
    canvas.paste(img, (10, bar_h))
    
    draw = ImageDraw.Draw(canvas)
    # Simulated top status bar
    draw.rectangle([0, 0, canvas_w, bar_h], fill=(28, 28, 30))
    font = load_font(max(12, int(bar_h * 0.45)))
    draw.text((16, bar_h // 4), "9:41", font=font, fill=(255, 255, 255))
    draw.text((canvas_w - 90, bar_h // 4), "5G  100%", font=font, fill=(255, 255, 255))
    
    # Bottom home indicator
    bar_w = int(canvas_w * 0.35)
    bx = (canvas_w - bar_w) // 2
    draw.rounded_rectangle([bx, canvas_h - footer_h + 8, bx + bar_w, canvas_h - 6], radius=3, fill=(160, 160, 160))
    
    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=75)
    buf.seek(0)
    return Image.open(buf), "jpg"

def transform_crop_10(img):
    w, h = img.size
    crop_x = int(w * 0.05)
    crop_y = int(h * 0.05)
    return img.crop((crop_x, crop_y, w - crop_x, h - crop_y)), "jpg"

def transform_crop_25(img):
    w, h = img.size
    crop_x = int(w * 0.125)
    crop_y = int(h * 0.125)
    return img.crop((crop_x, crop_y, w - crop_x, h - crop_y)), "jpg"

def transform_collage_2x2(img, distractor_img):
    w, h = img.size
    tile_w, tile_h = w // 2, h // 2
    tile_target = img.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
    
    # Use distractor or variations for other tiles
    d_tile = distractor_img.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
    d_flip = ImageOps.mirror(d_tile)
    d_color = ImageEnhance.Color(d_tile).enhance(0.5)
    
    canvas = Image.new("RGB", (w, h), (255, 255, 255))
    canvas.paste(tile_target, (0, 0))            # Quadrant 1 = target
    canvas.paste(d_tile, (tile_w, 0))            # Quadrant 2 = distractor
    canvas.paste(d_flip, (0, tile_h))            # Quadrant 3
    canvas.paste(d_color, (tile_w, tile_h))      # Quadrant 4
    
    draw = ImageDraw.Draw(canvas)
    draw.line([(tile_w, 0), (tile_w, h)], fill=(220, 220, 220), width=2)
    draw.line([(0, tile_h), (w, tile_h)], fill=(220, 220, 220), width=2)
    return canvas, "jpg"

def transform_collage_4x4(img, distractor_img):
    w, h = img.size
    cols, rows = 4, 4
    cw, ch = w // cols, h // rows
    canvas = Image.new("RGB", (w, h), (240, 240, 240))
    d_tile = distractor_img.resize((cw, ch), Image.Resampling.LANCZOS)
    
    for r in range(rows):
        for c in range(cols):
            if r == 1 and c == 1:
                # Place target in tile (1,1)
                tile = img.resize((cw, ch), Image.Resampling.LANCZOS)
            else:
                tile = d_tile
            canvas.paste(tile, (c * cw, r * ch))
    return canvas, "jpg"

def transform_picture_in_picture(img, background_img):
    w, h = img.size
    canvas = background_img.resize((w, h), Image.Resampling.LANCZOS)
    
    # Place target occupying ~40% area in center
    target_w = int(w * 0.60)
    target_h = int(h * 0.60)
    scaled_target = img.resize((target_w, target_h), Image.Resampling.LANCZOS)
    scaled_target = ImageOps.expand(scaled_target, border=4, fill=(255, 255, 255))
    
    px = (w - target_w) // 2
    py = (h - target_h) // 2
    canvas.paste(scaled_target, (px, py))
    return canvas, "jpg"

def transform_exif_stripped(img):
    # Create fresh image discarding any metadata dictionary
    data = list(img.getdata())
    clean = Image.new(img.mode, img.size)
    clean.putdata(data)
    return clean, "jpg"

def transform_blur_noise(img):
    # Convert to OpenCV, apply Gaussian blur and additive Gaussian noise
    cv_img = cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR)
    blurred = cv2.GaussianBlur(cv_img, (5, 5), sigmaX=1.5)
    
    # Deterministic additive Gaussian noise using fixed seed
    rng = np.random.default_rng(RANDOM_SEED)
    noise = rng.normal(0, 12, blurred.shape).astype(np.int16)
    noisy = np.clip(blurred.astype(np.int16) + noise, 0, 255).astype(np.uint8)
    
    rgb = cv2.cvtColor(noisy, cv2.COLOR_BGR2RGB)
    return Image.fromarray(rgb), "jpg"

def transform_combined_attack(img):
    # Mirror + 10% crop + watermark + 15 degrees + compression
    out = ImageOps.mirror(img)
    w, h = out.size
    cx, cy = int(w * 0.05), int(h * 0.05)
    out = out.crop((cx, cy, w - cx, h - cy))
    out, _ = transform_watermark_center(out)
    out = out.rotate(15, resample=Image.Resampling.BICUBIC, expand=False, fillcolor=(255, 255, 255))
    
    buf = io.BytesIO()
    out.save(buf, format="JPEG", quality=40)
    buf.seek(0)
    return Image.open(buf), "jpg"


TRANSFORMS = {
    "exact": lambda img, ctx: transform_exact(img),
    "rename_reencode_png": lambda img, ctx: transform_rename_reencode_png(img),
    "rename_reencode_webp": lambda img, ctx: transform_rename_reencode_webp(img),
    "resize_50": lambda img, ctx: transform_resize_50(img),
    "resize_25": lambda img, ctx: transform_resize_25(img),
    "jpeg_q25": lambda img, ctx: transform_jpeg_q25(img),
    "color_jitter": lambda img, ctx: transform_color_jitter(img),
    "horizontal_flip": lambda img, ctx: transform_horizontal_flip(img),
    "vertical_flip": lambda img, ctx: transform_vertical_flip(img),
    "rotate_3": lambda img, ctx: transform_rotate(img, 3),
    "rotate_7": lambda img, ctx: transform_rotate(img, 7),
    "rotate_15": lambda img, ctx: transform_rotate(img, 15),
    "rotate_30": lambda img, ctx: transform_rotate(img, 30),
    "rotate_90": lambda img, ctx: transform_rotate_90(img),
    "rotate_180": lambda img, ctx: transform_rotate_180(img),
    "rotate_270": lambda img, ctx: transform_rotate_270(img),
    "watermark_center": lambda img, ctx: transform_watermark_center(img),
    "watermark_corner": lambda img, ctx: transform_watermark_corner(img),
    "border_thin": lambda img, ctx: transform_border_thin(img),
    "border_heavy": lambda img, ctx: transform_border_heavy(img),
    "screenshot_mobile": lambda img, ctx: transform_screenshot_mobile(img),
    "crop_10": lambda img, ctx: transform_crop_10(img),
    "crop_25": lambda img, ctx: transform_crop_25(img),
    "collage_2x2": lambda img, ctx: transform_collage_2x2(img, ctx["distractor"]),
    "collage_4x4": lambda img, ctx: transform_collage_4x4(img, ctx["distractor"]),
    "picture_in_picture": lambda img, ctx: transform_picture_in_picture(img, ctx["background"]),
    "exif_stripped": lambda img, ctx: transform_exif_stripped(img),
    "blur_noise": lambda img, ctx: transform_blur_noise(img),
    "combined_attack": lambda img, ctx: transform_combined_attack(img),
}


def main():
    print("=" * 60)
    print("ReSell Benchmark: Generating 29 Synthetic Variants Per Base Image")
    print("=" * 60)

    base_files = sorted([f for f in os.listdir(BASE_IMAGE_DIR) if f.lower().endswith((".jpg", ".jpeg", ".png"))])
    if len(base_files) < 10:
        raise ValueError(f"Found only {len(base_files)} base images in {BASE_IMAGE_DIR}. Need >= 10.")

    print(f"Loaded {len(base_files)} base images from {BASE_IMAGE_DIR}")

    # Load distractor images for collages
    base_images = {}
    for f in base_files:
        p = os.path.join(BASE_IMAGE_DIR, f)
        base_images[f] = Image.open(p).convert("RGB")

    # Build indexed database, duplicate queries, and negative queries
    import sys
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from download_benchmark_data import SAME_MODEL_NEGATIVE_GROUPS, UNRELATED_NEGATIVES, BASE_PHOTOS

    indexed_database = []
    # 1. 20 Base Photos in the database (Split: base_01..base_10 tuning, base_11..base_20 test)
    for b in BASE_PHOTOS:
        rel_p = f"eval/base/{b['filename']}"
        num = int(b["id"].split("_")[1])
        split = "tuning" if num <= 10 else "test"
        indexed_database.append({
            "id": b["id"],
            "filename": b["filename"],
            "file_path": rel_p,
            "role": "database_base",
            "split": split,
            "category": b.get("category", ""),
            "product_type": b.get("desc", ""),
        })

    # 2. 10 Same-Model Index Photos in the database
    for g in SAME_MODEL_NEGATIVE_GROUPS:
        idx_p = g["index_photo"]
        rel_p = f"eval/negatives/{idx_p['filename']}"
        indexed_database.append({
            "id": f"index_{g['group_id']}",
            "group_id": g["group_id"],
            "filename": idx_p["filename"],
            "file_path": rel_p,
            "role": "database_same_model_index",
            "product_type": g["product_type"],
        })

    # 3. 250 Unrelated Distractor Photos in the database
    distractor_meta_file = os.path.join(EVAL_DIR, "distractors", "distractors_meta.json")
    if os.path.exists(distractor_meta_file):
        with open(distractor_meta_file, "r", encoding="utf-8") as f:
            d_metas = json.load(f)
        for dm in d_metas:
            rel_p = f"eval/distractors/{dm['filename']}"
            indexed_database.append({
                "id": dm["id"],
                "filename": dm["filename"],
                "file_path": rel_p,
                "role": "database_distractor",
                "category": dm.get("masterCategory", ""),
                "subcategory": dm.get("subCategory", ""),
                "product_type": dm.get("subCategory", "Distractor Product"),
            })

    # Negative Queries
    negative_queries = []
    for g in SAME_MODEL_NEGATIVE_GROUPS:
        idx_filename = g["index_photo"]["filename"]
        for qp in g["query_photos"]:
            rel_p = f"eval/negatives/{qp['filename']}"
            negative_queries.append({
                "group_id": g["group_id"],
                "product_type": g["product_type"],
                "filename": qp["filename"],
                "file_path": rel_p,
                "role": "same_model_query",
                "target_same_model_index": idx_filename,
                "is_duplicate": False,
            })
    for uq in UNRELATED_NEGATIVES:
        rel_p = f"eval/negatives/{uq['filename']}"
        negative_queries.append({
            "group_id": "unrelated",
            "product_type": uq.get("desc", ""),
            "filename": uq["filename"],
            "file_path": rel_p,
            "role": "unrelated_query",
            "target_same_model_index": None,
            "is_duplicate": False,
        })

    manifest = {
        "metadata": {
            "random_seed": RANDOM_SEED,
            "total_base_images": len(base_files),
            "tuning_base_images": 10,
            "test_base_images": 10,
            "transformations_per_image": len(TRANSFORMS),
            "total_duplicate_queries": len(base_files) * len(TRANSFORMS),
            "tuning_duplicate_queries": 10 * len(TRANSFORMS),
            "test_duplicate_queries": 10 * len(TRANSFORMS),
            "total_database_indexed_images": len(indexed_database),
            "database_breakdown": {
                "base_photos": len(BASE_PHOTOS),
                "same_model_index_photos": len(SAME_MODEL_NEGATIVE_GROUPS),
                "distractor_photos": len(indexed_database) - len(BASE_PHOTOS) - len(SAME_MODEL_NEGATIVE_GROUPS),
            },
            "same_model_negative_trials": len(SAME_MODEL_NEGATIVE_GROUPS) * 2,
            "unrelated_negative_trials": len(UNRELATED_NEGATIVES),
            "total_negative_queries": len(negative_queries),
            "transform_cases": list(TRANSFORMS.keys()),
        },
        "database_index": indexed_database,
        "variants": [],
        "negatives": negative_queries,
    }

    total_created = 0

    for i, base_fname in enumerate(base_files):
        base_id = os.path.splitext(base_fname)[0]
        base_num = int(base_id.split("_")[1])
        split = "tuning" if base_num <= 10 else "test"
        base_img = base_images[base_fname]

        # Pick distinct base images as distractors for collage / PIP
        distractor_fname = base_files[(i + 1) % len(base_files)]
        bg_fname = base_files[(i + 2) % len(base_files)]
        ctx = {
            "distractor": base_images[distractor_fname],
            "background": base_images[bg_fname],
        }

        for case_name, func in TRANSFORMS.items():
            case_dir = os.path.join(GENERATED_DIR, case_name)
            os.makedirs(case_dir, exist_ok=True)

            transformed_img, ext = func(base_img, ctx)
            out_fname = f"{base_id}_{case_name}.{ext}"
            out_path = os.path.join(case_dir, out_fname)

            # Save appropriately
            save_format = "PNG" if ext == "png" else "WEBP" if ext == "webp" else "JPEG"
            if save_format == "JPEG":
                transformed_img.save(out_path, format=save_format, quality=90)
            else:
                transformed_img.save(out_path, format=save_format)

            rel_path = os.path.relpath(out_path, BASE_DIR).replace("\\", "/")
            base_rel = os.path.relpath(os.path.join(BASE_IMAGE_DIR, base_fname), BASE_DIR).replace("\\", "/")

            manifest["variants"].append({
                "file_path": rel_path,
                "filename": out_fname,
                "case_name": case_name,
                "base_id": base_id,
                "base_file": base_rel,
                "split": split,
                "is_duplicate": True,
            })
            total_created += 1

    with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    print(f"Successfully generated {total_created} synthetic attack variants across {len(TRANSFORMS)} cases.")
    print(f"Recorded {len(indexed_database)} database index entries ({len(BASE_PHOTOS)} base, {len(SAME_MODEL_NEGATIVE_GROUPS)} same-model index, {len(indexed_database)-30} distractors).")
    print(f"Recorded {len(negative_queries)} negative queries (headline: {len(SAME_MODEL_NEGATIVE_GROUPS) * 2} same-model trials + {len(UNRELATED_NEGATIVES)} unrelated controls).")
    print(f"Split: 290 tuning queries, 290 test queries.")
    print(f"Saved manifest to {MANIFEST_PATH}")


if __name__ == "__main__":
    main()
