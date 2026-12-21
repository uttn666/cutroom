#!/usr/bin/env python3
"""Cutroom ultra-fast offline ASR worker powered by sherpa-onnx + SenseVoiceSmall INT8 (Apache-2.0)."""
import argparse
import json
import os
import sys

import numpy as np
import sherpa_onnx
import soundfile as sf


def split_audio_chunks(samples: np.ndarray, sr: int, target_sec: float = 18.0, max_sec: float = 25.0):
    """Split long audio into <=25s windows, snapping cuts to the quietest 200ms frame nearby."""
    total = len(samples)
    if total <= int(max_sec * sr):
        return [(0, total)]
    chunks = []
    pos = 0
    win = int(0.2 * sr)
    while pos < total:
        end_max = min(total, pos + int(max_sec * sr))
        if end_max >= total:
            chunks.append((pos, total))
            break
        search_start = pos + int(target_sec * sr)
        best_pos = end_max
        best_energy = float("inf")
        for s in range(search_start, max(search_start + 1, end_max - win), win):
            seg = samples[s : s + win]
            energy = float(np.mean(seg * seg))
            if energy < best_energy:
                best_energy = energy
                best_pos = s + win // 2
        chunks.append((pos, best_pos))
        pos = best_pos
    return chunks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True, help="Path to 16kHz mono WAV")
    parser.add_argument("--model-dir", required=True, help="Dir containing model.int8.onnx and tokens.txt")
    parser.add_argument("--language", default="auto", help="auto, zh, ja, en, ko, yue")
    args = parser.parse_args()

    model_file = os.path.join(args.model_dir, "model.int8.onnx")
    tokens_file = os.path.join(args.model_dir, "tokens.txt")

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model_file,
        tokens=tokens_file,
        num_threads=2,
        sample_rate=16000,
        feature_dim=80,
        decoding_method="greedy_search",
        use_itn=True,
        language=args.language or "auto",
        debug=False,
    )

    samples, sr = sf.read(args.audio, dtype="float32")
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    if sr != 16000:
        raise ValueError(f"Expected 16kHz WAV, got {sr}Hz")

    duration = len(samples) / float(sr)
    chunks = split_audio_chunks(samples, sr)
    words = []
    segments = []

    for c_start, c_end in chunks:
        offset_sec = c_start / float(sr)
        chunk_dur = (c_end - c_start) / float(sr)
        stream = recognizer.create_stream()
        stream.accept_waveform(sr, samples[c_start:c_end])
        recognizer.decode_stream(stream)
        res = stream.result
        text = (res.text or "").strip()
        if text:
            segments.append({
                "start": round(offset_sec, 3),
                "end": round(offset_sec + chunk_dur, 3),
                "text": text,
            })

        tokens = list(getattr(res, "tokens", []) or [])
        timestamps = list(getattr(res, "timestamps", []) or [])
        for i, tok in enumerate(tokens):
            clean = tok.strip()
            if not clean:
                continue
            t0 = offset_sec + (float(timestamps[i]) if i < len(timestamps) else 0.0)
            t1 = offset_sec + (float(timestamps[i + 1]) if i + 1 < len(timestamps) else min(chunk_dur, t0 - offset_sec + 0.16))
            if t1 <= t0:
                t1 = t0 + 0.08
            words.append({
                "word": clean,
                "start": round(t0, 3),
                "end": round(t1, 3),
            })

    out = {
        "ok": True,
        "language": args.language or "auto",
        "duration": round(duration, 3),
        "segments": segments,
        "words": words,
    }
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stdout.buffer.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False).encode("utf-8"))
        sys.stdout.buffer.write(b"\n")
        sys.exit(1)
