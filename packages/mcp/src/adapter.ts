import fs from 'node:fs';
import path from 'node:path';
import {
  type CutroomCommand,
  type EditorViewState,
  type PresetKind,
  EditorSession,
  auditTimeline,
  describeCommands,
  getEditorContext,
  getProjectSummary,
  getTimelineWindow,
  registerAsset,
  searchMediaAndTranscript,
} from '@cutroom/core';
import {
  analyzeMedia,
  byokDescribeFrame,
  byokGenerateTts,
  byokRewriteText,
  callAutomationRpc,
  createDraft,
  cutoutMediaWithSidecar,
  deleteGlobalPresetById,
  denoiseAudioWithSidecar,
  duplicateDraft,
  ensureAssetThumbnail,
  exportProject,
  getAiStatus,
  getByokPublicConfig,
  getCutroomDataDir,
  getDefaultProjectPath,
  getFfmpegPath,
  insertGlobalPresetIntoProject,
  inspectFrames,
  interpolateVideoWithRife,
  listDrafts,
  runBin,
  listGlobalPresets,
  loadProject,
  openDraft,
  probeMedia,
  readAutomationInfo,
  runSandboxScript,
  saveClipAsGlobalPreset,
  saveProjectAtomic,
  separateAudioWithSidecar,
  transcribeAssetWithSidecar,
  withProjectLock,
} from '@cutroom/engine';

export interface BackendCallOptions {
  projectPath?: string;
  forceHeadless?: boolean;
}

export class CutroomBackend {
  private readonly defaultProjectPath: string;
  private readonly forceHeadless: boolean;
  private headlessSession: EditorSession | null = null;

  constructor(options?: BackendCallOptions) {
    this.defaultProjectPath = options?.projectPath
      ? path.resolve(options.projectPath)
      : process.env.CUTROOM_PROJECT
        ? path.resolve(process.env.CUTROOM_PROJECT)
        : getDefaultProjectPath();
    this.forceHeadless = options?.forceHeadless === true;
  }

  getMode(): { mode: 'window' | 'headless'; projectPath: string; port?: number } {
    if (!this.forceHeadless) {
      const auto = readAutomationInfo();
      if (auto) return { mode: 'window', projectPath: auto.projectPath, port: auto.port };
    }
    return { mode: 'headless', projectPath: this.defaultProjectPath };
  }

  async invoke<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.forceHeadless) {
      const auto = readAutomationInfo();
      if (auto) {
        return await callAutomationRpc<T>(auto, method, params);
      }
    }
    return await this.invokeHeadless<T>(method, params);
  }

  private async ensureHeadlessSession(): Promise<EditorSession> {
    if (!this.headlessSession) {
      this.headlessSession = new EditorSession(loadProject(this.defaultProjectPath));
    }
    return this.headlessSession;
  }

  private async invokeHeadless<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const projectPath = this.defaultProjectPath;
    const persist = async (session: EditorSession) => {
      await withProjectLock(projectPath, () => saveProjectAtomic(projectPath, session.project));
    };

    const session = await this.ensureHeadlessSession();

    switch (method) {
      case 'project_summary':
        return getProjectSummary(session.project) as T;

      case 'timeline_window':
        return getTimelineWindow(
          session.project,
          Number(params.startSeconds ?? 0),
          Number(params.endSeconds ?? 60),
          params.detail === 'full' ? 'full' : 'coarse',
        ) as T;

      case 'editor_context': {
        const view: EditorViewState = { playheadSeconds: 0, selectedClipIds: [] };
        return getEditorContext(session.project, view) as T;
      }

      case 'search_media_and_transcript':
        return searchMediaAndTranscript(
          session.project,
          String(params.query ?? ''),
          (params.scope as 'all' | 'clips' | 'assets' | 'transcript' | 'markers' | 'presets') ?? 'all',
        ) as T;

      case 'command_schema':
        return describeCommands(typeof params.query === 'string' ? params.query : undefined) as T;

      case 'import_media': {
        const filePath = String(params.path ?? '');
        const asset = await probeMedia(filePath, session.project.settings.timebase);
        if (Array.isArray(params.tags)) {
          asset.tags = params.tags.filter((x): x is string => typeof x === 'string');
        }
        registerAsset(session.project, asset);
        session.project.revision += 1;
        session.project.updatedAt = new Date().toISOString();
        await persist(session);
        return { ok: true, asset } as T;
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
        if (!params.dryRun && !params.editSessionId && res.ok) await persist(session);
        return res as T;
      }

      case 'run_sandbox_script': {
        const res = runSandboxScript(session, String(params.code ?? ''), {
          label: typeof params.label === 'string' ? params.label : undefined,
          dryRun: params.dryRun === true,
          editSessionId: typeof params.editSessionId === 'string' ? params.editSessionId : undefined,
        });
        if (!params.dryRun && !params.editSessionId && res.ok) await persist(session);
        return res as T;
      }

      case 'begin_edit_session': {
        const es = session.beginEditSession({
          label: typeof params.label === 'string' ? params.label : undefined,
          approvalMode: params.approvalMode === 'auto' ? 'auto' : 'manual',
          reuseExisting: params.reuseExisting === true,
        });
        return { id: es.id, label: es.label, approvalMode: es.approvalMode, baseRevision: es.baseRevision, createdAt: es.createdAt } as T;
      }

      case 'review_edit_session': {
        const decision = (params.decision === 'discard' || params.decision === 'inspect') ? params.decision : 'commit';
        const res = session.reviewEditSession(String(params.editSessionId ?? ''), decision);
        if (decision === 'commit' && res.ok) await persist(session);
        return res as T;
      }

      case 'undo_redo': {
        const action = params.action === 'redo' ? 'redo' : 'undo';
        const res = action === 'redo' ? session.redo() : session.undo();
        if (res.ok) await persist(session);
        return { ...res, history: session.getHistorySummary() } as T;
      }

      case 'inspect_frames': {
        const outDir = path.join(getCutroomDataDir(), 'inspect');
        let targetProject = session.project;
        if (typeof params.editSessionId === 'string' && params.editSessionId) {
          const es = session.getEditSession(params.editSessionId);
          if (!es) throw new Error(`Edit session "${params.editSessionId}" not found or already closed.`);
          targetProject = es.draft;
        }
        const res = await inspectFrames(targetProject, outDir, {
          assetId: typeof params.assetId === 'string' ? params.assetId : undefined,
          timestamps: Array.isArray(params.timestamps) ? params.timestamps.map(Number) : undefined,
          rangeStart: typeof params.rangeStart === 'number' ? params.rangeStart : undefined,
          rangeEnd: typeof params.rangeEnd === 'number' ? params.rangeEnd : undefined,
          count: typeof params.count === 'number' ? params.count : undefined,
          mode: (params.mode === 'single' || params.mode === 'effect-diff') ? params.mode : 'contact-sheet',
          maxWidth: typeof params.maxWidth === 'number' ? params.maxWidth : undefined,
          composite: typeof params.composite === 'boolean' ? params.composite : undefined,
        });
        return res as T;
      }

      case 'analyze_media': {
        const assetId = String(params.assetId ?? '');
        const asset = session.project.assets.find((a) => a.id === assetId);
        if (!asset) throw new Error(`Asset "${assetId}" not found.`);
        const summary = await analyzeMedia(asset, {
          detectSilence: params.detectSilence !== false,
          detectScenes: params.detectScenes !== false,
          detectBeats: params.detectBeats !== false,
          measureLoudness: params.measureLoudness !== false,
          silenceNoiseDb: typeof params.silenceNoiseDb === 'number' ? params.silenceNoiseDb : undefined,
          silenceMinSec: typeof params.silenceMinSec === 'number' ? params.silenceMinSec : undefined,
          sceneThreshold: typeof params.sceneThreshold === 'number' ? params.sceneThreshold : undefined,
        });
        session.project.revision += 1;
        session.project.updatedAt = new Date().toISOString();
        await persist(session);
        return summary as T;
      }

      case 'audit_timeline':
        return auditTimeline(session.project) as T;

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
          return { ok: true, folders: data.folders, presets, presetsDir: data.presetsDir } as T;
        }
        if (action === 'save_slice') {
          const preset = await saveClipAsGlobalPreset(
            session.project,
            String(params.clipId ?? ''),
            String(params.name ?? ''),
            ((params.kind as PresetKind) || 'compound'),
            typeof params.folderId === 'string' ? params.folderId : null,
            {
              tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
              description: typeof params.description === 'string' ? params.description : undefined,
            },
          );
          return { ok: true, preset } as T;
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
          await persist(session);
          return { ok: true, createdIds, history: session.getHistorySummary() } as T;
        }
        if (action === 'delete') {
          const removed = deleteGlobalPresetById(String(params.presetId ?? ''));
          return { ok: true, removed } as T;
        }
        throw new Error(`Unsupported manage_personal_presets action "${action}".`);
      }

      case 'manage_drafts': {
        const action = String(params.action ?? 'list');
        if (action === 'list') return { ok: true, ...listDrafts(), activeProjectPath: projectPath } as T;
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
          this.headlessSession = new EditorSession(created.project);
          return { ok: true, draftId: created.project.id, name: created.project.name, filePath: created.filePath } as T;
        }
        if (action === 'open') {
          const opened = openDraft(String(params.draftId ?? ''));
          this.headlessSession = new EditorSession(opened.project);
          return { ok: true, summary: getProjectSummary(opened.project), filePath: opened.filePath } as T;
        }
        if (action === 'duplicate') {
          const dup = duplicateDraft(String(params.draftId ?? ''));
          return { ok: true, draftId: dup.project.id, name: dup.project.name, filePath: dup.filePath } as T;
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
        await persist(session);
        return { ok: true, language: res.language, modelUsed: res.modelUsed, elapsedMs: res.elapsedMs, wordCount: asset.transcript.length, removedFillers, subtitleCount, previewText: asset.transcript.map((w) => w.word).join('').slice(0, 300) } as T;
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
        await persist(session);
        return { ok: true, outputPath: outPng, assetId: probed.id, createdClipId, modelUsed: res.modelUsed, elapsedMs: res.elapsedMs } as T;
      }

      case 'ai_status':
        return await getAiStatus() as T;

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
        await persist(session);
        return { ...res, vocalsAssetId: vocAsset.id, bgmAssetId: bgmAsset.id, createdClipIds: placeRes.results.flatMap((r) => r.createdIds ?? []) } as T;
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
        const placeRes = session.dispatch([{
          type: 'add_clip', trackId: clip.trackId, assetId: probed.id, kind: 'video',
          name: `${clip.name} [RIFE ${factor}x]`, start: clipStart + clipDur + 0.05,
          duration: probed.duration.value / probed.duration.rate,
        }], { label: `RIFE 光流补帧 ${clip.name}`, actor: 'agent' });
        await persist(session);
        return { ...res, assetId: probed.id, createdClipId: placeRes.results[0]?.createdIds?.[0] } as T;
      }

      case 'byok_ai': {
        const action = String(params.action ?? 'status');
        if (action === 'status') return { ok: true, config: getByokPublicConfig() } as T;
        if (action === 'rewrite_text') {
          return await byokRewriteText(String(params.text ?? ''), String(params.instruction ?? '润色为简洁口语化的 B 站动漫杂谈风格')) as T;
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
            return await byokDescribeFrame(imgPath, typeof params.prompt === 'string' ? params.prompt : undefined) as T;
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
            const dr = session.dispatch([{
              type: 'add_clip', trackId: audioTrackId!, assetId: probed.id, kind: 'audio',
              name: 'BYOK 配音', start: typeof params.startSeconds === 'number' ? params.startSeconds : 0,
              duration: probed.duration.value / probed.duration.rate, voiceRole: 'dialogue',
            }], { label: 'BYOK 语音合成配音', actor: 'agent' });
            createdClipId = dr.results[0]?.createdIds?.[0];
            await persist(session);
          }
          return { ...res, assetId, createdClipId } as T;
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
        // Always place denoised stem aligned at the exact original clip start on a non-overlapping audio track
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
        await persist(session);
        return { ...res, assetId: dnAsset.id, createdClipId: placeRes.results.flatMap((r) => r.createdIds ?? [])[0] } as T;
      }

      case 'export_project': {
        const outPath = typeof params.outputPath === 'string'
          ? params.outputPath
          : path.join(getCutroomDataDir(), 'exports', `${session.project.id}_${Date.now()}.mp4`);
        const res = await exportProject(session.project, {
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
        return res as T;
      }

      default:
        throw new Error(`Unknown backend method "${method}".`);
    }
  }
}
