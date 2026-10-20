# ReSell Baseline Duplicate Detection Evaluation (Current 8-Layer Pipeline)

**Evaluation Date:** 2026-10-19T19:41:24.700Z
**Pipeline Evaluated:** DCT 64-bit pHash + D4 symmetry group variants (plain, mirror, r90, r180, r270, vflip) + MongoDB LSH nibble bucketing.
**Database Indexed Corpus:** **280 items** (20 Base Photos, 10 Same-Model Index Photos, 250 Unrelated Product Distractors from Kaggle/HF fashion-products dataset).
**Retrieval Metric:** **Top-1 Precision@1** (A duplicate is credited ONLY if the ground-truth base image is ranked #1 in the 280-item database AND passes the duplicate detection threshold).

## 1. Executive Summary

| Metric | Test Set (Reported) | Tuning Set (Reference) | Full Dataset |
| --- | --- | --- | --- |
| **Duplicate Detection Rate (Top-1)** | **71.03%** (206/290) | **71.38%** (207/290) | **71.21%** (413/580) |
| **Hard Block Rate (Upload Gate)** | 60.34% (175/290) | 61.38% (178/290) | 60.86% (353/580) |
| **False Positive Rate (Same-Model)** | **15.0%** (3/20 same-model trials) | — | 3/20 trials |
| **False Positive Rate (Unrelated)** | **20.0%** (1/5 unrelated controls) | — | 1/5 controls |
| **Overall Test Accuracy** | **72.06%** | — | — |
| **Mean Latency per Check** | **251.58 ms** | — | — |

## 2. Per-Transformation Case Accuracy Breakdown (Test Set vs. Tuning Set)

| Transformation Attack Case | Test Set Detection Rate (N=10) | Tuning Set Detection Rate (N=10) | Vulnerability Status |
| --- | :---: | :---: | :---: |
| `exact` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `rename_reencode_png` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `rename_reencode_webp` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `resize_50` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `resize_25` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `jpeg_q25` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `color_jitter` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `horizontal_flip` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `vertical_flip` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `rotate_3` | **90%** (9/10) | 90% (9/10) | ✅ Robust |
| `rotate_7` | **20%** (2/10) | 50% (5/10) | ❌ Blindspot (Vulnerable) |
| `rotate_15` | **20%** (2/10) | 40% (4/10) | ❌ Blindspot (Vulnerable) |
| `rotate_30` | **0%** (0/10) | 0% (0/10) | ❌ Blindspot (Vulnerable) |
| `rotate_90` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `rotate_180` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `rotate_270` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `watermark_center` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `watermark_corner` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `border_thin` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `border_heavy` | **10%** (1/10) | 0% (0/10) | ❌ Blindspot (Vulnerable) |
| `screenshot_mobile` | **90%** (9/10) | 90% (9/10) | ✅ Robust |
| `crop_10` | **100%** (10/10) | 90% (9/10) | ✅ Robust |
| `crop_25` | **0%** (0/10) | 0% (0/10) | ❌ Blindspot (Vulnerable) |
| `collage_2x2` | **0%** (0/10) | 0% (0/10) | ❌ Blindspot (Vulnerable) |
| `collage_4x4` | **0%** (0/10) | 0% (0/10) | ❌ Blindspot (Vulnerable) |
| `picture_in_picture` | **0%** (0/10) | 0% (0/10) | ❌ Blindspot (Vulnerable) |
| `exif_stripped` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `blur_noise` | **100%** (10/10) | 100% (10/10) | ✅ Robust |
| `combined_attack` | **30%** (3/10) | 10% (1/10) | ❌ Blindspot (Vulnerable) |

## 3. Negative Control Trials Analysis

* **Headline Same-Model Negative Trials:** **3 false positives out of 20 trials (15.0% FPR)**.
* **Unrelated Negative Controls:** **1 false positives out of 5 controls (20.0% FPR)**.

### Same-Model False Positive Details
| Query File | Product Type | Target Index File | Top-1 Match File | Distance | Decision |
| --- | --- | --- | --- | --- | --- |
| `neg_g04_query1_white_sneakers.jpg` | White Street / Running Sneakers | `neg_g04_index_white_sneakers.jpg` | `distractor_195_29319.jpg` | 14d | **REVIEW** |
| `neg_g05_query1_smartwatch.jpg` | Smartwatch | `neg_g05_index_smartwatch.jpg` | `distractor_127_36934.jpg` | 8d | **REVIEW** |
| `neg_g05_query2_smartwatch.jpg` | Smartwatch | `neg_g05_index_smartwatch.jpg` | `distractor_099_22950.jpg` | 14d | **REVIEW** |

## 4. Key Failure Modes of the Current 8-Layer Pipeline

1. **Arbitrary Rotations (`rotate_3`, `rotate_7`, `rotate_15`, `rotate_30`):** Discrete Cosine Transform low frequencies shift non-linearly with continuous angle rotations. The pipeline only has discrete $90^\circ, 180^\circ, 270^\circ$ cardinal rotations, leaving intermediate rotations completely undetected.
2. **Collages & Composite Layouts (`collage_2x2`, `collage_4x4`, `picture_in_picture`):** Tile grids disrupt the global $8 \times 8$ low-frequency DCT basis functions, causing pHash distances to exceed the duplicate threshold (Hamming distance $> 12$).
3. **Screenshot Frames (`screenshot_mobile`):** Framing adding status bars, black bezels, and app bars dilutes the central product signal and alters frequency distribution.
4. **Compound Adversarial Attacks (`combined_attack`):** Mirroring + cropping + watermarking + small rotation easily evades standard perceptual hashing.

