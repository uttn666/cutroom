import { type CutroomProject, clipEnd, evalKeyframes } from './schema.js';
import { rt, rtToSeconds } from './time.js';

export type LintSeverity = 'error' | 'warning' | 'info';

export interface LintIssue {
  code: string;
  severity: LintSeverity;
  message: string;
  targetIds: string[];
  timeSeconds?: number;
  hint?: string;
}

export interface AuditReport {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  issues: LintIssue[];
}

export function auditTimeline(project: CutroomProject): AuditReport {
  const issues: LintIssue[] = [];
  const assetMap = new Map(project.assets.map((a) => [a.id, a]));
  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));
  const fps = project.settings.fps;
  const minFrames = 4;

  // Check missing tracks & missing assets & short clips & out-of-bounds sourceIn
  for (const clip of project.clips) {
    if (!trackMap.has(clip.trackId)) {
      issues.push({
        code: 'MISSING_TRACK',
        severity: 'error',
        message: `Clip "${clip.name}" (${clip.id}) references missing track "${clip.trackId}".`,
        targetIds: [clip.id],
        timeSeconds: rtToSeconds(clip.start),
        hint: 'Move the clip to an existing track or recreate the missing track.',
      });
    }
    if (clip.assetId && !assetMap.has(clip.assetId)) {
      issues.push({
        code: 'MISSING_ASSET',
        severity: 'error',
        message: `Clip "${clip.name}" (${clip.id}) references missing asset "${clip.assetId}".`,
        targetIds: [clip.id],
        timeSeconds: rtToSeconds(clip.start),
        hint: 'Import the media file or remove this orphan clip.',
      });
    }
    const durSec = rtToSeconds(clip.duration);
    if (durSec <= 0) {
      issues.push({
        code: 'ZERO_DURATION',
        severity: 'error',
        message: `Clip "${clip.name}" (${clip.id}) has non-positive duration (${durSec.toFixed(3)}s).`,
        targetIds: [clip.id],
        timeSeconds: rtToSeconds(clip.start),
        hint: 'Delete this clip or extend its duration.',
      });
    } else if (durSec < minFrames / fps && clip.kind !== 'text') {
      issues.push({
        code: 'SHORT_CLIP',
        severity: 'warning',
        message: `Clip "${clip.name}" (${clip.id}) is very short (${Math.round(durSec * fps)} frames, ${durSec.toFixed(2)}s).`,
        targetIds: [clip.id],
        timeSeconds: rtToSeconds(clip.start),
        hint: 'Verify this micro-cut is intentional or remove it.',
      });
    }
    if (clip.assetId) {
      const asset = assetMap.get(clip.assetId);
      if (asset && asset.kind !== 'image' && !clip.freezeFrame) {
        const neededSrc = rtToSeconds(clip.sourceIn) + durSec * clip.speed;
        const avail = rtToSeconds(asset.duration);
        if (avail > 0 && neededSrc > avail + 0.05) {
          issues.push({
            code: 'SOURCE_OVERRUN',
            severity: 'warning',
            message: `Clip "${clip.name}" extends past asset "${asset.name}" duration (${neededSrc.toFixed(2)}s > ${avail.toFixed(2)}s).`,
            targetIds: [clip.id, asset.id],
            timeSeconds: rtToSeconds(clip.start),
            hint: 'Trim duration, lower speed, or enable freezeFrame.',
          });
        }
      }
    }

    // Audio clipping heuristic (gain > 1.5 linear ~ +3.5dB)
    const maxVol = clip.keyframes['audio.volume']?.length
      ? Math.max(...clip.keyframes['audio.volume'].map((k) => k.value))
      : clip.audio.volume;
    if (!clip.audio.muted && maxVol > 1.6) {
      issues.push({
        code: 'AUDIO_CLIPPING_RISK',
        severity: 'warning',
        message: `Clip "${clip.name}" (${clip.id}) peak volume gain is ${maxVol.toFixed(2)}x (>1.6x, clipping risk).`,
        targetIds: [clip.id],
        timeSeconds: rtToSeconds(clip.start),
        hint: 'Lower audio.volume or run normalize/duck commands.',
      });
    }

    // Caption length check
    if (clip.kind === 'text' && clip.text) {
      const lines = clip.text.content.split(/\r?\n/);
      const maxLine = Math.max(...lines.map((l) => l.length));
      if (maxLine > 22) {
        issues.push({
          code: 'CAPTION_TOO_LONG',
          severity: 'warning',
          message: `Caption "${clip.text.content.slice(0, 18)}..." has ${maxLine} chars on one line (>22).`,
          targetIds: [clip.id],
          timeSeconds: rtToSeconds(clip.start),
          hint: 'Split caption into two lines or shorter timed segments.',
        });
      }
    }
  }

  // Per-track gaps (primary video track) and overlaps (same track)
  for (const track of project.tracks) {
    const clips = project.clips
      .filter((c) => c.trackId === track.id)
      .sort((a, b) => a.start.value - b.start.value);
    for (let i = 0; i < clips.length - 1; i++) {
      const cur = clips[i]!;
      const next = clips[i + 1]!;
      const endSec = rtToSeconds(clipEnd(cur));
      const nextSec = rtToSeconds(next.start);
      if (endSec > nextSec + 0.01) {
        issues.push({
          code: track.kind === 'text' ? 'CAPTION_OVERLAP' : 'CLIP_OVERLAP',
          severity: 'warning',
          message: `Track "${track.name}" has overlapping clips "${cur.name}" and "${next.name}" (${(endSec - nextSec).toFixed(2)}s).`,
          targetIds: [cur.id, next.id],
          timeSeconds: nextSec,
          hint: 'Trim the earlier clip or move the later clip forward.',
        });
      } else if (track.kind === 'video' && track.order === 0 && nextSec - endSec > 0.04) {
        issues.push({
          code: 'BLACK_GAP',
          severity: 'warning',
          message: `Primary video track "${track.name}" has a ${(nextSec - endSec).toFixed(2)}s gap between "${cur.name}" and "${next.name}".`,
          targetIds: [cur.id, next.id],
          timeSeconds: endSec,
          hint: 'Close the gap (ripple move) or insert B-roll.',
        });
      }
    }
  }

  // Detect audio-only tail where audio runs past the last visible video/image clip (causes black screen export)
  const activeVisual = project.clips.filter((c) => !c.disabled && !trackMap.get(c.trackId)?.hidden && (c.kind === 'video' || c.kind === 'image' || c.kind === 'compound'));
  const activeAudio = project.clips.filter((c) => !c.disabled && !c.audio.muted && !trackMap.get(c.trackId)?.muted && (c.kind === 'audio' || c.kind === 'video'));
  if (activeVisual.length > 0 && activeAudio.length > 0) {
    const maxVisEnd = Math.max(...activeVisual.map((c) => rtToSeconds(clipEnd(c))));
    const maxAudEnd = Math.max(...activeAudio.map((c) => rtToSeconds(clipEnd(c))));
    if (maxAudEnd > maxVisEnd + 1.0) {
      issues.push({
        code: 'BLACK_TAIL',
        severity: 'warning',
        message: `Audio extends past the last visual clip (${maxVisEnd.toFixed(1)}s–${maxAudEnd.toFixed(1)}s will render as black screen).`,
        targetIds: activeAudio.filter((c) => rtToSeconds(clipEnd(c)) > maxVisEnd + 0.5).map((c) => c.id),
        timeSeconds: maxVisEnd,
        hint: 'Trim/align the trailing audio clip or extend the final video/image clip.',
      });
    }
  }

  // Check BGM ducking under dialogue
  const dialogueClips = project.clips.filter((c) => c.audio.voiceRole === 'dialogue' && !c.audio.muted);
  const bgmClips = project.clips.filter((c) => c.audio.voiceRole === 'bgm' && !c.audio.muted);
  for (const bgm of bgmClips) {
    for (const dlg of dialogueClips) {
      const overlapStart = Math.max(rtToSeconds(bgm.start), rtToSeconds(dlg.start));
      const overlapEnd = Math.min(rtToSeconds(clipEnd(bgm)), rtToSeconds(clipEnd(dlg)));
      if (overlapEnd - overlapStart > 0.5) {
        const midLocal = rt(Math.round(((overlapStart + overlapEnd) / 2 - rtToSeconds(bgm.start)) * project.settings.timebase), project.settings.timebase);
        const effVol = evalKeyframes(bgm, 'audio.volume', midLocal, bgm.audio.volume);
        if (effVol > 0.45) {
          issues.push({
            code: 'BGM_NOT_DUCKED',
            severity: 'warning',
            message: `BGM "${bgm.name}" is at ${effVol.toFixed(2)}x while dialogue "${dlg.name}" plays (${overlapStart.toFixed(1)}s–${overlapEnd.toFixed(1)}s).`,
            targetIds: [bgm.id, dlg.id],
            timeSeconds: overlapStart,
            hint: 'Run command "duck_bgm_under_voice" to auto-lower BGM during speech.',
          });
          break;
        }
      }
    }
  }

  // Check unresolved todo markers
  const openTodos = project.markers.filter((m) => m.kind === 'todo' && !m.resolved);
  for (const m of openTodos) {
    issues.push({
      code: 'OPEN_MARKER_TODO',
      severity: 'info',
      message: `Open TODO marker "${m.label}" at ${rtToSeconds(m.time).toFixed(2)}s${m.note ? `: ${m.note}` : ''}`,
      targetIds: [m.id],
      timeSeconds: rtToSeconds(m.time),
      hint: 'Execute the note and mark it resolved with update_marker.',
    });
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  return { ok: errorCount === 0, errorCount, warningCount, issues };
}
