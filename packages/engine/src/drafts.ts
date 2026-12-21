import fs from 'node:fs';
import path from 'node:path';
import {
  type CutroomProject,
  type MediaAsset,
  type ProjectSettings,
  createEmptyProject,
  makeId,
  projectDuration,
  rtToSeconds,
} from '@cutroom/core';
import { getFfmpegPath, runBin } from './ffmpeg.js';
import { getCutroomDataDir, loadProject, saveProjectAtomic } from './store.js';

export interface DraftFolder {
  id: string;
  name: string;
  createdAt: string;
}

interface DraftIndex {
  folders: DraftFolder[];
  draftFolders: Record<string, string | null>;
}

export interface DraftSummary {
  id: string;
  name: string;
  filePath: string;
  folderId: string | null;
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  clipCount: number;
  assetCount: number;
  revision: number;
  updatedAt: string;
  coverAssetId: string | null;
}

export function getProjectsDir(): string {
  const dir = path.join(getCutroomDataDir(), 'projects');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getThumbsDir(): string {
  const dir = path.join(getCutroomDataDir(), 'thumbs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getIndexPath(): string {
  return path.join(getProjectsDir(), 'index.json');
}

function safeFileId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) throw new Error(`Invalid draft id: "${id}"`);
  return cleaned;
}

export function getDraftFilePath(id: string): string {
  return path.join(getProjectsDir(), `${safeFileId(id)}.cutroom.json`);
}

function readIndex(): DraftIndex {
  const p = getIndexPath();
  if (!fs.existsSync(p)) return { folders: [], draftFolders: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<DraftIndex>;
    return {
      folders: Array.isArray(parsed.folders) ? parsed.folders : [],
      draftFolders: parsed.draftFolders && typeof parsed.draftFolders === 'object' ? parsed.draftFolders : {},
    };
  } catch {
    return { folders: [], draftFolders: {} };
  }
}

function writeIndex(idx: DraftIndex): void {
  const p = getIndexPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

/** Migrate legacy single-file demo/default draft into projects/ once without deleting the original. */
export function ensureSeedDrafts(): void {
  const dir = getProjectsDir();
  const existing = fs.readdirSync(dir).filter((f) => f.endsWith('.cutroom.json'));
  if (existing.length > 0) return;

  const dataDir = getCutroomDataDir();
  for (const legacyName of ['demo.cutroom.json', 'default.cutroom.json']) {
    const legacy = path.join(dataDir, legacyName);
    if (!fs.existsSync(legacy)) continue;
    try {
      const p = loadProject(legacy);
      const target = getDraftFilePath(p.id);
      if (!fs.existsSync(target)) saveProjectAtomic(target, p);
    } catch { /* skip unreadable legacy file */ }
  }
}

function summarize(p: CutroomProject, filePath: string, folderId: string | null): DraftSummary {
  const firstVisualClip = p.clips
    .filter((c) => (c.kind === 'video' || c.kind === 'image') && c.assetId)
    .sort((a, b) => a.start.value - b.start.value)[0];
  const fallbackAsset = p.assets.find((a) => a.kind === 'video' || a.kind === 'image');
  return {
    id: p.id,
    name: p.name,
    filePath,
    folderId,
    width: p.settings.width,
    height: p.settings.height,
    fps: p.settings.fps,
    durationSeconds: Number(rtToSeconds(projectDuration(p)).toFixed(3)),
    clipCount: p.clips.length,
    assetCount: p.assets.length,
    revision: p.revision,
    updatedAt: p.updatedAt,
    coverAssetId: firstVisualClip?.assetId ?? fallbackAsset?.id ?? null,
  };
}

export function listDrafts(): { drafts: DraftSummary[]; folders: DraftFolder[]; projectsDir: string } {
  ensureSeedDrafts();
  const dir = getProjectsDir();
  const idx = readIndex();
  const folderIds = new Set(idx.folders.map((f) => f.id));
  const drafts: DraftSummary[] = [];

  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.cutroom.json')) continue;
    const fp = path.join(dir, name);
    try {
      const p = loadProject(fp);
      const assigned = idx.draftFolders[p.id] ?? null;
      const folderId = assigned && folderIds.has(assigned) ? assigned : null;
      drafts.push(summarize(p, fp, folderId));
    } catch { /* skip malformed draft */ }
  }
  drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { drafts, folders: idx.folders, projectsDir: dir };
}

export function createDraft(
  name: string = '未命名草稿',
  settings?: Partial<ProjectSettings>,
  folderId?: string | null,
): { project: CutroomProject; filePath: string } {
  ensureSeedDrafts();
  const project = createEmptyProject(name.trim() || '未命名草稿', settings);
  const filePath = getDraftFilePath(project.id);
  saveProjectAtomic(filePath, project);
  if (folderId) {
    const idx = readIndex();
    idx.draftFolders[project.id] = folderId;
    writeIndex(idx);
  }
  return { project, filePath };
}

export function openDraft(id: string): { project: CutroomProject; filePath: string } {
  const filePath = getDraftFilePath(id);
  if (!fs.existsSync(filePath)) throw new Error(`Draft "${id}" not found.`);
  return { project: loadProject(filePath), filePath };
}

export function renameDraft(id: string, name: string): { project: CutroomProject; filePath: string } {
  const { project, filePath } = openDraft(id);
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Draft name cannot be empty.');
  project.name = trimmed;
  project.revision += 1;
  project.updatedAt = new Date().toISOString();
  saveProjectAtomic(filePath, project);
  return { project, filePath };
}

export function duplicateDraft(id: string): { project: CutroomProject; filePath: string } {
  const { project } = openDraft(id);
  const idx = readIndex();
  const copy: CutroomProject = structuredClone(project);
  copy.id = makeId('proj');
  copy.name = `${project.name} 副本`;
  copy.revision = 0;
  copy.updatedAt = new Date().toISOString();
  const filePath = getDraftFilePath(copy.id);
  saveProjectAtomic(filePath, copy);
  if (idx.draftFolders[id]) {
    idx.draftFolders[copy.id] = idx.draftFolders[id]!;
    writeIndex(idx);
  }
  return { project: copy, filePath };
}

export function deleteDraft(id: string): void {
  const filePath = getDraftFilePath(id);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  const idx = readIndex();
  if (id in idx.draftFolders) {
    delete idx.draftFolders[id];
    writeIndex(idx);
  }
}

export function exportDraftJson(idOrProject: string | CutroomProject): { filename: string; json: string } {
  const project = typeof idOrProject === 'string' ? openDraft(idOrProject).project : idOrProject;
  const safeName = project.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || project.id;
  return {
    filename: `${safeName}.cutroom.json`,
    json: JSON.stringify(project, null, 2),
  };
}

export function importDraftFromJson(rawJson: string, folderId?: string | null): { project: CutroomProject; filePath: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('草稿文件不是合法的 JSON 格式');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('草稿内容必须为 JSON 对象');
  }
  const p = parsed as Partial<CutroomProject>;
  if (p.schemaVersion !== 1) {
    throw new Error(`不支持的草稿版本 schemaVersion: ${String(p.schemaVersion)}（当前支持 1）`);
  }
  if (!p.settings || !Array.isArray(p.tracks) || !Array.isArray(p.clips) || !Array.isArray(p.assets)) {
    throw new Error('草稿缺少必要字段（settings / tracks / clips / assets）');
  }

  const project: CutroomProject = {
    schemaVersion: 1,
    id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : makeId('proj'),
    name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : '导入的草稿',
    revision: typeof p.revision === 'number' ? p.revision : 0,
    updatedAt: new Date().toISOString(),
    settings: p.settings,
    assets: p.assets,
    tracks: p.tracks,
    clips: p.clips,
    markers: Array.isArray(p.markers) ? p.markers : [],
    compoundTimelines: p.compoundTimelines && typeof p.compoundTimelines === 'object' ? p.compoundTimelines : {},
    presets: Array.isArray(p.presets) ? p.presets : [],
  };

  // Avoid overwriting an existing draft with the same ID
  if (fs.existsSync(getDraftFilePath(project.id))) {
    project.id = makeId('proj');
    project.name = `${project.name} (导入)`;
  }

  const filePath = getDraftFilePath(project.id);
  saveProjectAtomic(filePath, project);
  if (folderId) {
    const idx = readIndex();
    idx.draftFolders[project.id] = folderId;
    writeIndex(idx);
  }
  return { project, filePath };
}

export function createFolder(name: string): DraftFolder {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Folder name cannot be empty.');
  const idx = readIndex();
  const folder: DraftFolder = { id: makeId('fld'), name: trimmed, createdAt: new Date().toISOString() };
  idx.folders.push(folder);
  writeIndex(idx);
  return folder;
}

export function renameFolder(id: string, name: string): DraftFolder {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Folder name cannot be empty.');
  const idx = readIndex();
  const folder = idx.folders.find((f) => f.id === id);
  if (!folder) throw new Error(`Folder "${id}" not found.`);
  folder.name = trimmed;
  writeIndex(idx);
  return folder;
}

export function deleteFolder(id: string): void {
  const idx = readIndex();
  idx.folders = idx.folders.filter((f) => f.id !== id);
  for (const [did, fid] of Object.entries(idx.draftFolders)) {
    if (fid === id) idx.draftFolders[did] = null;
  }
  writeIndex(idx);
}

export function moveDraftToFolder(draftId: string, folderId: string | null): void {
  const idx = readIndex();
  if (folderId && !idx.folders.some((f) => f.id === folderId)) {
    throw new Error(`Folder "${folderId}" not found.`);
  }
  idx.draftFolders[draftId] = folderId;
  writeIndex(idx);
}

/** Extract & cache a 320px JPEG poster thumbnail for any video or image asset. */
export async function ensureAssetThumbnail(asset: MediaAsset): Promise<string | null> {
  if (asset.kind === 'audio' || !fs.existsSync(asset.path)) return null;
  const outPath = path.join(getThumbsDir(), `${safeFileId(asset.id)}.jpg`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return outPath;

  const seek = asset.kind === 'video' ? Math.min(0.5, Math.max(0, rtToSeconds(asset.duration) * 0.15)) : 0;
  const args = asset.kind === 'video'
    ? ['-y', '-hide_banner', '-ss', seek.toFixed(3), '-i', asset.path, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', outPath]
    : ['-y', '-hide_banner', '-i', asset.path, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', outPath];
  const res = await runBin(getFfmpegPath(), args, { timeoutMs: 15000 });
  if (res.code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
  return null;
}
