import { type Clip, type CutroomProject, type TextStyle, clipEnd, defaultTextStyle, makeId } from './schema.js';
import { rt, rtFromSeconds, rtFormatSrt, rtToSeconds } from './time.js';

export const SUBTITLE_TRACK_RE = /字幕|subtitle|caption|\bsrt\b/i;

export function isSubtitleClip(clip: Clip, project: CutroomProject): boolean {
  if (clip.kind !== 'text' || !clip.text) return false;
  if (clip.textRole === 'subtitle' || clip.tags.includes('subtitle')) return true;
  if (clip.textRole === 'title' || clip.tags.includes('title')) return false;
  const tr = project.tracks.find((t) => t.id === clip.trackId);
  if (tr && SUBTITLE_TRACK_RE.test(tr.name)) return true;
  return clip.trackId === 'trk_t1';
}

export function getSubtitleClips(project: CutroomProject, includeHidden: boolean = false): Clip[] {
  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));
  const visibleText = project.clips.filter(
    (c) => c.kind === 'text' && c.text && (includeHidden || (!c.disabled && !trackMap.get(c.trackId)?.hidden)),
  );
  const explicitSubs = visibleText.filter((c) => c.textRole === 'subtitle' || c.tags.includes('subtitle'));
  const namedSubTrackIds = new Set(
    project.tracks.filter((t) => t.kind === 'text' && (includeHidden || !t.hidden) && SUBTITLE_TRACK_RE.test(t.name)).map((t) => t.id),
  );
  const onNamedSub = visibleText.filter((c) => c.textRole !== 'title' && !c.tags.includes('title') && namedSubTrackIds.has(c.trackId));
  const onCanonical = visibleText.filter((c) => c.textRole !== 'title' && !c.tags.includes('title') && c.trackId === 'trk_t1');
  if (explicitSubs.length > 0 || onNamedSub.length > 0) {
    const picked = new Set([...explicitSubs, ...onNamedSub].map((c) => c.id));
    return visibleText.filter((c) => picked.has(c.id)).sort((a, b) => a.start.value - b.start.value);
  }
  if (onCanonical.length > 0) return onCanonical.sort((a, b) => a.start.value - b.start.value);
  return visibleText.sort((a, b) => a.start.value - b.start.value);
}

export function exportProjectToSrt(project: CutroomProject, trackId?: string): string {
  const textClips = trackId
    ? project.clips.filter((c) => c.kind === 'text' && c.text && !c.disabled && c.trackId === trackId).sort((a, b) => a.start.value - b.start.value)
    : getSubtitleClips(project, false);
  return textClips
    .map((c, idx) => `${idx + 1}\n${rtFormatSrt(c.start)} --> ${rtFormatSrt(clipEnd(c))}\n${c.text!.content}\n`)
    .join('\n');
}

export function importSrtToProject(
  project: CutroomProject,
  srtContent: string,
  trackId: string = 'trk_t1',
  styleOverride?: Partial<TextStyle>,
): number {
  const rate = project.settings.timebase;
  const blocks = srtContent.replace(/\r\n/g, '\n').trim().split(/\n\n+/);
  let added = 0;
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx < 0) continue;
    const m = lines[timeLineIdx]!.match(
      /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/,
    );
    if (!m) continue;
    const toSec = (h: string, min: string, s: string, ms: string) =>
      parseInt(h, 10) * 3600 + parseInt(min, 10) * 60 + parseInt(s, 10) + parseInt(ms, 10) / 1000;
    const startSec = toSec(m[1]!, m[2]!, m[3]!, m[4]!);
    const endSec = toSec(m[5]!, m[6]!, m[7]!, m[8]!);
    const text = lines.slice(timeLineIdx + 1).join('\n').trim();
    if (!text || endSec <= startSec) continue;
    const style = { ...defaultTextStyle(text), ...styleOverride, content: text };
    project.clips.push({
      id: makeId('clip'),
      trackId,
      name: text.slice(0, 16),
      kind: 'text',
      start: rtFromSeconds(startSec, rate),
      duration: rtFromSeconds(endSec - startSec, rate),
      sourceIn: rt(0, rate),
      speed: 1,
      reverse: false,
      freezeFrame: false,
      transform: { x: 0, y: 0.36, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, mirrorX: false, mirrorY: false, blendMode: 'normal' },
      chromaKey: { enabled: false, color: '#00ff00', similarity: 0.25, smoothness: 0.1, spill: 0.1 },
      mask: { enabled: false, shape: 'none', x: 0.5, y: 0.5, width: 0.6, height: 0.6, rotation: 0, roundness: 0.1, feather: 0.05, invert: false },
      color: { brightness: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0, sharpness: 0, vignette: 0, blur: 0 },
      audio: { volume: 1, pan: 0, muted: true, fadeIn: rt(0, rate), fadeOut: rt(0, rate), preservePitch: true },
      text: style,
      keyframes: {},
      textRole: 'subtitle',
      tags: ['subtitle'],
    });
    added++;
  }
  return added;
}

function parseColorToAss(input: string | undefined, fallbackHex: string): { bgr: string; alpha: number } {
  const s = (input || '').trim();
  const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgba) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgba[1])))).toString(16).padStart(2, '0');
    const g = Math.max(0, Math.min(255, Math.round(Number(rgba[2])))).toString(16).padStart(2, '0');
    const b = Math.max(0, Math.min(255, Math.round(Number(rgba[3])))).toString(16).padStart(2, '0');
    const a = rgba[4] !== undefined ? Math.max(0, Math.min(1, Number(rgba[4]))) : 1;
    return { bgr: `&H00${b}${g}${r}`.toUpperCase(), alpha: a };
  }
  const raw = (s || fallbackHex).replace('#', '').trim();
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    const fb = fallbackHex.replace('#', '');
    return { bgr: `&H00${fb.slice(4, 6)}${fb.slice(2, 4)}${fb.slice(0, 2)}`.toUpperCase(), alpha: 1 };
  }
  return { bgr: `&H00${full.slice(4, 6)}${full.slice(2, 4)}${full.slice(0, 2)}`.toUpperCase(), alpha: 1 };
}

function assAlphaHex(alpha01: number): string {
  return Math.max(0, Math.min(255, Math.round((1 - Math.max(0, Math.min(1, alpha01))) * 255)))
    .toString(16)
    .toUpperCase()
    .padStart(2, '0');
}

function escapeAssText(s: string): string {
  return s.replace(/\r/g, '').replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\n/g, '\\N');
}

export function exportProjectToAss(
  project: CutroomProject,
  trackId?: string,
  rangeStartSec: number = 0,
  rangeEndSec?: number,
): string {
  const { width, height } = project.settings;
  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Microsoft YaHei,54,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,0,5,0,0,0,1
Style: Box,Microsoft YaHei,54,&HFF000000,&HFF000000,&H80000000,&HFF000000,-1,0,0,0,100,100,0,0,3,12,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const fmt = (sec: number) => {
    const cs = Math.max(0, Math.round(sec * 100));
    const h = Math.floor(cs / 360000);
    const m = Math.floor((cs % 360000) / 6000);
    const s = Math.floor((cs % 6000) / 100);
    const c = cs % 100;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
  };
  const scaleY = height / 1080;
  const lines: string[] = [];

  const textClips = project.clips
    .filter((c) => {
      if (c.kind !== 'text' || !c.text || c.disabled) return false;
      if (trackId && c.trackId !== trackId) return false;
      if (trackMap.get(c.trackId)?.hidden) return false;
      const cs = rtToSeconds(c.start);
      const ce = rtToSeconds(clipEnd(c));
      if (ce <= rangeStartSec) return false;
      if (rangeEndSec !== undefined && cs >= rangeEndSec) return false;
      return true;
    })
    .sort((a, b) => a.start.value - b.start.value);

  for (const c of textClips) {
    const st = c.text!;
    const origStart = rtToSeconds(c.start);
    const origEnd = rtToSeconds(clipEnd(c));
    const origDur = Math.max(0.05, origEnd - origStart);
    const localStart = Math.max(0, origStart - rangeStartSec);
    const localEnd = rangeEndSec !== undefined ? Math.min(rangeEndSec - rangeStartSec, origEnd - rangeStartSec) : origEnd - rangeStartSec;
    if (localEnd <= localStart) continue;
    const clipOffset = Math.max(0, rangeStartSec - origStart);

    // Match PreviewCanvas.drawTextClip() coordinates and anchor (middle-center/left/right)
    const cx = Math.round(width / 2 + (c.transform.x || 0) * width);
    const cy = Math.round(height / 2 + (c.transform.y || 0) * height);
    const an = st.align === 'left' ? 4 : st.align === 'right' ? 6 : 5;
    const fn = (st.fontFamily || 'Microsoft YaHei').split(',')[0]!.trim().replace(/^["']|["']$/g, '') || 'Microsoft YaHei';
    const fs = Math.max(10, Math.round((st.fontSize || 54) * scaleY));
    const sx = Math.max(1, Math.round((c.transform.scaleX ?? 1) * 100));
    const sy = Math.max(1, Math.round((c.transform.scaleY ?? 1) * 100));
    const frz = -(c.transform.rotation || 0);
    const bord = st.strokeWidth > 0 ? Number((st.strokeWidth * scaleY).toFixed(2)) : 0;
    const bold = st.bold ? 1 : 0;
    const clipOpacity = c.transform.blendEnabled === false ? 1 : Math.max(0, Math.min(1, c.transform.opacity ?? 1));

    const prim = parseColorToAss(st.color, '#FFFFFF');
    const outl = parseColorToAss(st.strokeColor, '#000000');
    const hasShadow = st.shadowBlur > 0 && Boolean(st.shadowColor) && st.shadowColor !== 'transparent';
    const shad = hasShadow ? parseColorToAss(st.shadowColor, '#000000') : { bgr: '&H00000000', alpha: 0 };
    const blurVal = hasShadow ? Number((st.shadowBlur * scaleY * 0.45).toFixed(1)) : 0;

    // Fade / Pop / Slide motion tags aware of sub-range slicing (`clipOffset`)
    const inFadeSec = st.animIn === 'fade' ? 0.35 : c.animation?.in === 'fade' ? Math.max(0.05, c.animation.inDuration || 0.35) : 0;
    const outFadeSec = st.animOut === 'fade' ? 0.3 : c.animation?.out === 'fade' ? Math.max(0.05, c.animation.outDuration || 0.3) : 0;
    const viewOrigStart = rangeStartSec + localStart;
    const viewOrigEnd = rangeStartSec + localEnd;
    const rightClipped = rangeEndSec !== undefined && origEnd > rangeEndSec + 0.01;
    const fadeFactorAt = (tOrig: number) => {
      let f = 1;
      const loc = tOrig - origStart;
      const rem = origEnd - tOrig;
      if (inFadeSec > 0 && loc < inFadeSec) f *= Math.max(0, loc / inFadeSec);
      if (outFadeSec > 0 && rem < outFadeSec) f *= Math.max(0, rem / outFadeSec);
      return f;
    };
    const buildAlphaTags = (a1: number, a3: number, a4: number, useFad: boolean) => {
      if (useFad) {
        const fadTag = inFadeSec > 0 || outFadeSec > 0 ? `\\fad(${Math.round(inFadeSec * 1000)},${Math.round(outFadeSec * 1000)})` : '';
        return `\\1a&H${assAlphaHex(a1)}&\\3a&H${assAlphaHex(a3)}&\\4a&H${assAlphaHex(a4)}&${fadTag}`;
      }
      const f0 = fadeFactorAt(viewOrigStart);
      let tags = `\\1a&H${assAlphaHex(a1 * f0)}&\\3a&H${assAlphaHex(a3 * f0)}&\\4a&H${assAlphaHex(a4 * f0)}&`;
      if (inFadeSec > 0 && viewOrigStart < origStart + inFadeSec) {
        const t1 = Math.max(10, Math.round((Math.min(viewOrigEnd, origStart + inFadeSec) - viewOrigStart) * 1000));
        const f1 = fadeFactorAt(Math.min(viewOrigEnd, origStart + inFadeSec));
        tags += `\\t(0,${t1},\\1a&H${assAlphaHex(a1 * f1)}&\\3a&H${assAlphaHex(a3 * f1)}&\\4a&H${assAlphaHex(a4 * f1)}&)`;
      }
      if (outFadeSec > 0 && viewOrigEnd > origEnd - outFadeSec) {
        const outStart = Math.max(viewOrigStart, origEnd - outFadeSec);
        const t0 = Math.max(0, Math.round((outStart - viewOrigStart) * 1000));
        const t1 = Math.max(t0 + 10, Math.round((viewOrigEnd - viewOrigStart) * 1000));
        const fEnd = fadeFactorAt(viewOrigEnd);
        tags += `\\t(${t0},${t1},\\1a&H${assAlphaHex(a1 * fEnd)}&\\3a&H${assAlphaHex(a3 * fEnd)}&\\4a&H${assAlphaHex(a4 * fEnd)}&)`;
      }
      return tags;
    };
    const useSimpleFad = clipOffset === 0 && !rightClipped;

    let posTag = `\\pos(${cx},${cy})`;
    if (st.animIn === 'slide-up' && clipOffset < 0.3) {
      const dy = Math.round(28 * scaleY * (1 - clipOffset / 0.3));
      const tEnd = Math.max(10, Math.round((0.3 - clipOffset) * 1000));
      posTag = `\\move(${cx},${cy + dy},${cx},${cy},0,${tEnd})`;
    } else if (st.animOut === 'slide-down' && viewOrigEnd > origEnd - 0.3) {
      const dy = Math.round(28 * scaleY);
      const durMs = Math.round((localEnd - localStart) * 1000);
      const startFrac = Math.max(0, 1 - (origEnd - viewOrigStart) / 0.3);
      const endFrac = Math.min(1, 1 - (origEnd - viewOrigEnd) / 0.3);
      const tStart = Math.max(0, Math.round((Math.max(viewOrigStart, origEnd - 0.3) - viewOrigStart) * 1000));
      posTag = `\\move(${cx},${cy + Math.round(dy * startFrac)},${cx},${cy + Math.round(dy * endFrac)},${tStart},${durMs})`;
    }

    const popScale = 0.65 + 0.35 * Math.min(1, clipOffset / 0.25);
    const popTag = st.animIn === 'pop' && clipOffset < 0.25
      ? `\\fscx${Math.round(sx * popScale)}\\fscy${Math.round(sy * popScale)}\\t(0,${Math.max(10, Math.round((0.25 - clipOffset) * 1000))},\\fscx${sx}\\fscy${sy})`
      : `\\fscx${sx}\\fscy${sy}`;
    const rotTag = Math.abs(frz) > 0.05 ? `\\frz${frz.toFixed(1)}` : '';
    const commonGeo = `\\q2\\an${an}${posTag}\\fn${fn}\\fs${fs}${popTag}${rotTag}\\b${bold}`;
    const fgAlpha = buildAlphaTags(prim.alpha * clipOpacity, outl.alpha * clipOpacity, 0, useSimpleFad);
    const baseTags = `${commonGeo}\\c${prim.bgr}&\\3c${outl.bgr}&\\bord${bord}\\shad0\\blur0${fgAlpha}`;

    const emitPair = (t0: number, t1: number, content: string) => {
      const esc = escapeAssText(content);
      if (st.bgColor && st.bgColor !== 'transparent') {
        const bg = parseColorToAss(st.bgColor, '#000000');
        const pad = Math.max(2, Math.round((st.bgPadding ?? 10) * scaleY));
        const boxAlpha = buildAlphaTags(0, bg.alpha * clipOpacity, 0, useSimpleFad);
        const boxTags = `${commonGeo}\\3c${bg.bgr}&\\bord${pad}\\shad0\\blur0${boxAlpha}`;
        lines.push(`Dialogue: 0,${fmt(t0)},${fmt(t1)},Box,,0,0,0,,{${boxTags}}${esc}`);
      }
      if (hasShadow && blurVal > 0) {
        // Soft centered shadow on its own layer so libass \blur never softens the foreground glyph
        const shadAlpha = buildAlphaTags(shad.alpha * clipOpacity, bord > 0 ? shad.alpha * clipOpacity : 0, 0, useSimpleFad);
        const shadTags = `${commonGeo}\\c${shad.bgr}&\\3c${shad.bgr}&\\bord${bord}\\shad0\\blur${blurVal}${shadAlpha}`;
        lines.push(`Dialogue: 1,${fmt(t0)},${fmt(t1)},Default,,0,0,0,,{${shadTags}}${esc}`);
      }
      lines.push(`Dialogue: 2,${fmt(t0)},${fmt(t1)},Default,,0,0,0,,{${baseTags}}${esc}`);
    };

    if (st.animIn === 'typewriter' && st.content.length > 1) {
      const typeDur = Math.max(0.2, origDur * 0.6);
      const totalChars = st.content.length;
      const steps = Math.min(totalChars, 32);
      for (let i = 1; i <= steps; i++) {
        const chars = Math.max(1, Math.ceil((totalChars * i) / steps));
        const segStart = Math.max(localStart, origStart - rangeStartSec + ((i - 1) / steps) * typeDur);
        const segEnd = i === steps ? localEnd : Math.min(localEnd, origStart - rangeStartSec + (i / steps) * typeDur);
        if (segEnd > segStart + 0.005) emitPair(segStart, segEnd, st.content.slice(0, chars));
      }
    } else {
      emitPair(localStart, localEnd, st.content);
    }
  }

  return header + lines.join('\n') + '\n';
}
