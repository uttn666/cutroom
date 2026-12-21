import fs from 'node:fs';
import path from 'node:path';
import { type Clip, type CutroomProject, clipEnd, rtToSeconds } from '@cutroom/core';
import { exportProject } from './export.js';
import { getFfmpegPath, runBin } from './ffmpeg.js';

export interface InspectResult {
  imagePaths: string[];
  mode: 'single' | 'contact-sheet' | 'effect-diff';
  timestamps: number[];
  notes?: string;
}

function buildQuickColorFilter(clip: Clip): string[] {
  const f: string[] = [];
  const c = clip.color;
  if (c.brightness || c.contrast || c.saturation) {
    f.push(`eq=brightness=${c.brightness.toFixed(3)}:contrast=${(1 + c.contrast).toFixed(3)}:saturation=${Math.max(0, 1 + c.saturation).toFixed(3)}`);
  }
  if (c.temperature || c.tint) {
    f.push(`colorbalance=rs=${(c.temperature * 0.25).toFixed(3)}:bs=${(-c.temperature * 0.25).toFixed(3)}:gs=${(c.tint * 0.25).toFixed(3)}`);
  }
  if (c.blur > 0) {
    const r = Math.max(1, Math.round(c.blur * 12));
    f.push(`boxblur=${r}:1`);
  }
  if (c.sharpness > 0) {
    f.push(`unsharp=5:5:${(c.sharpness * 2).toFixed(2)}`);
  }
  if (c.vignette > 0) {
    f.push(`vignette=angle=${(Math.PI / 5 + c.vignette * 0.5).toFixed(3)}`);
  }
  if (clip.chromaKey.enabled) {
    const hex = clip.chromaKey.color.replace('#', '0x');
    f.push(`chromakey=${hex}:${clip.chromaKey.similarity.toFixed(2)}:${clip.chromaKey.smoothness.toFixed(2)}`);
  }
  return f;
}

/**
 * Non-intrusive frame extractor: pulls frames directly from source assets or
 * timeline timestamps WITHOUT moving the Studio UI playhead (OpenReel pattern).
 */
export async function inspectFrames(
  project: CutroomProject,
  outDir: string,
  options: {
    assetId?: string;
    timestamps?: number[];
    rangeStart?: number;
    rangeEnd?: number;
    count?: number;
    mode?: 'single' | 'contact-sheet' | 'effect-diff';
    maxWidth?: number;
    composite?: boolean; // when true (default for timeline mode), renders full layers + PIP + subtitles
  },
): Promise<InspectResult> {
  fs.mkdirSync(outDir, { recursive: true });
  const mode = options.mode ?? 'contact-sheet';
  const maxWidth = Math.min(1280, Math.max(160, options.maxWidth ?? 640));

  let times: number[] = [];
  if (options.timestamps?.length) {
    times = options.timestamps.slice(0, mode === 'effect-diff' ? 4 : 9);
  } else {
    const start = options.rangeStart ?? 0;
    const end = options.rangeEnd ?? Math.max(start + 1, ...project.clips.map((c) => rtToSeconds(clipEnd(c))), 1);
    const count = Math.min(mode === 'effect-diff' ? 4 : 9, Math.max(1, options.count ?? 6));
    times = Array.from({ length: count }, (_, i) =>
      count === 1 ? start : Number((start + ((end - start) * i) / (count - 1)).toFixed(3)),
    );
  }

  const resolveAt = (t: number): { path: string; srcTime: number; clip?: Clip } | null => {
    if (options.assetId) {
      const a = project.assets.find((x) => x.id === options.assetId);
      if (!a) return null;
      return { path: a.path, srcTime: Math.max(0, t) };
    }
    const candidates = project.clips
      .filter((c) => (c.kind === 'video' || c.kind === 'image') && c.assetId && t >= rtToSeconds(c.start) && t < rtToSeconds(clipEnd(c)))
      .sort((a, b) => {
        const ta = project.tracks.find((tr) => tr.id === a.trackId)?.order ?? 0;
        const tb = project.tracks.find((tr) => tr.id === b.trackId)?.order ?? 0;
        return tb - ta;
      });
    const top = candidates[0];
    if (!top || !top.assetId) return null;
    const asset = project.assets.find((x) => x.id === top.assetId);
    if (!asset) return null;
    const local = top.freezeFrame ? 0 : (t - rtToSeconds(top.start)) * top.speed;
    return { path: asset.path, srcTime: Math.max(0, rtToSeconds(top.sourceIn) + local), clip: top };
  };

  if (mode === 'effect-diff') {
    const outPaths: string[] = [];
    for (let i = 0; i < times.length; i++) {
      const t = times[i]!;
      const resolved = resolveAt(t);
      if (!resolved) continue;
      const filters = resolved.clip ? buildQuickColorFilter(resolved.clip) : [];
      const outFile = path.join(outDir, `diff_${i}_${Date.now()}.jpg`);
      const fc = filters.length > 0
        ? `[0:v]scale=${Math.floor(maxWidth / 2)}:-2,split=2[a][b];[b]${filters.join(',')}[bp];[a][bp]hstack=inputs=2`
        : `[0:v]scale=${Math.floor(maxWidth / 2)}:-2,split=2[a][b];[a][b]hstack=inputs=2`;
      const res = await runBin(getFfmpegPath(), [
        '-y', '-hide_banner', '-ss', String(resolved.srcTime), '-i', resolved.path,
        '-frames:v', '1', '-filter_complex', fc, '-q:v', '3', outFile,
      ], { timeoutMs: 25000 });
      if (res.code === 0 && fs.existsSync(outFile)) outPaths.push(outFile);
    }
    return {
      imagePaths: outPaths,
      mode,
      timestamps: times,
      notes: 'Left half = original (effects bypassed), Right half = effects applied.',
    };
  }

  // Extract individual frames first (default composite=true on timeline so AI sees PIP memes + subtitles!)
  const useComposite = options.composite !== false && !options.assetId && project.clips.length > 0;
  const frameFiles: string[] = [];
  for (let i = 0; i < times.length; i++) {
    const t = times[i]!;
    const framePath = path.join(outDir, `frame_${i}_${Date.now()}.jpg`);
    let got = false;
    if (useComposite) {
      const tmpMp4 = path.join(outDir, `comp_${i}_${Date.now()}.mp4`);
      try {
        const compH = Math.max(2, Math.round((maxWidth * project.settings.height) / project.settings.width / 2) * 2);
        await exportProject(project, {
          outputPath: tmpMp4,
          width: maxWidth,
          height: compH,
          fps: Math.min(24, project.settings.fps),
          crf: 26,
          preset: 'ultrafast',
          burnSubtitles: true,
          rangeStart: Math.max(0, t),
          rangeEnd: Math.max(0.15, t + 0.15),
        });
        const ext = await runBin(getFfmpegPath(), [
          '-y', '-hide_banner', '-i', tmpMp4, '-frames:v', '1', '-q:v', '3', framePath,
        ], { timeoutMs: 15000 });
        got = ext.code === 0 && fs.existsSync(framePath);
      } catch {
        got = false;
      } finally {
        if (fs.existsSync(tmpMp4)) {
          try { fs.unlinkSync(tmpMp4); } catch { /* ignore */ }
        }
      }
    }
    if (!got) {
      const resolved = resolveAt(t);
      if (!resolved) {
        await runBin(getFfmpegPath(), [
          '-y', '-hide_banner', '-f', 'lavfi', '-i', `color=c=black:s=${maxWidth}x${Math.round((maxWidth * 9) / 16)}:d=0.1`,
          '-frames:v', '1', framePath,
        ], { timeoutMs: 10000 });
      } else {
        const vfParts = [`scale=${maxWidth}:-2`];
        if (resolved.clip) vfParts.push(...buildQuickColorFilter(resolved.clip));
        await runBin(getFfmpegPath(), [
          '-y', '-hide_banner', '-ss', String(resolved.srcTime), '-i', resolved.path,
          '-frames:v', '1', '-vf', vfParts.join(','), '-q:v', '3', framePath,
        ], { timeoutMs: 25000 });
      }
    }
    if (fs.existsSync(framePath)) frameFiles.push(framePath);
  }

  if (mode === 'single' || frameFiles.length <= 1) {
    return { imagePaths: frameFiles, mode: 'single', timestamps: times };
  }

  // Tile frames into 1 contact sheet (saves huge multimodal token cost!)
  const cols = frameFiles.length <= 4 ? 2 : 3;
  const rows = Math.ceil(frameFiles.length / cols);
  const cellW = Math.max(240, Math.floor(1280 / cols));
  const cellH = Math.round((cellW * 9) / 16);
  const sheetPath = path.join(outDir, `sheet_${Date.now()}.jpg`);
  const inputs: string[] = [];
  const pads: string[] = [];
  for (let i = 0; i < frameFiles.length; i++) {
    inputs.push('-i', frameFiles[i]!);
    pads.push(`[${i}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:black[f${i}]`);
  }
  const layout: string[] = [];
  for (let i = 0; i < frameFiles.length; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    layout.push(`${c * cellW}_${r * cellH}`);
  }
  const fc = `${pads.join(';')};${frameFiles.map((_, i) => `[f${i}]`).join('')}xstack=inputs=${frameFiles.length}:layout=${layout.join('|')}:fill=black`;
  const res = await runBin(getFfmpegPath(), [
    '-y', '-hide_banner', ...inputs, '-filter_complex', fc, '-frames:v', '1', '-q:v', '3', sheetPath,
  ], { timeoutMs: 30000 });

  for (const f of frameFiles) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
  if (res.code !== 0 || !fs.existsSync(sheetPath)) {
    throw new Error(`Contact sheet render failed: ${res.stderr.trim()}`);
  }
  return {
    imagePaths: [sheetPath],
    mode: 'contact-sheet',
    timestamps: times,
    notes: `${cols}x${rows} contact sheet at timestamps (s): ${times.join(', ')}`,
  };
}
