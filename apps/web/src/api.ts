import type { AuditReport, CutroomCommand, CutroomProject, MediaAsset } from '@cutroom/core';

export interface OpenEditSessionSummary {
  id: string;
  label: string;
  approvalMode: 'manual' | 'auto';
  baseRevision: number;
  commandCount: number;
  diff: {
    durationDeltaSeconds: number;
    addedClipIds: string[];
    removedClipIds: string[];
    modifiedClipIds: string[];
  };
}

export interface HistorySummary {
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  lastUndoLabel?: string;
  openEditSessions: OpenEditSessionSummary[];
}

export interface StudioState {
  project: CutroomProject;
  projectPath: string;
  history: HistorySummary;
  audit: AuditReport;
  missingAssetIds?: string[];
  automation?: { host: string; port: number; mode: 'window' | 'headless'; mcpServerPath?: string };
}

export interface DraftFolder {
  id: string;
  name: string;
  createdAt: string;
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

export interface DraftsPayload {
  ok: boolean;
  drafts: DraftSummary[];
  folders: DraftFolder[];
  projectsDir: string;
  activeDraftId?: string;
}

export async function fetchState(): Promise<StudioState> {
  const res = await fetch('/api/state');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as StudioState;
}

export async function relinkAssetApi(assetId: string, newPath: string) {
  const res = await fetch('/api/assets/relink', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assetId, newPath }),
  });
  return (await res.json()) as { ok: boolean; error?: string; project?: CutroomProject; history?: HistorySummary; audit?: AuditReport };
}

export async function revealAssetApi(assetId: string) {
  const res = await fetch('/api/assets/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assetId }),
  });
  return (await res.json()) as { ok: boolean; error?: string; path?: string };
}

export async function fetchDrafts(): Promise<DraftsPayload> {
  const res = await fetch('/api/drafts');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as DraftsPayload;
}

export async function createDraftApi(params?: { name?: string; width?: number; height?: number; fps?: number; folderId?: string | null }) {
  const res = await fetch('/api/drafts/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  return (await res.json()) as StudioState & { ok: boolean; error?: string };
}

export async function openDraftApi(id: string) {
  const res = await fetch('/api/drafts/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as StudioState & { ok: boolean; error?: string };
}

export async function renameDraftApi(id: string, name: string) {
  const res = await fetch('/api/drafts/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, name }),
  });
  return (await res.json()) as DraftsPayload & { error?: string };
}

export async function duplicateDraftApi(id: string) {
  const res = await fetch('/api/drafts/duplicate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as DraftsPayload & { draftId?: string; error?: string };
}

export async function deleteDraftApi(id: string) {
  const res = await fetch('/api/drafts/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as DraftsPayload & { error?: string };
}

export async function moveDraftApi(draftId: string, folderId: string | null) {
  const res = await fetch('/api/drafts/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftId, folderId }),
  });
  return (await res.json()) as DraftsPayload & { error?: string };
}

export async function importDraftApi(json: string, options?: { folderId?: string | null; open?: boolean }) {
  const res = await fetch('/api/drafts/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ json, folderId: options?.folderId ?? null, open: options?.open !== false }),
  });
  return (await res.json()) as DraftsPayload & Partial<StudioState> & { draftId?: string; error?: string };
}

export function getExportDraftUrl(id?: string): string {
  return id ? `/api/drafts/export?id=${encodeURIComponent(id)}` : '/api/drafts/export';
}

export async function createFolderApi(name: string) {
  const res = await fetch('/api/folders/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return (await res.json()) as DraftsPayload & { error?: string };
}

export async function renameFolderApi(id: string, name: string) {
  const res = await fetch('/api/folders/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, name }),
  });
  return (await res.json()) as DraftsPayload & { error?: string };
}

export async function deleteFolderApi(id: string) {
  const res = await fetch('/api/folders/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as DraftsPayload & { error?: string };
}

export async function dispatchCommands(commands: CutroomCommand[], label?: string) {
  const res = await fetch('/api/dispatch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commands, label }),
  });
  return (await res.json()) as {
    ok: boolean;
    results: Array<{ ok: boolean; message: string; createdIds?: string[]; error?: { message: string; hint?: string } }>;
    project: CutroomProject;
    history: HistorySummary;
    audit: AuditReport;
  };
}

export async function undoAction() {
  const res = await fetch('/api/undo', { method: 'POST' });
  return (await res.json()) as { ok: boolean; label?: string; project: CutroomProject; history: HistorySummary; audit: AuditReport };
}

export async function redoAction() {
  const res = await fetch('/api/redo', { method: 'POST' });
  return (await res.json()) as { ok: boolean; label?: string; project: CutroomProject; history: HistorySummary; audit: AuditReport };
}

export async function reviewSession(editSessionId: string, decision: 'commit' | 'discard') {
  const res = await fetch('/api/session/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editSessionId, decision }),
  });
  return (await res.json()) as { ok: boolean; message: string; project: CutroomProject; history: HistorySummary; audit: AuditReport };
}

export async function importByPath(filePath: string) {
  const res = await fetch('/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: filePath }),
  });
  return (await res.json()) as { ok: boolean; asset?: MediaAsset; project?: CutroomProject; error?: string };
}

export async function uploadMediaFile(file: File) {
  const res = await fetch(`/api/upload?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    body: file,
  });
  return (await res.json()) as { ok: boolean; asset?: MediaAsset; project?: CutroomProject; error?: string };
}

export async function analyzeAsset(assetId: string) {
  const res = await fetch('/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assetId }),
  });
  return (await res.json()) as {
    ok: boolean;
    summary?: { silenceCount: number; sceneCount: number; beatCount: number; integratedLufs?: number; waveformPeaks?: number[] };
    project?: CutroomProject;
    error?: string;
  };
}

export async function generateAssetProxy(assetId: string) {
  const res = await fetch('/api/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assetId }),
  });
  return (await res.json()) as { ok: boolean; proxyPath?: string; project?: CutroomProject; error?: string };
}

export async function fetchWaveform(assetId: string): Promise<number[]> {
  const res = await fetch(`/api/waveform?assetId=${encodeURIComponent(assetId)}`);
  const data = (await res.json()) as { ok: boolean; peaks?: number[] };
  return data.peaks ?? [];
}

export async function exportProjectApi(payload: {
  codec: 'h264' | 'hevc' | 'av1';
  width: number;
  height: number;
  fps: number;
  crf: number;
  burnSubtitles: boolean;
  exportSrt: boolean;
  audioOnly: boolean;
}) {
  const res = await fetch('/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await res.json()) as {
    ok: boolean;
    result?: { outputPath: string; srtPath?: string; durationSeconds: number; bytes: number; codec: string };
    error?: string;
  };
}

export async function exportGlobalPreset(presetId: string) {
  const res = await fetch('/api/preset/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ presetId }),
  });
  return (await res.json()) as { ok: boolean; file?: string; error?: string };
}

export function postViewState(view: { playheadSeconds?: number; selectedClipIds?: string[]; humanInteracting?: boolean }) {
  fetch('/api/view-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(view),
  }).catch(() => {});
}

export interface PresetFolder {
  id: string;
  name: string;
  createdAt: string;
}

export interface GlobalPresetItem {
  id: string;
  name: string;
  kind: 'text' | 'color' | 'effect' | 'audio' | 'compound';
  description?: string;
  tags: string[];
  folderId: string | null;
  createdAt: string;
  durationSeconds?: number;
  sizeBytes?: number;
  coverAssetId?: string | null;
}

export interface GlobalPresetsPayload {
  ok: boolean;
  presets: GlobalPresetItem[];
  folders: PresetFolder[];
  presetsDir: string;
}

export async function fetchGlobalPresets(): Promise<GlobalPresetsPayload> {
  const res = await fetch('/api/presets');
  return (await res.json()) as GlobalPresetsPayload;
}

export async function saveClipAsPresetApi(params: { clipId: string; name: string; kind: GlobalPresetItem['kind']; folderId?: string | null; tags?: string[]; description?: string }) {
  const res = await fetch('/api/presets/save-clip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as GlobalPresetsPayload & { preset?: GlobalPresetItem; error?: string };
}

export async function applyGlobalPresetApi(params: { presetId: string; startSeconds?: number; targetTrackId?: string; clipIds?: string[] }) {
  const res = await fetch('/api/presets/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as { ok: boolean; createdIds?: string[]; project?: CutroomProject; history?: HistorySummary; audit?: AuditReport; error?: string };
}

export async function deleteGlobalPresetApi(id: string) {
  const res = await fetch('/api/presets/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as GlobalPresetsPayload;
}

export async function moveGlobalPresetApi(presetId: string, folderId: string | null) {
  const res = await fetch('/api/presets/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ presetId, folderId }),
  });
  return (await res.json()) as GlobalPresetsPayload;
}

export async function createPresetFolderApi(name: string) {
  const res = await fetch('/api/preset-folders/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return (await res.json()) as GlobalPresetsPayload;
}

export async function deletePresetFolderApi(id: string) {
  const res = await fetch('/api/preset-folders/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as GlobalPresetsPayload;
}

export interface LutItem {
  name: string;
  fileName: string;
  path: string;
}

export async function fetchLutsApi(): Promise<{ ok: boolean; luts: LutItem[]; lutsDir: string }> {
  const res = await fetch('/api/luts');
  return (await res.json()) as { ok: boolean; luts: LutItem[]; lutsDir: string };
}

export async function uploadLutApi(name: string, content: string): Promise<{ ok: boolean; lut?: LutItem; luts?: LutItem[]; error?: string }> {
  const res = await fetch('/api/luts/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, content }),
  });
  return (await res.json()) as { ok: boolean; lut?: LutItem; luts?: LutItem[]; error?: string };
}

export interface AiStatusPayload {
  modelsDir: string;
  pythonAvailable: boolean;
  pythonVersion?: string;
  gpuName?: string;
  gpuVramMb?: number;
  cudaAvailable: boolean;
  diskFreeGb: { e?: number; c?: number };
  packages: Record<string, boolean>;
  whisperModels: Array<{ size: string; path: string; source: 'cutroom-models' | 'hf-cache' }>;
  packs: Array<{
    id: string;
    name: string;
    category: string;
    license: string;
    targetDir: string;
    status: 'ready' | 'missing_model' | 'missing_pkg';
    detail: string;
  }>;
}

export async function fetchAiStatusApi(): Promise<{ ok: boolean; status: AiStatusPayload }> {
  const res = await fetch('/api/ai/status');
  return (await res.json()) as { ok: boolean; status: AiStatusPayload };
}

export async function transcribeAssetApi(params: {
  assetId: string;
  model?: string;
  language?: string;
  hotwords?: string;
  autoSubtitles?: boolean;
  autoRemoveFillers?: boolean;
  maxChars?: number;
}) {
  const res = await fetch('/api/ai/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    error?: string;
    result?: { language: string; modelUsed: string; elapsedMs: number; wordCount: number; segmentCount: number; removedFillers?: number; subtitleCount: number };
    project?: CutroomProject;
    history?: HistorySummary;
    audit?: AuditReport;
  };
}

export async function downloadMattingModelApi() {
  const res = await fetch('/api/ai/download-matting', { method: 'POST' });
  return (await res.json()) as { ok: boolean; modelPath?: string; bytes?: number; status?: AiStatusPayload; error?: string };
}

export async function cutoutClipApi(params: { clipId: string; playheadSeconds?: number; feather?: number; edge?: number }) {
  const res = await fetch('/api/ai/cutout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    error?: string;
    result?: { elapsedMs: number; modelUsed: string; assetId?: string; createdClipId?: string };
    project?: CutroomProject;
    history?: HistorySummary;
    audit?: AuditReport;
  };
}

export async function separateClipApi(params: { clipId: string }) {
  const res = await fetch('/api/ai/separate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    error?: string;
    result?: { elapsedMs: number; modelUsed: string; vocalsAssetId?: string; bgmAssetId?: string };
    project?: CutroomProject;
    history?: HistorySummary;
    audit?: AuditReport;
  };
}

export async function denoiseClipApi(params: { clipId: string; strength?: number; muteOriginal?: boolean }) {
  const res = await fetch('/api/ai/denoise', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    error?: string;
    result?: { elapsedMs: number; modelUsed: string; rmsDeltaDb?: number; assetId?: string; createdClipId?: string };
    project?: CutroomProject;
    history?: HistorySummary;
    audit?: AuditReport;
  };
}

export async function fetchLutContentApi(lutPath: string): Promise<string | null> {
  const res = await fetch(`/api/luts/content?path=${encodeURIComponent(lutPath)}`);
  if (!res.ok) return null;
  return await res.text();
}

export async function interpolateClipApi(params: { clipId: string; factor?: 2 | 4; slowMo?: boolean }) {
  const res = await fetch('/api/ai/interpolate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return (await res.json()) as {
    ok: boolean;
    error?: string;
    result?: { elapsedMs: number; modelUsed: string; factor: number; outFps: number; assetId?: string; createdClipId?: string };
    project?: CutroomProject;
    history?: HistorySummary;
    audit?: AuditReport;
  };
}

export interface ByokPublicConfig {
  enabled: boolean;
  baseUrl: string;
  apiKeySet: boolean;
  apiKeyMask: string;
  chatModel: string;
  visionModel: string;
  ttsModel: string;
  ttsVoice: string;
  configPath: string;
}

export async function fetchByokConfigApi(): Promise<{ ok: boolean; config: ByokPublicConfig }> {
  const res = await fetch('/api/byok/config');
  return (await res.json()) as { ok: boolean; config: ByokPublicConfig };
}

export async function saveByokConfigApi(patch: Partial<ByokPublicConfig> & { apiKey?: string; clearApiKey?: boolean }) {
  const res = await fetch('/api/byok/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return (await res.json()) as { ok: boolean; config: ByokPublicConfig; error?: string };
}
