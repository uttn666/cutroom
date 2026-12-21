import { useEffect, useRef, useState } from 'react';
import {
  type Clip,
  type CutroomCommand,
  type CutroomProject,
  clipEnd,
  isClipCompatibleWithTrack,
  isSubtitleClip,
  projectDuration,
  rtFormatTimecode,
  rtFromSeconds,
  rtToSeconds,
  sortTracksForTimeline,
} from '@cutroom/core';
import { fetchWaveform, postViewState } from './api.js';
import {
  IconEye,
  IconEyeOff,
  IconFilm,
  IconFreeze,
  IconLayers,
  IconLock,
  IconMagnet,
  IconMusic,
  IconPlus,
  IconRedo,
  IconScissors,
  IconSpark,
  IconText,
  IconTrash,
  IconUndo,
  IconUnlock,
  IconVolume,
  IconVolumeOff,
} from './icons.js';

interface TimelineProps {
  project: CutroomProject;
  playhead: number;
  selectedClipId: string | null;
  selectedClipIds: string[];
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onSeek: (t: number) => void;
  onSelectClip: (id: string | null, multi?: boolean) => void;
  onSelectMultiple: (ids: string[]) => void;
  onDispatch: (cmds: CutroomCommand[], label?: string) => void;
  onDropAsset: (assetId: string, trackId: string, timeSeconds: number) => void;
  onDropGlobalPreset: (presetId: string, trackId: string, timeSeconds: number) => void;
  missingAssetIds: string[];
  hasClipboard: boolean;
  hasPropsClipboard: boolean;
  onCopyClip: (clip: Clip) => void;
  onPasteClip: (timeSeconds: number, trackId?: string) => void;
  onCopyProps: (clip: Clip) => void;
  onPasteProps: (clip: Clip) => void;
  onRevealAsset: (assetId: string) => void;
  onRelinkAsset: (assetId: string) => void;
  onToast: (msg: string) => void;
}

const LANE_H = 38;
const CLIP_COLOR_TAGS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#a855f7', '#ec4899'];

export function Timeline({
  project,
  playhead,
  selectedClipId,
  selectedClipIds,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onSeek,
  onSelectClip,
  onSelectMultiple,
  onDispatch,
  onDropAsset,
  onDropGlobalPreset,
  missingAssetIds,
  hasClipboard,
  hasPropsClipboard,
  onCopyClip,
  onPasteClip,
  onCopyProps,
  onPasteProps,
  onRevealAsset,
  onRelinkAsset,
  onToast,
}: TimelineProps) {
  const [pxPerSec, setPxPerSec] = useState(88);
  const [snapOn, setSnapOn] = useState(true);
  const [snapLineSec, setSnapLineSec] = useState<number | null>(null);
  const [waveforms, setWaveforms] = useState<Record<string, number[]>>({});
  const [showAllEmpty, setShowAllEmpty] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; clip: Clip | null; trackId: string; timeSec: number } | null>(null);
  const [replaceMenuOpen, setReplaceMenuOpen] = useState(false);
  const [dragPreview, setDragPreview] = useState<{
    clipId: string;
    trackId: string;
    start: number;
    duration: number;
    sourceIn: number;
  } | null>(null);
  const dragRef = useRef<{
    mode: 'move' | 'trim-left' | 'trim-right' | 'scrub';
    clip?: Clip;
    startX: number;
    startY: number;
    origTrackIdx: number;
    origStart: number;
    origDur: number;
    origSourceIn: number;
    latest?: { trackId: string; start: number; duration: number; sourceIn: number };
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Canonical top-to-bottom order: effect > text > video (higher order on top) > audio.
  // Hide empty secondary tracks by default so a clean draft shows only 1 main video track.
  const orderedTracks = sortTracksForTimeline(project.tracks);
  const primaryVideoId = project.tracks.find((t) => t.id === 'trk_v1')?.id
    ?? project.tracks.find((t) => t.kind === 'video')?.id;
  const visibleTracks = showAllEmpty
    ? orderedTracks
    : orderedTracks.filter((tr) => tr.id === primaryVideoId || project.clips.some((c) => c.trackId === tr.id));

  useEffect(() => {
    for (const a of project.assets) {
      if (a.hasAudio && !waveforms[a.id]) {
        fetchWaveform(a.id).then((peaks) => {
          if (peaks.length) setWaveforms((prev) => ({ ...prev, [a.id]: peaks }));
        }).catch(() => {});
      }
    }
  }, [project.assets, waveforms]);

  const totalSec = Math.max(20, rtToSeconds(projectDuration(project)) + 10);
  const canvasW = Math.max(920, Math.round(totalSec * pxPerSec));
  const tickStep = pxPerSec >= 110 ? 1 : pxPerSec >= 55 ? 2 : 5;
  const ticks: number[] = [];
  for (let s = 0; s <= totalSec; s += tickStep) ticks.push(s);

  const computeSnap = (t: number, ignoreClipId?: string): { time: number; snappedTo: number | null } => {
    if (!snapOn) return { time: Math.max(0, t), snappedTo: null };
    const thresholdSec = 8 / pxPerSec;
    const targets: number[] = [0, playhead];
    for (const m of project.markers) targets.push(rtToSeconds(m.time));
    for (const c of project.clips) {
      if (c.id === ignoreClipId) continue;
      targets.push(rtToSeconds(c.start), rtToSeconds(clipEnd(c)));
    }
    for (const x of targets) {
      if (Math.abs(t - x) <= thresholdSec) return { time: x, snappedTo: x };
    }
    return { time: Math.max(0, t), snappedTo: null };
  };

  const clientXToSec = (clientX: number) => {
    const el = scrollRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left + el.scrollLeft) / pxPerSec);
  };

  // Global drag listeners for live clip preview + cross-track move + scrubbing
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.mode === 'scrub') {
        onSeek(clientXToSec(e.clientX));
        return;
      }
      if (!d.clip) return;
      const dxSec = (e.clientX - d.startX) / pxPerSec;
      if (d.mode === 'move') {
        const rawStart = Math.max(0, d.origStart + dxSec);
        const snap = computeSnap(rawStart, d.clip.id);
        // Cross-track vertical dragging strictly limited to compatible track kinds (no video on text/audio!)
        const rowShift = Math.round((e.clientY - d.startY) / LANE_H);
        const targetIdx = Math.max(0, Math.min(visibleTracks.length - 1, d.origTrackIdx + rowShift));
        const candidateTrack = visibleTracks[targetIdx];
        const prevTrack = visibleTracks.find((t) => t.id === d.latest?.trackId) ?? visibleTracks.find((t) => t.id === d.clip!.trackId) ?? visibleTracks[0]!;
        const nextTrack = candidateTrack && isClipCompatibleWithTrack(d.clip.kind, candidateTrack.kind)
          ? candidateTrack
          : prevTrack;

        // Strict non-overlap placement: never silently stack a clip over siblings when dragging
        const collides = (st: number, dur: number, sibs: Array<{ s: number; e: number }>) =>
          sibs.some((sib) => st < sib.e - 0.005 && st + dur > sib.s + 0.005);
        const pickFreeStart = (targetTrackId: string, desired: number): number | null => {
          const sibs = project.clips
            .filter((c) => c.id !== d.clip!.id && c.trackId === targetTrackId)
            .map((c) => ({ s: rtToSeconds(c.start), e: rtToSeconds(clipEnd(c)) }));
          if (desired >= 0 && !collides(desired, d.origDur, sibs)) return desired;
          const candidates: number[] = [];
          for (const sib of sibs) {
            if (sib.s - d.origDur >= 0) candidates.push(sib.s - d.origDur);
            candidates.push(sib.e);
          }
          const valid = candidates
            .filter((x) => x >= 0 && !collides(x, d.origDur, sibs))
            .sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired));
          return valid.length > 0 && Math.abs(valid[0]! - desired) <= Math.max(2.5, d.origDur * 0.5)
            ? valid[0]!
            : null;
        };
        let resolvedTrack = nextTrack;
        let startSec = pickFreeStart(nextTrack.id, snap.time);
        if (startSec === null && nextTrack.id !== prevTrack.id) {
          resolvedTrack = prevTrack;
          startSec = pickFreeStart(prevTrack.id, snap.time);
        }
        if (startSec === null) {
          resolvedTrack = visibleTracks.find((t) => t.id === d.clip!.trackId) ?? prevTrack;
          startSec = d.latest?.trackId === resolvedTrack.id ? d.latest.start : d.origStart;
        }
        setSnapLineSec(snap.snappedTo);
        const latest = {
          trackId: resolvedTrack.id,
          start: Number(Math.max(0, startSec).toFixed(3)),
          duration: d.origDur,
          sourceIn: d.origSourceIn,
        };
        d.latest = latest;
        setDragPreview({ clipId: d.clip.id, ...latest });
      } else if (d.mode === 'trim-right') {
        const nextSibStart = project.clips
          .filter((c) => c.id !== d.clip!.id && c.trackId === d.clip!.trackId && rtToSeconds(c.start) >= d.origStart + d.origDur - 0.01)
          .map((c) => rtToSeconds(c.start))
          .sort((a, b) => a - b)[0];
        const rawEnd = Math.max(d.origStart + 0.1, d.origStart + d.origDur + dxSec);
        const snap = computeSnap(rawEnd, d.clip.id);
        setSnapLineSec(snap.snappedTo);
        const clampedEnd = nextSibStart !== undefined ? Math.min(snap.time, nextSibStart) : snap.time;
        const nextDur = Math.max(0.1, Number((clampedEnd - d.origStart).toFixed(3)));
        const latest = { trackId: d.clip.trackId, start: d.origStart, duration: nextDur, sourceIn: d.origSourceIn };
        d.latest = latest;
        setDragPreview({ clipId: d.clip.id, ...latest });
      } else if (d.mode === 'trim-left') {
        const prevSibEnd = project.clips
          .filter((c) => c.id !== d.clip!.id && c.trackId === d.clip!.trackId && rtToSeconds(clipEnd(c)) <= d.origStart + 0.01)
          .map((c) => rtToSeconds(clipEnd(c)))
          .sort((a, b) => b - a)[0] ?? 0;
        const clampedDx = Math.min(d.origDur - 0.1, Math.max(prevSibEnd - d.origStart, dxSec));
        const snap = computeSnap(d.origStart + clampedDx, d.clip.id);
        setSnapLineSec(snap.snappedTo);
        const nextStart = Math.min(d.origStart + d.origDur - 0.1, Math.max(prevSibEnd, Number(snap.time.toFixed(3))));
        const delta = nextStart - d.origStart;
        const latest = {
          trackId: d.clip.trackId,
          start: nextStart,
          duration: Math.max(0.1, Number((d.origDur - delta).toFixed(3))),
          sourceIn: Math.max(0, Number((d.origSourceIn + delta * d.clip.speed).toFixed(3))),
        };
        d.latest = latest;
        setDragPreview({ clipId: d.clip.id, ...latest });
      }
    };
    const onUp = () => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      setSnapLineSec(null);
      setDragPreview(null);
      postViewState({ humanInteracting: false });
      if (d.mode === 'scrub' || !d.clip || !d.latest) return;
      if (d.mode === 'move') {
        if (d.latest.start !== d.origStart || d.latest.trackId !== d.clip.trackId) {
          onDispatch([{ type: 'move_clip', clipId: d.clip.id, start: d.latest.start, trackId: d.latest.trackId }], `移动片段 ${d.clip.name}`);
        }
      } else if (d.mode === 'trim-right') {
        if (d.latest.duration !== d.origDur) {
          onDispatch([{ type: 'trim_clip', clipId: d.clip.id, duration: d.latest.duration }], `裁剪出点 ${d.clip.name}`);
        }
      } else if (d.mode === 'trim-left') {
        if (d.latest.start !== d.origStart) {
          onDispatch([{ type: 'trim_clip', clipId: d.clip.id, start: d.latest.start, duration: d.latest.duration, sourceIn: d.latest.sourceIn }], `裁剪入点 ${d.clip.name}`);
        }
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  });

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => { setCtxMenu(null); setReplaceMenuOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  const startClipDrag = (e: React.MouseEvent, clip: Clip, mode: 'move' | 'trim-left' | 'trim-right') => {
    e.stopPropagation();
    const multi = e.shiftKey || e.ctrlKey || e.metaKey;
    onSelectClip(clip.id, multi);
    if (multi && mode === 'move') return;
    postViewState({ humanInteracting: true, selectedClipIds: [clip.id] });
    const origTrackIdx = Math.max(0, visibleTracks.findIndex((t) => t.id === clip.trackId));
    dragRef.current = {
      mode,
      clip,
      startX: e.clientX,
      startY: e.clientY,
      origTrackIdx,
      origStart: rtToSeconds(clip.start),
      origDur: rtToSeconds(clip.duration),
      origSourceIn: rtToSeconds(clip.sourceIn),
    };
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey) {
      e.preventDefault();
      setPxPerSec((p) => Math.max(20, Math.min(260, Math.round(p * (e.deltaY < 0 ? 1.15 : 0.87)))));
    } else if (Math.abs(e.deltaY) > 0 && Math.abs(e.deltaX) === 0 && !e.shiftKey && scrollRef.current) {
      // Shift vertical wheel to horizontal timeline pan when scrolling horizontally fits better
      scrollRef.current.scrollLeft += e.deltaY;
    }
  };

  const handleTrackDrop = (e: React.DragEvent, trackId: string) => {
    e.preventDefault();
    const dropSec = computeSnap(clientXToSec(e.clientX)).time;
    const assetId = e.dataTransfer.getData('application/cutroom-asset');
    const presetId = e.dataTransfer.getData('application/cutroom-preset');
    if (assetId) onDropAsset(assetId, trackId, Number(dropSec.toFixed(3)));
    else if (presetId) onDropGlobalPreset(presetId, trackId, Number(dropSec.toFixed(3)));
  };

  const selectedClip = project.clips.find((c) => c.id === selectedClipId) ?? null;

  // Detect any pre-existing same-track clip overlaps so users can separate them in 1 click
  const overlappingClipIds = new Set<string>();
  for (const tr of project.tracks) {
    const onTr = project.clips.filter((c) => c.trackId === tr.id).sort((a, b) => a.start.value - b.start.value);
    for (let i = 0; i < onTr.length; i++) {
      const a = onTr[i]!;
      const ae = rtToSeconds(clipEnd(a));
      for (let j = i + 1; j < onTr.length; j++) {
        const b = onTr[j]!;
        if (rtToSeconds(b.start) < ae - 0.005) {
          overlappingClipIds.add(a.id);
          overlappingClipIds.add(b.id);
        } else break;
      }
    }
  }

  const trimSide = (side: 'left' | 'right') => {
    if (!selectedClip) return;
    const cs = rtToSeconds(selectedClip.start);
    const ce = rtToSeconds(clipEnd(selectedClip));
    if (playhead <= cs + 0.05 || playhead >= ce - 0.05) return;
    if (side === 'left') {
      const delta = playhead - cs;
      onDispatch([{
        type: 'trim_clip',
        clipId: selectedClip.id,
        start: Number(playhead.toFixed(3)),
        duration: Number((ce - playhead).toFixed(3)),
        sourceIn: Number((rtToSeconds(selectedClip.sourceIn) + delta * selectedClip.speed).toFixed(3)),
      }], '裁切左侧');
    } else {
      onDispatch([{ type: 'trim_clip', clipId: selectedClip.id, duration: Number((playhead - cs).toFixed(3)) }], '裁切右侧');
    }
  };

  const trackIcon = (kind: string) => {
    if (kind === 'audio') return <IconMusic size={12} />;
    if (kind === 'text') return <IconText size={12} />;
    return <IconFilm size={12} />;
  };

  return (
    <section className="timeline-panel">
      <div className="tl-toolbar">
        <div className="row" style={{ gap: 3 }}>
          <button
            className="btn ghost sm icon"
            title="在播放头添加字幕"
            onClick={() => onDispatch([{ type: 'add_clip', kind: 'text', start: playhead, duration: 3, text: '输入字幕内容' }], '添加字幕')}
          ><IconPlus size={14} /></button>
          <button className="btn ghost sm icon" disabled={!canUndo} title="撤销 (Ctrl+Z)" onClick={onUndo}><IconUndo size={14} /></button>
          <button className="btn ghost sm icon" disabled={!canRedo} title="重做 (Ctrl+Shift+Z)" onClick={onRedo}><IconRedo size={14} /></button>
          <span className="tb-sep" />
          <button className="btn ghost sm" disabled={!selectedClip} title="分割 (Ctrl+B)" onClick={() => selectedClip && onDispatch([{ type: 'split_clip', clipId: selectedClip.id, at: playhead }], '分割片段')}><IconScissors size={13} /> 分割</button>
          <button className="btn ghost sm icon" disabled={!selectedClip} title="删除播放头左侧" onClick={() => trimSide('left')}>[|</button>
          <button className="btn ghost sm icon" disabled={!selectedClip} title="删除播放头右侧" onClick={() => trimSide('right')}>|]</button>
          <button className="btn ghost sm icon" disabled={!selectedClip} title="删除 (Delete)" onClick={() => selectedClip && onDispatch([{ type: 'delete_clip', clipId: selectedClip.id, ripple: false }], '删除片段')}><IconTrash size={13} /></button>
          <button className="btn ghost sm" disabled={!selectedClip} title="波纹删除 (Shift+Delete)" onClick={() => selectedClip && onDispatch([{ type: 'delete_clip', clipId: selectedClip.id, ripple: true }], '波纹删除')}>波纹删</button>
          <button className="btn ghost sm icon" disabled={!selectedClip || (selectedClip.kind !== 'video' && selectedClip.kind !== 'image')} title="定格当前帧" onClick={() => selectedClip && onDispatch([{ type: 'freeze_frame', clipId: selectedClip.id, at: playhead, duration: 2 }], '定格帧')}><IconFreeze size={13} /></button>
          <button className="btn ghost sm icon" disabled={!selectedClip} title="复合片段" onClick={() => selectedClip && onDispatch([{ type: 'create_compound_clip', clipIds: [selectedClip.id], name: `${selectedClip.name} 复合` }], '复合片段')}><IconLayers size={13} /></button>
        </div>

        <div className="row" style={{ gap: 6 }}>
          {overlappingClipIds.size > 0 && (
            <button
              className="btn sm"
              style={{ borderColor: '#d97706', color: '#fde68a', fontSize: 11 }}
              title="将同轨重叠的片段自动分离到独立轨道（可撤销）"
              onClick={() => onDispatch([{ type: 'resolve_overlaps' }], '分离重叠片段')}
            >分离重叠 ({overlappingClipIds.size})</button>
          )}
          <button className="btn ghost sm" onClick={() => onDispatch([{ type: 'duck_bgm_under_voice', bgmVolume: 0.2, normalVolume: 0.7 }], 'BGM 智能闪避')}><IconSpark size={13} /> 闪避</button>
          <button className="btn ghost sm" onClick={() => onDispatch([{ type: 'apply_ken_burns_all', trackId: project.tracks[0]!.id, zoomDelta: 0.08 }], '静帧微推')}>微推</button>
          <button className={`btn ghost sm icon ${snapOn ? 'active' : ''}`} title="磁吸对齐" onClick={() => setSnapOn((v) => !v)}><IconMagnet size={13} /></button>
          <span className="tb-sep" />
          <button className="btn ghost sm" onClick={() => { setShowAllEmpty(true); onDispatch([{ type: 'add_track', kind: 'video', name: `V${project.tracks.filter((t) => t.kind === 'video').length + 1}` }]); }}>+V</button>
          <button className="btn ghost sm" onClick={() => { setShowAllEmpty(true); onDispatch([{ type: 'add_track', kind: 'audio', name: `A${project.tracks.filter((t) => t.kind === 'audio').length + 1}` }]); }}>+A</button>
          <button className="btn ghost sm icon" title="缩放适配全片" onClick={() => {
            const avail = Math.max(300, (scrollRef.current?.clientWidth ?? 900) - 40);
            const dur = Math.max(1, rtToSeconds(projectDuration(project)));
            setPxPerSec(Math.max(20, Math.min(240, Math.floor(avail / dur))));
          }}>适配</button>
          <input type="range" min={20} max={240} value={pxPerSec} onChange={(e) => setPxPerSec(Number(e.target.value))} title="Ctrl + 滚轮也可缩放" style={{ width: 84 }} />
        </div>
      </div>

      <div className="tl-body">
        <div className="tl-headers">
          <div className="tl-ruler-corner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 6 }}>
            <span>轨道 ({visibleTracks.length})</span>
            {project.tracks.length > visibleTracks.length || showAllEmpty ? (
              <button
                className="icon-ghost"
                style={{ fontSize: 10, padding: '1px 4px', color: showAllEmpty ? 'var(--accent)' : 'var(--text-muted)' }}
                title="显示/隐藏空轨道"
                onClick={() => setShowAllEmpty((v) => !v)}
              >{showAllEmpty ? '收起空轨' : '空轨'}</button>
            ) : null}
          </div>
          {visibleTracks.map((tr) => (
            <div key={tr.id} className="tl-track-head" style={{ height: LANE_H }}>
              <span className="row" style={{ gap: 5, minWidth: 0, overflow: 'hidden' }}>
                <span style={{ opacity: 0.65, display: 'grid', placeItems: 'center' }}>{trackIcon(tr.kind)}</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tr.name}</span>
              </span>
              <span className="row" style={{ gap: 1 }}>
                <button className={tr.solo ? 'on' : ''} title="独奏 (S)" style={{ fontSize: 10, fontWeight: 700, padding: '2px 4px' }} onClick={() => onDispatch([{ type: 'update_track', trackId: tr.id, solo: !tr.solo }])}>S</button>
                <button className={tr.muted ? 'on' : ''} title="静音" onClick={() => onDispatch([{ type: 'update_track', trackId: tr.id, muted: !tr.muted }])}>{tr.muted ? <IconVolumeOff size={12} /> : <IconVolume size={12} />}</button>
                <button className={tr.hidden ? 'on' : ''} title="隐藏" onClick={() => onDispatch([{ type: 'update_track', trackId: tr.id, hidden: !tr.hidden }])}>{tr.hidden ? <IconEyeOff size={12} /> : <IconEye size={12} />}</button>
                <button className={tr.locked ? 'on' : ''} title="锁定" onClick={() => onDispatch([{ type: 'update_track', trackId: tr.id, locked: !tr.locked }])}>{tr.locked ? <IconLock size={12} /> : <IconUnlock size={12} />}</button>
              </span>
            </div>
          ))}
          <div style={{ height: 18, flexShrink: 0 }} />
        </div>

        <div
          className="tl-scroll"
          ref={scrollRef}
          onWheel={handleWheel}
          onClick={(e) => {
            if ((e.target as HTMLElement).classList.contains('tl-track-lane') || e.target === scrollRef.current) {
              onSeek(clientXToSec(e.clientX));
              onSelectClip(null);
            }
          }}
        >
          <div className="tl-canvas" style={{ width: canvasW, paddingBottom: 18 }}>
            <div
              className="tl-ruler"
              onMouseDown={(e) => {
                postViewState({ humanInteracting: true });
                dragRef.current = { mode: 'scrub', startX: e.clientX, startY: e.clientY, origTrackIdx: 0, origStart: 0, origDur: 0, origSourceIn: 0 };
                onSeek(clientXToSec(e.clientX));
              }}
            >
              {ticks.map((s) => (
                <div key={s} className="tl-tick" style={{ left: s * pxPerSec }}>
                  {s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `00:${String(s).padStart(2, '0')}`}
                </div>
              ))}
              {project.markers.map((m) => (
                <div
                  key={m.id}
                  className="tl-marker"
                  title={`${m.label}${m.note ? ` — ${m.note}` : ''}`}
                  style={{ left: rtToSeconds(m.time) * pxPerSec, background: m.resolved ? '#64748b' : m.color }}
                  onClick={(e) => { e.stopPropagation(); onSeek(rtToSeconds(m.time)); }}
                />
              ))}
            </div>

            {visibleTracks.map((tr) => {
              const clips = project.clips.filter((c) => {
                const effTrack = dragPreview?.clipId === c.id ? dragPreview.trackId : c.trackId;
                return effTrack === tr.id;
              });
              return (
                <div
                  key={tr.id}
                  className="tl-track-lane"
                  style={{ height: LANE_H }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => handleTrackDrop(e, tr.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setReplaceMenuOpen(false);
                    setCtxMenu({ x: Math.min(window.innerWidth - 200, e.clientX), y: Math.min(window.innerHeight - 280, e.clientY), clip: null, trackId: tr.id, timeSec: clientXToSec(e.clientX) });
                  }}
                >
                  {clips.map((c) => {
                    const isDragging = dragPreview?.clipId === c.id;
                    const effStart = isDragging ? dragPreview!.start : rtToSeconds(c.start);
                    const effDur = isDragging ? dragPreview!.duration : rtToSeconds(c.duration);
                    const left = effStart * pxPerSec;
                    const width = Math.max(16, effDur * pxPerSec);
                    const peaks = c.assetId ? waveforms[c.assetId] : undefined;
                    const kfTimes = Object.values(c.keyframes).flat().map((k) => rtToSeconds(k.time));
                    const isVisual = (c.kind === 'video' || c.kind === 'image') && c.assetId;
                    const isMissing = Boolean(c.assetId && missingAssetIds.includes(c.assetId));
                    const isOverlap = !isDragging && overlappingClipIds.has(c.id);
                    const isSub = isSubtitleClip(c, project);
                    const durTc = rtFormatTimecode(rtFromSeconds(effDur, project.settings.timebase), project.settings.fps);
                    const assetDur = c.assetId ? Math.max(0.01, rtToSeconds(project.assets.find((a) => a.id === c.assetId)?.duration ?? { value: 0, rate: 90000 })) : 0;
                    let slicedPeaks: number[] = [];
                    if (peaks && peaks.length > 0 && (c.kind === 'audio' || c.kind === 'video')) {
                      const srcInSec = isDragging ? dragPreview!.sourceIn : rtToSeconds(c.sourceIn);
                      const srcEndSec = srcInSec + effDur * (c.speed || 1);
                      const i0 = assetDur > 0 ? Math.max(0, Math.min(peaks.length - 1, Math.floor((srcInSec / assetDur) * peaks.length))) : 0;
                      const i1 = assetDur > 0 ? Math.max(i0 + 1, Math.min(peaks.length, Math.ceil((srcEndSec / assetDur) * peaks.length))) : peaks.length;
                      const barCount = Math.max(8, Math.min(240, Math.floor(width / 3)));
                      const span = Math.max(1, i1 - i0);
                      slicedPeaks = Array.from({ length: barCount }, (_, idx) => {
                        const a = i0 + Math.floor((idx / barCount) * span);
                        const b = Math.max(a + 1, i0 + Math.floor(((idx + 1) / barCount) * span));
                        let maxP = 0;
                        for (let k = a; k < Math.min(peaks.length, b); k++) maxP = Math.max(maxP, peaks[k] ?? 0);
                        return maxP;
                      });
                    }
                    return (
                      <div
                        key={c.id}
                        className={`tl-clip kind-${c.kind} ${selectedClipIds.includes(c.id) ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${c.disabled ? 'is-disabled' : ''} ${isMissing ? 'is-missing' : ''} ${isOverlap ? 'is-overlapping' : ''}`}
                        style={{
                          left,
                          width,
                          backgroundImage: isVisual && !isMissing ? `url(/api/thumb?assetId=${encodeURIComponent(c.assetId!)})` : undefined,
                          borderLeft: c.colorLabel ? `4px solid ${c.colorLabel}` : undefined,
                        }}
                        title={`${c.text?.content ?? c.name} · ${durTc}${c.disabled ? ' (已停用)' : ''}${isMissing ? ' (媒体丢失)' : ''}${isOverlap ? ' (同轨重叠，点击工具栏「分离重叠」)' : ''}`}
                        onClick={(e) => { e.stopPropagation(); onSelectClip(c.id, e.shiftKey || e.ctrlKey || e.metaKey); }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelectClip(c.id, false);
                          setReplaceMenuOpen(false);
                          setCtxMenu({ x: Math.max(12, Math.min(window.innerWidth - 220, e.clientX)), y: Math.max(12, Math.min(window.innerHeight - 520, e.clientY)), clip: c, trackId: tr.id, timeSec: clientXToSec(e.clientX) });
                        }}
                        onMouseDown={(e) => startClipDrag(e, c, 'move')}
                      >
                        <div className="tl-handle left" onMouseDown={(e) => startClipDrag(e, c, 'trim-left')} />
                        {slicedPeaks.length > 0 && (
                          <div className="tl-wave">
                            {slicedPeaks.map((p, i) => (
                              <span key={i} style={{ height: `${Math.max(10, Math.round(p * 100))}%` }} />
                            ))}
                          </div>
                        )}
                        <span className="tl-clip-label">
                          {c.kind === 'text' && <span className="tl-text-glyph">{isSub ? 'A|' : 'T'}</span>}
                          <span>{c.text?.content?.replace(/\n/g, ' ') ?? c.name}</span>
                          {width >= 120 && <span className="tl-clip-dur">{durTc}</span>}
                          {isOverlap && <span className="tl-clip-flag overlap">重叠</span>}
                          {c.disabled && <span className="tl-clip-flag">停用</span>}
                          {isMissing && <span className="tl-clip-flag missing">丢失</span>}
                        </span>
                        {(c.kind === 'video' || c.kind === 'audio') && c.speed !== 1 && (
                          <span className="tl-speed-badge">{c.speed.toFixed(2)}x</span>
                        )}
                        {kfTimes.map((kt, idx) => (
                          <span key={idx} className="tl-kf-dot" style={{ left: Math.min(width - 4, kt * pxPerSec) }} />
                        ))}
                        <div className="tl-handle right" onMouseDown={(e) => startClipDrag(e, c, 'trim-right')} />
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {snapLineSec !== null && <div className="snap-line" style={{ left: snapLineSec * pxPerSec }} />}
            <div className="playhead" style={{ left: playhead * pxPerSec }} />
          </div>
        </div>
      </div>

      {ctxMenu && (
        <div
          className="tl-ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {ctxMenu.clip ? (
            <>
              <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'split_clip', clipId: ctxMenu.clip!.id, at: playhead }], '分割片段'); setCtxMenu(null); }}>
                <span>在播放头分割</span><kbd>Ctrl+B</kbd>
              </button>
              <button className="tl-ctx-item" onClick={() => { onCopyClip(ctxMenu.clip!); setCtxMenu(null); }}>
                <span>复制</span><kbd>Ctrl+C</kbd>
              </button>
              <button className="tl-ctx-item" disabled={!hasClipboard} onClick={() => { onPasteClip(playhead, ctxMenu.trackId); setCtxMenu(null); }}>
                <span>粘贴到播放头</span><kbd>Ctrl+V</kbd>
              </button>
              <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'duplicate_clip', clipId: ctxMenu.clip!.id }], '创建副本'); setCtxMenu(null); }}>
                <span>创建副本</span><kbd>Ctrl+D</kbd>
              </button>
              <button className="tl-ctx-item" onClick={() => { onCopyProps(ctxMenu.clip!); setCtxMenu(null); }}>
                <span>复制属性</span>
              </button>
              <button className="tl-ctx-item" disabled={!hasPropsClipboard} onClick={() => { onPasteProps(ctxMenu.clip!); setCtxMenu(null); }}>
                <span>粘贴属性</span>
              </button>
              <button className="tl-ctx-item" onClick={() => {
                const nextDisabled = !ctxMenu.clip!.disabled;
                onDispatch([{ type: 'set_clip_flags', clipId: ctxMenu.clip!.id, disabled: nextDisabled }], nextDisabled ? '停用片段' : '启用片段');
                setCtxMenu(null);
              }}>
                <span>{ctxMenu.clip.disabled ? '启用片段' : '停用片段'}</span>
              </button>
              <div className="tl-ctx-colors">
                {CLIP_COLOR_TAGS.map((hex) => (
                  <button
                    key={hex}
                    className={`tl-color-dot ${ctxMenu.clip!.colorLabel === hex ? 'active' : ''}`}
                    style={{ background: hex }}
                    title="设置片段颜色标签"
                    onClick={() => { onDispatch([{ type: 'set_clip_flags', clipId: ctxMenu.clip!.id, colorLabel: hex }], '颜色标签'); setCtxMenu(null); }}
                  />
                ))}
                <button className="tl-color-reset" title="清除颜色标签" onClick={() => { onDispatch([{ type: 'set_clip_flags', clipId: ctxMenu.clip!.id, colorLabel: null }], '清除颜色标签'); setCtxMenu(null); }}>×</button>
              </div>
              {ctxMenu.clip.colorLabel && (
                <button className="tl-ctx-item" onClick={() => {
                  const same = project.clips.filter((x) => x.colorLabel === ctxMenu.clip!.colorLabel).map((x) => x.id);
                  onSelectMultiple(same);
                  onToast(`已选中 ${same.length} 个同色片段`);
                  setCtxMenu(null);
                }}>
                  <span>选同色片段</span>
                </button>
              )}
              <div className="tl-ctx-sep" />
              {ctxMenu.clip.assetId && (
                missingAssetIds.includes(ctxMenu.clip.assetId) ? (
                  <button className="tl-ctx-item" style={{ color: '#fecaca' }} onClick={() => { onRelinkAsset(ctxMenu.clip!.assetId!); setCtxMenu(null); }}>
                    <span>重链丢失素材…</span>
                  </button>
                ) : (
                  <button className="tl-ctx-item" onClick={() => { onRevealAsset(ctxMenu.clip!.assetId!); setCtxMenu(null); }}>
                    <span>打开文件所在位置</span>
                  </button>
                )
              )}
              {ctxMenu.clip.kind === 'video' && (
                <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'extract_audio', clipId: ctxMenu.clip!.id, muteOriginal: true }], '分离音频'); setCtxMenu(null); onToast('已分离独立音轨并静音原片'); }}>
                  <span>分离音频</span>
                </button>
              )}
              {(ctxMenu.clip.kind === 'video' || ctxMenu.clip.kind === 'image') && (
                <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'freeze_frame', clipId: ctxMenu.clip!.id, at: playhead, duration: 2 }], '定格帧'); setCtxMenu(null); }}>
                  <span>定格当前帧</span>
                </button>
              )}
              {(ctxMenu.clip.kind === 'video' || ctxMenu.clip.kind === 'image' || ctxMenu.clip.kind === 'audio') && (
                <>
                  <button className="tl-ctx-item" onClick={() => setReplaceMenuOpen((v) => !v)}>
                    <span>替换素材 {replaceMenuOpen ? '▴' : '▸'}</span>
                  </button>
                  {replaceMenuOpen && (
                    <div className="tl-ctx-sub">
                      {project.assets
                        .filter((a) => isClipCompatibleWithTrack(a.kind, project.tracks.find((t) => t.id === ctxMenu.clip!.trackId)?.kind ?? 'video') && a.id !== ctxMenu.clip!.assetId)
                        .map((a) => (
                          <button
                            key={a.id}
                            className="tl-ctx-item"
                            style={{ fontSize: 11, padding: '4px 6px' }}
                            onClick={() => {
                              onDispatch([{ type: 'replace_clip_asset', clipId: ctxMenu.clip!.id, assetId: a.id }], `替换素材 ${a.name}`);
                              setCtxMenu(null);
                              onToast(`已替换为：${a.name}`);
                            }}
                          >{a.name}</button>
                        ))}
                      {project.assets.filter((a) => isClipCompatibleWithTrack(a.kind, project.tracks.find((t) => t.id === ctxMenu.clip!.trackId)?.kind ?? 'video') && a.id !== ctxMenu.clip!.assetId).length === 0 && (
                        <span className="card-meta" style={{ fontSize: 10 }}>无同类型可替换素材</span>
                      )}
                    </div>
                  )}
                </>
              )}
              <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'create_compound_clip', clipIds: [ctxMenu.clip!.id], name: `${ctxMenu.clip!.name} 复合` }], '复合片段'); setCtxMenu(null); }}>
                <span>新建复合片段</span>
              </button>
              <div className="tl-ctx-sep" />
              <button className="tl-ctx-item danger" onClick={() => { onDispatch([{ type: 'delete_clip', clipId: ctxMenu.clip!.id, ripple: false }], '删除片段'); onSelectClip(null); setCtxMenu(null); }}>
                <span>删除</span><kbd>Del</kbd>
              </button>
              <button className="tl-ctx-item danger" onClick={() => { onDispatch([{ type: 'delete_clip', clipId: ctxMenu.clip!.id, ripple: true }], '波纹删除'); onSelectClip(null); setCtxMenu(null); }}>
                <span>波纹删除</span><kbd>Shift+Del</kbd>
              </button>
            </>
          ) : (
            <>
              <button className="tl-ctx-item" disabled={!hasClipboard} onClick={() => { onPasteClip(Number(ctxMenu.timeSec.toFixed(3)), ctxMenu.trackId); setCtxMenu(null); }}>
                <span>在此处粘贴</span><kbd>Ctrl+V</kbd>
              </button>
              <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'add_marker', time: Number(ctxMenu.timeSec.toFixed(3)), label: '待处理', kind: 'todo' }], '添加标记'); setCtxMenu(null); }}>
                <span>在此处打标记</span><kbd>M</kbd>
              </button>
              <button className="tl-ctx-item" onClick={() => { onDispatch([{ type: 'add_clip', kind: 'text', start: Number(ctxMenu.timeSec.toFixed(3)), duration: 3, text: '输入字幕内容' }], '添加字幕'); setCtxMenu(null); }}>
                <span>在此处添加字幕</span>
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
