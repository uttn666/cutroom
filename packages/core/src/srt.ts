import { type CutroomProject, type TextStyle, clipEnd, defaultTextStyle, makeId } from './schema.js';
import { rt, rtFromSeconds, rtFormatSrt, rtToSeconds } from './time.js';

export function exportProjectToSrt(project: CutroomProject, trackId?: string): string {
  const textClips = project.clips
    .filter((c) => c.kind === 'text' && c.text && (!trackId || c.trackId === trackId))
    .sort((a, b) => a.start.value - b.start.value);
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
      tags: ['subtitle'],
    });
    added++;
  }
  return added;
}

function hexToAssColor(hex: string | undefined, fallback: string): string {
  const raw = (hex || fallback).replace('#', '').trim();
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return fallback;
  const rr = full.slice(0, 2);
  const gg = full.slice(2, 4);
  const bb = full.slice(4, 6);
  return `&H00${bb}${gg}${rr}`.toUpperCase();
}

export function exportProjectToAss(project: CutroomProject, trackId?: string): string {
  const { width, height } = project.settings;
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Microsoft YaHei,54,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,40,40,60,1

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
  const body = project.clips
    .filter((c) => c.kind === 'text' && c.text && (!trackId || c.trackId === trackId))
    .sort((a, b) => a.start.value - b.start.value)
    .map((c) => {
      const st = c.text!;
      const fs = Math.max(12, Math.round((st.fontSize || 54) * scaleY));
      const bord = Math.max(0, Math.round((st.strokeWidth ?? 3) * scaleY));
      const prim = hexToAssColor(st.color, '&H00FFFFFF');
      const outl = hexToAssColor(st.strokeColor, '&H00000000');
      const bold = st.bold ? 1 : 0;
      const tags = `{\\fs${fs}\\c${prim}&\\3c${outl}&\\bord${bord}\\b${bold}}`;
      return `Dialogue: 0,${fmt(rtToSeconds(c.start))},${fmt(rtToSeconds(clipEnd(c)))},Default,,0,0,0,,${tags}${st.content.replace(/\n/g, '\\N')}`;
    })
    .join('\n');
  return header + body + '\n';
}
