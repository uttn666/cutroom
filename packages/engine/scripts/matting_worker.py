#!/usr/bin/env python3
"""Cutroom local anime/character matting worker using onnxruntime + cv2 (zero VIP, zero torch)."""
import argparse
import json
import sys

import cv2
import numpy as np
import onnxruntime as ort


def preprocess_isnet(img_bgr: np.ndarray, size: int = 1024) -> np.ndarray:
    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    resized = cv2.resize(rgb, (size, size), interpolation=cv2.INTER_LINEAR).astype(np.float32)
    max_val = float(resized.max()) if resized.size else 1.0
    if max_val > 0:
        resized /= max_val
    # ISNet normalization (matches rembg isnet-anime)
    mean = np.array([0.5, 0.5, 0.5], dtype=np.float32)
    std = np.array([1.0, 1.0, 1.0], dtype=np.float32)
    norm = (resized - mean) / std
    return np.transpose(norm, (2, 0, 1))[np.newaxis, :, :, :].astype(np.float32)


def read_image_unicode(path: str) -> np.ndarray:
    # cv2.imread fails on Chinese Windows paths; np.fromfile + cv2.imdecode handles Unicode reliably.
    # Normalize 16-bit PNGs (e.g. extracted from 10-bit HEVC anime MKV) down to 8-bit BGR.
    raw = np.fromfile(path, dtype=np.uint8)
    img = cv2.imdecode(raw, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError(f"Failed to decode image: {path}")
    if img.dtype == np.uint16:
        img = (img / 257.0).clip(0, 255).astype(np.uint8)
    elif img.dtype != np.uint8:
        img = np.clip(img, 0, 255).astype(np.uint8)
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    elif img.shape[2] == 4:
        img = cv2.cvtColor(img, cv2.COLOR_BGRA2BGR)
    return img


def write_png_unicode(path: str, img_bgra: np.ndarray) -> None:
    ok, buf = cv2.imencode(".png", img_bgra)
    if not ok:
        raise RuntimeError("Failed to encode PNG output")
    buf.tofile(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--feather", type=float, default=0.0, help="0..1 mask blur feather")
    parser.add_argument("--edge", type=int, default=0, help="-10..10 erode/dilate px")
    args = parser.parse_args()

    img_bgr = read_image_unicode(args.input)
    orig_h, orig_w = img_bgr.shape[:2]

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    session = ort.InferenceSession(args.model, sess_options=opts, providers=["CPUExecutionProvider"])

    inp_meta = session.get_inputs()[0]
    shape = inp_meta.shape
    size = int(shape[2]) if len(shape) >= 4 and isinstance(shape[2], int) and shape[2] > 0 else 1024

    tensor = preprocess_isnet(img_bgr, size=size)
    outputs = session.run(None, {inp_meta.name: tensor})
    pred = np.squeeze(outputs[0]).astype(np.float32)
    if pred.ndim > 2:
        pred = pred[0]

    # Sigmoid fallback if model outputs raw logits (e.g. some BiRefNet exports)
    pmin, pmax = float(pred.min()), float(pred.max())
    if pmin < -0.1 or pmax > 1.1:
        pred = 1.0 / (1.0 + np.exp(-np.clip(pred, -20.0, 20.0)))
    else:
        denom = max(1e-6, pmax - pmin)
        pred = (pred - pmin) / denom

    mask = cv2.resize(pred, (orig_w, orig_h), interpolation=cv2.INTER_LINEAR)
    mask_u8 = np.clip(mask * 255.0, 0, 255).astype(np.uint8)

    if args.edge != 0:
        k = max(1, min(10, abs(int(args.edge)))) * 2 + 1
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
        mask_u8 = cv2.dilate(mask_u8, kernel) if args.edge > 0 else cv2.erode(mask_u8, kernel)

    if args.feather > 0.01:
        rad = max(1, int(args.feather * 25)) * 2 + 1
        mask_u8 = cv2.GaussianBlur(mask_u8, (rad, rad), 0)

    out_bgra = np.dstack([img_bgr, mask_u8])
    write_png_unicode(args.output, out_bgra)

    sys.stdout.buffer.write(json.dumps({"ok": True, "width": orig_w, "height": orig_h, "output": args.output}, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stdout.buffer.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False).encode("utf-8"))
        sys.stdout.buffer.write(b"\n")
        sys.exit(1)
