import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type Clip,
  type CutroomProject,
  type MediaAsset,
  type Preset,
  type PresetKind,
  defaultPresets,
  makeId,
  registerAsset,
  rt,
  rtFromSeconds,
  rtToSeconds,
} from '@cutroom/core';
import { getFfmpegPath, runBin } from './ffmpeg.js';
import { probeMedia } from './probe.js';
import { getPresetsDir } from './store.js';
import { ensureAssetThumbnail, getThumbsDir } from './drafts.js';

export interface PresetFolder {
  id: string;
  name: string;
  createdAt: string;
}

export interface GlobalPreset extends Preset {
  folderId: string | null;
  createdAt: string;
  durationSeconds?: number;
  sizeBytes?: number;
  coverAssetId?: string | null;
  /** Embedded clip & standalone sliced asset snapshot for cross-draft reuse (Option B: real physical slice). */
  clipSnapshot?: Clip;
  assetSnapshots?: MediaAsset[];
}

interface PresetIndex {
  folders: PresetFolder[];
  presetFolders: Record<string, string | null>;
}

export function getPresetMediaDir(): string {
  const dir = path.join(getPresetsDir(), 'media');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getIndexPath(): string {
  return path.join(getPresetsDir(), 'index.json');
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function readIndex(): PresetIndex {
  const p = getIndexPath();
  if (!fs.existsSync(p)) return { folders: [], presetFolders: {} };
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<PresetIndex>;
    return {
      folders: Array.isArray(d.folders) ? d.folders : [],
      presetFolders: d.presetFolders && typeof d.presetFolders === 'object' ? d.presetFolders : {},
    };
  } catch {
    return { folders: [], presetFolders: {} };
  }
}

function writeIndex(idx: PresetIndex): void {
  const p = getIndexPath();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function writePresetFile(preset: GlobalPreset): string {
  const fp = path.join(getPresetsDir(), `${safeId(preset.id)}.json`);
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(preset, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
  return fp;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').slice(0, 24);
}

/**
 * Option B: physically slice the exact [startSec, startSec + durSec] range into
 * a standalone, frame-accurate, content-hashed file inside data/presets/media/.
 */
async function sliceAssetToPresetMedia(
  source: MediaAsset,
  startSec: number,
  durSec: number,
  asFreezeFrame: boolean,
  timebase: number,
): Promise<{ asset: MediaAsset; bytes: number }> {
  if (!fs.existsSync(source.path)) {
    throw new Error(`原始素材文件不存在，无法切片保存：${source.path}`);
  }
  const mediaDir = getPresetMediaDir();
  const tmpDir = path.join(mediaDir, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const safeStart = Math.max(0, startSec);
  const safeDur = Math.max(0.05, durSec);
  let ext = '.mp4';
  let tmpPath = '';

  if (source.kind === 'image') {
    ext = path.extname(source.path).toLowerCase() || '.png';
    tmpPath = path.join(tmpDir, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
    fs.copyFileSync(source.path, tmpPath);
  } else if (asFreezeFrame) {
    ext = '.png';
    tmpPath = path.join(tmpDir, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`);
    const r = await runBin(getFfmpegPath(), [
      '-y', '-hide_banner', '-ss', safeStart.toFixed(3), '-i', source.path,
      '-frames:v', '1', tmpPath,
    ], { timeoutMs: 30000 });
    if (r.code !== 0 || !fs.existsSync(tmpPath)) {
      throw new Error(`定格帧切片失败: ${r.stderr.slice(-600)}`);
    }
  } else if (source.kind === 'audio') {
    ext = '.m4a';
    tmpPath = path.join(tmpDir, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.m4a`);
    const r = await runBin(getFfmpegPath(), [
      '-y', '-hide_banner',
      '-ss', safeStart.toFixed(3), '-i', source.path, '-t', safeDur.toFixed(3),
      '-vn', '-c:a', 'aac', '-b:a', '192k', tmpPath,
    ], { timeoutMs: 120000 });
    if (r.code !== 0 || !fs.existsSync(tmpPath)) {
      throw new Error(`音频切片失败: ${r.stderr.slice(-600)}`);
    }
  } else {
    // Frame-accurate re-encode so anime long-GOP clips never carry unwanted leading frames
    ext = '.mp4';
    tmpPath = path.join(tmpDir, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);
    const args = [
      '-y', '-hide_banner',
      '-ss', safeStart.toFixed(3), '-i', source.path, '-t', safeDur.toFixed(3),
      '-map', '0:v:0',
      ...(source.hasAudio ? ['-map', '0:a:0?'] : []),
      '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      ...(source.hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
      '-movflags', '+faststart',
      tmpPath,
    ];
    const r = await runBin(getFfmpegPath(), args, { timeoutMs: 180000 });
    if (r.code !== 0 || !fs.existsSync(tmpPath)) {
      throw new Error(`视频切片失败: ${r.stderr.slice(-800)}`);
    }
  }

  try {
    const hash = sha256File(tmpPath);
    const finalPath = path.join(mediaDir, `${hash}${ext}`);
    if (fs.existsSync(finalPath)) {
      fs.unlinkSync(tmpPath);
    } else {
      fs.renameSync(tmpPath, finalPath);
    }
    const stat = fs.statSync(finalPath);
    const probed = await probeMedia(finalPath, timebase);
    const slicedAsset: MediaAsset = {
      ...probed,
      id: `past_${hash.slice(0, 12)}`,
      name: source.name,
      path: finalPath,
      tags: [...source.tags],
    };
    if (source.kind === 'image' || asFreezeFrame) {
      slicedAsset.duration = rtFromSeconds(safeDur, timebase);
    }
    await ensureAssetThumbnail(slicedAsset).catch(() => null);
    return { asset: slicedAsset, bytes: stat.size };
  } finally {
    if (tmpPath && fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    try {
      if (fs.existsSync(tmpDir) && fs.readdirSync(tmpDir).length === 0) fs.rmdirSync(tmpDir);
    } catch { /* ignore */ }
  }
}

/** Seed built-in defaults once into data/presets/ so they are shared across all drafts. */
export function ensureDefaultGlobalPresets(): void {
  const dir = getPresetsDir();
  const existing = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json');
  if (existing.length > 0) return;
  const now = new Date().toISOString();
  for (const p of defaultPresets()) {
    writePresetFile({ ...p, folderId: null, createdAt: now });
  }
}

export function listGlobalPresets(): { presets: GlobalPreset[]; folders: PresetFolder[]; presetsDir: string } {
  ensureDefaultGlobalPresets();
  const dir = getPresetsDir();
  const idx = readIndex();
  const folderIds = new Set(idx.folders.map((f) => f.id));
  const presets: GlobalPreset[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name === 'index.json') continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as GlobalPreset;
      if (!p.id || !p.name || !p.kind) continue;
      const assigned = idx.presetFolders[p.id] ?? p.folderId ?? null;
      p.folderId = assigned && folderIds.has(assigned) ? assigned : null;
      presets.push(p);
    } catch { /* skip broken file */ }
  }
  presets.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  return { presets, folders: idx.folders, presetsDir: dir };
}

export async function saveClipAsGlobalPreset(
  project: CutroomProject,
  clipId: string,
  name: string,
  kind: PresetKind,
  folderId: string | null = null,
  meta?: { tags?: string[]; description?: string },
): Promise<GlobalPreset> {
  ensureDefaultGlobalPresets();
  const clip = project.clips.find((c) => c.id === clipId);
  if (!clip) throw new Error(`Clip "${clipId}" not found.`);
  const trimmed = name.trim() || clip.name;
  const now = new Date().toISOString();
  const rate = project.settings.timebase;
  const userTags = (meta?.tags ?? []).map((t) => t.trim()).filter(Boolean);

  let preset: GlobalPreset;
  if (kind === 'compound') {
    const clipCopy: Clip = structuredClone(clip);
    const assetSnapshots: MediaAsset[] = [];
    let totalBytes = 0;
    const seenAssetPaths = new Set<string>();

    const sliceOneClip = async (target: Clip) => {
      if (!target.assetId) return;
      const srcAsset = project.assets.find((x) => x.id === target.assetId);
      if (!srcAsset) throw new Error(`找不到素材 "${target.assetId}"`);
      const startSec = rtToSeconds(target.sourceIn);
      const srcDurSec = target.freezeFrame
        ? rtToSeconds(target.duration)
        : rtToSeconds(target.duration) * target.speed;
      const { asset: sliced, bytes } = await sliceAssetToPresetMedia(srcAsset, startSec, srcDurSec, target.freezeFrame, rate);
      if (!seenAssetPaths.has(sliced.path)) {
        seenAssetPaths.add(sliced.path);
        assetSnapshots.push({ ...sliced, name: trimmed });
        totalBytes += bytes;
      }
      target.assetId = sliced.id;
      target.sourceIn = rt(0, rate);
      if (target.freezeFrame) {
        target.kind = 'image';
        target.freezeFrame = false;
      }
    };

    await sliceOneClip(clipCopy);

    const compoundContainer = clip.compoundTimelineId
      ? structuredClone(project.compoundTimelines[clip.compoundTimelineId])
      : undefined;
    if (compoundContainer) {
      for (const member of compoundContainer.clips) {
        await sliceOneClip(member);
      }
    }

    preset = {
      id: makeId('preset'),
      name: trimmed,
      kind: 'compound',
      description: meta?.description?.trim() || `独立切片 · ${rtToSeconds(clip.duration).toFixed(1)}s`,
      tags: userTags.length > 0 ? userTags : ['个人预设', '独立切片'],
      payload: compoundContainer ? { compoundTimeline: compoundContainer } : {},
      folderId,
      createdAt: now,
      durationSeconds: Number(rtToSeconds(clip.duration).toFixed(3)),
      sizeBytes: totalBytes,
      coverAssetId: clipCopy.assetId ?? assetSnapshots[0]?.id ?? null,
      clipSnapshot: clipCopy,
      assetSnapshots,
    };
  } else if (kind === 'text' && clip.text) {
    const { content: _ignore, ...styleOnly } = clip.text;
    preset = {
      id: makeId('preset'), name: trimmed, kind: 'text',
      description: meta?.description?.trim(),
      tags: userTags.length > 0 ? userTags : ['文本预设'],
      payload: styleOnly, folderId, createdAt: now,
    };
  } else if (kind === 'color') {
    preset = {
      id: makeId('preset'), name: trimmed, kind: 'color',
      description: meta?.description?.trim(),
      tags: userTags.length > 0 ? userTags : ['调色预设'],
      payload: { ...clip.color }, folderId, createdAt: now,
    };
  } else if (kind === 'audio') {
    preset = {
      id: makeId('preset'), name: trimmed, kind: 'audio',
      description: meta?.description?.trim(),
      tags: userTags.length > 0 ? userTags : ['音频预设'],
      payload: { ...clip.audio }, folderId, createdAt: now,
    };
  } else {
    const durSec = Math.max(0.001, rtToSeconds(clip.duration));
    const relativeKeyframes: Record<string, Array<{ frac: number; value: number; easing: string }>> = {};
    for (const [prop, list] of Object.entries(clip.keyframes)) {
      relativeKeyframes[prop] = list.map((k) => ({ frac: rtToSeconds(k.time) / durSec, value: k.value, easing: k.easing }));
    }
    preset = {
      id: makeId('preset'), name: trimmed, kind: 'effect',
      description: meta?.description?.trim(),
      tags: userTags.length > 0 ? userTags : ['动效预设'],
      payload: { transform: { ...clip.transform }, mask: { ...clip.mask }, chromaKey: { ...clip.chromaKey }, relativeKeyframes },
      folderId, createdAt: now,
    };
  }

  writePresetFile(preset);
  if (folderId) {
    const idx = readIndex();
    idx.presetFolders[preset.id] = folderId;
    writeIndex(idx);
  }
  return preset;
}

/** Delete a preset and garbage-collect any standalone sliced media/thumb no longer referenced by other presets. */
export function deleteGlobalPresetById(id: string): void {
  const fp = path.join(getPresetsDir(), `${safeId(id)}.json`);
  let removedAssets: MediaAsset[] = [];
  if (fs.existsSync(fp)) {
    try {
      const old = JSON.parse(fs.readFileSync(fp, 'utf8')) as GlobalPreset;
      removedAssets = old.assetSnapshots ?? [];
    } catch { /* ignore */ }
    fs.unlinkSync(fp);
  }
  const idx = readIndex();
  if (id in idx.presetFolders) {
    delete idx.presetFolders[id];
    writeIndex(idx);
  }

  if (removedAssets.length > 0) {
    const remaining = listGlobalPresets().presets;
    const usedPaths = new Set<string>();
    const usedAssetIds = new Set<string>();
    for (const p of remaining) {
      for (const a of p.assetSnapshots ?? []) {
        usedPaths.add(path.resolve(a.path));
        usedAssetIds.add(a.id);
      }
    }
    const mediaDir = path.resolve(getPresetMediaDir());
    for (const a of removedAssets) {
      const abs = path.resolve(a.path);
      if (abs.startsWith(mediaDir) && !usedPaths.has(abs) && fs.existsSync(abs)) {
        try { fs.unlinkSync(abs); } catch { /* ignore */ }
      }
      if (!usedAssetIds.has(a.id)) {
        const thumb = path.join(getThumbsDir(), `${safeId(a.id)}.jpg`);
        if (fs.existsSync(thumb)) {
          try { fs.unlinkSync(thumb); } catch { /* ignore */ }
        }
      }
    }
  }
}

export function renameGlobalPreset(id: string, name: string): GlobalPreset {
  const fp = path.join(getPresetsDir(), `${safeId(id)}.json`);
  if (!fs.existsSync(fp)) throw new Error(`Preset "${id}" not found.`);
  const p = JSON.parse(fs.readFileSync(fp, 'utf8')) as GlobalPreset;
  p.name = name.trim() || p.name;
  writePresetFile(p);
  return p;
}

export function createPresetFolder(name: string): PresetFolder {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Folder name cannot be empty.');
  const idx = readIndex();
  const f: PresetFolder = { id: makeId('pfld'), name: trimmed, createdAt: new Date().toISOString() };
  idx.folders.push(f);
  writeIndex(idx);
  return f;
}

export function renamePresetFolder(id: string, name: string): PresetFolder {
  const idx = readIndex();
  const f = idx.folders.find((x) => x.id === id);
  if (!f) throw new Error(`Preset folder "${id}" not found.`);
  f.name = name.trim() || f.name;
  writeIndex(idx);
  return f;
}

export function deletePresetFolder(id: string): void {
  const idx = readIndex();
  idx.folders = idx.folders.filter((x) => x.id !== id);
  for (const [pid, fid] of Object.entries(idx.presetFolders)) {
    if (fid === id) idx.presetFolders[pid] = null;
  }
  writeIndex(idx);
}

export function movePresetToFolder(presetId: string, folderId: string | null): void {
  const idx = readIndex();
  if (folderId && !idx.folders.some((f) => f.id === folderId)) throw new Error(`Preset folder "${folderId}" not found.`);
  idx.presetFolders[presetId] = folderId;
  writeIndex(idx);
}

/** Insert a global clip/compound preset onto a target project using its standalone sliced asset file. */
export function insertGlobalPresetIntoProject(
  project: CutroomProject,
  presetId: string,
  startSeconds: number,
  targetTrackId?: string,
  targetClipIds?: string[],
): string[] {
  const fp = path.join(getPresetsDir(), `${safeId(presetId)}.json`);
  if (!fs.existsSync(fp)) throw new Error(`Preset "${presetId}" not found.`);
  const preset = JSON.parse(fs.readFileSync(fp, 'utf8')) as GlobalPreset;
  const rate = project.settings.timebase;
  const createdIds: string[] = [];

  if (preset.assetSnapshots) {
    for (const snap of preset.assetSnapshots) {
      if (!project.assets.some((a) => a.id === snap.id || a.path === snap.path)) {
        registerAsset(project, structuredClone(snap));
      }
    }
  }

  if (preset.kind === 'compound' && preset.clipSnapshot) {
    const startRt = rtFromSeconds(Math.max(0, startSeconds), rate);
    const copy = structuredClone(preset.clipSnapshot);
    copy.id = makeId('clip');
    const desiredTrack = targetTrackId
      ? project.tracks.find((t) => t.id === targetTrackId)
      : project.tracks.find((t) => t.id === copy.trackId || t.kind === (copy.kind === 'image' ? 'video' : copy.kind)) ?? project.tracks[0];
    copy.trackId = desiredTrack?.id ?? project.tracks[0]!.id;
    copy.start = startRt;
    if (copy.assetId) {
      const snap = preset.assetSnapshots?.find((a) => a.id === copy.assetId);
      const localMatch = snap ? project.assets.find((a) => a.path === snap.path) : undefined;
      if (localMatch) copy.assetId = localMatch.id;
    }
    if (copy.compoundTimelineId && preset.payload.compoundTimeline) {
      const newCmpId = makeId('cmp');
      project.compoundTimelines[newCmpId] = structuredClone(preset.payload.compoundTimeline as CutroomProject['compoundTimelines'][string]);
      copy.compoundTimelineId = newCmpId;
    }
    project.clips.push(copy);
    createdIds.push(copy.id);
    return createdIds;
  }

  if (!project.presets.some((p) => p.id === preset.id)) {
    project.presets.push({ id: preset.id, name: preset.name, kind: preset.kind, description: preset.description, tags: preset.tags, payload: preset.payload });
  }
  if (targetClipIds?.length) {
    for (const cid of targetClipIds) {
      const clip = project.clips.find((c) => c.id === cid);
      if (!clip) continue;
      if (preset.kind === 'text' && clip.kind === 'text' && clip.text) {
        const content = clip.text.content;
        Object.assign(clip.text, preset.payload, { content });
      } else if (preset.kind === 'color') {
        Object.assign(clip.color, preset.payload);
      } else if (preset.kind === 'audio') {
        Object.assign(clip.audio, preset.payload);
      } else if (preset.kind === 'effect') {
        const pl = preset.payload as { transform?: Record<string, unknown>; mask?: Record<string, unknown>; chromaKey?: Record<string, unknown>; relativeKeyframes?: Record<string, Array<{ frac: number; value: number; easing: string }>> };
        if (pl.transform) Object.assign(clip.transform, pl.transform);
        if (pl.mask) Object.assign(clip.mask, pl.mask);
        if (pl.chromaKey) Object.assign(clip.chromaKey, pl.chromaKey);
        if (pl.relativeKeyframes) {
          const durSec = rtToSeconds(clip.duration);
          for (const [prop, items] of Object.entries(pl.relativeKeyframes)) {
            clip.keyframes[prop] = items.map((it) => ({
              id: makeId('kf'),
              time: rtFromSeconds(Math.max(0, Math.min(1, it.frac)) * durSec, rate),
              value: it.value,
              easing: it.easing as Clip['keyframes'][string][number]['easing'],
            }));
          }
        }
      }
    }
  }
  return createdIds;
}
