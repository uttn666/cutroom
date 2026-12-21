import { type CutroomProject, clipEnd, projectDuration } from './schema.js';
import { rtFormatTimecode, rtToSeconds } from './time.js';
import { auditTimeline } from './lint.js';

export interface EditorViewState {
  playheadSeconds: number;
  selectedClipIds: string[];
  activeTrackId?: string;
}

export function getProjectSummary(project: CutroomProject) {
  const dur = projectDuration(project);
  const audit = auditTimeline(project);
  return {
    id: project.id,
    name: project.name,
    revision: project.revision,
    updatedAt: project.updatedAt,
    settings: project.settings,
    durationSeconds: Number(rtToSeconds(dur).toFixed(3)),
    durationTimecode: rtFormatTimecode(dur, project.settings.fps),
    tracks: project.tracks.map((t) => ({
      id: t.id,
      kind: t.kind,
      name: t.name,
      order: t.order,
      muted: t.muted,
      locked: t.locked,
      hidden: t.hidden,
      clipCount: project.clips.filter((c) => c.trackId === t.id).length,
    })),
    assets: project.assets.map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      durationSeconds: Number(rtToSeconds(a.duration).toFixed(3)),
      resolution: a.width > 0 ? `${a.width}x${a.height}` : undefined,
      fps: a.fps || undefined,
      hasProxy: Boolean(a.proxyPath),
      transcriptWords: a.transcript.length,
      sceneCount: a.scenes.length,
      beatCount: a.beats.length,
      silenceCount: a.silences.length,
      tags: a.tags,
    })),
    presets: project.presets.map((p) => ({ id: p.id, name: p.name, kind: p.kind, tags: p.tags })),
    openTodoMarkers: project.markers
      .filter((m) => m.kind === 'todo' && !m.resolved)
      .map((m) => ({ id: m.id, timeSeconds: Number(rtToSeconds(m.time).toFixed(3)), label: m.label, note: m.note })),
    auditSummary: { ok: audit.ok, errorCount: audit.errorCount, warningCount: audit.warningCount },
  };
}

export function getTimelineWindow(
  project: CutroomProject,
  startSeconds: number,
  endSeconds: number,
  detail: 'coarse' | 'full' = 'coarse',
) {
  const clips = project.clips
    .filter((c) => {
      const s = rtToSeconds(c.start);
      const e = rtToSeconds(clipEnd(c));
      return e > startSeconds && s < endSeconds;
    })
    .sort((a, b) => a.start.value - b.start.value)
    .map((c) => {
      const base = {
        id: c.id,
        trackId: c.trackId,
        assetId: c.assetId,
        name: c.name,
        kind: c.kind,
        startSeconds: Number(rtToSeconds(c.start).toFixed(3)),
        durationSeconds: Number(rtToSeconds(c.duration).toFixed(3)),
        endSeconds: Number(rtToSeconds(clipEnd(c)).toFixed(3)),
        speed: c.speed,
        textContent: c.text?.content,
        voiceRole: c.audio.voiceRole,
        tags: c.tags,
      };
      if (detail === 'coarse') return base;
      return {
        ...base,
        sourceInSeconds: Number(rtToSeconds(c.sourceIn).toFixed(3)),
        reverse: c.reverse,
        freezeFrame: c.freezeFrame,
        transform: c.transform,
        chromaKey: c.chromaKey,
        mask: c.mask,
        color: c.color,
        audio: { ...c.audio, fadeInSeconds: rtToSeconds(c.audio.fadeIn), fadeOutSeconds: rtToSeconds(c.audio.fadeOut) },
        text: c.text,
        transitionIn: c.transitionIn,
        transitionOut: c.transitionOut,
        keyframeProps: Object.keys(c.keyframes),
        keyframes: c.keyframes,
      };
    });

  const markers = project.markers
    .filter((m) => {
      const t = rtToSeconds(m.time);
      return t >= startSeconds && t <= endSeconds;
    })
    .map((m) => ({
      id: m.id,
      timeSeconds: Number(rtToSeconds(m.time).toFixed(3)),
      label: m.label,
      note: m.note,
      kind: m.kind,
      resolved: m.resolved,
    }));

  return {
    revision: project.revision,
    window: { startSeconds, endSeconds, detail },
    clipCount: clips.length,
    clips,
    markers,
  };
}

export function getEditorContext(project: CutroomProject, view: EditorViewState) {
  const t = view.playheadSeconds;
  const visibleLayers = project.clips
    .filter((c) => {
      const s = rtToSeconds(c.start);
      const e = rtToSeconds(clipEnd(c));
      return t >= s && t < e;
    })
    .map((c) => {
      const track = project.tracks.find((tr) => tr.id === c.trackId);
      return {
        clipId: c.id,
        name: c.name,
        kind: c.kind,
        trackId: c.trackId,
        trackName: track?.name,
        trackOrder: track?.order ?? 0,
        hidden: track?.hidden ?? false,
        opacity: c.transform.opacity,
        blendMode: c.transform.blendMode,
        maskEnabled: c.mask.enabled ? c.mask.shape : null,
        chromaEnabled: c.chromaKey.enabled,
        text: c.text?.content,
      };
    })
    .sort((a, b) => a.trackOrder - b.trackOrder);

  return {
    revision: project.revision,
    playheadSeconds: t,
    selectedClipIds: view.selectedClipIds,
    activeTrackId: view.activeTrackId,
    visibleLayers,
  };
}

export function searchMediaAndTranscript(
  project: CutroomProject,
  query: string,
  scope: 'all' | 'clips' | 'assets' | 'transcript' | 'markers' | 'presets' = 'all',
) {
  const q = query.trim().toLowerCase();
  const hit = (s?: string) => !q || (s ? s.toLowerCase().includes(q) : false);
  const res: Record<string, unknown[]> = {};

  if (scope === 'all' || scope === 'clips') {
    res.clips = project.clips
      .filter((c) => hit(c.name) || hit(c.text?.content) || c.tags.some((t) => hit(t)))
      .map((c) => ({
        id: c.id,
        name: c.name,
        trackId: c.trackId,
        startSeconds: Number(rtToSeconds(c.start).toFixed(3)),
        durationSeconds: Number(rtToSeconds(c.duration).toFixed(3)),
        text: c.text?.content,
      }));
  }
  if (scope === 'all' || scope === 'assets') {
    res.assets = project.assets
      .filter((a) => hit(a.name) || hit(a.path) || a.tags.some((t) => hit(t)) || a.scenes.some((s) => hit(s.label)))
      .map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        durationSeconds: Number(rtToSeconds(a.duration).toFixed(3)),
        tags: a.tags,
        matchingScenes: a.scenes
          .filter((s) => hit(s.label) || (s.tags ?? []).some((t) => hit(t)))
          .map((s) => ({
            id: s.id,
            startSeconds: Number(rtToSeconds(s.start).toFixed(3)),
            endSeconds: Number(rtToSeconds(s.end).toFixed(3)),
            label: s.label,
          })),
      }));
  }
  if (scope === 'all' || scope === 'transcript') {
    const words: unknown[] = [];
    for (const a of project.assets) {
      for (const w of a.transcript) {
        if (hit(w.word)) {
          words.push({
            assetId: a.id,
            assetName: a.name,
            word: w.word,
            startSeconds: Number(rtToSeconds(w.start).toFixed(3)),
            endSeconds: Number(rtToSeconds(w.end).toFixed(3)),
          });
        }
      }
    }
    res.transcript = words;
  }
  if (scope === 'all' || scope === 'markers') {
    res.markers = project.markers
      .filter((m) => hit(m.label) || hit(m.note))
      .map((m) => ({
        id: m.id,
        timeSeconds: Number(rtToSeconds(m.time).toFixed(3)),
        label: m.label,
        note: m.note,
        kind: m.kind,
        resolved: m.resolved,
      }));
  }
  if (scope === 'all' || scope === 'presets') {
    res.presets = project.presets
      .filter((p) => hit(p.name) || hit(p.description) || p.tags.some((t) => hit(t)))
      .map((p) => ({ id: p.id, name: p.name, kind: p.kind, description: p.description }));
  }
  return res;
}
