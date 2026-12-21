#!/usr/bin/env python3
"""Cutroom offline ASR worker powered by faster-whisper (zero cloud, zero VIP)."""
import argparse
import json
import os
import sys

# Avoid CTranslate2 Intel MKL arena over-allocation failures on memory-constrained Windows laptops
os.environ.setdefault("CT2_USE_MKL", "0")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True, help="Path to 16kHz mono WAV")
    parser.add_argument("--model", required=True, help="Model size name or local snapshot dir")
    parser.add_argument("--language", default="", help="Optional ISO code: zh, ja, en")
    parser.add_argument("--hotwords", default="", help="Comma-separated anime/character names")
    parser.add_argument("--device", default="cpu", help="cpu or cuda")
    parser.add_argument("--compute-type", default="int8", help="int8 or float16")
    parser.add_argument("--local-only", action="store_true", help="Never download from HuggingFace")
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    model = WhisperModel(
        args.model,
        device=args.device,
        compute_type=args.compute_type,
        cpu_threads=2,
        num_workers=1,
        local_files_only=args.local_only,
    )

    kwargs = {
        "word_timestamps": True,
        "vad_filter": True,
        "beam_size": 3,
    }
    if args.language:
        kwargs["language"] = args.language
    if args.hotwords.strip():
        kwargs["initial_prompt"] = args.hotwords.strip()

    segments_iter, info = model.transcribe(args.audio, **kwargs)

    words = []
    segments = []
    for seg in segments_iter:
        seg_text = (seg.text or "").strip()
        if seg_text:
            segments.append({
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": seg_text,
            })
        if seg.words:
            for w in seg.words:
                txt = (w.word or "").strip()
                if not txt:
                    continue
                words.append({
                    "word": txt,
                    "start": round(float(w.start), 3),
                    "end": round(max(float(w.start) + 0.04, float(w.end)), 3),
                })

    out = {
        "ok": True,
        "language": getattr(info, "language", args.language or "unknown"),
        "duration": round(float(getattr(info, "duration", 0.0)), 3),
        "segments": segments,
        "words": words,
    }
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        err = {"ok": False, "error": str(exc)}
        sys.stdout.buffer.write(json.dumps(err, ensure_ascii=False).encode("utf-8"))
        sys.stdout.buffer.write(b"\n")
        sys.exit(1)
