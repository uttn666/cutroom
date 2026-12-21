#!/usr/bin/env python3
"""Cutroom local vocal/BGM separator using UVR MDX-Net Kim_Vocal_2.onnx (MIT, pure onnxruntime + numpy)."""
import argparse
import json
import sys
import wave

import numpy as np
import onnxruntime as ort

N_FFT = 7680
HOP = 1024
DIM_F = 3072
DIM_T = 256
COMPENSATE = 1.009


def read_wav_stereo_f32(path: str):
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
        stereo = np.stack([data, data], axis=0)
    else:
        stereo = data.reshape(-1, ch)[:, :2].T
    return stereo, sr


def write_wav_stereo_i16(path: str, audio: np.ndarray, sr: int) -> None:
    clipped = np.clip(audio.T, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def stft_pair(chunk_2xn: np.ndarray, window: np.ndarray) -> np.ndarray:
    """Compute centered STFT matching torch.stft(center=True, pad_mode='reflect') for 2-channel chunk."""
    pad = N_FFT // 2
    padded = np.pad(chunk_2xn, ((0, 0), (pad, pad)), mode="reflect")
    frames_l = np.lib.stride_tricks.sliding_window_view(padded[0], N_FFT)[::HOP][:DIM_T]
    frames_r = np.lib.stride_tricks.sliding_window_view(padded[1], N_FFT)[::HOP][:DIM_T]
    spec_l = np.fft.rfft(frames_l * window, n=N_FFT, axis=-1)[:, :DIM_F].T  # (DIM_F, DIM_T)
    spec_r = np.fft.rfft(frames_r * window, n=N_FFT, axis=-1)[:, :DIM_F].T
    return np.stack([spec_l.real, spec_l.imag, spec_r.real, spec_r.imag], axis=0).astype(np.float32)


def istft_pair(spec_4xft: np.ndarray, window: np.ndarray, out_len: int) -> np.ndarray:
    """Inverse STFT with overlap-add normalization for predicted 2-channel spectrogram."""
    n_bins = N_FFT // 2 + 1
    full_l = np.zeros((DIM_T, n_bins), dtype=np.complex64)
    full_r = np.zeros((DIM_T, n_bins), dtype=np.complex64)
    full_l[:, :DIM_F] = (spec_4xft[0] + 1j * spec_4xft[1]).T
    full_r[:, :DIM_F] = (spec_4xft[2] + 1j * spec_4xft[3]).T

    time_l = np.fft.irfft(full_l, n=N_FFT, axis=-1) * window
    time_r = np.fft.irfft(full_r, n=N_FFT, axis=-1) * window

    total_len = (DIM_T - 1) * HOP + N_FFT
    out = np.zeros((2, total_len), dtype=np.float32)
    win_sq = np.zeros(total_len, dtype=np.float32)
    w2 = window * window
    for t in range(DIM_T):
        s = t * HOP
        out[0, s : s + N_FFT] += time_l[t]
        out[1, s : s + N_FFT] += time_r[t]
        win_sq[s : s + N_FFT] += w2

    pad = N_FFT // 2
    valid = out[:, pad : pad + out_len]
    norm = np.maximum(win_sq[pad : pad + out_len], 1e-8)
    return valid / norm


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, help="44.1kHz stereo 16-bit PCM WAV")
    parser.add_argument("--vocals", required=True, help="Output vocals WAV")
    parser.add_argument("--bgm", required=True, help="Output instrumental/BGM WAV")
    parser.add_argument("--model", required=True, help="Path to Kim_Vocal_2.onnx")
    args = parser.parse_args()

    mix, sr = read_wav_stereo_f32(args.input)
    if sr != 44100:
        raise ValueError(f"Expected 44100Hz WAV, got {sr}Hz")
    n_samples = mix.shape[1]

    chunk_size = HOP * (DIM_T - 1)
    trim = N_FFT // 2
    gen_size = chunk_size - 2 * trim
    # Pad edges so every sample gets covered symmetrically with 50% overlap crossfade
    pad_left = trim
    pad_right = gen_size - (n_samples % gen_size) + trim
    padded = np.pad(mix, ((0, 0), (pad_left, pad_right)), mode="constant")

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    session = ort.InferenceSession(args.model, sess_options=opts, providers=["CPUExecutionProvider"])
    inp_name = session.get_inputs()[0].name

    window = np.hanning(N_FFT + 1)[:-1].astype(np.float32)  # periodic Hann matching PyTorch
    fade = np.ones(chunk_size, dtype=np.float32)
    ramp = np.linspace(0.0, 1.0, trim, dtype=np.float32)
    fade[:trim] = ramp
    fade[-trim:] = ramp[::-1]

    vocals_acc = np.zeros_like(padded, dtype=np.float32)
    weight_acc = np.zeros(padded.shape[1], dtype=np.float32)

    step = chunk_size // 2
    pos = 0
    chunk_count = 0
    while pos + chunk_size <= padded.shape[1]:
        chunk = padded[:, pos : pos + chunk_size]
        spec = stft_pair(chunk, window)
        pred = session.run(None, {inp_name: spec[np.newaxis, :, :, :]})[0][0]
        est = istft_pair(pred, window, chunk_size)
        vocals_acc[:, pos : pos + chunk_size] += est * fade
        weight_acc[pos : pos + chunk_size] += fade
        pos += step
        chunk_count += 1

    if pos < padded.shape[1] - chunk_size // 2 and padded.shape[1] >= chunk_size:
        p = padded.shape[1] - chunk_size
        chunk = padded[:, p : p + chunk_size]
        spec = stft_pair(chunk, window)
        pred = session.run(None, {inp_name: spec[np.newaxis, :, :, :]})[0][0]
        est = istft_pair(pred, window, chunk_size)
        vocals_acc[:, p : p + chunk_size] += est * fade
        weight_acc[p : p + chunk_size] += fade
        chunk_count += 1

    norm = np.maximum(weight_acc[pad_left : pad_left + n_samples], 1e-8)
    vocals = (vocals_acc[:, pad_left : pad_left + n_samples] / norm) * COMPENSATE
    bgm = mix - vocals

    write_wav_stereo_i16(args.vocals, vocals, sr)
    write_wav_stereo_i16(args.bgm, bgm, sr)

    rms_mix = float(np.sqrt(np.mean(mix * mix)))
    rms_voc = float(np.sqrt(np.mean(vocals * vocals)))
    rms_bgm = float(np.sqrt(np.mean(bgm * bgm)))
    out = {
        "ok": True,
        "duration": round(n_samples / float(sr), 3),
        "chunks": chunk_count,
        "rmsMix": round(rms_mix, 4),
        "rmsVocals": round(rms_voc, 4),
        "rmsBgm": round(rms_bgm, 4),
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
