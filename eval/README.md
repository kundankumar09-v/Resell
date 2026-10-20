# ReSell Image Duplicate Detection Benchmark Dataset

This benchmark provides a standardized, reproducible dataset and evaluation suite to evaluate duplicate image detection pipelines in ReSell (comparing legacy perceptual hashing / multi-layer pipelines vs. SSCD deep metric copy detection).

## 1. Overview & Dataset Structure

The benchmark is partitioned into an **indexed database set (280 items)** and two **query sets (605 total queries)**:

```
eval/
├── README.md               # Dataset documentation, seed details, and benchmark specification
├── SOURCES.md              # Image attributions, source URLs, and licenses (Unsplash & CC0/Public Domain)
├── manifest.json           # Ground-truth JSON mapping queries to indexed entries and negative labels
├── base/                   # 20 real product photos across 12 C2C marketplace categories
├── negatives/              # 35 negative control images (10 index, 20 same-model queries, 5 unrelated)
├── distractors/            # 250 unrelated product photos from Kaggle/HF fashion-products dataset
├── generated/              # 580 synthetic attack variants across 29 transformation cases
│   ├── exact/
│   ├── resize_50/
│   ├── rotate_30/
│   ├── collage_4x4/
│   ├── screenshot_mobile/
│   ├── combined_attack/
│   └── ... (29 total transformation subdirectories)
└── results/                # Output evaluation metrics (JSON + Markdown reports)
```

### Database (Indexed Set) — 280 Items
- **20 Base Product Photos** (`eval/base/base_01_*.jpg` .. `base_20_*.jpg`):
  - **Tuning Set (10 items):** `base_01` to `base_10`
  - **Test Set (10 items):** `base_11` to `base_20` (Official reported metrics)
- **10 Same-Model Index Photos** (`eval/negatives/neg_g01_index_*.jpg` .. `neg_g10_index_*.jpg`): One real photo for each of the 10 same-product-type negative groups, indexed in the database alongside base photos.
- **250 Unrelated Distractor Product Photos** (`eval/distractors/distractor_001_*.jpg` .. `distractor_250_*.jpg`): Real online product photos across apparel, footwear, watches, bags, and accessories from the public Kaggle Fashion Product Images Dataset.

### Queries — 605 Total Query Images
1. **580 Duplicate Attack Queries** (`eval/generated/<transform_case>/`):
   - **Tuning Set (290 queries):** 10 base photos (`base_01`..`base_10`) $\times$ 29 transformation cases.
   - **Test Set (290 queries):** 10 base photos (`base_11`..`base_20`) $\times$ 29 transformation cases.
   - Ground truth: Must match their source base photo in the indexed database.
2. **25 Negative Control Queries** (`eval/negatives/`):
   - **20 Same-Model Queries (Headline):** Two distinct real photos for each of the 10 same-product-type groups, measured against the indexed database (including their same-model index photo).
   - **5 Unrelated Negative Controls:** Distinct product categories (armchair, skincare, backpack, plant pot, guitar).
   - Ground truth: Must **never** be flagged as duplicate images.

---

## 2. Retrieval Metric: Top-1 Precision@1

To reflect real-world scale and avoid false-credit from arbitrary threshold crossings:
- A duplicate query is scored as a **Hit** if and only if:
  1. The **Top-1 nearest neighbor** retrieved from the entire 280-item indexed database is the ground-truth base photo.
  2. The match distance/similarity passes the duplicate detection threshold.
- If the Top-1 match is a distractor, another base photo, or a same-model index photo, it is scored as a **Miss / Collision**.

---

## 3. Same-Product-Type Negative Groups

To prevent false-positive blocks when two legitimate sellers list the same product model using their own photos, 10 generic product categories are evaluated:

| Group ID | Product Type | Index Photo (in Database) | Query Photos (Queried against DB) |
|---|---|---|---|
| `group_01_smartphone` | Smartphone | `neg_g01_index_smartphone.jpg` | `neg_g01_query1_smartphone.jpg`, `neg_g01_query2_smartphone.jpg` |
| `group_02_laptop` | Laptop Computer | `neg_g02_index_laptop.jpg` | `neg_g02_query1_laptop.jpg`, `neg_g02_query2_laptop.jpg` |
| `group_03_wireless_headphones` | Over-Ear Wireless Headphones | `neg_g03_index_wireless_headphones.jpg` | `neg_g03_query1_wireless_headphones.jpg`, `neg_g03_query2_wireless_headphones.jpg` |
| `group_04_white_sneakers` | White Street / Running Sneakers | `neg_g04_index_white_sneakers.jpg` | `neg_g04_query1_white_sneakers.jpg`, `neg_g04_query2_white_sneakers.jpg` |
| `group_05_smartwatch` | Smartwatch | `neg_g05_index_smartwatch.jpg` | `neg_g05_query1_smartwatch.jpg`, `neg_g05_query2_smartwatch.jpg` |
| `group_06_dslr_camera` | DSLR Camera | `neg_g06_index_dslr_camera.jpg` | `neg_g06_query1_dslr_camera.jpg`, `neg_g06_query2_dslr_camera.jpg` |
| `group_07_water_bottle` | Metal Water Bottle / Flask | `neg_g07_index_water_bottle.jpg` | `neg_g07_query1_water_bottle.jpg`, `neg_g07_query2_water_bottle.jpg` |
| `group_08_gaming_controller` | Console Gaming Controller | `neg_g08_index_gaming_controller.jpg` | `neg_g08_query1_gaming_controller.jpg`, `neg_g08_query2_gaming_controller.jpg` |
| `group_09_coffee_mug` | Ceramic Coffee Mug | `neg_g09_index_coffee_mug.jpg` | `neg_g09_query1_coffee_mug.jpg`, `neg_g09_query2_coffee_mug.jpg` |
| `group_10_sunglasses` | Classic Sunglasses | `neg_g10_index_sunglasses.jpg` | `neg_g10_query1_sunglasses.jpg`, `neg_g10_query2_sunglasses.jpg` |

---

## 4. Fixed Random Seed & Reproducibility

Synthetic attack variants and transformations use a **fixed random seed** (`42`):
- Random number generators (`random.seed(42)`, `np.random.seed(42)`) are pinned.
- Additive Gaussian noise transformations (`blur_noise`) use `np.random.default_rng(42)`.
- Running `python scripts/eval/generate_variants.py` produces bit-for-bit identical variant images and deterministic manifests across test runs.

---

## 5. Licensing & Distribution Compliance

- **Base & Negative Photos:** Sourced from Unsplash under the **Unsplash License** (free commercial and non-commercial use, no permission required).
- **Distractor Product Photos:** Sourced from the public **Kaggle Fashion Product Images Dataset** (`ceyda/fashion-products-small` on Hugging Face) under CC0 / Public Domain / Apache 2.0.

Full attributions, links, and license specifications are documented in [eval/SOURCES.md](file:///c:/Users/morsh/Resell-Cloned/eval/SOURCES.md).
