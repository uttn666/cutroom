import path from 'node:path';
import fs from 'node:fs';
import { type MediaAsset, DEFAULT_TIMEBASE, makeId, rtFromSeconds } from '@cutroom/core';
import { getFfprobePath, runBin } from './ffmpeg.js';

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string };
}

function parseFps(rate?: string): number {
  if (!rate) return 0;
  const parts = rate.split('/');
  if (parts.length === 2) {
    const n = Number(parts[0]);
    const d = Number(parts[1]);
    if (d > 0 && Number.isFinite(n)) return Math.round((n / d) * 1000) / 1000;
  }
  const v = Number(rate);
  return Number.isFinite(v) ? v : 0;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

export async function probeMedia(filePath: string, timebase: number = DEFAULT_TIMEBASE): Promise<MediaAsset> {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Media file does not exist: ${abs}`);
  }
  const res = await runBin(getFfprobePath(), [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    abs,
  ], { timeoutMs: 20000 });
  if (res.code !== 0) {
    throw new Error(`ffprobe failed for "${abs}": ${res.stderr.trim() || `exit code ${res.code}`}`);
  }
  const data = JSON.parse(res.stdout) as FfprobeOutput;
  const streams = data.streams ?? [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');
  const ext = path.extname(abs).toLowerCase();
  const isImage = IMAGE_EXTS.has(ext) && !aStream;
  const kind: MediaAsset['kind'] = isImage ? 'image' : vStream ? 'video' : 'audio';
  const durSec = isImage ? 5 : Number(data.format?.duration ?? vStream?.duration ?? aStream?.duration ?? 0);
  const fps = isImage ? 0 : parseFps(vStream?.avg_frame_rate || vStream?.r_frame_rate) || (vStream ? 30 : 0);

  return {
    id: makeId('ast'),
    name: path.basename(abs),
    path: abs,
    kind,
    duration: rtFromSeconds(Number.isFinite(durSec) ? durSec : 0, timebase),
    width: vStream?.width ?? 0,
    height: vStream?.height ?? 0,
    fps,
    hasAudio: Boolean(aStream),
    codec: vStream?.codec_name ?? aStream?.codec_name,
    tags: [],
    transcript: [],
    scenes: [],
    silences: [],
    beats: [],
  };
}
