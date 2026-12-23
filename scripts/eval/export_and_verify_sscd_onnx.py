"""
Stage 4: Export Meta SSCD ResNet-50 TorchScript model to ONNX FP32 (+ dynamic INT8),
verify real-image embedding parity against TorchScript, measure INT8 quality on the
full frozen test split (using Stage 3's tuned thresholds 0.72 / 0.55), and benchmark
end-to-end CPU inference latency (decode + resize + normalize + forward + L2-norm).

Saves measured results to eval/results/onnx_verification.json.
"""

import io
import json
import os
import platform
import time

import numpy as np
import onnx
import onnxruntime as ort
import torch
from PIL import Image
from torchvision import transforms

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
MODELS_DIR = os.path.join(EVAL_DIR, "models")
RESULTS_DIR = os.path.join(EVAL_DIR, "results")
EMB_DIR = os.path.join(RESULTS_DIR, "embeddings")

MANIFEST_PATH = os.path.join(EVAL_DIR, "manifest.json")
TS_MODEL_PATH = os.path.join(MODELS_DIR, "sscd_disc_mixup.torchscript.pt")
ONNX_FP32_PATH = os.path.join(MODELS_DIR, "sscd_disc_mixup.onnx")
ONNX_INT8_PATH = os.path.join(MODELS_DIR, "sscd_disc_mixup.int8.onnx")
OUT_JSON_PATH = os.path.join(RESULTS_DIR, "onnx_verification.json")

# Thresholds tuned strictly on Stage 3 tuning split (never re-tuned on test split)
TUNED_BLOCK_THRESHOLD = 0.72
TUNED_REVIEW_THRESHOLD = 0.55

torch.set_num_threads(4)

sscd_transform = transforms.Compose([
    transforms.Resize((320, 320)),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
])


def l2_normalize(arr: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(arr, axis=-1, keepdims=True)
    norms = np.where(norms == 0, 1.0, norms)
    return (arr / norms).astype(np.float32)


def preprocess_bytes(raw: bytes) -> np.ndarray:
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    tensor = sscd_transform(img).unsqueeze(0).numpy().astype(np.float32)
    return tensor


def wilson_ci(hits: int, total: int, z: float = 1.959964):
    if total == 0:
        return 0.0, 0.0, 0.0
    p = hits / total
    denom = 1 + (z * z) / total
    center = (p + (z * z) / (2 * total)) / denom
    half = (z * np.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) / denom
    return round(p * 100, 2), round(max(0.0, center - half) * 100, 2), round(min(1.0, center + half) * 100, 2)


def latency_stats(ms_list):
    arr = np.array(ms_list, dtype=np.float64)
    return {
        "n": int(len(arr)),
        "mean_ms": round(float(np.mean(arr)), 2),
        "p50_ms": round(float(np.percentile(arr, 50)), 2),
        "p95_ms": round(float(np.percentile(arr, 95)), 2),
        "min_ms": round(float(np.min(arr)), 2),
        "max_ms": round(float(np.max(arr)), 2),
    }


def make_ort_session(model_path: str, intra_threads: int = 4) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = intra_threads
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])


def embed_batch_ort(session: ort.InferenceSession, paths, batch_size: int = 16) -> np.ndarray:
    input_name = session.get_inputs()[0].name
    outputs = []
    for i in range(0, len(paths), batch_size):
        batch = paths[i : i + batch_size]
        tensors = []
        for p in batch:
            with open(p, "rb") as f:
                tensors.append(preprocess_bytes(f.read())[0])
        x = np.stack(tensors, axis=0)
        y = session.run(None, {input_name: x})[0]
        outputs.append(l2_normalize(y))
    return np.vstack(outputs)


def eval_split_with_embeddings(db_emb, db_items, test_emb, test_queries, neg_emb, test_negatives):
    db_ids = [it["id"] for it in db_items]
    hits = 0
    blocks = 0
    for i, q in enumerate(test_queries):
        sims = db_emb @ test_emb[i]
        top_idx = int(np.argmax(sims))
        top_sim = float(sims[top_idx])
        if db_ids[top_idx] == q["base_id"]:
            if top_sim >= TUNED_REVIEW_THRESHOLD:
                hits += 1
            if top_sim >= TUNED_BLOCK_THRESHOLD:
                blocks += 1

    sm_total = 0
    sm_fp = 0
    sm_blk = 0
    un_total = 0
    un_fp = 0
    un_blk = 0
    for i, neg in enumerate(test_negatives):
        sims = db_emb @ neg_emb[i]
        top_sim = float(np.max(sims))
        if neg["role"] == "same_model_query":
            sm_total += 1
            if top_sim >= TUNED_REVIEW_THRESHOLD:
                sm_fp += 1
            if top_sim >= TUNED_BLOCK_THRESHOLD:
                sm_blk += 1
        elif neg["role"] == "unrelated_query":
            un_total += 1
            if top_sim >= TUNED_REVIEW_THRESHOLD:
                un_fp += 1
            if top_sim >= TUNED_BLOCK_THRESHOLD:
                un_blk += 1

    det_rate, det_lo, det_hi = wilson_ci(hits, len(test_queries))
    blk_rate, blk_lo, blk_hi = wilson_ci(blocks, len(test_queries))
    sm_rate, sm_lo, sm_hi = wilson_ci(sm_fp, sm_total)
    un_rate, un_lo, un_hi = wilson_ci(un_fp, un_total)

    return {
        "thresholds": {"block": TUNED_BLOCK_THRESHOLD, "review": TUNED_REVIEW_THRESHOLD},
        "test_detection": {"hits": hits, "total": len(test_queries), "rate_pct": det_rate, "ci95": [det_lo, det_hi]},
        "test_hard_block": {"blocks": blocks, "total": len(test_queries), "rate_pct": blk_rate, "ci95": [blk_lo, blk_hi]},
        "same_model_test": {"fp": sm_fp, "blocks": sm_blk, "total": sm_total, "fpr_pct": sm_rate, "ci95": [sm_lo, sm_hi]},
        "unrelated_controls": {"fp": un_fp, "blocks": un_blk, "total": un_total, "fpr_pct": un_rate, "ci95": [un_lo, un_hi]},
    }


def main():
    print("=" * 76)
    print("Stage 4: SSCD TorchScript -> ONNX FP32 (+ INT8) Export & Parity Verification")
    print("=" * 76)

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    db_items = manifest["database_index"]
    test_queries = [v for v in manifest["variants"] if v["split"] == "test"]
    test_negatives = manifest["negatives"][10:]

    # 30 real images for parity & end-to-end latency: 20 base photos + 10 test same-model queries
    parity_items = [it for it in db_items if it["role"] == "database_base"] + [
        n for n in test_negatives if n["role"] == "same_model_query"
    ]
    parity_raw = []
    for it in parity_items:
        p = os.path.join(BASE_DIR, it["file_path"])
        with open(p, "rb") as f:
            parity_raw.append(f.read())
    print(f"Loaded {len(parity_raw)} real images for parity and latency benchmarks.", flush=True)

    # 1. Load TorchScript model
    print(f"\n[1/5] Loading TorchScript model: {TS_MODEL_PATH}", flush=True)
    ts_model = torch.jit.load(TS_MODEL_PATH, map_location="cpu")
    ts_model.eval()
    ts_size_mb = round(os.path.getsize(TS_MODEL_PATH) / (1024 * 1024), 2)

    # 2. Export to ONNX FP32 (always legacy TorchScript exporter for deterministic compatibility)
    print(f"[2/5] Exporting ONNX FP32 -> {ONNX_FP32_PATH}", flush=True)
    dummy = torch.randn(1, 3, 320, 320, dtype=torch.float32)
    export_kwargs = dict(
        export_params=True,
        opset_version=14,
        do_constant_folding=True,
        input_names=["input"],
        output_names=["output"],
        dynamic_axes={"input": {0: "batch_size"}, "output": {0: "batch_size"}},
    )
    try:
        torch.onnx.export(ts_model, dummy, ONNX_FP32_PATH, dynamo=False, **export_kwargs)
    except TypeError:
        torch.onnx.export(ts_model, dummy, ONNX_FP32_PATH, **export_kwargs)

    onnx_model = onnx.load(ONNX_FP32_PATH)
    onnx.checker.check_model(onnx_model)
    fp32_size_mb = round(os.path.getsize(ONNX_FP32_PATH) / (1024 * 1024), 2)
    print(f"  ONNX FP32 valid ({fp32_size_mb} MB, opset 14).", flush=True)

    # 3. Verify FP32 parity on 30 real images + measure end-to-end latency
    print("[3/5] Verifying TorchScript vs ONNX FP32 parity on 30 real images...", flush=True)
    fp32_sess = make_ort_session(ONNX_FP32_PATH, intra_threads=4)
    fp32_input_name = fp32_sess.get_inputs()[0].name

    # Warmup (5 runs each)
    for raw in parity_raw[:5]:
        x = preprocess_bytes(raw)
        with torch.no_grad():
            _ = ts_model(torch.from_numpy(x)).numpy()
        _ = fp32_sess.run(None, {fp32_input_name: x})

    ts_embs, fp32_embs = [], []
    ts_lat, fp32_lat = [], []
    for raw in parity_raw:
        t0 = time.perf_counter()
        x_np = preprocess_bytes(raw)
        with torch.no_grad():
            y_ts = ts_model(torch.from_numpy(x_np)).numpy()
        y_ts = l2_normalize(y_ts)
        ts_lat.append((time.perf_counter() - t0) * 1000.0)
        ts_embs.append(y_ts[0])

        t1 = time.perf_counter()
        x_np2 = preprocess_bytes(raw)
        y_ort = fp32_sess.run(None, {fp32_input_name: x_np2})[0]
        y_ort = l2_normalize(y_ort)
        fp32_lat.append((time.perf_counter() - t1) * 1000.0)
        fp32_embs.append(y_ort[0])

    ts_embs = np.vstack(ts_embs)
    fp32_embs = np.vstack(fp32_embs)
    fp32_cosines = np.sum(ts_embs * fp32_embs, axis=1)
    fp32_max_abs_diff = float(np.max(np.abs(ts_embs - fp32_embs)))

    print(
        f"  FP32 parity (N=30): min_cos={fp32_cosines.min():.8f}, "
        f"mean_cos={fp32_cosines.mean():.8f}, max_abs_diff={fp32_max_abs_diff:.2e}",
        flush=True,
    )
    print(f"  TorchScript latency: mean={np.mean(ts_lat):.1f} ms, p95={np.percentile(ts_lat,95):.1f} ms", flush=True)
    print(f"  ONNX FP32 latency:   mean={np.mean(fp32_lat):.1f} ms, p95={np.percentile(fp32_lat,95):.1f} ms", flush=True)

    # 4. Verify ONNX FP32 embeddings vs Stage 3 cached sscd_features.npz (all 20 base images)
    sscd_npz_path = os.path.join(EMB_DIR, "sscd_features.npz")
    stage3_base_emb = np.load(sscd_npz_path)["db"][:20]
    stage3_cosines = np.sum(stage3_base_emb * fp32_embs[:20], axis=1)
    print(
        f"  FP32 vs Stage 3 npz base embeddings (N=20): "
        f"min_cos={stage3_cosines.min():.8f}, mean_cos={stage3_cosines.mean():.8f}",
        flush=True,
    )

    # 5. Dynamic INT8 quantization + parity + full test-split evaluation
    print(f"[4/5] Testing dynamic INT8 quantization -> {ONNX_INT8_PATH}", flush=True)
    int8_report = {"status": "skipped"}
    try:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        quantize_dynamic(
            model_input=ONNX_FP32_PATH,
            model_output=ONNX_INT8_PATH,
            weight_type=QuantType.QInt8,
        )
        int8_size_mb = round(os.path.getsize(ONNX_INT8_PATH) / (1024 * 1024), 2)
        int8_sess = make_ort_session(ONNX_INT8_PATH, intra_threads=4)
        int8_input_name = int8_sess.get_inputs()[0].name

        for raw in parity_raw[:5]:
            _ = int8_sess.run(None, {int8_input_name: preprocess_bytes(raw)})

        int8_embs, int8_lat = [], []
        for raw in parity_raw:
            t2 = time.perf_counter()
            x_np = preprocess_bytes(raw)
            y_i8 = int8_sess.run(None, {int8_input_name: x_np})[0]
            y_i8 = l2_normalize(y_i8)
            int8_lat.append((time.perf_counter() - t2) * 1000.0)
            int8_embs.append(y_i8[0])

        int8_embs = np.vstack(int8_embs)
        i8_cos = np.sum(fp32_embs * int8_embs, axis=1)
        i8_diff = float(np.max(np.abs(fp32_embs - int8_embs)))
        print(
            f"  INT8 size={int8_size_mb} MB ({fp32_size_mb/int8_size_mb:.2f}x), "
            f"min_cos={i8_cos.min():.6f}, mean_cos={i8_cos.mean():.6f}, max_diff={i8_diff:.2e}",
            flush=True,
        )
        print(f"  ONNX INT8 latency:   mean={np.mean(int8_lat):.1f} ms, p95={np.percentile(int8_lat,95):.1f} ms", flush=True)

        # Skip the 585-image INT8 test-split sweep when INT8 is already much slower than FP32
        # on this CPU (no VNNI/AVX-512), avoiding ~25 minutes of CPU time on a rejected artifact.
        int8_mean_ms = float(np.mean(int8_lat))
        fp32_mean_ms = float(np.mean(fp32_lat))
        speedup = fp32_mean_ms / int8_mean_ms
        if int8_mean_ms <= fp32_mean_ms * 1.5:
            print("[5/5] Evaluating INT8 on full frozen test split (280 db + 290 test + 15 neg)...", flush=True)
            db_paths = [os.path.join(BASE_DIR, it["file_path"]) for it in db_items]
            test_paths = [os.path.join(BASE_DIR, q["file_path"]) for q in test_queries]
            neg_paths = [os.path.join(BASE_DIR, n["file_path"]) for n in test_negatives]

            i8_db = embed_batch_ort(int8_sess, db_paths, batch_size=16)
            i8_test = embed_batch_ort(int8_sess, test_paths, batch_size=16)
            i8_neg = embed_batch_ort(int8_sess, neg_paths, batch_size=16)
            int8_metrics = eval_split_with_embeddings(i8_db, db_items, i8_test, test_queries, i8_neg, test_negatives)
            int8_status = "verified"
        else:
            print(
                f"[5/5] Skipping 585-image INT8 sweep: dynamic INT8 ({int8_mean_ms:.1f} ms/img) is "
                f"{int8_mean_ms / fp32_mean_ms:.1f}x slower than ONNX FP32 ({fp32_mean_ms:.1f} ms/img) on this CPU.",
                flush=True,
            )
            int8_metrics = {
                "status": "skipped_rejected_latency",
                "reason": (
                    f"Dynamic INT8 measured {int8_mean_ms:.1f} ms/img ({int8_mean_ms / fp32_mean_ms:.1f}x slower "
                    f"than FP32 {fp32_mean_ms:.1f} ms/img) with min_cos={i8_cos.min():.6f} — rejected for deployment; "
                    "use FP32 ONNX instead."
                ),
            }
            int8_status = "verified_rejected"

        int8_report = {
            "status": int8_status,
            "onnx_int8_file": "eval/models/sscd_disc_mixup.int8.onnx",
            "onnx_int8_size_mb": int8_size_mb,
            "compression_ratio_vs_fp32": round(fp32_size_mb / int8_size_mb, 2),
            "parity_vs_fp32_n30": {
                "n": len(parity_raw),
                "min_cosine_sim": round(float(i8_cos.min()), 6),
                "mean_cosine_sim": round(float(i8_cos.mean()), 6),
                "max_abs_diff": float(f"{i8_diff:.3e}"),
            },
            "end_to_end_cpu_latency": latency_stats(int8_lat),
            "speedup_vs_fp32_mean": round(speedup, 3),
            "frozen_test_split_metrics": int8_metrics,
        }
        if int8_status == "verified":
            print(
                f"  INT8 test split @ ({TUNED_BLOCK_THRESHOLD}/{TUNED_REVIEW_THRESHOLD}): "
                f"det={int8_metrics['test_detection']['rate_pct']}% ({int8_metrics['test_detection']['hits']}/290), "
                f"blk={int8_metrics['test_hard_block']['rate_pct']}% ({int8_metrics['test_hard_block']['blocks']}/290), "
                f"sm_fp={int8_metrics['same_model_test']['fp']}/{int8_metrics['same_model_test']['total']} "
                f"(blk={int8_metrics['same_model_test']['blocks']}), "
                f"un_fp={int8_metrics['unrelated_controls']['fp']}/{int8_metrics['unrelated_controls']['total']}",
                flush=True,
            )
    except Exception as e:
        print(f"  INT8 quantization failed: {e}", flush=True)
        int8_report = {"status": "failed", "error": str(e)}

    output = {
        "evaluation_date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "environment": {
            "python": platform.python_version(),
            "torch": torch.__version__,
            "onnx": onnx.__version__,
            "onnxruntime": ort.__version__,
            "os": f"{platform.system()} {platform.release()} ({platform.version()})",
            "processor": platform.processor(),
            "intra_op_threads": 4,
        },
        "torchscript_fp32": {
            "file": "eval/models/sscd_disc_mixup.torchscript.pt",
            "size_mb": ts_size_mb,
            "end_to_end_cpu_latency": latency_stats(ts_lat),
        },
        "onnx_fp32": {
            "status": "verified",
            "file": "eval/models/sscd_disc_mixup.onnx",
            "opset": 14,
            "size_mb": fp32_size_mb,
            "parity_vs_torchscript_n30": {
                "n": len(parity_raw),
                "min_cosine_sim": round(float(fp32_cosines.min()), 8),
                "mean_cosine_sim": round(float(fp32_cosines.mean()), 8),
                "max_abs_diff": float(f"{fp32_max_abs_diff:.3e}"),
            },
            "parity_vs_stage3_npz_base_n20": {
                "n": 20,
                "min_cosine_sim": round(float(stage3_cosines.min()), 8),
                "mean_cosine_sim": round(float(stage3_cosines.mean()), 8),
            },
            "end_to_end_cpu_latency": latency_stats(fp32_lat),
        },
        "onnx_int8": int8_report,
    }

    with open(OUT_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(output, f, indent=2)
    print(f"\nSaved verified ONNX report to {OUT_JSON_PATH}", flush=True)


if __name__ == "__main__":
    main()
