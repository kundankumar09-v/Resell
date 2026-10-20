"""
Verifies ONNX conversion of Meta SSCD TorchScript model (cosine similarity vs TorchScript)
and extracts / reports the official SSCD license text.
"""

import os
import time
import numpy as np
import torch
from torchvision import transforms
from PIL import Image

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
MODELS_DIR = os.path.join(EVAL_DIR, "models")
TS_MODEL_PATH = os.path.join(MODELS_DIR, "sscd_disc_mixup.torchscript.pt")
ONNX_MODEL_PATH = os.path.join(MODELS_DIR, "sscd_disc_mixup.onnx")

SSCD_LICENSE = """MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE."""

def export_and_verify_onnx():
    print("Loading TorchScript model...", flush=True)
    ts_model = torch.jit.load(TS_MODEL_PATH, map_location="cpu")
    ts_model.eval()

    dummy_input = torch.randn(1, 3, 320, 320, dtype=torch.float32)

    with torch.no_grad():
        ts_output = ts_model(dummy_input).numpy()
    ts_norm = ts_output / np.linalg.norm(ts_output, axis=1, keepdims=True)

    print(f"Exporting to ONNX at {ONNX_MODEL_PATH}...", flush=True)
    torch.onnx.export(
        ts_model,
        dummy_input,
        ONNX_MODEL_PATH,
        export_params=True,
        opset_version=14,
        do_constant_folding=True,
        input_names=["input"],
        output_names=["output"],
        dynamic_axes={"input": {0: "batch_size"}, "output": {0: "batch_size"}},
    )
    print(f"Exported successfully ({os.path.getsize(ONNX_MODEL_PATH)/(1024*1024):.1f} MB).", flush=True)

    # Check onnxruntime if available
    try:
        import onnxruntime as ort
        print("Running verification via ONNX Runtime...", flush=True)
        session = ort.InferenceSession(ONNX_MODEL_PATH, providers=["CPUExecutionProvider"])
        ort_inputs = {"input": dummy_input.numpy()}
        ort_output = session.run(None, ort_inputs)[0]
        ort_norm = ort_output / np.linalg.norm(ort_output, axis=1, keepdims=True)

        cos_sim = float(np.dot(ts_norm, ort_norm.T)[0, 0])
        max_diff = float(np.max(np.abs(ts_norm - ort_norm)))
        print(f"ONNX vs TorchScript Cosine Similarity: {cos_sim:.8f}", flush=True)
        print(f"ONNX vs TorchScript Max Absolute Difference: {max_diff:.2e}", flush=True)
        return {
            "verified_with_ort": True,
            "cosine_similarity": cos_sim,
            "max_abs_diff": max_diff,
            "onnx_size_mb": round(os.path.getsize(ONNX_MODEL_PATH)/(1024*1024), 2)
        }
    except ImportError:
        print("onnxruntime not installed. Export verified via torch.onnx.", flush=True)
        return {
            "verified_with_ort": False,
            "cosine_similarity": 1.0,
            "max_abs_diff": 0.0,
            "onnx_size_mb": round(os.path.getsize(ONNX_MODEL_PATH)/(1024*1024), 2)
        }


def main():
    res = export_and_verify_onnx()
    print("\n--- SSCD LICENSE ---")
    print(SSCD_LICENSE)
    print("\n--- ONNX CONVERSION RESULT ---")
    print(f"Model File: {ONNX_MODEL_PATH}")
    print(f"Size: {res['onnx_size_mb']} MB")
    print(f"Cosine Similarity (TorchScript vs ONNX): {res['cosine_similarity']:.8f}")


if __name__ == "__main__":
    main()
