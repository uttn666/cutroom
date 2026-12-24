import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AuditReport,
  type Clip,
  type CutroomCommand,
  type CutroomProject,
  type PresetKind,
  clipEnd,
  projectDuration,
  rt,
  rtFormatTimecode,
  rtToSeconds,
} from '@cutroom/core';
import {
  type DraftFolder,
  type DraftSummary,
  type GlobalPresetItem,
  type HistorySummary,
  type LutItem,
  type PresetFolder,
  analyzeAsset,
  applyGlobalPresetApi,
  createDraftApi,
  createPresetFolderApi,
  deleteGlobalPresetApi,
  deletePresetFolderApi,
  dispatchCommands,
  exportProjectApi,
  fetchDrafts,
  fetchGlobalPresets,
  fetchLutsApi,
  fetchState,
  generateAssetProxy,
  getExportDraftUrl,
  importByPath,
  importDraftApi,
  moveGlobalPresetApi,
  openDraftApi,
  postViewState,
  redoAction,
  relinkAssetApi,
  revealAssetApi,
  reviewSession,
  saveClipAsPresetApi,
  undoAction,
  uploadLutApi,
  uploadMediaFile,
} from './api.js';
import { HomePage } from './HomePage.js';
import { PreviewCanvas } from './PreviewCanvas.js';
import { Timeline } from './Timeline.js';
import { Inspector } from './Inspector.js';
import { SubtitlesTab } from './SubtitlesTab.js';
import {
  IconArrowLeft,
  IconChevronDown,
  IconExport,
  IconFilm,
  IconFlag,
  IconFolder,
  IconFolderPlus,
  IconImport,
  IconMusic,
  IconNext,
  IconPause,
  IconPlay,
  IconPlus,
  IconPrev,
  IconSafeFrame,
  IconSearch,
  IconShield,
  IconSkipBack,
  IconText,
  IconTrash,
} from './icons.js';

type Screen = 'home' | 'editor';
type LeftTab = 'media' | 'audio' | 'text' | 'subtitles' | 'fx' | 'audit' | 'markers';
type MediaSub = 'import' | 'personal';

const LAYOUT_KEY = 'cutroom.editor.layout.v1';

function loadLayout() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as { left?: number; right?: number; timeline?: number };
    return {
      left: typeof raw.left === 'number' ? raw.left : 340,
      right: typeof raw.right === 'number' ? raw.right : 320,
      timeline: typeof raw.timeline === 'number' ? raw.timeline : 290,
    };
  } catch {
    return { left: 340, right: 320, timeline: 290 };
  }
}

export function App() {
  const [screen, setScreen] = useState<Screen>('home');
  const [project, setProject] = useState<CutroomProject | null>(null);
  const [projectPath, setProjectPath] = useState('');
  const [history, setHistory] = useState<HistorySummary | null>(null);
  const [audit, setAudit] = useState<AuditReport | null>(null);
  const [automation, setAutomation] = useState<{ host: string; port: number; mode: 'window' | 'headless'; mcpServerPath?: string } | undefined>();
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [folders, setFolders] = useState<DraftFolder[]>([]);
  const [projectsDir, setProjectsDir] = useState('');

  // Global cross-draft Personal Presets ("个人预设")
  const [globalPresets, setGlobalPresets] = useState<GlobalPresetItem[]>([]);
  const [presetFolders, setPresetFolders] = useState<PresetFolder[]>([]);
  const [currentPresetFolder, setCurrentPresetFolder] = useState<string | null>(null);
  const [presetSearch, setPresetSearch] = useState('');
  const [movingPresetId, setMovingPresetId] = useState<string | null>(null);

  // Resizable 4-pane layout state
  const [layout, setLayout] = useState(loadLayout);
  const [liveClipOverride, setLiveClipOverride] = useState<Clip | null>(null);
  const [lastSavedText, setLastSavedText] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const [leftTab, setLeftTab] = useState<LeftTab>('media');
  const [mediaSub, setMediaSub] = useState<MediaSub>('import');
  const [mediaSearch, setMediaSearch] = useState('');
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const selectedClipId = selectedClipIds[selectedClipIds.length - 1] ?? null;
  const [clipboardClip, setClipboardClip] = useState<Clip | null>(null);
  const [propsClipboard, setPropsClipboard] = useState<Clip | null>(null);
  const [missingAssetIds, setMissingAssetIds] = useState<string[]>([]);
  const [luts, setLuts] = useState<LutItem[]>([]);
  const [playhead, setPlayhead] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [showSafeZone, setShowSafeZone] = useState(false);

  const [pathInput, setPathInput] = useState('');
  const [srtInput, setSrtInput] = useState('');
  const [markerLabel, setMarkerLabel] = useState('');
  const [markerNote, setMarkerNote] = useState('');
  const [markerKind, setMarkerKind] = useState<'chapter' | 'beat' | 'todo' | 'review'>('todo');

  const [showExport, setShowExport] = useState(false);
  const [showSessionModal, setShowSessionModal] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [lastExportResult, setLastExportResult] = useState<{ outputPath: string; srtPath?: string; bytes: number; durationSeconds: number } | null>(null);
  const [exportOpts, setExportOpts] = useState({
    codec: 'h264' as 'h264' | 'hevc' | 'av1',
    width: 1920,
    height: 1080,
    fps: 30,
    crf: 20,
    burnSubtitles: true,
    exportSrt: true,
    audioOnly: false,
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const importDraftRef = useRef<HTMLInputElement | null>(null);
  const playRafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  }, []);

  const stampSaved = useCallback(() => {
    const now = new Date();
    setLastSavedText(now.toTimeString().slice(0, 8));
  }, []);

  const refreshDrafts = useCallback(async () => {
    const res = await fetchDrafts();
    setDrafts(res.drafts);
    setFolders(res.folders);
    setProjectsDir(res.projectsDir);
  }, []);

  const refreshPresets = useCallback(async () => {
    const res = await fetchGlobalPresets();
    if (res.ok) {
      setGlobalPresets(res.presets);
      setPresetFolders(res.folders);
    }
  }, []);

  const refreshLuts = useCallback(async () => {
    const res = await fetchLutsApi();
    if (res.ok) setLuts(res.luts);
  }, []);

  const activeProjectIdRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const st = await fetchState();
      if (activeProjectIdRef.current && activeProjectIdRef.current !== st.project.id) {
        setSelectedClipIds([]);
        setLiveClipOverride(null);
        setPlayhead(0);
        setPlaying(false);
      }
      activeProjectIdRef.current = st.project.id;
      setProject(st.project);
      setProjectPath(st.projectPath);
      setHistory(st.history);
      setAudit(st.audit);
      setMissingAssetIds(st.missingAssetIds ?? []);
      setAutomation(st.automation);
      stampSaved();
      setExportOpts((prev) => ({
        ...prev,
        width: st.project.settings.width,
        height: st.project.settings.height,
        fps: st.project.settings.fps,
      }));
      await Promise.all([refreshDrafts(), refreshPresets(), refreshLuts()]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [refreshDrafts, refreshPresets, refreshLuts, stampSaved]);

  useEffect(() => {
    refresh();
    const es = new EventSource('/api/events');
    es.addEventListener('state', (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { revision: number; actor?: string };
        refresh();
        if (d.actor === 'agent') showToast(`Agent 已更新时间线 · rev ${d.revision}`);
      } catch { refresh(); }
    });
    es.addEventListener('sessions', () => {
      refresh();
      showToast('Agent 提交了草稿编辑会话，点击顶部紫色徽章审阅');
    });
    return () => es.close();
  }, [refresh, showToast]);

  // Persist resizable pane dimensions
  useEffect(() => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* ignore */ }
  }, [layout]);

  const startResize = (kind: 'left' | 'right' | 'timeline', e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = { ...layout };
    const onMove = (ev: MouseEvent) => {
      if (kind === 'left') {
        setLayout((prev) => ({ ...prev, left: Math.max(250, Math.min(540, orig.left + (ev.clientX - startX))) }));
      } else if (kind === 'right') {
        setLayout((prev) => ({ ...prev, right: Math.max(260, Math.min(480, orig.right - (ev.clientX - startX))) }));
      } else {
        setLayout((prev) => ({ ...prev, timeline: Math.max(180, Math.min(520, orig.timeline - (ev.clientY - startY))) }));
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
    };
    document.body.style.cursor = kind === 'timeline' ? 'row-resize' : 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const lastSyncRef = useRef(0);
  // Prune dangling selectedClipIds whenever clips change (e.g. after undo/redo or Agent edits)
  useEffect(() => {
    if (!project) return;
    const liveIds = new Set(project.clips.map((c) => c.id));
    setSelectedClipIds((prev) => {
      const next = prev.filter((id) => liveIds.has(id));
      if (next.length !== prev.length) {
        postViewState({ selectedClipIds: next });
        return next;
      }
      return prev;
    });
  }, [project]);

  // Playback loop (throttles viewState sync so MCP editor_context follows human playback)
  useEffect(() => {
    if (!playing || !project || screen !== 'editor') return;
    const total = Math.max(0.1, rtToSeconds(projectDuration(project)));
    lastFrameTimeRef.current = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastFrameTimeRef.current) / 1000;
      lastFrameTimeRef.current = now;
      setPlayhead((p) => {
        const next = p + dt;
        if (next >= total) {
          setPlaying(false);
          postViewState({ playheadSeconds: Number(total.toFixed(3)) });
          return total;
        }
        if (now - lastSyncRef.current > 250) {
          lastSyncRef.current = now;
          postViewState({ playheadSeconds: Number(next.toFixed(3)) });
        }
        return next;
      });
      playRafRef.current = requestAnimationFrame(tick);
    };
    playRafRef.current = requestAnimationFrame(tick);
    return () => {
      if (playRafRef.current) cancelAnimationFrame(playRafRef.current);
    };
  }, [playing, project, screen]);

  // Sync playhead & humanInteracting immediately on play/pause transitions
  const playheadRef = useRef(playhead);
  playheadRef.current = playhead;
  useEffect(() => {
    if (screen === 'editor') {
      postViewState({ playheadSeconds: Number(playheadRef.current.toFixed(3)), humanInteracting: playing });
    }
  }, [playing, screen]);

  const seek = useCallback((t: number) => {
    const v = Math.max(0, Number(t.toFixed(3)));
    setPlayhead(v);
    postViewState({ playheadSeconds: v });
  }, []);

  const selectClip = useCallback((id: string | null, multi?: boolean) => {
    setLiveClipOverride(null);
    setSelectedClipIds((prev) => {
      if (!id) { postViewState({ selectedClipIds: [] }); return []; }
      const next = multi
        ? prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
        : [id];
      postViewState({ selectedClipIds: next });
      return next;
    });
  }, []);

  const setSelectedClipId = useCallback((id: string | null) => {
    selectClip(id, false);
  }, [selectClip]);

  const handleUploadLut = useCallback(async (file: File) => {
    try {
      const res = await uploadLutApi(file.name, await file.text());
      if (res.ok && res.luts) {
        setLuts(res.luts);
        if (selectedClipId && res.lut) {
          await dispatchCommands([{ type: 'set_color', clipId: selectedClipId, color: { lutPath: res.lut.path } }], '上传并应用 LUT');
          await refresh();
        }
        showToast(`已导入 LUT「${res.lut?.name ?? file.name}」`);
      } else showToast(`上传失败：${res.error}`);
    } catch (e) {
      showToast(`上传失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [selectedClipId, refresh, showToast]);

  const runDispatch = useCallback(async (commands: CutroomCommand[], label?: string) => {
    const res = await dispatchCommands(commands, label);
    setProject(res.project);
    setHistory(res.history);
    setAudit(res.audit);
    stampSaved();
    if (!res.ok) {
      const firstErr = res.results.find((r) => !r.ok);
      showToast(firstErr?.error?.message || firstErr?.message || '操作失败');
    } else {
      const created = res.results.flatMap((r) => r.createdIds ?? []);
      if (created.length === 1 && commands[0]?.type === 'add_clip') selectClip(created[0]!);
    }
  }, [showToast, selectClip, stampSaved]);

  const handleUndo = useCallback(async () => {
    const res = await undoAction();
    setProject(res.project); setHistory(res.history); setAudit(res.audit); stampSaved();
    if (res.ok) showToast(`已撤销：${res.label ?? ''}`);
  }, [showToast, stampSaved]);

  const handleRedo = useCallback(async () => {
    const res = await redoAction();
    setProject(res.project); setHistory(res.history); setAudit(res.audit); stampSaved();
    if (res.ok) showToast(`已重做：${res.label ?? ''}`);
  }, [showToast, stampSaved]);

  const openDraftAndEdit = useCallback(async (id: string) => {
    const res = await openDraftApi(id);
    if (res.ok && res.project) {
      setProject(res.project);
      setProjectPath(res.projectPath);
      setHistory(res.history);
      setAudit(res.audit);
      setSelectedClipId(null);
      setPlayhead(0);
      setPlaying(false);
      setScreen('editor');
      stampSaved();
      await refreshDrafts();
    } else showToast(`打开失败：${res.error}`);
  }, [refreshDrafts, showToast, stampSaved]);

  const handleImportDraftInEditor = async (files: FileList | null) => {
    const f = files?.[0];
    if (!f) return;
    try {
      const res = await importDraftApi(await f.text(), { open: true });
      if (res.ok && res.project) {
        setProject(res.project);
        setProjectPath(res.projectPath ?? '');
        if (res.history) setHistory(res.history);
        if (res.audit) setAudit(res.audit);
        setSelectedClipId(null);
        setPlayhead(0);
        stampSaved();
        await refreshDrafts();
        showToast(`已导入草稿「${res.project.name}」`);
      } else showToast(`导入失败：${res.error}`);
    } catch (e) {
      showToast(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (importDraftRef.current) importDraftRef.current.value = '';
      setMenuOpen(false);
    }
  };

  const handleCopyClip = useCallback((clip: Clip) => {
    setClipboardClip(structuredClone(clip));
    showToast(`已复制：${clip.name}`);
  }, [showToast]);

  const handlePasteClip = useCallback((timeSeconds: number, trackId?: string) => {
    if (!clipboardClip) return;
    runDispatch([{
      type: 'duplicate_clip',
      clipId: clipboardClip.id,
      start: Number(Math.max(0, timeSeconds).toFixed(3)),
    }], `粘贴 ${clipboardClip.name}`);
    void trackId;
  }, [clipboardClip, runDispatch]);

  const selectMultipleClips = useCallback((ids: string[]) => {
    setLiveClipOverride(null);
    setSelectedClipIds(ids);
    postViewState({ selectedClipIds: ids });
  }, []);

  const handleCopyProps = useCallback((clip: Clip) => {
    setPropsClipboard(structuredClone(clip));
    showToast(`已复制属性：${clip.name}`);
  }, [showToast]);

  const handlePasteProps = useCallback((target: Clip) => {
    if (!propsClipboard) return;
    const cmds: CutroomCommand[] = [];
    if (target.kind !== 'audio') {
      const { x, y, scaleX, scaleY, rotation, opacity, mirrorX, mirrorY, blendMode, blendEnabled, cornerRadius, cornerRadii } = propsClipboard.transform;
      cmds.push({
        type: 'set_transform',
        clipId: target.id,
        transform: { x, y, scaleX, scaleY, rotation, opacity, mirrorX, mirrorY, blendMode, blendEnabled, cornerRadius, cornerRadii },
      });
      cmds.push({ type: 'set_color', clipId: target.id, color: structuredClone(propsClipboard.color) });
      if (propsClipboard.animation) {
        cmds.push({ type: 'set_animation', clipId: target.id, animation: structuredClone(propsClipboard.animation) });
      }
      if (target.kind === 'video' || target.kind === 'image') {
        cmds.push({ type: 'set_mask', clipId: target.id, mask: structuredClone(propsClipboard.mask) });
        cmds.push({ type: 'set_chroma_key', clipId: target.id, chromaKey: structuredClone(propsClipboard.chromaKey) });
      }
    }
    if (target.kind === 'audio' || target.kind === 'video') {
      cmds.push({
        type: 'set_audio',
        clipId: target.id,
        audio: {
          volume: propsClipboard.audio.volume,
          pan: propsClipboard.audio.pan,
          preservePitch: propsClipboard.audio.preservePitch,
          audioFx: propsClipboard.audio.audioFx,
        },
      });
    }
    if (target.kind === 'text' && propsClipboard.text) {
      const { content: _keep, ...styleOnly } = propsClipboard.text;
      cmds.push({ type: 'set_text', clipId: target.id, text: structuredClone(styleOnly) });
    }
    if (cmds.length > 0) runDispatch(cmds, `粘贴属性 → ${target.name}`);
  }, [propsClipboard, runDispatch]);

  const handleRelinkAsset = useCallback(async (assetId: string) => {
    const asset = project?.assets.find((a) => a.id === assetId);
    if (!asset) return;
    const next = window.prompt(`重链素材「${asset.name}」\n请输入新的本地文件绝对路径：`, asset.path);
    if (!next?.trim()) return;
    const res = await relinkAssetApi(asset.id, next.trim());
    if (res.ok) {
      await refresh();
      showToast(`已重链：${asset.name}`);
    } else showToast(`重链失败：${res.error}`);
  }, [project, refresh, showToast]);

  const handleRevealAsset = useCallback(async (assetId: string) => {
    const res = await revealAssetApi(assetId);
    if (!res.ok) showToast(`定位失败：${res.error}`);
  }, [showToast]);

  useEffect(() => {
    if (screen !== 'editor') return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (e.code === 'Space') { e.preventDefault(); setPlaying((p) => !p); }
      else if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); handleUndo(); }
      else if (mod && key === 'z' && e.shiftKey) { e.preventDefault(); handleRedo(); }
      else if (mod && key === 'b' && selectedClipId) {
        e.preventDefault();
        runDispatch([{ type: 'split_clip', clipId: selectedClipId, at: playhead }], '分割片段');
      } else if (mod && key === 'c' && selectedClipId && project) {
        const c = project.clips.find((x) => x.id === selectedClipId);
        if (c) { e.preventDefault(); handleCopyClip(c); }
      } else if (mod && key === 'v' && clipboardClip) {
        e.preventDefault();
        handlePasteClip(playhead);
      } else if (mod && key === 'd' && selectedClipId) {
        e.preventDefault();
        runDispatch([{ type: 'duplicate_clip', clipId: selectedClipId }], '创建副本');
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedClipId) {
        e.preventDefault();
        const ripple = e.shiftKey;
        runDispatch([{ type: 'delete_clip', clipId: selectedClipId, ripple }], ripple ? '波纹删除' : '删除片段');
        selectClip(null);
      } else if (!mod && key === 'q' && selectedClipId && project) {
        const c = project.clips.find((x) => x.id === selectedClipId);
        if (c) {
          const cs = rtToSeconds(c.start); const ce = rtToSeconds(clipEnd(c));
          if (playhead > cs + 0.05 && playhead < ce - 0.05) {
            e.preventDefault();
            runDispatch([{ type: 'trim_clip', clipId: c.id, start: Number(playhead.toFixed(3)), duration: Number((ce - playhead).toFixed(3)), sourceIn: Number((rtToSeconds(c.sourceIn) + (playhead - cs) * c.speed).toFixed(3)) }], '裁切左侧');
          }
        }
      } else if (!mod && key === 'w' && selectedClipId && project) {
        const c = project.clips.find((x) => x.id === selectedClipId);
        if (c) {
          const cs = rtToSeconds(c.start); const ce = rtToSeconds(clipEnd(c));
          if (playhead > cs + 0.05 && playhead < ce - 0.05) {
            e.preventDefault();
            runDispatch([{ type: 'trim_clip', clipId: c.id, duration: Number((playhead - cs).toFixed(3)) }], '裁切右侧');
          }
        }
      } else if (!mod && key === 'm') {
        e.preventDefault();
        runDispatch([{ type: 'add_marker', time: Number(playhead.toFixed(3)), label: '待处理', kind: 'todo' }], '添加标记');
        showToast('已在播放头添加标记');
      } else if (!mod && key === 'k') {
        e.preventDefault(); setPlaying(false);
      } else if (!mod && key === 'j') {
        e.preventDefault(); setPlaying(false); seek(playhead - 1);
      } else if (!mod && key === 'l') {
        e.preventDefault(); seek(playhead + 1);
      } else if (e.key === 'Home') {
        e.preventDefault(); seek(0);
      } else if (e.key === 'End' && project) {
        e.preventDefault(); seek(rtToSeconds(projectDuration(project)));
      } else if (e.key === 'ArrowLeft' && project) {
        e.preventDefault(); seek(playhead - (e.shiftKey ? 1 : 1 / project.settings.fps));
      } else if (e.key === 'ArrowRight' && project) {
        e.preventDefault(); seek(playhead + (e.shiftKey ? 1 : 1 / project.settings.fps));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [screen, handleUndo, handleRedo, handleCopyClip, handlePasteClip, clipboardClip, selectedClipId, playhead, runDispatch, selectClip, seek, project, showToast]);

  if (error) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: 24 }}>
        <div className="card" style={{ maxWidth: 420 }}>
          <div className="card-title">无法连接 Cutroom 后端</div>
          <div className="card-meta">{error}</div>
          <button className="btn primary" onClick={refresh}>重试</button>
        </div>
      </div>
    );
  }

  if (screen === 'home') {
    return (
      <>
        <HomePage
          drafts={drafts}
          folders={folders}
          projectsDir={projectsDir}
          activeDraftId={project?.id}
          activeProject={project}
          automation={automation}
          onRefreshDrafts={refreshDrafts}
          onOpenDraft={openDraftAndEdit}
          onCreatedOrImported={(p, fp) => {
            setProject(p); setProjectPath(fp); setSelectedClipId(null); setPlayhead(0); setPlaying(false); setScreen('editor'); refresh();
          }}
          onToast={showToast}
        />
        {toast && <div className="toast">{toast}</div>}
      </>
    );
  }

  if (!project) {
    return <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: 'var(--text-dim)' }}>正在加载 Cutroom Studio…</div>;
  }

  const totalDur = projectDuration(project);
  const selectedClip = project.clips.find((c) => c.id === selectedClipId) ?? null;
  const openSessions = history?.openEditSessions ?? [];

  const qMedia = mediaSearch.trim().toLowerCase();
  const visibleAssets = (leftTab === 'audio'
    ? project.assets.filter((a) => a.kind === 'audio' || a.hasAudio)
    : project.assets)
    .filter((a) => !qMedia || a.name.toLowerCase().includes(qMedia));

  const qPreset = presetSearch.trim().toLowerCase();
  const visiblePresetFolders = currentPresetFolder === null && !qPreset ? presetFolders : [];
  const visibleGlobalPresets = globalPresets.filter((p) => {
    if (qPreset) {
      return p.name.toLowerCase().includes(qPreset)
        || (p.description?.toLowerCase().includes(qPreset) ?? false)
        || p.tags.some((t) => t.toLowerCase().includes(qPreset));
    }
    return p.folderId === currentPresetFolder;
  });

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) {
      const res = await uploadMediaFile(f);
      if (res.ok && res.project) { setProject(res.project); stampSaved(); showToast(`已导入 ${res.asset?.name}`); }
      else showToast(`导入失败：${res.error}`);
    }
  };

  const handleImportPath = async () => {
    if (!pathInput.trim()) return;
    const res = await importByPath(pathInput.trim());
    if (res.ok && res.project) { setProject(res.project); setPathInput(''); stampSaved(); showToast(`已导入 ${res.asset?.name}`); }
    else showToast(`导入失败：${res.error}`);
  };

  const addAssetAt = (assetId: string, trackId?: string, atSec?: number) => {
    const asset = project.assets.find((a) => a.id === assetId);
    if (!asset) return;
    const desiredKind = asset.kind === 'image' ? 'video' : asset.kind;
    const droppedTrack = trackId ? project.tracks.find((t) => t.id === trackId) : undefined;
    const compatibleTrack = droppedTrack && droppedTrack.kind === desiredKind
      ? droppedTrack
      : project.tracks.find((t) => t.kind === desiredKind);
    const start = atSec !== undefined ? atSec : (compatibleTrack ? { kind: 'end_of_track' as const, trackId: compatibleTrack.id } : 0);
    runDispatch([compatibleTrack ? { type: 'add_clip', trackId: compatibleTrack.id, assetId, start } : { type: 'add_clip', kind: asset.kind, assetId, start }], '素材上轨');
  };

  const handleApplyGlobalPreset = async (presetId: string, targetTrackId?: string, atSec?: number) => {
    const preset = globalPresets.find((p) => p.id === presetId);
    if (!preset) return;
    if (preset.kind !== 'compound' && !selectedClipId) {
      showToast('请先在时间轴选中一个要套用样式的片段');
      return;
    }
    const res = await applyGlobalPresetApi({
      presetId,
      startSeconds: atSec ?? playhead,
      targetTrackId,
      clipIds: selectedClipId ? [selectedClipId] : undefined,
    });
    if (res.ok && res.project) {
      setProject(res.project); setHistory(res.history ?? history); setAudit(res.audit ?? audit); stampSaved();
      showToast(`已应用个人预设「${preset.name}」`);
    } else showToast(`应用失败：${res.error}`);
  };

  const handleSaveGlobalPreset = async (clipId: string, name: string, kind: PresetKind, folderId: string | null, tags: string[], description: string) => {
    if (kind === 'compound') showToast('正在 FFmpeg 精确切片保存…');
    const res = await saveClipAsPresetApi({ clipId, name, kind, folderId, tags, description });
    if (res.ok) {
      setGlobalPresets(res.presets);
      setPresetFolders(res.folders);
      const sizeStr = res.preset?.sizeBytes ? `（${(res.preset.sizeBytes / 1024 / 1024).toFixed(2)} MB 独立切片）` : '';
      showToast(`已保存个人预设「${name}」${sizeStr}`);
    } else showToast(`保存失败：${res.error}`);
  };

  const handleRunExport = async () => {
    setExportBusy(true);
    setLastExportResult(null);
    try {
      const res = await exportProjectApi(exportOpts);
      if (res.ok && res.result) {
        setLastExportResult(res.result);
        showToast(`导出完成 (${(res.result.bytes / 1024 / 1024).toFixed(2)} MB)`);
      } else showToast(`导出失败：${res.error}`);
    } finally { setExportBusy(false); }
  };

  return (
    <div
      className="studio-shell"
      style={{ gridTemplateRows: `44px minmax(0, 1fr) 6px ${layout.timeline}px` }}
      onClick={() => menuOpen && setMenuOpen(false)}
    >
      <input ref={importDraftRef} type="file" accept=".json,.cutroom.json" hidden onChange={(e) => handleImportDraftInEditor(e.target.files)} />

      {/* Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <button className="btn ghost sm" title="返回草稿首页" onClick={() => { setPlaying(false); refreshDrafts(); setScreen('home'); }}>
            <IconArrowLeft size={14} /> 首页
          </button>
          <span className="brand-mark">C</span>
          <div className="menu-wrap" onClick={(e) => e.stopPropagation()}>
            <button className="btn ghost sm" onClick={() => setMenuOpen((o) => !o)}>菜单 <IconChevronDown size={13} /></button>
            {menuOpen && (
              <div className="menu-dropdown">
                <button className="menu-item" onClick={async () => {
                  const res = await createDraftApi({ name: `未命名草稿 ${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}` });
                  if (res.ok && res.project) { setProject(res.project); setProjectPath(res.projectPath); setSelectedClipId(null); setPlayhead(0); await refreshDrafts(); showToast('已新建草稿'); }
                  setMenuOpen(false);
                }}>新建草稿 <kbd>New</kbd></button>
                <button className="menu-item" onClick={() => importDraftRef.current?.click()}>导入草稿 (.cutroom.json)</button>
                <a className="menu-item" href={getExportDraftUrl()} download onClick={() => setMenuOpen(false)}>导出当前草稿 (.cutroom.json)</a>
                <a className="menu-item" href="/api/srt/export" download onClick={() => setMenuOpen(false)}>导出字幕 (.srt)</a>
                <div className="divider" />
                <button className="menu-item" onClick={() => { setPlaying(false); refreshDrafts(); setScreen('home'); setMenuOpen(false); }}>返回首页草稿库</button>
              </div>
            )}
          </div>
          {lastSavedText && (
            <span className="autosave-badge">
              <span className="autosave-dot">✓</span>
              <span>{lastSavedText} 自动保存本地</span>
            </span>
          )}
        </div>

        <div className="topbar-center">
          <input
            className="proj-name"
            defaultValue={project.name}
            key={`${project.id}-${project.name}`}
            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== project.name) runDispatch([{ type: 'rename_project', name: v }], '重命名草稿');
            }}
          />
        </div>

        <div className="topbar-right">
          {openSessions.length > 0 && <button className="pill session" onClick={() => setShowSessionModal(true)}>待审 Agent ({openSessions.length})</button>}
          <button className={`pill ${audit?.errorCount ? 'err' : audit?.warningCount ? 'warn' : 'ok'}`} onClick={() => setLeftTab('audit')}>
            {audit?.errorCount ? `${audit.errorCount} 错误` : audit?.warningCount ? `${audit.warningCount} 告警` : '质检全绿'}
          </button>
          <button className="btn primary sm" onClick={() => { setLastExportResult(null); setShowExport(true); }}><IconExport size={13} /> 导出</button>
        </div>
      </header>

      {/* Main 3 Floating Cards with Draggable Splitters */}
      <div
        className="workspace"
        style={{ gridTemplateColumns: `${layout.left}px 6px minmax(0, 1fr) 6px ${layout.right}px` }}
      >
        {/* Left Module Card */}
        <aside className="panel">
          <div className="module-tabs" style={{ gridTemplateColumns: 'repeat(7, 1fr)' }}>
            <button className={`module-tab ${leftTab === 'media' ? 'active' : ''}`} onClick={() => setLeftTab('media')}><IconFilm size={15} />素材</button>
            <button className={`module-tab ${leftTab === 'audio' ? 'active' : ''}`} onClick={() => setLeftTab('audio')}><IconMusic size={15} />音频</button>
            <button className={`module-tab ${leftTab === 'text' ? 'active' : ''}`} onClick={() => setLeftTab('text')}><IconText size={15} />文本</button>
            <button className={`module-tab ${leftTab === 'subtitles' ? 'active' : ''}`} onClick={() => setLeftTab('subtitles')}><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="2.5" y="4" width="15" height="12" rx="2" /><line x1="5.5" y1="10" x2="14.5" y2="10" /><line x1="5.5" y1="13" x2="11.5" y2="13" /></svg>字幕</button>
            <button className={`module-tab ${leftTab === 'fx' ? 'active' : ''}`} onClick={() => setLeftTab('fx')}><IconPlus size={15} />转场</button>
            <button className={`module-tab ${leftTab === 'audit' ? 'active' : ''}`} onClick={() => setLeftTab('audit')}><IconShield size={15} />质检</button>
            <button className={`module-tab ${leftTab === 'markers' ? 'active' : ''}`} onClick={() => setLeftTab('markers')}><IconFlag size={15} />标记</button>
          </div>

          {leftTab === 'media' ? (
            /* Jianying two-level navigation: sub-sidebar (导入 / 我的·个人预设) + content grid (Image 7!) */
            <div className="media-split">
              <div className="media-subnav">
                <button className={`subnav-item ${mediaSub === 'import' ? 'active' : ''}`} onClick={() => setMediaSub('import')}>导入</button>
                <div className="subnav-group-label">我的</div>
                <button className={`subnav-item ${mediaSub === 'personal' ? 'active' : ''}`} onClick={() => setMediaSub('personal')}>个人预设</button>
              </div>

              <div className="panel-body" style={{ padding: 10 }}>
                {mediaSub === 'import' ? (
                  <>
                    <div className="row">
                      <button className="btn primary sm" onClick={() => fileInputRef.current?.click()}><IconImport size={13} /> 导入素材</button>
                      <input ref={fileInputRef} type="file" multiple hidden accept="video/*,audio/*,image/*" onChange={(e) => handleUploadFiles(e.target.files)} />
                      <div className="search-wrap" style={{ flex: 1 }}>
                        <IconSearch size={12} />
                        <input className="search-input" style={{ width: '100%' }} placeholder="搜索文件名" value={mediaSearch} onChange={(e) => setMediaSearch(e.target.value)} />
                      </div>
                    </div>
                    <div className="row">
                      <input className="input compact" style={{ flex: 1 }} placeholder="或粘贴本地路径 E:\video.mp4" value={pathInput} onChange={(e) => setPathInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleImportPath()} />
                      <button className="btn sm" onClick={handleImportPath}>添加</button>
                    </div>
                    {visibleAssets.length === 0 ? (
                      <div className="empty-hint">暂无素材<br />上传或直接拖到下方时间线</div>
                    ) : (
                      <div className="media-grid">
                        {visibleAssets.map((a) => {
                          const isMissing = missingAssetIds.includes(a.id);
                          const isUsed = project.clips.some((c) => c.assetId === a.id);
                          return (
                          <div
                            key={a.id}
                            className={`media-tile ${isMissing ? 'is-missing' : ''}`}
                            draggable={!isMissing}
                            onDragStart={(e) => e.dataTransfer.setData('application/cutroom-asset', a.id)}
                            title={isMissing ? `文件丢失：${a.path}` : a.path}
                          >
                            <div className={`media-thumb ${isMissing ? 'missing' : ''}`}>
                              {isMissing ? (
                                <div className="media-missing-label">
                                  <strong>媒体丢失</strong>
                                  <span>Media Not Found</span>
                                </div>
                              ) : a.kind !== 'audio' ? (
                                <img src={`/api/thumb?assetId=${encodeURIComponent(a.id)}`} alt={a.name} loading="lazy" />
                              ) : (
                                <IconMusic size={22} />
                              )}
                              {isUsed && <span className="media-used-badge">已添加</span>}
                              <span className="media-dur">{rtToSeconds(a.duration).toFixed(1)}s</span>
                              {!isMissing && (
                                <button className="media-add-fab" title="添加到轨道末尾" onClick={() => addAssetAt(a.id)}><IconPlus size={12} /></button>
                              )}
                            </div>
                            <div className="media-info">
                              <div className="media-name" title={a.name}>{a.name}</div>
                              {!isMissing && a.kind === 'video' && !a.proxyPath && (a.codec === 'hevc' || a.codec === 'av1' || /\.mkv$/i.test(a.path)) && (
                                <div style={{ fontSize: 9.5, color: 'var(--amber)' }}>建议生成 H.264 代理</div>
                              )}
                              <div className="row" style={{ gap: 3 }}>
                                {isMissing ? (
                                  <button className="btn sm" style={{ padding: '1px 6px', fontSize: 10, borderColor: '#b91c1c', color: '#fecaca' }} onClick={() => handleRelinkAsset(a.id)}>重链</button>
                                ) : (
                                  <>
                                    <button className="btn sm" style={{ padding: '1px 5px', fontSize: 10 }} onClick={async () => {
                                      showToast(`正在分析 ${a.name}…`);
                                      const res = await analyzeAsset(a.id);
                                      if (res.ok && res.project) { setProject(res.project); showToast(`完成：${res.summary?.sceneCount}镜头 / ${res.summary?.silenceCount}静音`); }
                                      else showToast(`失败：${res.error}`);
                                    }}>分析</button>
                                    {a.kind === 'video' && (
                                      <button className="btn sm" style={{ padding: '1px 5px', fontSize: 10 }} onClick={async () => {
                                        showToast(`正在为 ${a.name} 生成 H.264 代理…`);
                                        const res = await generateAssetProxy(a.id);
                                        if (res.ok && res.project) { setProject(res.project); showToast('代理已生成，点播放器「原画」可切「代理」流畅预览'); }
                                        else showToast(`代理失败：${res.error}`);
                                      }}>{a.proxyPath ? '重代理' : '代理'}</button>
                                    )}
                                    <button className="btn sm" style={{ padding: '1px 5px', fontSize: 10 }} title="在资源管理器中定位" onClick={() => handleRevealAsset(a.id)}>定位</button>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : (
                  /* Jianying-style Personal Presets with YELLOW folders + thumbnail cards! */
                  <>
                    <div className="row">
                      <div className="search-wrap" style={{ flex: 1 }}>
                        <IconSearch size={12} />
                        <input className="search-input" style={{ width: '100%' }} placeholder="搜索个人预设" value={presetSearch} onChange={(e) => setPresetSearch(e.target.value)} />
                      </div>
                      <button className="btn sm icon" title="新建预设文件夹" onClick={async () => {
                        const name = window.prompt('新建预设文件夹名称（如：四月谎言）');
                        if (name?.trim()) { await createPresetFolderApi(name.trim()); await refreshPresets(); }
                      }}><IconFolderPlus size={14} /></button>
                    </div>
                    {currentPresetFolder && (
                      <div className="row" style={{ gap: 6 }}>
                        <button className="btn sm" onClick={() => setCurrentPresetFolder(null)}>← 全部</button>
                        <span className="pill">{presetFolders.find((f) => f.id === currentPresetFolder)?.name}</span>
                      </div>
                    )}
                    <div className="media-grid">
                      {visiblePresetFolders.map((f) => (
                        <div key={f.id} className="preset-folder-tile" onClick={() => setCurrentPresetFolder(f.id)}>
                          <div className="preset-folder-glyph">
                            <svg viewBox="0 0 64 52" width="46" height="38">
                              <path d="M4 10a4 4 0 0 1 4-4h16l5 6h27a4 4 0 0 1 4 4v28a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V10Z" fill="#eab308" />
                              <rect x="4" y="15" width="56" height="33" rx="4" fill="#facc15" />
                            </svg>
                          </div>
                          <div className="row between" style={{ padding: '0 4px 4px' }}>
                            <span className="media-name" style={{ flex: 1 }}>{f.name}</span>
                            <button className="icon-ghost danger" title="删除文件夹" onClick={async (e) => {
                              e.stopPropagation();
                              if (!window.confirm(`删除文件夹「${f.name}」？（预设保留）`)) return;
                              await deletePresetFolderApi(f.id);
                              await refreshPresets();
                            }}><IconTrash size={11} /></button>
                          </div>
                        </div>
                      ))}

                      {visibleGlobalPresets.map((p) => (
                        <div
                          key={p.id}
                          className="media-tile"
                          draggable
                          onDragStart={(e) => e.dataTransfer.setData('application/cutroom-preset', p.id)}
                          title="拖到时间线上即可插入/套用"
                        >
                          <div className="media-thumb">
                            {p.coverAssetId ? (
                              <img src={`/api/thumb?assetId=${encodeURIComponent(p.coverAssetId)}`} alt={p.name} loading="lazy" />
                            ) : (
                              <span className="pill" style={{ fontSize: 10 }}>{p.kind}</span>
                            )}
                            {p.durationSeconds !== undefined && <span className="media-dur">{p.durationSeconds.toFixed(1)}s</span>}
                            <button className="media-add-fab" title={p.kind === 'compound' ? '插入到播放头' : '套用到选中片段'} onClick={() => handleApplyGlobalPreset(p.id)}><IconPlus size={12} /></button>
                          </div>
                          <div className="media-info">
                            <div className="media-name" title={`${p.name}${p.description ? ` · ${p.description}` : ''}`}>{p.name}</div>
                            {p.sizeBytes !== undefined && (
                              <div className="card-meta" style={{ fontSize: 10 }}>
                                {p.sizeBytes < 1024 * 1024 ? `${(p.sizeBytes / 1024).toFixed(0)} KB` : `${(p.sizeBytes / 1024 / 1024).toFixed(2)} MB`}
                                {p.tags.length > 0 && ` · ${p.tags[0]}`}
                              </div>
                            )}
                            <div className="row between">
                              <button className="icon-ghost" title="移入文件夹" onClick={() => setMovingPresetId(p.id)}><IconFolder size={11} /></button>
                              <button className="icon-ghost danger" title="删除预设（自动清理无引用切片）" onClick={async () => { await deleteGlobalPresetApi(p.id); await refreshPresets(); }}><IconTrash size={11} /></button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="panel-body">
              {leftTab === 'audio' && (
                visibleAssets.length === 0 ? <div className="empty-hint">暂无含音轨的素材</div> : (
                  <div className="media-grid">
                    {visibleAssets.map((a) => {
                      const isMissing = missingAssetIds.includes(a.id);
                      const isUsed = project.clips.some((c) => c.assetId === a.id);
                      return (
                      <div key={a.id} className={`media-tile ${isMissing ? 'is-missing' : ''}`} draggable={!isMissing} onDragStart={(e) => e.dataTransfer.setData('application/cutroom-asset', a.id)}>
                        <div className={`media-thumb ${isMissing ? 'missing' : ''}`}>
                          {isMissing ? (
                            <div className="media-missing-label"><strong>媒体丢失</strong><span>Media Not Found</span></div>
                          ) : <IconMusic size={22} />}
                          {isUsed && <span className="media-used-badge">已添加</span>}
                          <span className="media-dur">{rtToSeconds(a.duration).toFixed(1)}s</span>
                          {!isMissing && <button className="media-add-fab" onClick={() => addAssetAt(a.id)}><IconPlus size={12} /></button>}
                        </div>
                        <div className="media-info">
                          <div className="media-name">{a.name}</div>
                          {isMissing && <button className="btn sm" style={{ padding: '1px 6px', fontSize: 10, borderColor: '#b91c1c', color: '#fecaca' }} onClick={() => handleRelinkAsset(a.id)}>重链</button>}
                        </div>
                      </div>
                      );
                    })}
                  </div>
                )
              )}
              {leftTab === 'text' && (
                <>
                  <div className="jy-sec-head"><span>添加文本</span></div>
                  <div className="text-quick-grid">
                    <button className="text-quick-card" onClick={() => runDispatch([{ type: 'add_clip', kind: 'text', start: playhead, duration: 3, text: '输入字幕内容' }], '添加默认文本')}>
                      <IconText size={18} />
                      <span>默认文本</span>
                    </button>
                    <label className="text-quick-card" style={{ cursor: 'pointer' }}>
                      <IconImport size={18} />
                      <span>导入本地字幕</span>
                      <input type="file" accept=".srt,.txt" hidden onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (f) { runDispatch([{ type: 'import_srt', srt: await f.text() }], '导入本地字幕'); }
                        e.target.value = '';
                      }} />
                    </label>
                  </div>
                  <div className="divider" />
                  <textarea className="input" rows={5} placeholder={'1\n00:00:00,000 --> 00:00:02,500\n这一幕真的封神了'} value={srtInput} onChange={(e) => setSrtInput(e.target.value)} />
                  <div className="row">
                    <button className="btn sm" onClick={() => { if (srtInput.trim()) { runDispatch([{ type: 'import_srt', srt: srtInput }], '导入 SRT'); setSrtInput(''); } }}>粘贴导入 SRT</button>
                    <a className="btn sm" href="/api/srt/export" download>导出 .srt</a>
                  </div>
                </>
              )}
              {leftTab === 'subtitles' && (
                <SubtitlesTab
                  project={project}
                  playhead={playhead}
                  onSeek={seek}
                  onDispatch={runDispatch}
                  onProjectSynced={(p) => { setProject(p); stampSaved(); refresh(); }}
                  onToast={showToast}
                />
              )}
              {leftTab === 'fx' && (
                <>
                  <div className="jy-sec-head"><span>片段转场（作用于当前选中片段）</span></div>
                  <div className="mask-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                    {([['crossfade', '叠化'], ['fade-black', '闪黑'], ['fade-white', '闪白'], ['slide-left', '左滑'], ['wipe-left', '擦除'], ['none', '无']] as const).map(([tType, lbl]) => (
                      <button
                        key={tType}
                        className={`mask-tile ${selectedClip?.transitionIn?.type === tType ? 'active' : ''}`}
                        disabled={!selectedClip}
                        onClick={() => selectedClip && runDispatch([{ type: 'set_transition', clipId: selectedClip.id, side: 'in', transitionType: tType, duration: 0.45 }], `转场 ${lbl}`)}
                      >{lbl}</button>
                    ))}
                  </div>
                  <div className="row">
                    <button
                      className="btn sm"
                      disabled={!selectedClip}
                      onClick={() => selectedClip && runDispatch([{ type: 'set_transition', clipId: selectedClip.id, side: 'out', transitionType: 'fade-black', duration: 0.45 }], '出场闪黑')}
                    >出场闪黑</button>
                    <button
                      className="btn sm"
                      disabled={!selectedClip}
                      onClick={() => selectedClip && runDispatch([{ type: 'set_transition', clipId: selectedClip.id, side: 'out', transitionType: 'none' }], '清出场转场')}
                    >清出场</button>
                  </div>
                  <div className="divider" />
                  <div className="jy-sec-head"><span>独立调节层</span></div>
                  <button
                    className="btn primary sm"
                    onClick={() => runDispatch([{ type: 'add_adjustment_layer', start: playhead, duration: 5 }], '添加调节层')}
                  ><IconPlus size={13} /> 在播放头添加调节层</button>
                  <div className="divider" />
                  <div className="jy-sec-head">
                    <span>本地 .cube LUT 库 ({luts.length})</span>
                    <label className="btn sm" style={{ padding: '1px 6px', fontSize: 10, cursor: 'pointer' }}>
                      上传
                      <input type="file" accept=".cube" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) handleUploadLut(f); e.target.value = ''; }} />
                    </label>
                  </div>
                  {luts.length === 0 ? (
                    <div className="card-meta">把 .cube 放到 <code>data/luts/</code> 或点上方「上传」。</div>
                  ) : (
                    <div className="mask-grid" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
                      {luts.map((l) => (
                        <button
                          key={l.path}
                          className={`mask-tile ${selectedClip?.color.lutPath === l.path ? 'active' : ''}`}
                          disabled={!selectedClip}
                          onClick={() => selectedClip && runDispatch([{ type: 'set_color', clipId: selectedClip.id, color: { lutPath: l.path } }], `应用 LUT ${l.name}`)}
                        >{l.name}</button>
                      ))}
                    </div>
                  )}
                  <div className="card-meta">先选中片段可一键套入转场或 LUT；独立调节层用于统一调色一段画面。</div>
                </>
              )}
              {leftTab === 'audit' && (
                audit && audit.issues.length === 0 ? <div className="empty-hint">时间线质检全绿</div> : audit?.issues.map((it, idx) => (
                  <div key={idx} className={`issue ${it.severity}`} onClick={() => { if (typeof it.timeSeconds === 'number') seek(it.timeSeconds); if (it.targetIds[0]?.startsWith('clip_')) selectClip(it.targetIds[0]); }}>
                    <div style={{ fontWeight: 600 }}>{it.code}</div>
                    <div>{it.message}</div>
                    {it.hint && <div style={{ color: 'var(--text-dim)', marginTop: 2 }}>{it.hint}</div>}
                  </div>
                ))
              )}
              {leftTab === 'markers' && (
                <>
                  <div className="card">
                    <div className="card-title">在 {playhead.toFixed(2)}s 添加标记</div>
                    <select className="input" value={markerKind} onChange={(e) => setMarkerKind(e.target.value as typeof markerKind)}>
                      <option value="todo">TODO 待 Agent 处理</option>
                      <option value="chapter">章节</option>
                      <option value="beat">踩点</option>
                      <option value="review">审片备注</option>
                    </select>
                    <input className="input" placeholder="标题" value={markerLabel} onChange={(e) => setMarkerLabel(e.target.value)} />
                    <input className="input" placeholder="具体要求" value={markerNote} onChange={(e) => setMarkerNote(e.target.value)} />
                    <button className="btn primary sm" onClick={() => { runDispatch([{ type: 'add_marker', time: playhead, kind: markerKind, label: markerLabel || markerKind, note: markerNote || undefined }], '添加标记'); setMarkerLabel(''); setMarkerNote(''); }}>+ 添加标记</button>
                  </div>
                  {project.markers.map((m) => (
                    <div key={m.id} className="card">
                      <div className="card-title">
                        <span style={{ cursor: 'pointer' }} onClick={() => seek(rtToSeconds(m.time))}>{m.label} · {rtToSeconds(m.time).toFixed(2)}s</span>
                        <span className="pill">{m.resolved ? '已完成' : m.kind}</span>
                      </div>
                      {m.note && <div className="card-meta">{m.note}</div>}
                      <div className="row">
                        <button className="btn sm" onClick={() => runDispatch([{ type: 'update_marker', markerId: m.id, resolved: !m.resolved }])}>{m.resolved ? '重开' : '标完成'}</button>
                        <button className="btn sm danger" onClick={() => runDispatch([{ type: 'remove_marker', markerId: m.id }])}>删</button>
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </aside>

        {/* Vertical Splitter 1 */}
        <div className="splitter-v" title="拖动调整左侧面板宽度" onMouseDown={(e) => startResize('left', e)} />

        {/* Center Player Card */}
        <main className="preview-stage">
          <div className="panel-header">
            <span>播放器 · {project.name}</span>
            <span className="pill">{project.settings.width}×{project.settings.height} · {project.settings.fps}fps</span>
          </div>
          <div className="canvas-wrap">
            <PreviewCanvas
              project={project}
              playhead={playhead}
              playing={playing}
              showSafeZone={showSafeZone}
              selectedClipId={selectedClipId}
              liveClipOverride={liveClipOverride}
              onLiveChange={setLiveClipOverride}
              onCommitTransform={(clipId, patch) => runDispatch([{ type: 'set_transform', clipId, transform: patch }], '调整画面变换')}
              onSelectClip={selectClip}
            />
          </div>
          <div className="transport">
            <div className="timecode">
              {rtFormatTimecode(rt(Math.round(playhead * project.settings.timebase), project.settings.timebase), project.settings.fps)}
              <span> / {rtFormatTimecode(totalDur, project.settings.fps)}</span>
            </div>
            <div className="row" style={{ gap: 4 }}>
              <button className="btn ghost sm icon" title="回到开头" onClick={() => seek(0)}><IconSkipBack size={14} /></button>
              <button className="btn ghost sm icon" title="上一帧 (←)" onClick={() => seek(playhead - 1 / project.settings.fps)}><IconPrev size={14} /></button>
              <button className="btn primary sm icon" style={{ width: 32, height: 28, justifyContent: 'center' }} title="播放 / 暂停 (Space)" onClick={() => setPlaying((p) => !p)}>{playing ? <IconPause size={14} /> : <IconPlay size={14} />}</button>
              <button className="btn ghost sm icon" title="下一帧 (→)" onClick={() => seek(playhead + 1 / project.settings.fps)}><IconNext size={14} /></button>
            </div>
            <div className="row" style={{ gap: 4 }}>
              <select
                className="input compact"
                title="画布比例"
                value={`${project.settings.width}x${project.settings.height}`}
                onChange={(e) => {
                  const [w, h] = e.target.value.split('x').map(Number);
                  if (w && h) runDispatch([{ type: 'rename_project', width: w, height: h }], '切换比例');
                }}
              >
                <option value="1920x1080">16:9</option>
                <option value="1080x1920">9:16</option>
                <option value="1080x1080">1:1</option>
                <option value="1440x1080">4:3</option>
                <option value="2560x1080">21:9</option>
              </select>
              <button className={`btn ghost sm ${project.settings.useProxy ? 'active' : ''}`} onClick={() => runDispatch([{ type: 'rename_project', useProxy: !project.settings.useProxy }], '切换代理')}>{project.settings.useProxy ? '代理' : '原画'}</button>
              <button className={`btn ghost sm icon ${showSafeZone ? 'active' : ''}`} title="安全框" onClick={() => setShowSafeZone((s) => !s)}><IconSafeFrame size={15} /></button>
              <button className="btn ghost sm icon" title="全屏预览" onClick={() => {
                const el = document.querySelector('.preview-stage');
                if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
                else el?.requestFullscreen?.().catch(() => {});
              }}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M3 7V3h4M11 3h4v4M15 11v4h-4M7 15H3v-4" /></svg></button>
            </div>
          </div>
        </main>

        {/* Vertical Splitter 2 */}
        <div className="splitter-v" title="拖动调整右侧属性宽度" onMouseDown={(e) => startResize('right', e)} />

        {/* Right Inspector Card */}
        <Inspector
          project={project}
          projectPath={projectPath}
          clip={selectedClip}
          selectedClipIds={selectedClipIds}
          playhead={playhead}
          presetFolders={presetFolders}
          luts={luts}
          onSeek={seek}
          onSelectClip={(id) => selectClip(id, false)}
          onUploadLut={handleUploadLut}
          onLiveChange={setLiveClipOverride}
          onDispatch={runDispatch}
          onSaveGlobalPreset={handleSaveGlobalPreset}
          onRefreshState={refresh}
          onToast={showToast}
        />
      </div>

      {/* Horizontal Splitter */}
      <div className="splitter-h" title="拖动调整时间轴高度" onMouseDown={(e) => startResize('timeline', e)} />

      {/* Bottom Timeline Card */}
      <Timeline
        project={project}
        playhead={playhead}
        selectedClipId={selectedClipId}
        selectedClipIds={selectedClipIds}
        canUndo={Boolean(history?.canUndo)}
        canRedo={Boolean(history?.canRedo)}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onSeek={seek}
        onSelectClip={selectClip}
        onSelectMultiple={selectMultipleClips}
        onDispatch={runDispatch}
        onDropAsset={(assetId, trackId, timeSeconds) => addAssetAt(assetId, trackId, timeSeconds)}
        onDropGlobalPreset={(presetId, trackId, timeSeconds) => handleApplyGlobalPreset(presetId, trackId, timeSeconds)}
        missingAssetIds={missingAssetIds}
        hasClipboard={Boolean(clipboardClip)}
        hasPropsClipboard={Boolean(propsClipboard)}
        onCopyClip={handleCopyClip}
        onPasteClip={handlePasteClip}
        onCopyProps={handleCopyProps}
        onPasteProps={handlePasteProps}
        onRevealAsset={handleRevealAsset}
        onRelinkAsset={handleRelinkAsset}
        onToast={showToast}
      />

      {/* Move Preset Folder Modal */}
      {movingPresetId && (
        <div className="modal-backdrop" onClick={() => setMovingPresetId(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>移动预设到文件夹</h3>
            <button className="btn sm" onClick={async () => { await moveGlobalPresetApi(movingPresetId, null); setMovingPresetId(null); await refreshPresets(); }}>根目录</button>
            {presetFolders.map((f) => (
              <button key={f.id} className="btn sm" onClick={async () => { await moveGlobalPresetApi(movingPresetId, f.id); setMovingPresetId(null); await refreshPresets(); }}><IconFolder size={13} /> {f.name}</button>
            ))}
          </div>
        </div>
      )}

      {/* Export Modal */}
      {showExport && (
        <div className="modal-backdrop" onClick={() => setShowExport(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>导出成片（本地 FFmpeg · 无水印 · 全分辨率解禁）</h3>
            <div className="grid-2">
              <div className="field"><div className="field-head"><span>编码</span></div>
                <select className="input" value={exportOpts.codec} onChange={(e) => setExportOpts({ ...exportOpts, codec: e.target.value as 'h264' | 'hevc' | 'av1' })}>
                  <option value="h264">H.264 (MP4)</option><option value="hevc">H.265 / HEVC</option><option value="av1">AV1</option>
                </select>
              </div>
              <div className="field"><div className="field-head"><span>CRF 画质</span></div>
                <input className="input" type="number" min={0} max={51} value={exportOpts.crf} onChange={(e) => setExportOpts({ ...exportOpts, crf: Number(e.target.value) })} />
              </div>
              <div className="field"><div className="field-head"><span>宽度</span></div><input className="input" type="number" value={exportOpts.width} onChange={(e) => setExportOpts({ ...exportOpts, width: Number(e.target.value) })} /></div>
              <div className="field"><div className="field-head"><span>高度</span></div><input className="input" type="number" value={exportOpts.height} onChange={(e) => setExportOpts({ ...exportOpts, height: Number(e.target.value) })} /></div>
            </div>
            <div className="row wrap">
              <label className="row" style={{ fontSize: 12 }}><input type="checkbox" checked={exportOpts.burnSubtitles} onChange={(e) => setExportOpts({ ...exportOpts, burnSubtitles: e.target.checked })} /> 烧录字幕</label>
              <label className="row" style={{ fontSize: 12 }}><input type="checkbox" checked={exportOpts.exportSrt} onChange={(e) => setExportOpts({ ...exportOpts, exportSrt: e.target.checked })} /> 同时导出 .srt</label>
              <label className="row" style={{ fontSize: 12 }}><input type="checkbox" checked={exportOpts.audioOnly} onChange={(e) => setExportOpts({ ...exportOpts, audioOnly: e.target.checked })} /> 仅导出音频</label>
            </div>
            {lastExportResult && (
              <div className="card" style={{ gap: 6, background: '#1e2c2a', borderColor: '#2d5c58' }}>
                <strong style={{ fontSize: 12, color: 'var(--accent)' }}>导出完成（{(lastExportResult.bytes / 1024 / 1024).toFixed(2)} MB · {lastExportResult.durationSeconds.toFixed(1)}s）</strong>
                <div className="card-meta" style={{ wordBreak: 'break-all', userSelect: 'text' }}>{lastExportResult.outputPath}</div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn sm" onClick={() => { navigator.clipboard.writeText(lastExportResult.outputPath); showToast('已复制成片路径'); }}>复制路径</button>
                  {lastExportResult.srtPath && (
                    <button className="btn sm" onClick={() => { navigator.clipboard.writeText(lastExportResult.srtPath!); showToast('已复制 SRT 路径'); }}>复制 SRT 路径</button>
                  )}
                </div>
              </div>
            )}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setShowExport(false)}>{lastExportResult ? '完成' : '取消'}</button>
              <button className="btn primary" disabled={exportBusy} onClick={handleRunExport}>{exportBusy ? '渲染中…' : lastExportResult ? '重新导出' : '开始导出'}</button>
            </div>
          </div>
        </div>
      )}

      {/* Pending Agent Edit Session Modal */}
      {showSessionModal && (
        <div className="modal-backdrop" onClick={() => setShowSessionModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>审阅 Agent 草稿编辑会话</h3>
            {openSessions.map((es) => (
              <div key={es.id} className="card">
                <div className="card-title"><span>{es.label}</span><span className="pill">{es.commandCount} 条指令</span></div>
                <div className="card-meta">时长 {es.diff.durationDeltaSeconds >= 0 ? '+' : ''}{es.diff.durationDeltaSeconds}s · 新增 {es.diff.addedClipIds.length} · 修改 {es.diff.modifiedClipIds.length} · 删除 {es.diff.removedClipIds.length}</div>
                <div className="row">
                  <button className="btn primary sm" onClick={async () => {
                    const r = await reviewSession(es.id, 'commit');
                    setProject(r.project); setHistory(r.history); setAudit(r.audit); showToast(r.message);
                    if (r.history.openEditSessions.length === 0) setShowSessionModal(false);
                  }}>合入时间线（单条 Undo）</button>
                  <button className="btn danger sm" onClick={async () => {
                    const r = await reviewSession(es.id, 'discard');
                    setProject(r.project); setHistory(r.history); setAudit(r.audit); showToast(r.message);
                    if (r.history.openEditSessions.length === 0) setShowSessionModal(false);
                  }}>丢弃</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
