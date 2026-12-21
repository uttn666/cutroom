import { type MediaAsset, rtFromSeconds } from '@cutroom/core';
import { getFfmpegPath, runBin, runBinBuffer } from './ffmpeg.js';

export interface AnalyzeOptions {
  detectSilence?: boolean;
  detectScenes?: boolean;
  detectBeats?: boolean;
  measureLoudness?: boolean;
  silenceNoiseDb?: number;
  silenceMinSec?: number;
  sceneThreshold?: number;
  waveformBins?: number;
}

export interface AnalyzeSummary {
  assetId: string;
  silenceCount: number;
  sceneCount: number;
  beatCount: number;
  integratedLufs?: number;
  waveformPeaks?: number[];
}

export async function analyzeMedia(asset: MediaAsset, options: AnalyzeOptions = {}): Promise<AnalyzeSummary> {
  const rate = asset.duration.rate;
  const doSilence = options.detectSilence !== false && asset.hasAudio;
  const doScenes = options.detectScenes !== false && asset.kind === 'video';
  const doBeats = options.detectBeats !== false && asset.hasAudio;
  const doLoudness = options.measureLoudness !== false && asset.hasAudio;

  if (doSilence) {
    const noiseDb = options.silenceNoiseDb ?? -35;
    const minSec = options.silenceMinSec ?? 0.35;
    const res = await runBin(getFfmpegPath(), [
      '-hide_banner', '-i', asset.path,
      '-af', `silencedetect=noise=${noiseDb}dB:d=${minSec}`,
      '-f', 'null', '-',
    ], { timeoutMs: 120000 });
    const silences: Array<{ start: ReturnType<typeof rtFromSeconds>; end: ReturnType<typeof rtFromSeconds> }> = [];
    let pendingStart: number | null = null;
    for (const line of res.stderr.split(/\r?\n/)) {
      const ms = line.match(/silence_start:\s*([0-9.]+)/);
      if (ms) pendingStart = parseFloat(ms[1]!);
      const me = line.match(/silence_end:\s*([0-9.]+)/);
      if (me && pendingStart !== null) {
        silences.push({ start: rtFromSeconds(pendingStart, rate), end: rtFromSeconds(parseFloat(me[1]!), rate) });
        pendingStart = null;
      }
    }
    asset.silences = silences;
  }

  if (doScenes) {
    const thr = options.sceneThreshold ?? 0.3;
    const res = await runBin(getFfmpegPath(), [
      '-hide_banner', '-i', asset.path,
      '-vf', `select='gt(scene,${thr})',showinfo`,
      '-an', '-f', 'null', '-',
    ], { timeoutMs: 120000 });
    const cuts = [0];
    for (const line of res.stderr.split(/\r?\n/)) {
      const m = line.match(/pts_time:\s*([0-9.]+)/);
      if (m) cuts.push(parseFloat(m[1]!));
    }
    const durSec = asset.duration.value / rate;
    if (durSec > cuts[cuts.length - 1]! + 0.05) cuts.push(durSec);
    asset.scenes = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      asset.scenes.push({
        id: `scn_${i + 1}`,
        start: rtFromSeconds(cuts[i]!, rate),
        end: rtFromSeconds(cuts[i + 1]!, rate),
        label: `镜头 ${i + 1}`,
      });
    }
  }

  if (doLoudness) {
    const res = await runBin(getFfmpegPath(), [
      '-hide_banner', '-i', asset.path,
      '-af', 'ebur128=framelog=quiet',
      '-f', 'null', '-',
    ], { timeoutMs: 120000 });
    const matches = [...res.stderr.matchAll(/I:\s*(-?[0-9.]+)\s*LUFS/g)];
    if (matches.length > 0) {
      asset.integratedLufs = parseFloat(matches[matches.length - 1]![1]!);
    }
  }

  let waveformPeaks: number[] | undefined;
  if (doBeats || options.waveformBins) {
    const sr = 8000;
    const pcm = await runBinBuffer(getFfmpegPath(), [
      '-hide_banner', '-v', 'error', '-i', asset.path,
      '-ac', '1', '-ar', String(sr), '-f', 's16le', '-',
    ], 120000);
    if (pcm.code === 0 && pcm.stdout.length >= 4) {
      const sampleCount = Math.floor(pcm.stdout.length / 2);
      // Beat/onset estimation on 20ms RMS windows using local positive flux
      if (doBeats) {
        const win = Math.floor(sr * 0.02);
        const energies: number[] = [];
        for (let i = 0; i + win <= sampleCount; i += win) {
          let sum = 0;
          for (let j = 0; j < win; j++) {
            const v = pcm.stdout.readInt16LE((i + j) * 2) / 32768;
            sum += v * v;
          }
          energies.push(Math.sqrt(sum / win));
        }
        const avg = energies.reduce((a, b) => a + b, 0) / (energies.length || 1);
        const beats: number[] = [];
        for (let i = 2; i < energies.length - 2; i++) {
          const localMean = (energies[i - 2]! + energies[i - 1]! + energies[i + 1]! + energies[i + 2]!) / 4;
          const flux = energies[i]! - localMean;
          const t = i * 0.02;
          if (flux > Math.max(0.06, avg * 0.65) && energies[i]! > energies[i - 1]! && energies[i]! >= energies[i + 1]!) {
            if (beats.length === 0 || t - beats[beats.length - 1]! >= 0.25) {
              beats.push(Number(t.toFixed(3)));
            }
          }
        }
        asset.beats = beats.map((t) => rtFromSeconds(t, rate));
      }
      if (options.waveformBins && options.waveformBins > 0) {
        const bins = options.waveformBins;
        const step = Math.max(1, Math.floor(sampleCount / bins));
        waveformPeaks = [];
        for (let b = 0; b < bins; b++) {
          let peak = 0;
          const start = b * step;
          const end = Math.min(sampleCount, start + step);
          for (let i = start; i < end; i++) {
            const v = Math.abs(pcm.stdout.readInt16LE(i * 2) / 32768);
            if (v > peak) peak = v;
          }
          waveformPeaks.push(Number(peak.toFixed(3)));
        }
      }
    }
  }

  return {
    assetId: asset.id,
    silenceCount: asset.silences.length,
    sceneCount: asset.scenes.length,
    beatCount: asset.beats.length,
    integratedLufs: asset.integratedLufs,
    waveformPeaks,
  };
}

export async function extractWaveform(filePath: string, bins: number = 120): Promise<number[]> {
  const sr = 4000;
  const pcm = await runBinBuffer(getFfmpegPath(), [
    '-hide_banner', '-v', 'error', '-i', filePath,
    '-ac', '1', '-ar', String(sr), '-f', 's16le', '-',
  ], 30000);
  if (pcm.code !== 0 || pcm.stdout.length < 2) return [];
  const sampleCount = Math.floor(pcm.stdout.length / 2);
  const step = Math.max(1, Math.floor(sampleCount / bins));
  const peaks: number[] = [];
  for (let b = 0; b < bins; b++) {
    let peak = 0;
    const start = b * step;
    const end = Math.min(sampleCount, start + step);
    for (let i = start; i < end; i++) {
      const v = Math.abs(pcm.stdout.readInt16LE(i * 2) / 32768);
      if (v > peak) peak = v;
    }
    peaks.push(Number(peak.toFixed(3)));
  }
  return peaks;
}
