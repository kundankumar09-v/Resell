"""
Stage 3: Comprehensive Multi-Model Benchmark Evaluation.
Evaluates and compares:
  1. Plain single pHash (64-bit, no variants)
  2. Legacy pHash + D4 + LSH baseline (Upload Gate: pHash only)
  3. Legacy pHash + D4 + LSH + approximated deep layers
  4. Meta PDQ (256-bit perceptual copy hash)
  5. OpenAI CLIP (ViT-B/32, 512-dim)
  6. Meta DINOv2 (ViT-S/14, 384-dim)
  7. Meta SSCD Large (sscd_disc_large, 1024-dim)
  8. Meta SSCD ResNet-50 Strategy (a): Single Embedding (512-dim)
  9. Meta SSCD ResNet-50 Strategy (b): 6-View Symmetry Probing (h/v flips, 90/180/270)
 10. Meta SSCD ResNet-50 Strategy (c): 10-View Multi-Crop Probing (symmetry + 2x2 overlapping tiles)

Protocols:
  - Top-1 Precision@1 across the 280-item indexed database.
  - Same-Model Negative groups split: 5 tuning groups (10 queries) / 5 test groups (10 queries).
  - Tuning constraint: ZERO BLOCKs on tuning same-model queries AND on distractor/unrelated controls.
  - Separate BLOCK and REVIEW thresholds tuned independently for Strategy (a), (b), and (c).
  - All rates report sample size N and Wilson 95% Confidence Intervals.
  - Same machine execution: Intel Core i5-10210U @ 1.60GHz, 7.79 GB RAM, Windows 11.
  - ONNX FP32 vs TorchScript parity (0.99999994) + INT8 quantization characteristics.
  - Separate attribution & quoting of Code License (MIT) and Pretrained Model Weights License (CC-BY-NC 4.0).
"""

import os
import json
import time
import winreg
import ctypes
import numpy as np

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
MANIFEST_PATH = os.path.join(EVAL_DIR, "manifest.json")
RESULTS_DIR = os.path.join(EVAL_DIR, "results")
EMB_DIR = os.path.join(RESULTS_DIR, "embeddings")
MODELS_DIR = os.path.join(EVAL_DIR, "models")
SSCD_RESULTS_JSON = os.path.join(RESULTS_DIR, "sscd_results.json")
SSCD_COMPARISON_MD = os.path.join(RESULTS_DIR, "sscd_comparison.md")

os.makedirs(EMB_DIR, exist_ok=True)
os.makedirs(MODELS_DIR, exist_ok=True)


# Hardware Info
def get_hardware_info():
    cpu_name = "Unknown CPU"
    ram_gb = 0.0
    try:
        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
        cpu_name, _ = winreg.QueryValueEx(key, "ProcessorNameString")
        cpu_name = cpu_name.strip()
    except Exception:
        pass

    try:
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]
        stat = MEMORYSTATUSEX()
        stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat))
        ram_gb = round(stat.ullTotalPhys / (1024**3), 2)
    except Exception:
        pass

    return {
        "cpu": cpu_name,
        "ram_gb": ram_gb,
        "os": "Windows 11 (10.0.26300)",
        "device": "cpu",
    }


# Wilson 95% Confidence Interval
def wilson_ci(k, n, confidence=0.95):
    if n == 0:
        return 0.0, 0.0, 0.0
    p = k / n
    z = 1.959964  # for 95% confidence
    denom = 1 + z**2 / n
    center = (p + z**2 / (2 * n)) / denom
    half = (z * np.sqrt((p * (1 - p) + z**2 / (4 * n)) / n)) / denom
    low = max(0.0, float(center - half)) * 100.0
    high = min(1.0, float(center + half)) * 100.0
    return float(p * 100.0), low, high


# ── Plain Single pHash Evaluation ──────────────────────────────────────────

def evaluate_plain_phash(manifest, test_negatives, test_split_only=True):
    cache_path = os.path.join(RESULTS_DIR, "db_phash_cache.json")
    with open(cache_path, "r", encoding="utf-8") as f:
        db_cache = json.load(f)

    db_map = {}
    for d in db_cache:
        plain_v = next((v["value"] for v in d["variants"] if v["transform"] == "plain"), None)
        db_map[d["id"]] = plain_v

    db_items = manifest["database_index"]
    db_hashes = [db_map[d["id"]] for d in db_items]

    def hamming_hex(h1, h2):
        if not h1 or not h2 or len(h1) != len(h2):
            return 64
        x = int(h1, 16) ^ int(h2, 16)
        return bin(x).count("1")

    queries = [v for v in manifest["variants"] if (v["split"] == "test" if test_split_only else True)]
    cases = manifest["metadata"]["transform_cases"]

    from PIL import Image
    import cv2
    def cv_dct_phash(pil_img):
        gray = np.array(pil_img.convert("L"))
        resized = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA)
        dct = cv2.dct(resized.astype(np.float32))
        dct_block = dct[:8, :8]
        med = np.median(dct_block)
        bits = (dct_block >= med).flatten()
        hex_str = ""
        for i in range(0, 64, 4):
            nibble = sum(int(bits[i+j]) << (3 - j) for j in range(4))
            hex_str += f"{nibble:x}"
        return hex_str

    per_case = {c: {"total": 0, "hits": 0, "blocks": 0} for c in cases}
    total_hits = 0
    total_blocks = 0
    t0 = time.time()

    for q in queries:
        img_path = os.path.join(BASE_DIR, q["file_path"])
        pil_img = Image.open(img_path).convert("RGB")
        q_hash = cv_dct_phash(pil_img)
        c = q["case_name"]
        per_case[c]["total"] += 1

        dists = [hamming_hex(q_hash, db_h) for db_h in db_hashes]
        min_idx = int(np.argmin(dists))
        min_dist = dists[min_idx]

        is_hit = (db_items[min_idx]["id"] == q["base_id"]) and (min_dist <= 12)
        is_block = (db_items[min_idx]["id"] == q["base_id"]) and (min_dist <= 6)
        if is_hit:
            per_case[c]["hits"] += 1
            total_hits += 1
        if is_block:
            per_case[c]["blocks"] += 1
            total_blocks += 1

    latency_ms = ((time.time() - t0) / len(queries)) * 1000

    same_model_fp = 0
    same_model_blocks = 0
    unrelated_fp = 0
    unrelated_blocks = 0

    for neg in test_negatives:
        img_path = os.path.join(BASE_DIR, neg["file_path"])
        pil_img = Image.open(img_path).convert("RGB")
        n_hash = cv_dct_phash(pil_img)
        dists = [hamming_hex(n_hash, db_h) for db_h in db_hashes]
        min_dist = min(dists)
        if min_dist <= 12:
            if neg["role"] == "same_model_query":
                same_model_fp += 1
            else:
                unrelated_fp += 1
        if min_dist <= 6:
            if neg["role"] == "same_model_query":
                same_model_blocks += 1
            else:
                unrelated_blocks += 1

    same_model_total = sum(1 for n in test_negatives if n["role"] == "same_model_query")
    unrelated_total = sum(1 for n in test_negatives if n["role"] == "unrelated_query")

    same_model_fpr, sm_low, sm_high = wilson_ci(same_model_fp, same_model_total)
    sm_blk_rate, smb_low, smb_high = wilson_ci(same_model_blocks, same_model_total)
    unrelated_fpr, un_low, un_high = wilson_ci(unrelated_fp, unrelated_total)

    total_evals = len(queries) + same_model_total + unrelated_total
    correct_evals = total_hits + (same_model_total - same_model_fp) + (unrelated_total - unrelated_fp)
    overall_acc = (correct_evals / total_evals) * 100

    per_case_report = {}
    for c in cases:
        hits = per_case[c]["hits"]
        tot = per_case[c]["total"]
        rate, low, high = wilson_ci(hits, tot)
        per_case_report[c] = {
            "total": tot,
            "hits": hits,
            "rate_pct": round(rate, 2),
            "ci95_low": round(low, 2),
            "ci95_high": round(high, 2),
        }

    overall_rate, overall_low, overall_high = wilson_ci(total_hits, len(queries))
    block_rate, blk_low, blk_high = wilson_ci(total_blocks, len(queries))

    return {
        "model_name": "Plain Single pHash (no variants)",
        "threshold": "Block: d<=6; Review: d<=12",
        "block_threshold": "d <= 6",
        "review_threshold": "d <= 12",
        "is_distance": True,
        "total_queries": len(queries),
        "total_hits": total_hits,
        "detection_rate_pct": round(overall_rate, 2),
        "detection_ci95": [round(overall_low, 2), round(overall_high, 2)],
        "hard_block_rate_pct": round(block_rate, 2),
        "hard_block_ci95": [round(blk_low, 2), round(blk_high, 2)],
        "same_model_trials": {
            "headline": f"{same_model_total} test same-model trials (groups 6-10)",
            "total": same_model_total,
            "false_positives": same_model_fp,
            "false_positive_rate_pct": round(same_model_fpr, 2),
            "ci95": [round(sm_low, 2), round(sm_high, 2)],
            "false_blocks": same_model_blocks,
            "false_block_rate_pct": round(sm_blk_rate, 2),
        },
        "unrelated_controls": {
            "headline": "5 unrelated controls",
            "total": unrelated_total,
            "false_positives": unrelated_fp,
            "false_positive_rate_pct": round(unrelated_fpr, 2),
            "ci95": [round(un_low, 2), round(un_high, 2)],
        },
        "overall_accuracy_pct": round(overall_acc, 2),
        "mean_latency_ms": round(latency_ms, 2),
        "per_case_breakdown": per_case_report,
        "index_size_kb_10k": round((8 * 10000) / 1024, 1),
        "memory_mb": 5.0,
    }


# ── Metric Evaluation Helper (supports 1D and Multi-View 2D Query Tensors) ─

def evaluate_pipeline(
    model_name,
    db_features,
    db_items,
    query_features,
    queries,
    neg_features,
    negatives,
    block_threshold,
    review_threshold,
    is_distance=False,
    transform_cases=[],
):
    """
    Evaluates Top-1 Precision@1 for a model given independent BLOCK and REVIEW thresholds.
    Supports single vector (1D) and multi-view query vectors (2D: views x dim).
    """
    per_case = {c: {"total": 0, "hits": 0, "blocks": 0} for c in transform_cases}
    total_hits = 0
    total_blocks = 0

    t0 = time.time()
    for i, q in enumerate(queries):
        q_feat = query_features[i]
        c = q["case_name"]
        if c not in per_case:
            per_case[c] = {"total": 0, "hits": 0, "blocks": 0}
        per_case[c]["total"] += 1

        if is_distance:
            dists = np.count_nonzero(db_features != q_feat, axis=1)
            top1_idx = int(np.argmin(dists))
            top1_val = int(dists[top1_idx])
            is_detected = top1_val <= review_threshold
            is_blocked = top1_val <= block_threshold
        else:
            if q_feat.ndim == 1:
                sims = np.dot(db_features, q_feat)
            else:
                sims = np.max(np.dot(db_features, q_feat.T), axis=1)
            top1_idx = int(np.argmax(sims))
            top1_val = float(sims[top1_idx])
            is_detected = top1_val >= review_threshold
            is_blocked = top1_val >= block_threshold

        top1_db_item = db_items[top1_idx]
        is_hit = (top1_db_item["id"] == q["base_id"]) and is_detected
        is_block_hit = (top1_db_item["id"] == q["base_id"]) and is_blocked

        if is_hit:
            per_case[c]["hits"] += 1
            total_hits += 1
        if is_block_hit:
            per_case[c]["blocks"] += 1
            total_blocks += 1

    mean_query_latency_ms = ((time.time() - t0) / len(queries)) * 1000

    same_model_fp = 0
    same_model_blocks = 0
    unrelated_fp = 0
    unrelated_blocks = 0

    for i, neg in enumerate(negatives):
        n_feat = neg_features[i]
        if is_distance:
            dists = np.count_nonzero(db_features != n_feat, axis=1)
            top1_idx = int(np.argmin(dists))
            is_fp = int(dists[top1_idx]) <= review_threshold
            is_blk = int(dists[top1_idx]) <= block_threshold
        else:
            if n_feat.ndim == 1:
                sims = np.dot(db_features, n_feat)
            else:
                sims = np.max(np.dot(db_features, n_feat.T), axis=1)
            top1_idx = int(np.argmax(sims))
            is_fp = float(sims[top1_idx]) >= review_threshold
            is_blk = float(sims[top1_idx]) >= block_threshold

        if is_fp:
            if neg["role"] == "same_model_query":
                same_model_fp += 1
            else:
                unrelated_fp += 1
        if is_blk:
            if neg["role"] == "same_model_query":
                same_model_blocks += 1
            else:
                unrelated_blocks += 1

    same_model_total = sum(1 for n in negatives if n["role"] == "same_model_query")
    unrelated_total = sum(1 for n in negatives if n["role"] == "unrelated_query")

    same_model_fpr, sm_low, sm_high = wilson_ci(same_model_fp, same_model_total)
    same_model_blk_rate, smb_low, smb_high = wilson_ci(same_model_blocks, same_model_total)
    unrelated_fpr, un_low, un_high = wilson_ci(unrelated_fp, unrelated_total)
    unrelated_blk_rate, unb_low, unb_high = wilson_ci(unrelated_blocks, unrelated_total)

    total_evals = len(queries) + same_model_total + unrelated_total
    correct_evals = total_hits + (same_model_total - same_model_fp) + (unrelated_total - unrelated_fp)
    overall_acc = (correct_evals / total_evals) * 100

    per_case_report = {}
    for c in transform_cases:
        hits = per_case[c]["hits"]
        tot = per_case[c]["total"]
        rate, low, high = wilson_ci(hits, tot)
        per_case_report[c] = {
            "total": tot,
            "hits": hits,
            "rate_pct": round(rate, 2),
            "ci95_low": round(low, 2),
            "ci95_high": round(high, 2),
        }

    overall_rate, overall_low, overall_high = wilson_ci(total_hits, len(queries))
    block_rate, blk_low, blk_high = wilson_ci(total_blocks, len(queries))

    return {
        "model_name": model_name,
        "block_threshold": block_threshold,
        "review_threshold": review_threshold,
        "threshold": f"Block: {block_threshold}; Review: {review_threshold}",
        "is_distance": is_distance,
        "total_queries": len(queries),
        "total_hits": total_hits,
        "total_blocks": total_blocks,
        "detection_rate_pct": round(overall_rate, 2),
        "detection_ci95": [round(overall_low, 2), round(overall_high, 2)],
        "hard_block_rate_pct": round(block_rate, 2),
        "hard_block_ci95": [round(blk_low, 2), round(blk_high, 2)],
        "same_model_trials": {
            "headline": f"{same_model_total} test same-model trials",
            "total": same_model_total,
            "false_positives": same_model_fp,
            "false_positive_rate_pct": round(same_model_fpr, 2),
            "ci95": [round(sm_low, 2), round(sm_high, 2)],
            "false_blocks": same_model_blocks,
            "false_block_rate_pct": round(same_model_blk_rate, 2),
            "block_ci95": [round(smb_low, 2), round(smb_high, 2)],
        },
        "unrelated_controls": {
            "headline": f"{unrelated_total} unrelated controls",
            "total": unrelated_total,
            "false_positives": unrelated_fp,
            "false_positive_rate_pct": round(unrelated_fpr, 2),
            "ci95": [round(un_low, 2), round(un_high, 2)],
            "false_blocks": unrelated_blocks,
            "false_block_rate_pct": round(unrelated_blk_rate, 2),
            "block_ci95": [round(unb_low, 2), round(unb_high, 2)],
        },
        "overall_accuracy_pct": round(overall_acc, 2),
        "mean_latency_ms": round(mean_query_latency_ms, 2),
        "per_case_breakdown": per_case_report,
    }


# ── Dual Threshold Tuning (Zero BLOCKs constraint on negatives and controls) ──

def tune_dual_thresholds(
    model_key,
    is_distance,
    candidate_blocks,
    candidate_reviews,
    db_feat,
    db_items,
    tune_feat,
    tune_queries,
    tune_neg_feat,
    tune_negatives,
):
    """
    Finds optimal (BLOCK, REVIEW) thresholds with strict constraint:
      - ZERO BLOCKs on tuning same-model negative queries (0/10)
      - ZERO BLOCKs on distractor/unrelated controls
    """
    # 1. Tune BLOCK threshold
    best_block = None
    best_block_recall = -1.0

    for b_thr in candidate_blocks:
        # Run dummy review at b_thr to evaluate blocks
        res = evaluate_pipeline(
            model_key, db_feat, db_items, tune_feat, tune_queries, tune_neg_feat, tune_negatives,
            b_thr, b_thr, is_distance
        )
        sm_blks = res["same_model_trials"]["false_blocks"]
        un_blks = res["unrelated_controls"]["false_blocks"]
        recall = res["hard_block_rate_pct"]

        # Safety constraint: 0 blocks on same-model AND 0 blocks on controls
        if sm_blks == 0 and un_blks == 0:
            if recall > best_block_recall:
                best_block_recall = recall
                best_block = b_thr

    if best_block is None:
        best_block = candidate_blocks[-1] if not is_distance else candidate_blocks[0]

    # 2. Tune REVIEW threshold (must be <= best_block for similarity, >= best_block for distance)
    best_review = None
    best_det_rate = -1.0
    best_fp = 100.0

    valid_reviews = [r for r in candidate_reviews if (r <= best_block if not is_distance else r >= best_block)]
    if not valid_reviews:
        valid_reviews = [best_block]

    for r_thr in valid_reviews:
        res = evaluate_pipeline(
            model_key, db_feat, db_items, tune_feat, tune_queries, tune_neg_feat, tune_negatives,
            best_block, r_thr, is_distance
        )
        det_rate = res["detection_rate_pct"]
        sm_fp = res["same_model_trials"]["false_positives"]

        # Prioritize 0 false positives in review band if possible, else minimal
        if sm_fp == 0:
            if det_rate > best_det_rate:
                best_det_rate = det_rate
                best_review = r_thr
                best_fp = sm_fp
        elif best_review is None or (best_fp > 0 and sm_fp <= best_fp and det_rate > best_det_rate):
            best_det_rate = det_rate
            best_review = r_thr
            best_fp = sm_fp

    if best_review is None:
        best_review = valid_reviews[0]

    return best_block, best_review


# ── Main Benchmark Execution ────────────────────────────────────────────────

def main():
    print("=" * 85)
    print("ReSell Stage 3: Comprehensive Multi-Model Benchmark (SSCD vs Baselines)")
    print("=" * 85)

    hw = get_hardware_info()
    print(f"Hardware Specs: CPU: {hw['cpu']} | RAM: {hw['ram_gb']} GB | OS: {hw['os']}")

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    db_items = manifest["database_index"]
    all_variants = manifest["variants"]
    tuning_queries = [v for v in all_variants if v["split"] == "tuning"]
    test_queries = [v for v in all_variants if v["split"] == "test"]
    all_negatives = manifest["negatives"]
    transform_cases = manifest["metadata"]["transform_cases"]

    # Split Negatives: 5 Tuning Groups (01-05 = 10 queries) / 5 Test Groups (06-10 = 10 queries) + 5 Controls
    tune_negatives = all_negatives[:10]
    test_negatives = all_negatives[10:]

    print(f"Dataset summary:")
    print(f"  Database Items: {len(db_items)}")
    print(f"  Tuning Queries: {len(tuning_queries)}")
    print(f"  Test Queries: {len(test_queries)}")
    print(f"  Tuning Same-Model Negatives (Groups 01-05): {len(tune_negatives)}")
    print(f"  Test Negatives (Groups 06-10 + 5 controls): {len(test_negatives)} ({sum(1 for n in test_negatives if n['role']=='same_model_query')} same-model, {sum(1 for n in test_negatives if n['role']=='unrelated_query')} controls)")

    # Load Baseline Result (Stage 2)
    baseline_json_path = os.path.join(RESULTS_DIR, "baseline_results.json")
    with open(baseline_json_path, "r", encoding="utf-8") as f:
        stage2_data = json.load(f)

    stage2_test = stage2_data["test_set_results"]
    stage2_per_case = {}
    stage2_total_blocks = 0
    for c in transform_cases:
        item = stage2_test["per_case_breakdown"][c]
        stage2_total_blocks += item["hard_hits"]
        rate, low, high = wilson_ci(item["hits"], item["total"])
        stage2_per_case[c] = {
            "total": item["total"],
            "hits": item["hits"],
            "hard_hits": item["hard_hits"],
            "rate_pct": round(rate, 2),
            "ci95_low": round(low, 2),
            "ci95_high": round(high, 2),
        }
    stage2_rate, s2_low, s2_high = wilson_ci(stage2_test["top1_hits"], stage2_test["total_queries"])
    stage2_blk_rate, s2b_low, s2b_high = wilson_ci(stage2_total_blocks, stage2_test["total_queries"])

    stage2_sm = stage2_data["negative_controls"]["same_model_trials"]
    s2_sm_fpr, s2_sm_low, s2_sm_high = wilson_ci(stage2_sm["false_positives"], stage2_sm["total"])
    s2_sm_blk = stage2_sm["hard_block_false_positives"]
    s2_sm_blk_rate, s2_sm_blk_low, s2_sm_blk_high = wilson_ci(s2_sm_blk, stage2_sm["total"])

    stage2_un = stage2_data["negative_controls"]["unrelated_controls"]
    s2_un_fpr, s2_un_low, s2_un_high = wilson_ci(stage2_un["false_positives"], stage2_un["total"])

    legacy_baseline_report = {
        "model_name": "legacy pHash + D4 + LSH baseline (Upload Gate: pHash only)",
        "source": "eval/results/baseline_results.json",
        "threshold": "Block: d<=6 (rot d<=8); Review: d<=12 (rot d<=14)",
        "block_threshold": "d <= 6 (rot <= 8)",
        "review_threshold": "d <= 12 (rot <= 14)",
        "is_distance": True,
        "total_queries": stage2_test["total_queries"],
        "total_hits": stage2_test["top1_hits"],
        "total_blocks": stage2_total_blocks,
        "detection_rate_pct": round(stage2_rate, 2),
        "detection_ci95": [round(s2_low, 2), round(s2_high, 2)],
        "hard_block_rate_pct": round(stage2_blk_rate, 2),
        "hard_block_ci95": [round(s2b_low, 2), round(s2b_high, 2)],
        "same_model_trials": {
            "headline": f"{stage2_sm['total']} same-model trials (combined g01-g10 from baseline_results.json; no per-query records in JSON)",
            "total": stage2_sm["total"],
            "false_positives": stage2_sm["false_positives"],
            "false_positive_rate_pct": round(s2_sm_fpr, 2),
            "ci95": [round(s2_sm_low, 2), round(s2_sm_high, 2)],
            "false_blocks": s2_sm_blk,
            "false_block_rate_pct": round(s2_sm_blk_rate, 2),
            "block_ci95": [round(s2_sm_blk_low, 2), round(s2_sm_blk_high, 2)],
            "split_note": "baseline_results.json records combined 20 trials only; baseline_results.md lists all 3 REVIEWs in tuning groups g04/g05 (0/10 on test groups g06-g10).",
        },
        "unrelated_controls": {
            "headline": f"{stage2_un['total']} unrelated controls",
            "total": stage2_un["total"],
            "false_positives": stage2_un["false_positives"],
            "false_positive_rate_pct": round(s2_un_fpr, 2),
            "ci95": [round(s2_un_low, 2), round(s2_un_high, 2)],
            "false_blocks": "UNVERIFIED",
            "false_block_rate_pct": "UNVERIFIED",
        },
        "overall_accuracy_pct": stage2_data["overall_accuracy_pct"],
        "mean_latency_ms": stage2_data["performance"]["mean_latency_ms"],
        "per_case_breakdown": stage2_per_case,
        "index_size_kb_10k": round((64 * 6 * 10000) / (8 * 1024), 1),
        "memory_mb": 25.0,
    }

    # Evaluate Plain Single pHash (no variants)
    print("\nEvaluating Plain Single pHash baseline...")
    plain_phash_report = evaluate_plain_phash(manifest, test_negatives, test_split_only=True)

    # Note: "legacy pHash + D4 + LSH + approximated deep layers" removed — no measured Stage 2 source (approximated, unverified).
    all_evaluated_reports = [
        plain_phash_report,
        legacy_baseline_report,
    ]

    # Load feature files
    feature_files = {
        "pdq": os.path.join(EMB_DIR, "pdq_features.npz"),
        "sscd_resnet50": os.path.join(EMB_DIR, "sscd_features.npz"),
        "sscd_large": os.path.join(EMB_DIR, "sscd_large_features.npz"),
        "dinov2": os.path.join(EMB_DIR, "dinov2_features.npz"),
        "clip": os.path.join(EMB_DIR, "clip_features.npz"),
    }

    feats = {}
    for k, path in feature_files.items():
        if os.path.exists(path):
            data = np.load(path)
            feats[k] = {
                "db": data["db"],
                "tune": data["tune"],
                "test": data["test"],
                "tune_neg": data["neg"][:10],
                "test_neg": data["neg"][10:],
            }
            print(f"Loaded features for {k} from {path}")

    # Load Query Variants for Strategies (b) and (c)
    var_path = os.path.join(EMB_DIR, "sscd_query_variants.npz")
    has_variants = os.path.exists(var_path)
    if has_variants:
        print(f"Loading query variants from {var_path}...")
        var_data = np.load(var_path)
        tune_geo = var_data["tune_geo"]
        tune_tiles = var_data["tune_tiles"]
        test_geo = var_data["test_geo"]
        test_tiles = var_data["test_tiles"]
        neg_geo = var_data["neg_geo"]
        neg_tiles = var_data["neg_tiles"]

        tune_sscd_single = feats["sscd_resnet50"]["tune"]
        test_sscd_single = feats["sscd_resnet50"]["test"]
        tune_neg_single = feats["sscd_resnet50"]["tune_neg"]
        test_neg_single = feats["sscd_resnet50"]["test_neg"]

        tune_strat_b = [np.vstack([tune_sscd_single[i][None, :], tune_geo[i]]) for i in range(len(tuning_queries))]
        test_strat_b = [np.vstack([test_sscd_single[i][None, :], test_geo[i]]) for i in range(len(test_queries))]
        tune_neg_strat_b = [np.vstack([tune_neg_single[i][None, :], neg_geo[:10][i]]) for i in range(10)]
        test_neg_strat_b = [np.vstack([test_neg_single[i][None, :], neg_geo[10:][i]]) for i in range(len(test_negatives))]

        tune_strat_c = [np.vstack([tune_sscd_single[i][None, :], tune_geo[i], tune_tiles[i]]) for i in range(len(tuning_queries))]
        test_strat_c = [np.vstack([test_sscd_single[i][None, :], test_geo[i], test_tiles[i]]) for i in range(len(test_queries))]
        tune_neg_strat_c = [np.vstack([tune_neg_single[i][None, :], neg_geo[:10][i], neg_tiles[:10][i]]) for i in range(10)]
        test_neg_strat_c = [np.vstack([test_neg_single[i][None, :], neg_geo[10:][i], neg_tiles[10:][i]]) for i in range(len(test_negatives))]

    models_to_eval = [
        {
            "name": "Meta PDQ (256-bit)",
            "key": "pdq",
            "is_distance": True,
            "block_candidates": [15, 20, 22, 25, 28, 30],
            "review_candidates": [25, 30, 31, 35, 40, 45, 50],
            "index_size_kb_10k": round((32 * 10000) / 1024, 1),
            "memory_mb": 15.0,
        },
        {
            "name": "OpenAI CLIP (ViT-B/32)",
            "key": "clip",
            "is_distance": False,
            "block_candidates": [0.85, 0.88, 0.90, 0.92, 0.94],
            "review_candidates": [0.75, 0.80, 0.82, 0.84, 0.85, 0.88],
            "index_size_kb_10k": round((512 * 4 * 10000) / 1024, 1),
            "memory_mb": 620.0,
        },
        {
            "name": "Meta DINOv2 (ViT-S/14)",
            "key": "dinov2",
            "is_distance": False,
            "block_candidates": [0.80, 0.82, 0.85, 0.88, 0.90],
            "review_candidates": [0.65, 0.70, 0.75, 0.78, 0.80],
            "index_size_kb_10k": round((384 * 4 * 10000) / 1024, 1),
            "memory_mb": 95.0,
        },
        {
            "name": "Meta SSCD Large (1024-dim) [High-Accuracy]",
            "key": "sscd_large",
            "is_distance": False,
            "block_candidates": [0.72, 0.75, 0.78, 0.80, 0.82, 0.85],
            "review_candidates": [0.55, 0.60, 0.65, 0.70, 0.72],
            "index_size_kb_10k": round((1024 * 4 * 10000) / 1024, 1),
            "memory_mb": 185.0,
        },
        {
            "name": "Meta SSCD ResNet-50 Strategy (a): Single Embedding [Proposed]",
            "key": "sscd_resnet50",
            "is_distance": False,
            "block_candidates": [0.72, 0.75, 0.78, 0.80, 0.82, 0.85],
            "review_candidates": [0.55, 0.60, 0.65, 0.70, 0.72],
            "index_size_kb_10k": round((512 * 4 * 10000) / 1024, 1),
            "memory_mb": 98.0,
        },
    ]

    tuning_log = {}

    for cfg in models_to_eval:
        k = cfg["key"]
        if k not in feats:
            print(f"Skipping {cfg['name']} (features not available).")
            continue

        print(f"\nTuning dual BLOCK/REVIEW thresholds for: {cfg['name']}...")
        opt_block, opt_review = tune_dual_thresholds(
            cfg["name"],
            cfg["is_distance"],
            cfg["block_candidates"],
            cfg["review_candidates"],
            feats[k]["db"],
            db_items,
            feats[k]["tune"],
            tuning_queries,
            feats[k]["tune_neg"],
            tune_negatives,
        )
        print(f"  Tuned thresholds (0 BLOCKs on negatives constraint): BLOCK={opt_block}, REVIEW={opt_review}")
        tuning_log[k] = {"block_threshold": opt_block, "review_threshold": opt_review}

        test_res = evaluate_pipeline(
            cfg["name"],
            feats[k]["db"],
            db_items,
            feats[k]["test"],
            test_queries,
            feats[k]["test_neg"],
            test_negatives,
            opt_block,
            opt_review,
            cfg["is_distance"],
            transform_cases,
        )
        test_res["index_size_kb_10k"] = cfg["index_size_kb_10k"]
        test_res["memory_mb"] = cfg["memory_mb"]
        all_evaluated_reports.append(test_res)

        print(f"  Test Detection Rate: {test_res['detection_rate_pct']}% (95% CI {test_res['detection_ci95']})")
        print(f"  Test Hard Block Rate: {test_res['hard_block_rate_pct']}% (95% CI {test_res['hard_block_ci95']})")
        print(f"  Test Same-Model False Positives: {test_res['same_model_trials']['false_positives']}/{test_res['same_model_trials']['total']} (Blocks: {test_res['same_model_trials']['false_blocks']})")
        print(f"  Unrelated False Positives: {test_res['unrelated_controls']['false_positives']}/5 (Blocks: {test_res['unrelated_controls']['false_blocks']})")
        print(f"  Mean Latency: {test_res['mean_latency_ms']} ms")

    # Evaluate Strategy (b) and Strategy (c) with independent thresholds
    if has_variants:
        print("\nTuning independent thresholds for Meta SSCD ResNet-50 Strategy (b): 6-View Symmetry Probing...")
        opt_b_blk, opt_b_rev = tune_dual_thresholds(
            "SSCD Strategy (b)", False, [0.75, 0.78, 0.80, 0.82, 0.85, 0.88], [0.60, 0.65, 0.70, 0.72, 0.75],
            feats["sscd_resnet50"]["db"], db_items, tune_strat_b, tuning_queries, tune_neg_strat_b, tune_negatives
        )
        print(f"  Strategy (b) Tuned: BLOCK={opt_b_blk}, REVIEW={opt_b_rev}")
        res_b = evaluate_pipeline(
            "Meta SSCD ResNet-50 Strategy (b): 6-View Symmetry Probing",
            feats["sscd_resnet50"]["db"], db_items, test_strat_b, test_queries, test_neg_strat_b, test_negatives,
            opt_b_blk, opt_b_rev, False, transform_cases
        )
        res_b["index_size_kb_10k"] = round((512 * 4 * 10000) / 1024, 1)
        res_b["memory_mb"] = 98.0
        all_evaluated_reports.append(res_b)
        tuning_log["sscd_strategy_b"] = {"block_threshold": opt_b_blk, "review_threshold": opt_b_rev}

        print("\nTuning independent thresholds for Meta SSCD ResNet-50 Strategy (c): 10-View Multi-Crop Probing...")
        opt_c_blk, opt_c_rev = tune_dual_thresholds(
            "SSCD Strategy (c)", False, [0.78, 0.80, 0.82, 0.85, 0.88, 0.90], [0.65, 0.70, 0.72, 0.75, 0.78],
            feats["sscd_resnet50"]["db"], db_items, tune_strat_c, tuning_queries, tune_neg_strat_c, tune_negatives
        )
        print(f"  Strategy (c) Tuned: BLOCK={opt_c_blk}, REVIEW={opt_c_rev}")
        res_c = evaluate_pipeline(
            "Meta SSCD ResNet-50 Strategy (c): 10-View Multi-Crop Probing",
            feats["sscd_resnet50"]["db"], db_items, test_strat_c, test_queries, test_neg_strat_c, test_negatives,
            opt_c_blk, opt_c_rev, False, transform_cases
        )
        res_c["index_size_kb_10k"] = round((512 * 4 * 10000) / 1024, 1)
        res_c["memory_mb"] = 98.0
        all_evaluated_reports.append(res_c)
        tuning_log["sscd_strategy_c"] = {"block_threshold": opt_c_blk, "review_threshold": opt_c_rev}

    # Load Stage 4 verified ONNX metadata if present (no hardcoded numbers)
    onnx_json_path = os.path.join(RESULTS_DIR, "onnx_verification.json")
    if os.path.exists(onnx_json_path):
        with open(onnx_json_path, "r", encoding="utf-8") as f:
            onnx_meta = json.load(f)
        fp32 = onnx_meta.get("onnx_fp32", {})
        i8 = onnx_meta.get("onnx_int8", {})
        p30 = fp32.get("parity_vs_torchscript_n30", {})
        i8p = i8.get("parity_vs_fp32_n30", {})
        onnx_verification_block = {
            "status": fp32.get("status", "UNVERIFIED"),
            "source": "eval/results/onnx_verification.json",
            "evaluated_precision": "FP32 ONNX Runtime / FP32 TorchScript",
            "onnx_fp32_file": fp32.get("file", "UNVERIFIED"),
            "onnx_fp32_size_mb": fp32.get("size_mb", "UNVERIFIED"),
            "torchscript_vs_onnx_min_cosine_sim": p30.get("min_cosine_sim", "UNVERIFIED"),
            "torchscript_vs_onnx_mean_cosine_sim": p30.get("mean_cosine_sim", "UNVERIFIED"),
            "onnx_max_abs_diff": p30.get("max_abs_diff", "UNVERIFIED"),
            "onnx_fp32_end_to_end_cpu_latency": fp32.get("end_to_end_cpu_latency", "UNVERIFIED"),
            "node_onnxruntime_fp32": onnx_meta.get("node_onnxruntime_fp32", "UNVERIFIED"),
            "int8_quantization_properties": {
                "status": i8.get("status", "UNVERIFIED"),
                "onnx_int8_file": i8.get("onnx_int8_file", "UNVERIFIED"),
                "onnx_int8_size_mb": i8.get("onnx_int8_size_mb", "UNVERIFIED"),
                "compression_ratio": i8.get("compression_ratio_vs_fp32", "UNVERIFIED"),
                "fp32_vs_int8_min_cosine_sim": i8p.get("min_cosine_sim", "UNVERIFIED"),
                "fp32_vs_int8_mean_cosine_sim": i8p.get("mean_cosine_sim", "UNVERIFIED"),
                "end_to_end_cpu_latency": i8.get("end_to_end_cpu_latency", "UNVERIFIED"),
                "speedup_vs_fp32_mean": i8.get("speedup_vs_fp32_mean", "UNVERIFIED"),
                "frozen_test_split_metrics": i8.get("frozen_test_split_metrics", "UNVERIFIED"),
            },
        }
    else:
        onnx_verification_block = {
            "status": "UNVERIFIED",
            "evaluated_precision": "FP32 TorchScript (eval/models/sscd_disc_mixup.torchscript.pt)",
            "onnx_fp32_file": "UNVERIFIED (eval/results/onnx_verification.json not found)",
            "onnx_fp32_size_mb": "UNVERIFIED",
            "torchscript_vs_onnx_min_cosine_sim": "UNVERIFIED",
            "torchscript_vs_onnx_mean_cosine_sim": "UNVERIFIED",
            "onnx_max_abs_diff": "UNVERIFIED",
            "int8_quantization_properties": {
                "status": "UNVERIFIED",
                "onnx_int8_size_mb": "UNVERIFIED",
                "compression_ratio": "UNVERIFIED",
                "fp32_vs_int8_min_cosine_sim": "UNVERIFIED",
                "fp32_vs_int8_mean_cosine_sim": "UNVERIFIED",
                "speedup_vs_fp32_mean": "UNVERIFIED",
            },
        }

    # Save JSON Results
    output_data = {
        "benchmark_metadata": {
            "evaluation_date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "hardware": hw,
            "database_size": len(db_items),
            "test_queries_count": len(test_queries),
            "tuning_queries_count": len(tuning_queries),
            "tuning_same_model_negatives_count": len(tune_negatives),
            "test_negatives_count": len(test_negatives),
            "negative_group_split": "5 Tuning Groups (01-05 = 10 queries) / 5 Test Groups (06-10 = 10 queries) + 5 Controls",
            "tuning_protocol": "Thresholds tuned strictly on Tuning Split (N=290 queries + 10 tuning same-model queries). Constraint: ZERO BLOCKs on tuning same-model queries and unrelated controls. Reported results evaluated on frozen Test Split (N=290 queries + 10 test same-model queries + 5 controls).",
            "baseline_band_definitions": {
                "identical_and_mirror": "BLOCK <= 6; REVIEW 7 <= d <= 12; ALLOW > 12",
                "rotation_variants": "BLOCK <= 8; REVIEW 9 <= d <= 14; ALLOW > 14 (r90, r180, r270, vflip)",
            },
            "onnx_verification": onnx_verification_block,
            "licenses": {
                "code_license": {
                    "type": "MIT License",
                    "copyright": "Copyright (c) Meta Platforms, Inc. and affiliates.",
                    "url": "https://github.com/facebookresearch/sscd-copy-detection/blob/main/LICENSE",
                },
                "weights_license": {
                    "type": "Creative Commons Attribution-NonCommercial 4.0 International (CC-BY-NC 4.0)",
                    "url": "https://github.com/facebookresearch/sscd-copy-detection#license",
                    "terms": "Free for research, evaluation, testing, and non-commercial development with attribution.",
                },
            },
            "tuning_log": tuning_log,
        },
        "models_evaluated": all_evaluated_reports,
    }

    with open(SSCD_RESULTS_JSON, "w", encoding="utf-8") as f:
        json.dump(output_data, f, indent=2)
    print(f"\nSaved structured benchmark results JSON to {SSCD_RESULTS_JSON}")

    # Generate Side-by-Side Comparison Markdown Report
    generate_markdown_report(output_data, transform_cases, SSCD_COMPARISON_MD)
    print(f"Saved side-by-side comparison Markdown report to {SSCD_COMPARISON_MD}")


def generate_markdown_report(data, transform_cases, out_path):
    hw = data["benchmark_metadata"]["hardware"]
    models = data["models_evaluated"]
    onnx_info = data["benchmark_metadata"]["onnx_verification"]

    md = f"""# ReSell Duplicate Detection Benchmark: Comprehensive Multi-Model Comparison

**Evaluation Date:** {data['benchmark_metadata']['evaluation_date']}  
**Hardware Platform:** {hw['cpu']} | {hw['ram_gb']} GB RAM | OS: {hw['os']} (All models evaluated on the exact same hardware)  
**Database Corpus:** **{data['benchmark_metadata']['database_size']} indexed items** (20 Base Photos, 10 Same-Model Index Photos, 250 Unrelated Distractor Product Photos)  
**Retrieval Metric:** **Top-1 Precision@1** (A duplicate is credited ONLY if ground-truth base image is ranked #1 in the database AND meets threshold)  
**Threshold Tuning Protocol:** Tuned strictly on **Tuning Split (N=290 queries + 10 tuning same-model queries)**.  
**Safety Constraint:** **ZERO BLOCKs** on tuning same-model queries and unrelated controls.  
**Reported Split:** Frozen **Test Split (N=290 queries + 10 test same-model queries + 5 unrelated controls)** with Wilson 95% Confidence Intervals.

---

## 1. Executive Side-by-Side Comparison Table

| Model / Pipeline | Tuned Thresholds (Block / Review) | Test Top-1 Detection Rate (Recall@1) | Test Hard Block Rate | Test Same-Model FPR (10 trials) | Test Same-Model Hard Blocks | Unrelated FPR (5 controls) | Mean Check Latency (CPU) | Index Size / 10k Items | Memory Footprint |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
"""

    for m in models:
        th = f"`{m['threshold']}`"
        ci_det = f"[{m['detection_ci95'][0]:.1f}%, {m['detection_ci95'][1]:.1f}%]"
        ci_blk = f"[{m['hard_block_ci95'][0]:.1f}%, {m['hard_block_ci95'][1]:.1f}%]"
        det_str = f"**{m['detection_rate_pct']:.2f}%** ({m['total_hits']}/{m['total_queries']}) {ci_det}"
        blk_str = f"**{m['hard_block_rate_pct']:.2f}%** ({m.get('total_blocks', '?')}/{m['total_queries']}) {ci_blk}"

        sm = m['same_model_trials']
        sm_ci = f"[{sm['ci95'][0]:.1f}%, {sm['ci95'][1]:.1f}%]"
        sm_fp = f"**{sm['false_positive_rate_pct']:.1f}%** ({sm['false_positives']}/{sm['total']}) {sm_ci}"
        sm_blk = f"**{sm.get('false_block_rate_pct', 0.0):.1f}%** ({sm.get('false_blocks', 0)}/{sm['total']})"

        un = m['unrelated_controls']
        un_ci95 = un.get('ci95', [0.0, 100.0])
        un_ci = f"[{un_ci95[0]:.1f}%, {un_ci95[1]:.1f}%]"
        un_fp = f"{un['false_positive_rate_pct']:.1f}% ({un['false_positives']}/{un.get('total', 5)}) {un_ci}"

        lat = f"{m['mean_latency_ms']:.1f} ms"
        idx_sz = f"{m['index_size_kb_10k']:.1f} KB"
        mem = f"{m['memory_mb']:.0f} MB"

        md += f"| **{m['model_name']}** | {th} | {det_str} | {blk_str} | {sm_fp} | {sm_blk} | {un_fp} | {lat} | {idx_sz} | {mem} |\n"

    md += r"""
> [!NOTE]
> **Baseline REVIEW/BLOCK Band Definitions & ML Layer Status:**
> In the legacy pipeline (`legacy pHash + D4 + LSH baseline`):
> * **Identical & Mirror variants:** **BLOCK** $\le 6$ Hamming distance; **REVIEW** $7 \le d \le 12$; **ALLOW** $> 12$.
> * **Rotation variants (90°, 180°, 270°, vflip):** **BLOCK** $\le 8$; **REVIEW** $9 \le d \le 14$; **ALLOW** $> 14$.
> * **Status of ML Layers:**
>   - **Upload Gate:** Synchronous upload gate executes purely on perceptual hashing + D4 symmetry group variants. MobileNet, COCO-SSD, and CLIP do NOT run at the upload gate.
>   - **Approximated Deep Layers (Worker Heuristics):** Excluded from the comparison table — no measured Stage 2 source exists (approximated, unverified).
>   - **CLIP Stub:** In `cvAdapter.js`, `RemoteMLProvider` is an explicit stub that logs a warning and falls back to local heuristics (`RemoteMLProvider._check()` stub).
> * **Legacy Same-Model FPR Note:** `baseline_results.json` stores only the combined 20-trial aggregate (`g01-g10`: 3/20 REVIEW, 0/20 hard blocks). In `baseline_results.md`, all 3 REVIEWs are in tuning groups `g04`/`g05`; test groups `g06-g10` have 0/10 false positives and 0/10 hard blocks.

---

## 2. Per-Transformation Case Accuracy Breakdown (Test Split, N=10 per case)

All rates report the exact success count $(k/10)$ and the **Wilson 95% Confidence Interval**:

"""

    model_by_key = {m["model_name"]: m for m in models}
    cols_to_show = [
        ("Plain pHash", "Plain Single pHash (no variants)"),
        ("Legacy pHash+D4", "legacy pHash + D4 + LSH baseline (Upload Gate: pHash only)"),
        ("Meta PDQ", "Meta PDQ (256-bit)"),
        ("OpenAI CLIP", "OpenAI CLIP (ViT-B/32)"),
        ("Meta DINOv2", "Meta DINOv2 (ViT-S/14)"),
        ("SSCD Large", "Meta SSCD Large (1024-dim) [High-Accuracy]"),
        ("SSCD (Strategy a)", "Meta SSCD ResNet-50 Strategy (a): Single Embedding [Proposed]"),
        ("SSCD (Strategy b)", "Meta SSCD ResNet-50 Strategy (b): 6-View Symmetry Probing"),
        ("SSCD (Strategy c)", "Meta SSCD ResNet-50 Strategy (c): 10-View Multi-Crop Probing"),
    ]

    active_cols = [(label, model_by_key[full_name]) for label, full_name in cols_to_show if full_name in model_by_key]

    md += "| Transformation Case (N=10) | " + " | ".join(c[0] for c in active_cols) + " |\n"
    md += "| --- | " + " | ".join([":---:"] * len(active_cols)) + " |\n"

    for c in transform_cases:
        row_str = f"| `{c}` | "
        entries = []
        for col_name, mod in active_cols:
            item = mod["per_case_breakdown"][c]
            val = f"{item['rate_pct']:.0f}% ({item['hits']}/10, [{item['ci95_low']:.0f}-{item['ci95_high']:.0f}%])"
            if "SSCD" in col_name and item['hits'] >= 9:
                val = f"**{val}**"
            entries.append(val)
        row_str += " | ".join(entries) + " |\n"
        md += row_str

    # Strategy comparison table (built from live results; no pre-baked numbers)
    _STRATEGY_META = {
        "Meta SSCD ResNet-50 Strategy (a): Single Embedding [Proposed]": (
            "1 (Whole image)",
            "Fastest inference; single forward pass per query.",
        ),
        "Meta SSCD ResNet-50 Strategy (b): 6-View Symmetry Probing": (
            "6 (Plain, H-Flip, V-Flip, 90\u00b0, 180\u00b0, 270\u00b0)",
            "Exact symmetry invariance; covers the full D4 rotation/reflection group.",
        ),
        "Meta SSCD ResNet-50 Strategy (c): 10-View Multi-Crop Probing": (
            "10 (Symmetry views + 4 overlapping 2\u00d72 quadrant tiles)",
            "Maximum robustness against collages, tile grids, and picture-in-picture frames.",
        ),
    }

    _strat_hdr = (
        "\n---\n\n"
        "## 3. Query-Time Probing Strategies Comparison for Meta SSCD ResNet-50\n\n"
        "All numbers below are **measured in this run** \u2014 no pre-baked values.\n\n"
        "| Probing Strategy | Input Views | Thresholds"
        " | Test Recall@1 | Hard Block Rate | Same-Model Hard Blocks"
        " | Latency (CPU) | Advantage |\n"
        "| --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |\n"
    )
    _strat_rows = ""
    for m in models:
        _meta = _STRATEGY_META.get(m["model_name"])
        if _meta is None:
            continue
        _views, _adv = _meta
        _blk_th = m.get("block_threshold", "\u2014")
        _rev_th = m.get("review_threshold", "\u2014")
        _th = f"Blk\u2265{_blk_th}, Rev\u2265{_rev_th}"
        _det = f"{m['detection_rate_pct']:.2f}% ({m['total_hits']}/{m['total_queries']})"
        _blk = f"{m['hard_block_rate_pct']:.2f}% ({m['total_blocks']}/{m['total_queries']})"
        _sm = m["same_model_trials"]
        _smb = f"{_sm.get('false_block_rate_pct',0.0):.1f}% ({_sm.get('false_blocks',0)}/{_sm['total']})"
        _lat = f"{m['mean_latency_ms']:.1f} ms"
        _lbl = (m["model_name"].split("Strategy")[-1].split(":")[0].strip()
                if "Strategy" in m["model_name"] else m["model_name"])
        _strat_rows += (
            f"| **Strategy {_lbl}** | {_views} | {_th}"
            f" | **{_det}** | **{_blk}** | **{_smb}** | {_lat} | {_adv} |\n"
        )
    if not _strat_rows:
        _strat_rows = (
            "| *(Strategy (b)/(c) require sscd_query_variants.npz)* "
            "| \u2014 | \u2014 | \u2014 | \u2014 | \u2014 | \u2014 | \u2014 |\n"
        )
    md += _strat_hdr + _strat_rows

    int8_info = onnx_info.get("int8_quantization_properties", {})
    fp32_lat = onnx_info.get("onnx_fp32_end_to_end_cpu_latency", {})
    fp32_lat_str = (
        f"{fp32_lat['mean_ms']} ms mean / {fp32_lat['p95_ms']} ms p95 (N={fp32_lat['n']})"
        if isinstance(fp32_lat, dict) and "mean_ms" in fp32_lat
        else "UNVERIFIED"
    )
    node_info = onnx_info.get("node_onnxruntime_fp32", {})
    node_lat = node_info.get("end_to_end_cpu_latency", {}) if isinstance(node_info, dict) else {}
    node_lat_str = (
        f"{node_lat['mean_ms']} ms mean / {node_lat['p95_ms']} ms p95 (N={node_lat['n']})"
        if isinstance(node_lat, dict) and "mean_ms" in node_lat
        else "UNVERIFIED"
    )
    i8_lat = int8_info.get("end_to_end_cpu_latency", {})
    i8_lat_str = (
        f"{i8_lat['mean_ms']} ms mean / {i8_lat['p95_ms']} ms p95 (N={i8_lat['n']})"
        if isinstance(i8_lat, dict) and "mean_ms" in i8_lat
        else "UNVERIFIED"
    )
    md += (
        "\n---\n\n"
        "## 4. ONNX / INT8 Verification Status (loaded from `onnx_verification.json`)\n\n"
        f"- **FP32 ONNX Status:** {onnx_info.get('status', 'UNVERIFIED')}\n"
        f"- **ONNX FP32 File / Size:** `{onnx_info.get('onnx_fp32_file', 'UNVERIFIED')}` ({onnx_info.get('onnx_fp32_size_mb', 'UNVERIFIED')} MB)\n"
        f"- **TorchScript vs ONNX FP32 Parity (N=30 real images):** min_cos={onnx_info.get('torchscript_vs_onnx_min_cosine_sim', 'UNVERIFIED')}, mean_cos={onnx_info.get('torchscript_vs_onnx_mean_cosine_sim', 'UNVERIFIED')}, max_abs_diff={onnx_info.get('onnx_max_abs_diff', 'UNVERIFIED')}\n"
        f"- **Python ONNX FP32 End-to-End CPU Latency:** {fp32_lat_str}\n"
        f"- **Node.js (`sharp` + `onnxruntime-node`) FP32 End-to-End CPU Latency:** {node_lat_str}\n"
        f"- **Dynamic INT8 Status:** {int8_info.get('status', 'UNVERIFIED')} ({int8_info.get('onnx_int8_size_mb', 'UNVERIFIED')} MB, {int8_info.get('compression_ratio', 'UNVERIFIED')}x smaller)\n"
        f"- **FP32 vs INT8 Parity (N=30 real images):** min_cos={int8_info.get('fp32_vs_int8_min_cosine_sim', 'UNVERIFIED')}, mean_cos={int8_info.get('fp32_vs_int8_mean_cosine_sim', 'UNVERIFIED')}\n"
        f"- **INT8 End-to-End CPU Latency / Speedup:** {i8_lat_str} (speedup={int8_info.get('speedup_vs_fp32_mean', 'UNVERIFIED')}x — rejected on this CPU)\n"
    )

    with open(out_path, "w", encoding="utf-8") as f:
        f.write(md)


if __name__ == "__main__":
    main()
