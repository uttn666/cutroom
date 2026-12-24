import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CutroomCommand,
  type EditorViewState,
  EditorSession,
  auditTimeline,
  describeCommands,
  exportProjectToSrt,
  getEditorContext,
  getProjectSummary,
  getTimelineWindow,
  registerAsset,
  searchMediaAndTranscript,
} from '@cutroom/core';
import {
  analyzeMedia,
  buildCutroomChildEnv,
  byokDescribeFrame,
  byokGenerateTts,
  byokRewriteText,
  clearAutomationInfo,
  createDraft,
  createFolder,
  createPresetFolder,
  cutoutMediaWithSidecar,
  deleteDraft,
  deleteFolder,
  deleteGlobalPresetById,
  deletePresetFolder,
  denoiseAudioWithSidecar,
  downloadMattingModel,
  duplicateDraft,
  ensureAssetThumbnail,
  ensureSeedDrafts,
  exportDraftJson,
  exportProject,
  extractWaveform,
  generateProxy,
  getAiStatus,
  getByokPublicConfig,
  getCutroomDataDir,
  getFfmpegPath,
  getThumbsDir,
  importDraftFromJson,
  insertGlobalPresetIntoProject,
  inspectFrames,
  interpolateVideoWithRife,
  listDrafts,
  listGlobalPresets,
  loadProject,
  moveDraftToFolder,
  movePresetToFolder,
  openDraft,
  probeMedia,
  renameDraft,
  renameFolder,
  renameGlobalPreset,
  renamePresetFolder,
  runBin,
  runSandboxScript,
  saveByokConfig,
  saveClipAsGlobalPreset,
  saveGlobalPreset,
  saveProjectAtomic,
  separateAudioWithSidecar,
  transcribeAssetWithSidecar,
  writeAutomationInfo,
} from '@cutroom/engine';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(__dirname, '..', '..', 'web', 'dist');

const HOST = '127.0.0.1';
const PORT = Number(process.env.CUTROOM_PORT ?? 4318);

// Redirect temp/AI/package caches onto the repo directory (never system C:)
Object.assign(process.env, buildCutroomChildEnv());

ensureSeedDrafts();
const initialDraft = (() => {
  if (process.env.CUTROOM_PROJECT) {
    const fp = path.resolve(process.env.CUTROOM_PROJECT);
    return { project: loadProject(fp), filePath: fp };
  }
  const { drafts } = listDrafts();
  if (drafts.length > 0) return openDraft(drafts[0]!.id);
  return createDraft('我的第一个草稿');
})();

let projectPath = initialDraft.filePath;
let actualServerPort = PORT;
const session = new EditorSession(initialDraft.project);
const automationToken = crypto.randomBytes(24).toString('hex');

function switchActiveDraft(nextProject: typeof session.project, nextPath: string): void {
  projectPath = nextPath;
  session.replaceProject(nextProject);
  waveformCache.clear();
  writeAutomationInfo({
    port: actualServerPort,
    host: HOST,
    token: automationToken,
    pid: process.pid,
    projectPath,
    startedAt: new Date().toISOString(),
  });
  broadcast('state', { revision: session.project.revision, actor: 'human' });
}
const viewState: EditorViewState & { humanInteracting: boolean } = {
  playheadSeconds: 0,
  selectedClipIds: [],
  humanInteracting: false,
};
const waveformCache = new Map<string, number[]>();
const sseClients = new Set<http.ServerResponse>();

function persist(): void {
  saveProjectAtomic(projectPath, session.project);
}

function broadcast(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req: http.IncomingMessage, maxBytes: number = 25 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const buf = await readBody(req);
  if (buf.length === 0) return {} as T;
  return JSON.parse(buf.toString('utf8')) as T;
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

function streamMediaFile(req: http.IncomingMessage, res: http.ServerResponse, filePath: string): void {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Media file not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] ?? 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    if (!m) { res.writeHead(416); res.end(); return; }
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? Math.min(size - 1, parseInt(m[2], 10)) : size - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': size,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

async function handleAutomationMethod(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'project_summary':
      return getProjectSummary(session.project);
    case 'timeline_window':
      return getTimelineWindow(
        session.project,
        Number(params.startSeconds ?? 0),
        Number(params.endSeconds ?? 60),
        params.detail === 'full' ? 'full' : 'coarse',
      );
    case 'editor_context': {
      const liveIds = new Set(session.project.clips.map((c) => c.id));
      viewState.selectedClipIds = viewState.selectedClipIds.filter((id) => liveIds.has(id));
      return getEditorContext(session.project, viewState);
    }
    case 'search_media_and_transcript':
      return searchMediaAndTranscript(
        session.project,
        String(params.query ?? ''),
        (params.scope as 'all' | 'clips' | 'assets' | 'transcript' | 'markers' | 'presets') ?? 'all',
      );
    case 'command_schema':
      return describeCommands(typeof params.query === 'string' ? params.query : undefined);
    case 'import_media': {
      const asset = await probeMedia(String(params.path ?? ''), session.project.settings.timebase);
      if (Array.isArray(params.tags)) asset.tags = params.tags.filter((x): x is string => typeof x === 'string');
      registerAsset(session.project, asset);
      session.project.revision += 1;
      session.project.updatedAt = new Date().toISOString();
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return { ok: true, asset };
    }
    case 'dispatch_commands': {
      const cmds = (Array.isArray(params.commands) ? params.commands : []) as CutroomCommand[];
      const res = session.dispatch(cmds, {
        label: typeof params.label === 'string' ? params.label : undefined,
        actor: 'agent',
        dryRun: params.dryRun === true,
        expectedRevision: typeof params.expectedRevision === 'number' ? params.expectedRevision : undefined,
        editSessionId: typeof params.editSessionId === 'string' ? params.editSessionId : undefined,
        stopOnError: params.stopOnError !== false,
      });
      if (!params.dryRun && !params.editSessionId && res.ok) {
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'agent', humanInteracting: viewState.humanInteracting });
      } else if (params.editSessionId) {
        broadcast('sessions', session.getHistorySummary().openEditSessions);
      }
      return res;
    }
    case 'run_sandbox_script': {
      const res = runSandboxScript(session, String(params.code ?? ''), {
        label: typeof params.label === 'string' ? params.label : undefined,
        dryRun: params.dryRun === true,
        editSessionId: typeof params.editSessionId === 'string' ? params.editSessionId : undefined,
      });
      if (!params.dryRun && !params.editSessionId && res.ok) {
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'agent' });
      }
      return res;
    }
    case 'begin_edit_session': {
      const es = session.beginEditSession({
        label: typeof params.label === 'string' ? params.label : undefined,
        approvalMode: params.approvalMode === 'auto' ? 'auto' : 'manual',
        reuseExisting: params.reuseExisting === true,
      });
      broadcast('sessions', session.getHistorySummary().openEditSessions);
      return { id: es.id, label: es.label, approvalMode: es.approvalMode, baseRevision: es.baseRevision, createdAt: es.createdAt };
    }
    case 'review_edit_session': {
      const decision = (params.decision === 'discard' || params.decision === 'inspect') ? params.decision : 'commit';
      const res = session.reviewEditSession(String(params.editSessionId ?? ''), decision);
      if (decision === 'commit' && res.ok) {
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'agent' });
      } else {
        broadcast('sessions', session.getHistorySummary().openEditSessions);
      }
      return res;
    }
    case 'undo_redo': {
      const res = params.action === 'redo' ? session.redo() : session.undo();
      if (res.ok) {
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'agent' });
      }
      return { ...res, history: session.getHistorySummary() };
    }
    case 'inspect_frames': {
      const outDir = path.join(getCutroomDataDir(), 'inspect');
      let targetProject = session.project;
      if (typeof params.editSessionId === 'string' && params.editSessionId) {
        const es = session.getEditSession(params.editSessionId);
        if (!es) throw new Error(`Edit session "${params.editSessionId}" not found or already closed.`);
        targetProject = es.draft;
      }
      return await inspectFrames(targetProject, outDir, {
        assetId: typeof params.assetId === 'string' ? params.assetId : undefined,
        timestamps: Array.isArray(params.timestamps) ? params.timestamps.map(Number) : undefined,
        rangeStart: typeof params.rangeStart === 'number' ? params.rangeStart : undefined,
        rangeEnd: typeof params.rangeEnd === 'number' ? params.rangeEnd : undefined,
        count: typeof params.count === 'number' ? params.count : undefined,
        mode: (params.mode === 'single' || params.mode === 'effect-diff') ? params.mode : 'contact-sheet',
        maxWidth: typeof params.maxWidth === 'number' ? params.maxWidth : undefined,
        composite: typeof params.composite === 'boolean' ? params.composite : undefined,
      });
    }
    case 'analyze_media': {
      const asset = session.project.assets.find((a) => a.id === params.assetId);
      if (!asset) throw new Error(`Asset "${String(params.assetId)}" not found.`);
      const summary = await analyzeMedia(asset, {
        detectSilence: params.detectSilence !== false,
        detectScenes: params.detectScenes !== false,
        detectBeats: params.detectBeats !== false,
        measureLoudness: params.measureLoudness !== false,
        waveformBins: 140,
      });
      if (summary.waveformPeaks) waveformCache.set(asset.id, summary.waveformPeaks);
      session.project.revision += 1;
      session.project.updatedAt = new Date().toISOString();
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return summary;
    }
    case 'audit_timeline':
      return auditTimeline(session.project);
    case 'export_project': {
      const outPath = typeof params.outputPath === 'string'
        ? params.outputPath
        : path.join(getCutroomDataDir(), 'exports', `${session.project.id}_${Date.now()}.mp4`);
      return await exportProject(session.project, {
        outputPath: outPath,
        codec: (params.codec === 'hevc' || params.codec === 'av1') ? params.codec : 'h264',
        width: typeof params.width === 'number' ? params.width : undefined,
        height: typeof params.height === 'number' ? params.height : undefined,
        fps: typeof params.fps === 'number' ? params.fps : undefined,
        crf: typeof params.crf === 'number' ? params.crf : undefined,
        burnSubtitles: params.burnSubtitles !== false,
        exportSrt: params.exportSrt === true,
        srtTrackId: typeof params.srtTrackId === 'string' && params.srtTrackId ? params.srtTrackId : undefined,
        audioOnly: params.audioOnly === true,
        rangeStart: typeof params.rangeStart === 'number' ? params.rangeStart : undefined,
        rangeEnd: typeof params.rangeEnd === 'number' ? params.rangeEnd : undefined,
      });
    }
    case 'manage_personal_presets': {
      const action = String(params.action ?? 'list');
      if (action === 'list') {
        const data = listGlobalPresets();
        const q = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
        const folderNameMap = new Map(data.folders.map((f) => [f.id, f.name]));
        const presets = data.presets
          .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.description?.toLowerCase().includes(q) ?? false) || p.tags.some((t) => t.toLowerCase().includes(q)))
          .map((p) => ({
            id: p.id, name: p.name, kind: p.kind, folder: p.folderId ? folderNameMap.get(p.folderId) ?? p.folderId : null,
            durationSeconds: p.durationSeconds, sizeBytes: p.sizeBytes, tags: p.tags, description: p.description,
          }));
        return { ok: true, folders: data.folders, presets, presetsDir: data.presetsDir };
      }
      if (action === 'save_slice') {
        const preset = await saveClipAsGlobalPreset(
          session.project,
          String(params.clipId ?? ''),
          String(params.name ?? ''),
          ((params.kind as 'text' | 'color' | 'effect' | 'audio' | 'compound') || 'compound'),
          typeof params.folderId === 'string' ? params.folderId : null,
          {
            tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
            description: typeof params.description === 'string' ? params.description : undefined,
          },
        );
        broadcast('state', { revision: session.project.revision, actor: 'agent' });
        return { ok: true, preset };
      }
      if (action === 'apply') {
        const createdIds = insertGlobalPresetIntoProject(
          session.project,
          String(params.presetId ?? ''),
          typeof params.startSeconds === 'number' ? params.startSeconds : 0,
          typeof params.targetTrackId === 'string' ? params.targetTrackId : undefined,
          Array.isArray(params.clipIds) ? params.clipIds.map(String) : undefined,
        );
        session.project.revision += 1;
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'agent' });
        return { ok: true, createdIds, history: session.getHistorySummary() };
      }
      if (action === 'delete') {
        deleteGlobalPresetById(String(params.presetId ?? ''));
        return { ok: true };
      }
      throw new Error(`Unsupported manage_personal_presets action "${action}".`);
    }
    case 'manage_drafts': {
      const action = String(params.action ?? 'list');
      if (action === 'list') return { ok: true, ...listDrafts(), activeDraftId: session.project.id };
      if (action === 'create') {
        const created = createDraft(
          String(params.name ?? '未命名草稿'),
          {
            width: typeof params.width === 'number' ? params.width : undefined,
            height: typeof params.height === 'number' ? params.height : undefined,
            fps: typeof params.fps === 'number' ? params.fps : undefined,
          },
          typeof params.folderId === 'string' ? params.folderId : null,
        );
        switchActiveDraft(created.project, created.filePath);
        return { ok: true, draftId: created.project.id, name: created.project.name, filePath: created.filePath };
      }
      if (action === 'open') {
        const opened = openDraft(String(params.draftId ?? ''));
        switchActiveDraft(opened.project, opened.filePath);
        return { ok: true, summary: getProjectSummary(opened.project), filePath: opened.filePath };
      }
      if (action === 'duplicate') {
        const dup = duplicateDraft(String(params.draftId ?? ''));
        return { ok: true, draftId: dup.project.id, name: dup.project.name, filePath: dup.filePath };
      }
      throw new Error(`Unsupported manage_drafts action "${action}".`);
    }
    case 'transcribe_media': {
      const asset = session.project.assets.find((a) => a.id === params.assetId);
      if (!asset) throw new Error(`Asset "${String(params.assetId)}" not found.`);
      const res = await transcribeAssetWithSidecar(asset, {
        model: typeof params.model === 'string' ? params.model : undefined,
        language: typeof params.language === 'string' ? params.language : undefined,
        hotwords: typeof params.hotwords === 'string' ? params.hotwords : undefined,
        allowDownload: false,
      });
      if (!res.ok) throw new Error(res.error || 'Offline ASR failed.');
      let removedFillers = 0;
      let subtitleCount = 0;
      if (params.autoRemoveFillers === true) {
        const fr = session.dispatch([{ type: 'remove_filler_words', assetId: asset.id, ripple: true }], { label: '智能去水词', actor: 'agent' });
        removedFillers = Number(fr.results[0]?.data?.removedWords ?? 0);
      }
      if (params.autoSubtitles === true) {
        const sr = session.dispatch([{ type: 'transcript_to_subtitles', assetId: asset.id, maxChars: Number(params.maxChars ?? 16), replaceExisting: true }], { label: '字幕识别上轨', actor: 'agent' });
        subtitleCount = Number(sr.results[0]?.data?.count ?? 0);
      }
      session.project.revision += 1;
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return { ok: true, language: res.language, modelUsed: res.modelUsed, elapsedMs: res.elapsedMs, wordCount: asset.transcript.length, removedFillers, subtitleCount, previewText: asset.transcript.map((w) => w.word).join('').slice(0, 300) };
    }
    case 'cutout_media': {
      const clip = session.project.clips.find((c) => c.id === params.clipId);
      if (!clip || !clip.assetId) throw new Error(`Clip "${String(params.clipId)}" with asset not found.`);
      const asset = session.project.assets.find((a) => a.id === clip.assetId);
      if (!asset || (asset.kind !== 'image' && asset.kind !== 'video')) throw new Error('Cutout supports image/video clips only.');
      const cutoutsDir = path.join(getCutroomDataDir(), 'cutouts');
      fs.mkdirSync(cutoutsDir, { recursive: true });
      const outPng = path.join(cutoutsDir, `cutout_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
      const clipStartSec = clip.start.value / clip.start.rate;
      const srcInSec = clip.sourceIn.value / clip.sourceIn.rate;
      const frameTime = asset.kind === 'video'
        ? Math.max(0, srcInSec + Math.max(0, (typeof params.frameTimeSeconds === 'number' ? params.frameTimeSeconds : clipStartSec) - clipStartSec) * clip.speed)
        : 0;
      const res = await cutoutMediaWithSidecar(asset.path, outPng, {
        isVideo: asset.kind === 'video',
        frameTimeSeconds: frameTime,
        feather: typeof params.feather === 'number' ? params.feather : 0.06,
        edge: typeof params.edge === 'number' ? params.edge : 0,
      });
      if (!res.ok) throw new Error(res.error || 'Cutout failed.');
      const probed = await probeMedia(outPng);
      probed.name = `${clip.name} (抠图).png`;
      probed.duration = clip.duration;
      probed.tags = ['cutout', 'matting'];
      registerAsset(session.project, probed);
      await ensureAssetThumbnail(probed).catch(() => null);
      let createdClipId: string | undefined;
      if (params.placeOnTimeline !== false) {
        const pipTrack = session.project.tracks.find((t) => t.kind === 'video' && t.id !== clip.trackId)
          ?? session.project.tracks.find((t) => t.kind === 'video')
          ?? session.project.tracks[0]!;
        const dr = session.dispatch([{
          type: 'add_clip', trackId: pipTrack.id, assetId: probed.id, kind: 'image',
          name: `${clip.name} [抠图]`, start: clipStartSec, duration: clip.duration.value / clip.duration.rate, tags: ['cutout'],
        }], { label: `智能抠图 ${clip.name}`, actor: 'agent' });
        createdClipId = dr.results[0]?.createdIds?.[0];
        if (createdClipId) {
          const follow: CutroomCommand[] = [{ type: 'set_transform', clipId: createdClipId, transform: structuredClone(clip.transform) }];
          if (clip.animation) follow.push({ type: 'set_animation', clipId: createdClipId, animation: structuredClone(clip.animation) });
          if (clip.kind === 'image' && params.disableOriginal !== false) follow.push({ type: 'set_clip_flags', clipId: clip.id, disabled: true });
          session.dispatch(follow, { label: `同步抠图位置 ${clip.name}`, actor: 'agent' });
        }
      }
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return { ok: true, outputPath: outPng, assetId: probed.id, createdClipId, modelUsed: res.modelUsed, elapsedMs: res.elapsedMs };
    }
    case 'ai_status':
      return await getAiStatus();
    case 'separate_audio': {
      const clip = session.project.clips.find((c) => c.id === params.clipId);
      if (!clip || !clip.assetId) throw new Error(`Clip "${String(params.clipId)}" with asset not found.`);
      const asset = session.project.assets.find((a) => a.id === clip.assetId);
      if (!asset || !asset.hasAudio) throw new Error('Selected clip has no audio stream.');
      const sepDir = path.join(getCutroomDataDir(), 'stems');
      const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const vocPath = path.join(sepDir, `${stamp}_vocals.wav`);
      const bgmPath = path.join(sepDir, `${stamp}_bgm.wav`);
      const srcIn = clip.sourceIn.value / clip.sourceIn.rate;
      const clipStart = clip.start.value / clip.start.rate;
      const clipDur = clip.duration.value / clip.duration.rate;
      const res = await separateAudioWithSidecar(asset.path, vocPath, bgmPath, { startSeconds: srcIn, durationSeconds: clipDur * clip.speed });
      if (!res.ok) throw new Error(res.error || 'Separation failed.');
      const vocAsset = await probeMedia(vocPath);
      const bgmAsset = await probeMedia(bgmPath);
      vocAsset.name = `${clip.name} (人声).wav`; vocAsset.tags = ['stem', 'vocals'];
      bgmAsset.name = `${clip.name} (伴奏).wav`; bgmAsset.tags = ['stem', 'bgm'];
      registerAsset(session.project, vocAsset);
      registerAsset(session.project, bgmAsset);
      const aTracks = session.project.tracks.filter((t) => t.kind === 'audio');
      let vocTrackId = aTracks[0]?.id;
      let bgmTrackId = aTracks[1]?.id;
      const trackAdds: CutroomCommand[] = [];
      if (!vocTrackId) trackAdds.push({ type: 'add_track', kind: 'audio', name: '人声 A1' });
      if (!bgmTrackId) trackAdds.push({ type: 'add_track', kind: 'audio', name: '伴奏 A2' });
      if (trackAdds.length > 0) {
        const tRes = session.dispatch(trackAdds, { label: '新建分离音轨', actor: 'agent' });
        const created = tRes.results.flatMap((r) => r.createdIds ?? []);
        if (!vocTrackId) vocTrackId = created.shift();
        if (!bgmTrackId) bgmTrackId = created.shift();
      }
      const placeRes = session.dispatch([
        { type: 'add_clip', trackId: vocTrackId!, assetId: vocAsset.id, kind: 'audio', name: `${clip.name} [人声]`, start: clipStart, duration: clipDur, voiceRole: 'dialogue' },
        { type: 'add_clip', trackId: bgmTrackId!, assetId: bgmAsset.id, kind: 'audio', name: `${clip.name} [伴奏]`, start: clipStart, duration: clipDur, voiceRole: 'bgm' },
      ], { label: `人声/BGM 分离 ${clip.name}`, actor: 'agent' });
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return { ...res, vocalsAssetId: vocAsset.id, bgmAssetId: bgmAsset.id, createdClipIds: placeRes.results.flatMap((r) => r.createdIds ?? []) };
    }
    case 'interpolate_video': {
      const clip = session.project.clips.find((c) => c.id === params.clipId);
      if (!clip || !clip.assetId) throw new Error(`Clip "${String(params.clipId)}" with asset not found.`);
      const asset = session.project.assets.find((a) => a.id === clip.assetId);
      if (!asset || asset.kind !== 'video') throw new Error('仅支持视频片段光流补帧');
      const factor = params.factor === 4 ? 4 : 2;
      const slowMo = params.slowMo !== false;
      const rifeDir = path.join(getCutroomDataDir(), 'interpolated');
      const outMp4 = path.join(rifeDir, `rife_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp4`);
      const srcIn = clip.sourceIn.value / clip.sourceIn.rate;
      const clipStart = clip.start.value / clip.start.rate;
      const clipDur = Math.min(12, clip.duration.value / clip.duration.rate);
      const res = await interpolateVideoWithRife(asset.path, outMp4, {
        startSeconds: srcIn,
        durationSeconds: clipDur * clip.speed,
        factor,
        slowMo,
        srcFps: asset.fps,
      });
      if (!res.ok) throw new Error(res.error || 'RIFE interpolation failed.');
      const probed = await probeMedia(outMp4);
      probed.name = `${clip.name} (${slowMo ? `慢放 ${factor}x` : `${Math.round(res.outFps)}fps`}).mp4`;
      probed.tags = ['rife', 'interpolate'];
      registerAsset(session.project, probed);
      await ensureAssetThumbnail(probed).catch(() => null);
      const placeDur = probed.duration.value / probed.duration.rate;
      const placeRes = session.dispatch([{
        type: 'add_clip',
        trackId: clip.trackId,
        assetId: probed.id,
        kind: 'video',
        name: `${clip.name} [RIFE ${factor}x]`,
        start: clipStart + clipDur + 0.05,
        duration: placeDur,
      }], { label: `RIFE 光流补帧 ${clip.name}`, actor: 'agent' });
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return { ...res, assetId: probed.id, createdClipId: placeRes.results[0]?.createdIds?.[0] };
    }
    case 'byok_ai': {
      const action = String(params.action ?? 'status');
      if (action === 'status') return { ok: true, config: getByokPublicConfig() };
      if (action === 'rewrite_text') {
        return await byokRewriteText(String(params.text ?? ''), String(params.instruction ?? '润色为简洁口语化的 B 站动漫杂谈风格'));
      }
      if (action === 'describe_frame') {
        let imgPath = typeof params.imagePath === 'string' ? params.imagePath : '';
        let tmpFrame: string | undefined;
        try {
          if (!imgPath && params.clipId) {
            const clip = session.project.clips.find((c) => c.id === params.clipId);
            const asset = clip?.assetId ? session.project.assets.find((a) => a.id === clip.assetId) : undefined;
            if (!asset) throw new Error('Clip or asset not found');
            if (asset.kind === 'image') imgPath = asset.path;
            else {
              tmpFrame = path.join(getCutroomDataDir(), '..', '.cache', `byok_f_${Date.now()}.jpg`);
              const t = typeof params.timeSeconds === 'number' ? params.timeSeconds : (clip!.sourceIn.value / clip!.sourceIn.rate);
              const fr = await runBin(getFfmpegPath(), ['-y', '-hide_banner', '-ss', String(Math.max(0, t)), '-i', asset.path, '-frames:v', '1', '-q:v', '3', tmpFrame], { timeoutMs: 20000 });
              if (fr.code !== 0 || !fs.existsSync(tmpFrame)) throw new Error('抽帧失败');
              imgPath = tmpFrame;
            }
          }
          return await byokDescribeFrame(imgPath, typeof params.prompt === 'string' ? params.prompt : undefined);
        } finally {
          if (tmpFrame && fs.existsSync(tmpFrame)) try { fs.unlinkSync(tmpFrame); } catch { /* ignore */ }
        }
      }
      if (action === 'generate_tts') {
        const ttsDir = path.join(getCutroomDataDir(), 'tts');
        const outAudio = path.join(ttsDir, `tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`);
        const res = await byokGenerateTts(String(params.text ?? ''), outAudio, {
          voice: typeof params.voice === 'string' ? params.voice : undefined,
          speed: typeof params.speed === 'number' ? params.speed : undefined,
        });
        let assetId: string | undefined;
        let createdClipId: string | undefined;
        if (params.placeOnTimeline !== false) {
          const probed = await probeMedia(outAudio);
          probed.name = `BYOK 配音 (${res.voice}).mp3`;
          probed.tags = ['tts', 'byok'];
          registerAsset(session.project, probed);
          assetId = probed.id;
          let audioTrackId = session.project.tracks.find((t) => t.kind === 'audio')?.id;
          if (!audioTrackId) {
            const tr = session.dispatch([{ type: 'add_track', kind: 'audio', name: '配音 A1' }], { label: '新建配音轨', actor: 'agent' });
            audioTrackId = tr.results[0]?.createdIds?.[0];
          }
          const start = typeof params.startSeconds === 'number' ? params.startSeconds : 0;
          const dr = session.dispatch([{
            type: 'add_clip', trackId: audioTrackId!, assetId: probed.id, kind: 'audio',
            name: 'BYOK 配音', start, duration: probed.duration.value / probed.duration.rate, voiceRole: 'dialogue',
          }], { label: 'BYOK 语音合成配音', actor: 'agent' });
          createdClipId = dr.results[0]?.createdIds?.[0];
          persist();
          broadcast('state', { revision: session.project.revision, actor: 'agent' });
        }
        return { ...res, assetId, createdClipId };
      }
      throw new Error(`Unknown byok_ai action "${action}"`);
    }
    case 'denoise_audio': {
      const clip = session.project.clips.find((c) => c.id === params.clipId);
      if (!clip || !clip.assetId) throw new Error(`Clip "${String(params.clipId)}" with asset not found.`);
      const asset = session.project.assets.find((a) => a.id === clip.assetId);
      if (!asset || !asset.hasAudio) throw new Error('Selected clip has no audio stream.');
      const denoiseDir = path.join(getCutroomDataDir(), 'stems');
      const outPath = path.join(denoiseDir, `dn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
      const srcIn = clip.sourceIn.value / clip.sourceIn.rate;
      const clipStart = clip.start.value / clip.start.rate;
      const clipDur = clip.duration.value / clip.duration.rate;
      const strength = typeof params.strength === 'number' ? Math.max(0, Math.min(1, params.strength)) : 0.85;
      const res = await denoiseAudioWithSidecar(asset.path, outPath, {
        startSeconds: srcIn,
        durationSeconds: clipDur * clip.speed,
        strength,
      });
      if (!res.ok) throw new Error(res.error || 'Denoise failed.');
      const dnAsset = await probeMedia(outPath);
      dnAsset.name = `${clip.name} (降噪).wav`;
      dnAsset.tags = ['denoise', 'deepfilternet3'];
      registerAsset(session.project, dnAsset);
      const cmds: CutroomCommand[] = [];
      let targetTrackId = session.project.tracks.find(
        (t) => t.kind === 'audio' && t.id !== clip.trackId && !session.project.clips.some(
          (c) => c.trackId === t.id && clipStart < (c.start.value + c.duration.value) / c.start.rate - 0.01 && clipStart + clipDur > c.start.value / c.start.rate + 0.01,
        ),
      )?.id;
      if (!targetTrackId) {
        const idx = session.project.tracks.filter((t) => t.kind === 'audio').length + 1;
        const tRes = session.dispatch([{ type: 'add_track', kind: 'audio', name: `降噪 A${idx}` }], { label: '新建降噪音频轨', actor: 'agent' });
        targetTrackId = tRes.results[0]?.createdIds?.[0];
      }
      if (params.muteOriginal !== false) {
        cmds.push({ type: 'set_audio', clipId: clip.id, audio: { muted: true } });
      }
      cmds.push({
        type: 'add_clip',
        trackId: targetTrackId!,
        assetId: dnAsset.id,
        kind: 'audio',
        name: `${clip.name} [降噪]`,
        start: clipStart,
        duration: clipDur,
        voiceRole: clip.audio.voiceRole ?? 'dialogue',
      });
      const placeRes = session.dispatch(cmds, { label: `AI 神经降噪 ${clip.name}`, actor: 'agent' });
      const createdClipId = placeRes.results.find((r) => r.type === 'add_clip')?.createdIds?.[0];
      if (createdClipId) {
        session.dispatch([{
          type: 'set_audio',
          clipId: createdClipId,
          audio: {
            volume: clip.audio.volume,
            pan: clip.audio.pan,
            fadeInSeconds: clip.audio.fadeIn.value / clip.audio.fadeIn.rate,
            fadeOutSeconds: clip.audio.fadeOut.value / clip.audio.fadeOut.rate,
            voiceRole: clip.audio.voiceRole ?? 'dialogue',
          },
        }], { label: '保留原音频包络', actor: 'agent' });
      }
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'agent' });
      return { ...res, assetId: dnAsset.id, createdClipId: placeRes.results.flatMap((r) => r.createdIds ?? [])[0] };
    }
    default:
      throw new Error(`Unknown automation method "${method}".`);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
    const pathname = parsedUrl.pathname;

    // CORS for local Vite dev server
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ revision: session.project.revision })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      const liveIds = new Set(session.project.clips.map((c) => c.id));
      viewState.selectedClipIds = viewState.selectedClipIds.filter((id) => liveIds.has(id));
      const missingAssetIds = session.project.assets.filter((a) => !fs.existsSync(a.path)).map((a) => a.id);
      sendJson(res, 200, {
        project: session.project,
        projectPath,
        history: session.getHistorySummary(),
        audit: auditTimeline(session.project),
        missingAssetIds,
        viewState,
        automation: {
          host: HOST,
          port: actualServerPort,
          mode: 'window',
          mcpServerPath: path.resolve(getCutroomDataDir(), '..', 'packages', 'mcp', 'dist', 'server.js').replace(/\\/g, '/'),
        },
      });
      return;
    }

    // Multi-draft management & folders
    if (pathname === '/api/drafts' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...listDrafts(), activeDraftId: session.project.id });
      return;
    }

    if (pathname === '/api/drafts/create' && req.method === 'POST') {
      const body = await readJson<{ name?: string; width?: number; height?: number; fps?: number; folderId?: string | null }>(req);
      const created = createDraft(body.name || '未命名草稿', { width: body.width, height: body.height, fps: body.fps }, body.folderId ?? null);
      switchActiveDraft(created.project, created.filePath);
      sendJson(res, 200, { ok: true, project: session.project, projectPath, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/drafts/open' && req.method === 'POST') {
      const body = await readJson<{ id: string }>(req);
      const loaded = openDraft(body.id);
      switchActiveDraft(loaded.project, loaded.filePath);
      sendJson(res, 200, { ok: true, project: session.project, projectPath, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/drafts/rename' && req.method === 'POST') {
      const body = await readJson<{ id: string; name: string }>(req);
      const updated = renameDraft(body.id, body.name);
      if (body.id === session.project.id) {
        session.project.name = updated.project.name;
        session.project.revision = updated.project.revision;
        session.project.updatedAt = updated.project.updatedAt;
      }
      sendJson(res, 200, { ok: true, ...listDrafts() });
      return;
    }

    if (pathname === '/api/drafts/duplicate' && req.method === 'POST') {
      const body = await readJson<{ id: string }>(req);
      const copy = duplicateDraft(body.id);
      sendJson(res, 200, { ok: true, draftId: copy.project.id, ...listDrafts() });
      return;
    }

    if (pathname === '/api/drafts/delete' && req.method === 'POST') {
      const body = await readJson<{ id: string }>(req);
      deleteDraft(body.id);
      if (body.id === session.project.id) {
        const next = listDrafts().drafts[0];
        if (next) {
          const loaded = openDraft(next.id);
          switchActiveDraft(loaded.project, loaded.filePath);
        } else {
          const created = createDraft('未命名草稿');
          switchActiveDraft(created.project, created.filePath);
        }
      }
      sendJson(res, 200, { ok: true, ...listDrafts(), activeDraftId: session.project.id });
      return;
    }

    if (pathname === '/api/drafts/move' && req.method === 'POST') {
      const body = await readJson<{ draftId: string; folderId: string | null }>(req);
      moveDraftToFolder(body.draftId, body.folderId ?? null);
      sendJson(res, 200, { ok: true, ...listDrafts() });
      return;
    }

    if (pathname === '/api/drafts/export' && req.method === 'GET') {
      const id = parsedUrl.searchParams.get('id');
      const exported = id ? exportDraftJson(id) : exportDraftJson(session.project);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
        'Cache-Control': 'no-store',
      });
      res.end(exported.json);
      return;
    }

    if (pathname === '/api/drafts/import' && req.method === 'POST') {
      const body = await readJson<{ json: string; folderId?: string | null; open?: boolean }>(req);
      const imported = importDraftFromJson(body.json, body.folderId ?? null);
      if (body.open !== false) {
        switchActiveDraft(imported.project, imported.filePath);
      }
      sendJson(res, 200, {
        ok: true,
        draftId: imported.project.id,
        project: body.open !== false ? session.project : undefined,
        projectPath,
        history: session.getHistorySummary(),
        audit: auditTimeline(session.project),
        ...listDrafts(),
      });
      return;
    }

    if (pathname === '/api/folders/create' && req.method === 'POST') {
      const body = await readJson<{ name: string }>(req);
      createFolder(body.name);
      sendJson(res, 200, { ok: true, ...listDrafts() });
      return;
    }

    if (pathname === '/api/folders/rename' && req.method === 'POST') {
      const body = await readJson<{ id: string; name: string }>(req);
      renameFolder(body.id, body.name);
      sendJson(res, 200, { ok: true, ...listDrafts() });
      return;
    }

    if (pathname === '/api/folders/delete' && req.method === 'POST') {
      const body = await readJson<{ id: string }>(req);
      deleteFolder(body.id);
      sendJson(res, 200, { ok: true, ...listDrafts() });
      return;
    }

    if (pathname === '/api/thumb' && req.method === 'GET') {
      const assetId = parsedUrl.searchParams.get('assetId') ?? '';
      const draftId = parsedUrl.searchParams.get('draftId');
      const cached = path.join(getThumbsDir(), `${assetId.replace(/[^a-zA-Z0-9_-]/g, '')}.jpg`);
      if (fs.existsSync(cached) && fs.statSync(cached).size > 200) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
        fs.createReadStream(cached).pipe(res);
        return;
      }
      let asset = session.project.assets.find((a) => a.id === assetId);
      if (!asset && draftId) {
        try { asset = openDraft(draftId).project.assets.find((a) => a.id === assetId); } catch { /* ignore */ }
      }
      if (!asset) { res.writeHead(404); res.end(); return; }
      const thumbPath = await ensureAssetThumbnail(asset);
      if (!thumbPath || !fs.existsSync(thumbPath)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(thumbPath).pipe(res);
      return;
    }

    // Global cross-draft Personal Presets (folders + clip/compound/style presets)
    if (pathname === '/api/presets' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/presets/save-clip' && req.method === 'POST') {
      const body = await readJson<{ clipId: string; name: string; kind: 'text' | 'color' | 'effect' | 'audio' | 'compound'; folderId?: string | null; tags?: string[]; description?: string }>(req);
      const preset = await saveClipAsGlobalPreset(session.project, body.clipId, body.name, body.kind, body.folderId ?? null, { tags: body.tags, description: body.description });
      sendJson(res, 200, { ok: true, preset, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/presets/apply' && req.method === 'POST') {
      const body = await readJson<{ presetId: string; startSeconds?: number; targetTrackId?: string; clipIds?: string[] }>(req);
      const before = structuredClone(session.project);
      const createdIds = insertGlobalPresetIntoProject(session.project, body.presetId, body.startSeconds ?? 0, body.targetTrackId, body.clipIds);
      session.project.revision += 1;
      session.project.updatedAt = new Date().toISOString();
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      void before;
      sendJson(res, 200, { ok: true, createdIds, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }
    if (pathname === '/api/presets/rename' && req.method === 'POST') {
      const body = await readJson<{ id: string; name: string }>(req);
      renameGlobalPreset(body.id, body.name);
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/presets/delete' && req.method === 'POST') {
      const body = await readJson<{ id: string }>(req);
      deleteGlobalPresetById(body.id);
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/presets/move' && req.method === 'POST') {
      const body = await readJson<{ presetId: string; folderId: string | null }>(req);
      movePresetToFolder(body.presetId, body.folderId ?? null);
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/preset-folders/create' && req.method === 'POST') {
      const body = await readJson<{ name: string }>(req);
      createPresetFolder(body.name);
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/preset-folders/rename' && req.method === 'POST') {
      const body = await readJson<{ id: string; name: string }>(req);
      renamePresetFolder(body.id, body.name);
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }
    if (pathname === '/api/preset-folders/delete' && req.method === 'POST') {
      const body = await readJson<{ id: string }>(req);
      deletePresetFolder(body.id);
      sendJson(res, 200, { ok: true, ...listGlobalPresets() });
      return;
    }

    if (pathname === '/api/dispatch' && req.method === 'POST') {
      const body = await readJson<{ commands: CutroomCommand[]; label?: string; dryRun?: boolean; expectedRevision?: number; editSessionId?: string }>(req);
      const out = session.dispatch(body.commands ?? [], {
        actor: 'human',
        label: body.label,
        dryRun: body.dryRun,
        expectedRevision: body.expectedRevision,
        editSessionId: body.editSessionId,
      });
      if (!body.dryRun && !body.editSessionId && out.ok) {
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'human' });
      }
      sendJson(res, out.ok ? 200 : 400, { ...out, project: session.project, history: session.getHistorySummary() });
      return;
    }

    if (pathname === '/api/undo' && req.method === 'POST') {
      const out = session.undo();
      if (out.ok) { persist(); broadcast('state', { revision: session.project.revision, actor: 'human' }); }
      sendJson(res, 200, { ...out, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/redo' && req.method === 'POST') {
      const out = session.redo();
      if (out.ok) { persist(); broadcast('state', { revision: session.project.revision, actor: 'human' }); }
      sendJson(res, 200, { ...out, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/session/review' && req.method === 'POST') {
      const body = await readJson<{ editSessionId: string; decision: 'commit' | 'discard' | 'inspect' }>(req);
      const out = session.reviewEditSession(body.editSessionId, body.decision);
      if (body.decision === 'commit' && out.ok) {
        persist();
        broadcast('state', { revision: session.project.revision, actor: 'human' });
      }
      sendJson(res, out.ok ? 200 : 400, { ...out, project: session.project, history: session.getHistorySummary() });
      return;
    }

    if (pathname === '/api/view-state' && req.method === 'POST') {
      const body = await readJson<Partial<typeof viewState>>(req);
      if (typeof body.playheadSeconds === 'number') viewState.playheadSeconds = body.playheadSeconds;
      if (Array.isArray(body.selectedClipIds)) {
        const liveIds = new Set(session.project.clips.map((c) => c.id));
        viewState.selectedClipIds = body.selectedClipIds.filter((id) => liveIds.has(id));
      }
      if (typeof body.humanInteracting === 'boolean') viewState.humanInteracting = body.humanInteracting;
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/import' && req.method === 'POST') {
      const body = await readJson<{ path: string; tags?: string[] }>(req);
      const asset = await probeMedia(body.path, session.project.settings.timebase);
      if (body.tags) asset.tags = body.tags;
      registerAsset(session.project, asset);
      session.project.revision += 1;
      session.project.updatedAt = new Date().toISOString();
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      sendJson(res, 200, { ok: true, asset, project: session.project });
      return;
    }

    if (pathname === '/api/assets/relink' && req.method === 'POST') {
      const body = await readJson<{ assetId: string; newPath: string }>(req);
      const target = (body.newPath ?? '').trim().replace(/^"(.*)"$/, '$1');
      if (!target || !fs.existsSync(target)) {
        sendJson(res, 400, { ok: false, error: `文件不存在：${target || '(空路径)'}` });
        return;
      }
      const out = session.dispatch([{ type: 'relink_asset', assetId: body.assetId, path: target }], { actor: 'human', label: '重链素材' });
      if (!out.ok) { sendJson(res, 400, { ok: false, error: out.results[0]?.message ?? '重链失败' }); return; }
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      sendJson(res, 200, { ok: true, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/assets/reveal' && req.method === 'POST') {
      const body = await readJson<{ assetId: string }>(req);
      const asset = session.project.assets.find((a) => a.id === body.assetId);
      if (!asset) { sendJson(res, 404, { ok: false, error: '未找到素材' }); return; }
      if (!fs.existsSync(asset.path)) { sendJson(res, 404, { ok: false, error: `文件已丢失：${asset.path}` }); return; }
      const abs = path.resolve(asset.path);
      if (process.platform === 'win32') spawn('explorer.exe', [`/select,${abs}`], { detached: true, stdio: 'ignore' }).unref();
      else if (process.platform === 'darwin') spawn('open', ['-R', abs], { detached: true, stdio: 'ignore' }).unref();
      else spawn('xdg-open', [path.dirname(abs)], { detached: true, stdio: 'ignore' }).unref();
      sendJson(res, 200, { ok: true, path: abs });
      return;
    }

    if (pathname === '/api/upload' && req.method === 'POST') {
      const filename = path.basename(parsedUrl.searchParams.get('name') ?? `media_${Date.now()}.mp4`);
      const uploadDir = path.join(getCutroomDataDir(), 'uploads');
      fs.mkdirSync(uploadDir, { recursive: true });
      const target = path.join(uploadDir, `${Date.now()}_${filename}`);
      const buf = await readBody(req, 500 * 1024 * 1024);
      fs.writeFileSync(target, buf);
      const asset = await probeMedia(target, session.project.settings.timebase);
      registerAsset(session.project, asset);
      session.project.revision += 1;
      session.project.updatedAt = new Date().toISOString();
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      sendJson(res, 200, { ok: true, asset, project: session.project });
      return;
    }

    if (pathname === '/api/analyze' && req.method === 'POST') {
      const body = await readJson<{ assetId: string }>(req);
      const asset = session.project.assets.find((a) => a.id === body.assetId);
      if (!asset) { sendJson(res, 404, { ok: false, error: 'Asset not found' }); return; }
      const summary = await analyzeMedia(asset, { waveformBins: 140 });
      if (summary.waveformPeaks) waveformCache.set(asset.id, summary.waveformPeaks);
      session.project.revision += 1;
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      sendJson(res, 200, { ok: true, summary, project: session.project });
      return;
    }

    if (pathname === '/api/waveform' && req.method === 'GET') {
      const assetId = parsedUrl.searchParams.get('assetId') ?? '';
      if (waveformCache.has(assetId)) {
        sendJson(res, 200, { ok: true, peaks: waveformCache.get(assetId) });
        return;
      }
      const asset = session.project.assets.find((a) => a.id === assetId);
      if (!asset || !asset.hasAudio) { sendJson(res, 200, { ok: true, peaks: [] }); return; }
      const bins = Math.min(2400, Math.max(160, Math.round((asset.duration.value / asset.duration.rate) * 8)));
      const peaks = await extractWaveform(asset.path, bins);
      waveformCache.set(assetId, peaks);
      sendJson(res, 200, { ok: true, peaks });
      return;
    }

    if (pathname === '/api/proxy' && req.method === 'POST') {
      const body = await readJson<{ assetId: string }>(req);
      const asset = session.project.assets.find((a) => a.id === body.assetId);
      if (!asset || asset.kind !== 'video') { sendJson(res, 404, { ok: false, error: 'Video asset not found' }); return; }
      const proxyPath = path.join(getCutroomDataDir(), 'proxies', `${asset.id}.proxy.mp4`);
      await generateProxy(asset.path, proxyPath, 640);
      asset.proxyPath = proxyPath;
      session.project.revision += 1;
      persist();
      sendJson(res, 200, { ok: true, proxyPath, project: session.project });
      return;
    }

    if (pathname === '/api/export' && req.method === 'POST') {
      const body = await readJson<{ codec?: 'h264' | 'hevc' | 'av1'; width?: number; height?: number; fps?: number; crf?: number; burnSubtitles?: boolean; exportSrt?: boolean; srtTrackId?: string; audioOnly?: boolean; outputPath?: string }>(req);
      const ext = body.audioOnly ? '.mp3' : '.mp4';
      const outPath = body.outputPath || path.join(getCutroomDataDir(), 'exports', `${session.project.name.replace(/[^\w\u4e00-\u9fa5-]/g, '_')}_${Date.now()}${ext}`);
      const out = await exportProject(session.project, { ...body, outputPath: outPath });
      sendJson(res, 200, { ok: true, result: out });
      return;
    }

    if (pathname === '/api/srt/export' && req.method === 'GET') {
      const trackId = parsedUrl.searchParams.get('trackId') || undefined;
      const srt = exportProjectToSrt(session.project, trackId);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${session.project.id}.srt"` });
      res.end(srt);
      return;
    }

    if (pathname === '/api/preset/export' && req.method === 'POST') {
      const body = await readJson<{ presetId: string }>(req);
      const preset = session.project.presets.find((p) => p.id === body.presetId);
      if (!preset) { sendJson(res, 404, { ok: false, error: 'Preset not found' }); return; }
      const file = saveGlobalPreset(preset);
      sendJson(res, 200, { ok: true, file });
      return;
    }

    if (pathname === '/api/ai/status' && req.method === 'GET') {
      const status = await getAiStatus();
      sendJson(res, 200, { ok: true, status });
      return;
    }

    if (pathname === '/api/ai/download-matting' && req.method === 'POST') {
      const dl = await downloadMattingModel();
      sendJson(res, 200, { ...dl, status: await getAiStatus() });
      return;
    }

    if (pathname === '/api/ai/separate' && req.method === 'POST') {
      const body = await readJson<{ clipId: string }>(req);
      const out = await handleAutomationMethod('separate_audio', { clipId: body.clipId });
      sendJson(res, 200, { ok: true, result: out, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/ai/denoise' && req.method === 'POST') {
      const body = await readJson<{ clipId: string; strength?: number; muteOriginal?: boolean }>(req);
      const out = await handleAutomationMethod('denoise_audio', {
        clipId: body.clipId,
        strength: body.strength,
        muteOriginal: body.muteOriginal,
      });
      sendJson(res, 200, { ok: true, result: out, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/ai/interpolate' && req.method === 'POST') {
      const body = await readJson<{ clipId: string; factor?: 2 | 4; slowMo?: boolean }>(req);
      const out = await handleAutomationMethod('interpolate_video', { clipId: body.clipId, factor: body.factor, slowMo: body.slowMo });
      sendJson(res, 200, { ok: true, result: out, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/byok/config' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, config: getByokPublicConfig() });
      return;
    }

    if (pathname === '/api/byok/config' && req.method === 'POST') {
      const body = await readJson<Record<string, unknown>>(req);
      const config = saveByokConfig(body);
      sendJson(res, 200, { ok: true, config });
      return;
    }

    if (pathname === '/api/byok/rewrite' && req.method === 'POST') {
      const body = await readJson<{ text: string; instruction?: string }>(req);
      const out = await byokRewriteText(String(body.text ?? ''), String(body.instruction ?? '润色为简洁口语化的 B 站动漫杂谈风格'));
      sendJson(res, 200, out);
      return;
    }

    if (pathname === '/api/byok/describe-frame' && req.method === 'POST') {
      const body = await readJson<{ clipId?: string; timeSeconds?: number; prompt?: string }>(req);
      const out = await handleAutomationMethod('byok_ai', { action: 'describe_frame', ...body });
      sendJson(res, 200, out);
      return;
    }

    if (pathname === '/api/byok/tts' && req.method === 'POST') {
      const body = await readJson<{ text: string; voice?: string; speed?: number; startSeconds?: number; placeOnTimeline?: boolean }>(req);
      const out = await handleAutomationMethod('byok_ai', { action: 'generate_tts', ...body });
      sendJson(res, 200, { ok: true, result: out, project: session.project, history: session.getHistorySummary(), audit: auditTimeline(session.project) });
      return;
    }

    if (pathname === '/api/ai/cutout' && req.method === 'POST') {
      const body = await readJson<{ clipId: string; playheadSeconds?: number; feather?: number; edge?: number }>(req);
      const clip = session.project.clips.find((c) => c.id === body.clipId);
      if (!clip || !clip.assetId) { sendJson(res, 404, { ok: false, error: 'Clip or asset not found' }); return; }
      const asset = session.project.assets.find((a) => a.id === clip.assetId);
      if (!asset || (asset.kind !== 'image' && asset.kind !== 'video')) {
        sendJson(res, 400, { ok: false, error: '仅支持图片或视频片段抠像' });
        return;
      }
      const cutoutsDir = path.join(getCutroomDataDir(), 'cutouts');
      fs.mkdirSync(cutoutsDir, { recursive: true });
      const outPng = path.join(cutoutsDir, `cutout_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
      const clipStartSec = clip.start.value / clip.start.rate;
      const srcInSec = clip.sourceIn.value / clip.sourceIn.rate;
      const frameTime = asset.kind === 'video'
        ? Math.max(0, srcInSec + Math.max(0, (body.playheadSeconds ?? clipStartSec) - clipStartSec) * clip.speed)
        : 0;
      const result = await cutoutMediaWithSidecar(asset.path, outPng, {
        isVideo: asset.kind === 'video',
        frameTimeSeconds: frameTime,
        feather: body.feather ?? 0.08,
        edge: body.edge ?? 0,
      });
      if (!result.ok) {
        sendJson(res, 400, { ok: false, error: result.error, result });
        return;
      }
      const probed = await probeMedia(outPng);
      probed.name = `${clip.name} (抠图).png`;
      probed.duration = clip.duration;
      probed.tags = ['cutout', 'matting'];
      registerAsset(session.project, probed);
      await ensureAssetThumbnail(probed).catch(() => null);
      const pipTrack = session.project.tracks.find((t) => t.kind === 'video' && t.id !== clip.trackId)
        ?? session.project.tracks.find((t) => t.kind === 'video')
        ?? session.project.tracks[0]!;
      const dispatchRes = session.dispatch([{
        type: 'add_clip',
        trackId: pipTrack.id,
        assetId: probed.id,
        kind: 'image',
        name: `${clip.name} [抠图]`,
        start: clipStartSec,
        duration: clip.duration.value / clip.duration.rate,
        tags: ['cutout'],
      }], { label: `智能抠图 ${clip.name}` });
      const newCutId = dispatchRes.results[0]?.createdIds?.[0];
      if (newCutId) {
        const follow: CutroomCommand[] = [{ type: 'set_transform', clipId: newCutId, transform: structuredClone(clip.transform) }];
        if (clip.animation) follow.push({ type: 'set_animation', clipId: newCutId, animation: structuredClone(clip.animation) });
        if (clip.kind === 'image') follow.push({ type: 'set_clip_flags', clipId: clip.id, disabled: true });
        session.dispatch(follow, { label: `同步抠图位置 ${clip.name}` });
      }
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      sendJson(res, 200, {
        ok: true,
        result: { ...result, assetId: probed.id, createdClipId: dispatchRes.results[0]?.createdIds?.[0] },
        project: session.project,
        history: session.getHistorySummary(),
        audit: auditTimeline(session.project),
      });
      return;
    }

    if (pathname === '/api/ai/transcribe' && req.method === 'POST') {
      const body = await readJson<{ assetId: string; model?: string; language?: string; hotwords?: string; autoSubtitles?: boolean; autoRemoveFillers?: boolean; maxChars?: number }>(req);
      const asset = session.project.assets.find((a) => a.id === body.assetId);
      if (!asset) { sendJson(res, 404, { ok: false, error: 'Asset not found' }); return; }
      const result = await transcribeAssetWithSidecar(asset, {
        model: body.model,
        language: body.language,
        hotwords: body.hotwords,
        allowDownload: false,
      });
      if (!result.ok) {
        sendJson(res, 400, { ok: false, error: result.error, result });
        return;
      }
      session.project.revision += 1;
      let removedFillers = 0;
      if (body.autoRemoveFillers) {
        const fRes = session.dispatch([{ type: 'remove_filler_words', assetId: asset.id, ripple: true }], { label: `智能去水词 (${asset.name})` });
        removedFillers = Number(fRes.results[0]?.data?.removedWords ?? 0);
      }
      let subtitleCount = 0;
      if (body.autoSubtitles) {
        const subRes = session.dispatch([{
          type: 'transcript_to_subtitles',
          assetId: asset.id,
          maxChars: body.maxChars ?? 16,
          replaceExisting: true,
        }], { label: `字幕识别上轨 (${asset.name})` });
        subtitleCount = Number(subRes.results[0]?.data?.count ?? 0);
      }
      persist();
      broadcast('state', { revision: session.project.revision, actor: 'human' });
      sendJson(res, 200, {
        ok: true,
        result: { ...result, wordCount: asset.transcript.length, removedFillers, subtitleCount },
        project: session.project,
        history: session.getHistorySummary(),
        audit: auditTimeline(session.project),
      });
      return;
    }

    if (pathname === '/api/luts' && req.method === 'GET') {
      const lutsDir = path.join(getCutroomDataDir(), 'luts');
      fs.mkdirSync(lutsDir, { recursive: true });
      const luts = fs.readdirSync(lutsDir)
        .filter((f) => f.toLowerCase().endsWith('.cube'))
        .sort()
        .map((f) => ({ name: f.replace(/\.cube$/i, ''), fileName: f, path: path.join(lutsDir, f) }));
      sendJson(res, 200, { ok: true, luts, lutsDir });
      return;
    }

    if (pathname === '/api/luts/content' && req.method === 'GET') {
      const rawPath = parsedUrl.searchParams.get('path') ?? '';
      const lutsDir = path.resolve(getCutroomDataDir(), 'luts');
      const resolved = path.resolve(rawPath);
      if (!resolved.startsWith(lutsDir + path.sep) || !resolved.toLowerCase().endsWith('.cube') || !fs.existsSync(resolved)) {
        sendJson(res, 404, { ok: false, error: 'LUT not found' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'max-age=300' });
      res.end(fs.readFileSync(resolved, 'utf8'));
      return;
    }

    if (pathname === '/api/luts/upload' && req.method === 'POST') {
      const body = await readJson<{ name: string; content: string }>(req);
      const safeName = path.basename(String(body.name || 'lut.cube')).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
      const finalName = safeName.toLowerCase().endsWith('.cube') ? safeName : `${safeName}.cube`;
      if (!body.content || body.content.length > 8 * 1024 * 1024) {
        sendJson(res, 400, { ok: false, error: 'Invalid or oversized .cube file' });
        return;
      }
      const lutsDir = path.join(getCutroomDataDir(), 'luts');
      fs.mkdirSync(lutsDir, { recursive: true });
      const dest = path.join(lutsDir, finalName);
      fs.writeFileSync(dest, body.content, 'utf8');
      const luts = fs.readdirSync(lutsDir)
        .filter((f) => f.toLowerCase().endsWith('.cube'))
        .sort()
        .map((f) => ({ name: f.replace(/\.cube$/i, ''), fileName: f, path: path.join(lutsDir, f) }));
      sendJson(res, 200, { ok: true, lut: { name: finalName.replace(/\.cube$/i, ''), fileName: finalName, path: dest }, luts, lutsDir });
      return;
    }

    if (pathname === '/api/media' && req.method === 'GET') {
      const assetId = parsedUrl.searchParams.get('assetId') ?? '';
      const asset = session.project.assets.find((a) => a.id === assetId);
      if (!asset) { res.writeHead(404); res.end('Asset not found'); return; }
      const useProxy = session.project.settings.useProxy && asset.proxyPath && fs.existsSync(asset.proxyPath);
      streamMediaFile(req, res, useProxy ? asset.proxyPath! : asset.path);
      return;
    }

    // Authenticated automation RPC endpoint (used by MCP window mode)
    if (pathname === '/api/automation' && req.method === 'POST') {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${automationToken}`) {
        sendJson(res, 401, { ok: false, error: 'Invalid automation token' });
        return;
      }
      const body = await readJson<{ method: string; params?: Record<string, unknown> }>(req);
      const result = await handleAutomationMethod(body.method, body.params ?? {});
      sendJson(res, 200, { ok: true, result });
      return;
    }

    // Static web Studio assets
    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.join(WEB_DIST, safeRel);
    if (candidate.startsWith(WEB_DIST) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream' });
      fs.createReadStream(candidate).pipe(res);
      return;
    }
    const indexHtml = path.join(WEB_DIST, 'index.html');
    if (fs.existsSync(indexHtml)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(indexHtml).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Cutroom Studio UI not built yet. Run: npm run build --workspace=@cutroom/web');
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

function cleanup() {
  clearAutomationInfo();
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
process.on('exit', clearAutomationInfo);

server.listen(PORT, HOST, () => {
  const addr = server.address();
  actualServerPort = typeof addr === 'object' && addr ? addr.port : PORT;
  const infoPath = writeAutomationInfo({
    port: actualServerPort,
    host: HOST,
    token: automationToken,
    pid: process.pid,
    projectPath,
    startedAt: new Date().toISOString(),
  });
  console.log(`Cutroom Studio server listening at http://${HOST}:${actualServerPort}`);
  console.log(`Project: ${projectPath}`);
  console.log(`Automation file: ${infoPath}`);
});
