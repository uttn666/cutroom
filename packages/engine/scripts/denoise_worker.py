#!/usr/bin/env python3
"""Cutroom local neural audio denoiser using DeepFilterNet3 ONNX via deepfilter-stream (MIT/Apache-2.0)."""
import argparse
import json
import os
import sys
import wave

import numpy as np


def read_wav_f32(path: str):
    with wave.open(path, "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    if sw != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got {sw * 8}-bit")
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch == 1:
        return data[np.newaxis, :], sr
    return data.reshape(-1, ch)[:, :2].T, sr


def write_wav_i16(path: str, audio: np.ndarray, sr: int) -> None:
    ch = audio.shape[0]
    clipped = np.clip(audio.T, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(ch)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, help="Input 48kHz 16-bit PCM WAV")
    parser.add_argument("--output", required=True, help="Output denoised WAV")
    parser.add_argument("--model-dir", required=True, help="Folder containing denoiser_model.onnx, initial_states.npz, meta.json")
    parser.add_argument("--strength", type=float, default=0.85, help="0..1 denoise strength (maps to atten_lim_db)")
    args = parser.parse_args()

    # Force DeepFilterNet3 asset loading strictly from Cutroom's local models/deepfilternet directory
    os.environ["DEEPFILTER_STREAM_MODEL_DIR"] = args.model_dir
    from deepfilter_stream import DeepFilterModel

    audio, sr = read_wav_f32(args.input)
    n_ch, n_samples = audio.shape
    strength = max(0.0, min(1.0, float(args.strength)))
    atten_lim_db = None if strength >= 0.98 else round(4.0 + strength * 26.0, 2)

    model = DeepFilterModel(intra_op_num_threads=2, inter_op_num_threads=1)
    # DeepFilterNet3 (512-sample frame) has 3 frames (32 ms / 1536 samples) of lookahead latency
    latency = model.frame_size * 3 if sr == model.sample_rate else int(round(sr * 0.032))
    block = max(4800, sr * 2)
    out_chans = []
    for c in range(n_ch):
        stream = model.new_stream(atten_lim_db=atten_lim_db)
        sig = np.pad(audio[c], (0, latency), mode="constant")
        chunks = []
        for s in range(0, sig.size, block):
            y = stream.process(sig[s : s + block], sr=sr)
            if y.size:
                chunks.append(y)
        tail = stream.flush()
        if tail.size:
            chunks.append(tail)
        merged = np.concatenate(chunks) if chunks else np.zeros(n_samples + latency, dtype=np.float32)
        if merged.size >= latency + n_samples:
            merged = merged[latency : latency + n_samples]
        elif merged.size > latency:
            merged = np.pad(merged[latency:], (0, n_samples - (merged.size - latency)))
        else:
            merged = np.zeros(n_samples, dtype=np.float32)
        out_chans.append(merged.astype(np.float32))

    denoised = np.stack(out_chans, axis=0)
    write_wav_i16(args.output, denoised, sr)

    rms_in = float(np.sqrt(np.mean(audio * audio)))
    rms_out = float(np.sqrt(np.mean(denoised * denoised)))
    att_db = float(20.0 * np.log10(max(rms_out, 1e-7) / max(rms_in, 1e-7))) if rms_in > 1e-7 else 0.0
    res = {
        "ok": True,
        "duration": round(n_samples / float(sr), 3),
        "channels": n_ch,
        "sampleRate": sr,
        "attenLimDb": atten_lim_db,
        "rmsIn": round(rms_in, 4),
        "rmsOut": round(rms_out, 4),
        "rmsDeltaDb": round(att_db, 2),
    }
    sys.stdout.buffer.write(json.dumps(res, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stdout.buffer.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False).encode("utf-8"))
        sys.stdout.buffer.write(b"\n")
        sys.exit(1)
