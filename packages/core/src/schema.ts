import { DEFAULT_TIMEBASE, type RationalTime, rt, rtAdd, rtToSeconds } from './time.js';

export type TrackKind = 'video' | 'audio' | 'text' | 'effect';
export type BlendMode =
  | 'normal'
  | 'lighten'
  | 'screen'
  | 'darken'
  | 'overlay'
  | 'hard-light'
  | 'soft-light'
  | 'color-burn'
  | 'linear-burn'
  | 'color-dodge'
  | 'multiply';

export type HslColorKey = 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'magenta';
export type CurvePoint = [number, number]; // [x, y] in 0..1
export type SpeedCurvePreset = 'none' | 'custom' | 'montage' | 'hero' | 'bullet' | 'jump' | 'flash-in' | 'flash-out';
export type EasingName = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'hold' | 'cubic-bezier';
export type MaskShape = 'none' | 'linear' | 'mirror' | 'rect' | 'circle' | 'star' | 'heart' | 'bezier' | 'text';
export type TransitionType = 'none' | 'crossfade' | 'fade-black' | 'fade-white' | 'slide-left' | 'wipe-left';

export interface Keyframe {
  id: string;
  time: RationalTime; // relative to clip start
  value: number;
  easing: EasingName;
  bezier?: [number, number, number, number]; // x1,y1,x2,y2 when easing === 'cubic-bezier'
}

export interface Transform {
  x: number;         // normalized offset (-1..1 relative to canvas width)
  y: number;         // normalized offset (-1..1 relative to canvas height)
  scaleX: number;
  scaleY: number;
  rotation: number;  // degrees
  opacity: number;   // 0..1
  mirrorX: boolean;
  mirrorY: boolean;
  blendMode: BlendMode;
  blendEnabled?: boolean; // outer checkbox toggle for 混合 section (defaults true)
  cornerRadius?: number; // 0..1 unified rounded corner radius (Jianying 圆角)
  cornerRadii?: [number, number, number, number]; // [tl, tr, br, bl] independent 4-corner radii
}

export interface ChromaKey {
  enabled: boolean;
  color: string;     // hex e.g. '#00ff00'
  similarity: number;// 0..1
  smoothness: number;// 0..1 (blend/feather)
  spill: number;     // 0..1
}

export interface MaskConfig {
  enabled: boolean;
  shape: MaskShape;
  x: number;         // 0..1 center
  y: number;         // 0..1 center
  width: number;     // 0..1
  height: number;    // 0..1
  rotation: number;  // degrees
  roundness: number; // 0..1 for rect
  feather: number;   // 0..1
  invert: boolean;
  text?: string;     // when shape === 'text'
  points?: Array<{ x: number; y: number }>; // normalized 0..1 polygon/bezier points
}

export interface ColorAdjust {
  brightness: number;   // -1..1
  contrast: number;     // -1..1
  saturation: number;   // -1..1
  temperature: number;  // -1..1
  tint: number;         // -1..1
  highlights: number;   // -1..1
  shadows: number;      // -1..1
  white?: number;       // -1..1 白色
  black?: number;       // -1..1 黑色
  sharpness: number;    // 0..1
  clarity?: number;     // 0..1 清晰
  vignette: number;     // 0..1
  blur: number;         // 0..1
  vibrance?: number;    // -1..1 自然饱和度
  fade?: number;        // 0..1 褪色
  grain?: number;       // 0..1 颗粒
  lutPath?: string;     // optional local .cube LUT file path
  lutIntensity?: number;// 0..1
  hsl?: Partial<Record<HslColorKey, { h: number; s: number; l: number }>>;
  curves?: { l?: CurvePoint[]; r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  wheels?: {
    shadows: [number, number, number];
    midtones: [number, number, number];
    highlights: [number, number, number];
    offset: [number, number, number];
    intensity: number; // 0..1
  };
}

export type AudioFxPreset = 'none' | 'clear-voice' | 'echo' | 'delay' | 'radio' | 'pitch-up' | 'pitch-down';

export interface ClipAnimation {
  in: 'none' | 'fade' | 'pop' | 'slide-left' | 'slide-up' | 'zoom-in';
  inDuration: number;   // seconds
  out: 'none' | 'fade' | 'slide-right' | 'slide-down' | 'zoom-out';
  outDuration: number;  // seconds
  combo: 'none' | 'pulse' | 'float' | 'shake';
}

export interface AudioConfig {
  volume: number;       // linear gain (0..4, default 1)
  pan: number;          // -1..1
  muted: boolean;
  fadeIn: RationalTime;
  fadeOut: RationalTime;
  preservePitch: boolean;
  targetLufs?: number;
  loudnessNormalize?: boolean; // FFmpeg loudnorm (-16 LUFS target)
  audioFx?: AudioFxPreset;     // zero-model FFmpeg DSP effect
  denoiseStrength?: number; // 0..1 (flag for engine/future DeepFilterNet sidecar)
  voiceRole?: 'dialogue' | 'bgm' | 'sfx' | 'other';
}

export interface TextStyle {
  content: string;
  fontFamily: string;
  fontSize: number;     // px at 1080p reference height
  color: string;
  strokeColor: string;
  strokeWidth: number;
  shadowColor: string;
  shadowBlur: number;
  bgColor: string;      // empty string = none
  bgPadding: number;
  align: 'left' | 'center' | 'right';
  bold: boolean;
  animIn: 'none' | 'fade' | 'pop' | 'slide-up' | 'typewriter';
  animOut: 'none' | 'fade' | 'slide-down';
}

export interface ClipTransition {
  type: TransitionType;
  duration: RationalTime;
}

export interface Clip {
  id: string;
  trackId: string;
  assetId?: string;          // undefined for text/color-card/effect/compound
  name: string;
  kind: TrackKind | 'image' | 'compound';
  start: RationalTime;       // timeline position
  duration: RationalTime;    // timeline duration
  sourceIn: RationalTime;    // offset inside source asset
  speed: number;             // linear speed multiplier (0.1..100)
  speedCurve?: SpeedCurvePreset;
  reverse: boolean;
  freezeFrame: boolean;
  transform: Transform;
  chromaKey: ChromaKey;
  mask: MaskConfig;
  masks?: MaskConfig[]; // optional stacked multi-mask list; index 0 stays synced with `mask`
  color: ColorAdjust;
  audio: AudioConfig;
  text?: TextStyle;
  animation?: ClipAnimation;
  stabilize?: boolean; // single-pass FFmpeg deshake stabilization
  stabilizeLevel?: 'low' | 'medium' | 'high';
  transitionIn?: ClipTransition;
  transitionOut?: ClipTransition;
  keyframes: Record<string, Keyframe[]>; // e.g. 'transform.scaleX', 'transform.x', 'audio.volume', 'transform.opacity'
  compoundTimelineId?: string; // points into project.compoundTimelines
  disabled?: boolean;          // Jianying-style clip disable (skip in preview/export, keep on timeline)
  colorLabel?: string;         // optional timeline clip color tag hex (for select-same-color)
  textRole?: 'subtitle' | 'title'; // distinguishes spoken subtitles (bulk style/SRT/list) from free text/titles
  tags: string[];
}

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  order: number;
  muted: boolean;
  solo?: boolean;
  locked: boolean;
  hidden: boolean;
}

export interface TranscriptWord {
  id: string;
  word: string;
  start: RationalTime;
  end: RationalTime;
  speaker?: string;
}

export interface SceneShot {
  id: string;
  start: RationalTime;
  end: RationalTime;
  label?: string;
  tags?: string[];
  hasHardSubtitle?: boolean;
}

export interface MediaAsset {
  id: string;
  name: string;
  path: string;
  proxyPath?: string;
  kind: 'video' | 'audio' | 'image';
  duration: RationalTime;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  codec?: string;
  tags: string[];
  transcript: TranscriptWord[];
  scenes: SceneShot[];
  silences: Array<{ start: RationalTime; end: RationalTime }>;
  beats: RationalTime[];
  integratedLufs?: number;
}

export interface Marker {
  id: string;
  time: RationalTime;
  label: string;
  note?: string;
  kind: 'chapter' | 'beat' | 'todo' | 'review';
  resolved: boolean;
  color: string;
}

export type PresetKind = 'text' | 'color' | 'effect' | 'audio' | 'compound';

export interface Preset {
  id: string;
  name: string;
  kind: PresetKind;
  description?: string;
  tags: string[];
  payload: Record<string, unknown>;
}

export interface TimelineContainer {
  tracks: Track[];
  clips: Clip[];
  markers: Marker[];
}

export interface ProjectSettings {
  width: number;
  height: number;
  fps: number;
  timebase: number;
  backgroundColor: string;
  useProxy: boolean;
}

export interface CutroomProject {
  schemaVersion: 1;
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  settings: ProjectSettings;
  assets: MediaAsset[];
  tracks: Track[];
  clips: Clip[];
  markers: Marker[];
  compoundTimelines: Record<string, TimelineContainer>;
  presets: Preset[];
}

export function makeId(prefix: string): string {
  const rnd = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${rnd}`;
}

export function defaultTransform(): Transform {
  return { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, mirrorX: false, mirrorY: false, blendMode: 'normal' };
}

export function defaultChromaKey(): ChromaKey {
  return { enabled: false, color: '#00ff00', similarity: 0.25, smoothness: 0.1, spill: 0.1 };
}

export function defaultMask(): MaskConfig {
  return { enabled: false, shape: 'none', x: 0.5, y: 0.5, width: 0.6, height: 0.6, rotation: 0, roundness: 0.1, feather: 0.05, invert: false };
}

export function defaultColor(): ColorAdjust {
  return { brightness: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0, sharpness: 0, vignette: 0, blur: 0 };
}

export function defaultAudio(rate: number = DEFAULT_TIMEBASE): AudioConfig {
  return { volume: 1, pan: 0, muted: false, fadeIn: rt(0, rate), fadeOut: rt(0, rate), preservePitch: true };
}

export function defaultTextStyle(content: string = '双击编辑字幕'): TextStyle {
  return {
    content,
    fontFamily: 'Microsoft YaHei, PingFang SC, sans-serif',
    fontSize: 56,
    color: '#FFFFFF',
    strokeColor: '#000000',
    strokeWidth: 4,
    shadowColor: 'rgba(0,0,0,0.65)',
    shadowBlur: 8,
    bgColor: '',
    bgPadding: 14,
    align: 'center',
    bold: true,
    animIn: 'none',
    animOut: 'none',
  };
}

export function defaultPresets(): Preset[] {
  return [
    {
      id: 'preset_text_commentary',
      name: '杂谈主字幕',
      kind: 'text',
      description: '高对比白字黑边，底部安全区清晰可读',
      tags: ['字幕', '动漫杂谈'],
      payload: {
        fontFamily: 'Microsoft YaHei, PingFang SC, sans-serif',
        fontSize: 56,
        color: '#FFFFFF',
        strokeColor: '#000000',
        strokeWidth: 5,
        shadowColor: 'rgba(0,0,0,0.7)',
        shadowBlur: 10,
        bgColor: '',
        bgPadding: 12,
        align: 'center',
        bold: true,
        animIn: 'fade',
        animOut: 'none',
      },
    },
    {
      id: 'preset_text_callout',
      name: '吐槽角标',
      kind: 'text',
      description: '亮黄底黑字强调标签',
      tags: ['角标', '强调'],
      payload: {
        fontFamily: 'Microsoft YaHei, PingFang SC, sans-serif',
        fontSize: 40,
        color: '#111111',
        strokeColor: '#000000',
        strokeWidth: 0,
        shadowColor: 'rgba(0,0,0,0.35)',
        shadowBlur: 6,
        bgColor: '#FACC15',
        bgPadding: 16,
        align: 'center',
        bold: true,
        animIn: 'pop',
        animOut: 'fade',
      },
    },
    {
      id: 'preset_color_anime_pop',
      name: '动漫通透',
      kind: 'color',
      description: '微提对比、饱和与清晰度',
      tags: ['调色', '动漫'],
      payload: {
        brightness: 0.03,
        contrast: 0.14,
        saturation: 0.18,
        temperature: 0.04,
        tint: 0,
        highlights: 0.05,
        shadows: -0.04,
        sharpness: 0.2,
        vignette: 0.12,
        blur: 0,
      },
    },
    {
      id: 'preset_color_flashback',
      name: '回忆黑白柔光',
      kind: 'color',
      description: '低饱和复古暗角',
      tags: ['调色', '回忆'],
      payload: {
        brightness: -0.02,
        contrast: 0.08,
        saturation: -0.95,
        temperature: 0.15,
        tint: 0,
        highlights: 0,
        shadows: -0.08,
        sharpness: 0,
        vignette: 0.45,
        blur: 0.06,
      },
    },
    {
      id: 'preset_effect_zoom_in',
      name: '静帧微推',
      kind: 'effect',
      description: '缓入缓出 1.0 → 1.08 防止画面干停',
      tags: ['动效', '关键帧'],
      payload: {
        relativeKeyframes: {
          'transform.scaleX': [{ frac: 0, value: 1, easing: 'ease-in-out' }, { frac: 1, value: 1.08, easing: 'ease-in-out' }],
          'transform.scaleY': [{ frac: 0, value: 1, easing: 'ease-in-out' }, { frac: 1, value: 1.08, easing: 'ease-in-out' }],
        },
      },
    },
  ];
}

/** Canonical Z-order range per track kind: audio < video (main=0, PIP>0) < text < effect. */
export function defaultTrackOrder(kind: TrackKind, existingTracks: Track[]): number {
  const same = existingTracks.filter((t) => t.kind === kind);
  if (kind === 'audio') {
    const min = same.length ? Math.min(...same.map((t) => t.order)) : 0;
    return min - 10;
  }
  if (kind === 'video') {
    const max = same.length ? Math.max(...same.map((t) => t.order)) : -1;
    return max + 1;
  }
  if (kind === 'text') {
    const max = same.length ? Math.max(...same.map((t) => t.order)) : 99;
    return Math.max(100, max + 1);
  }
  const max = same.length ? Math.max(...same.map((t) => t.order)) : 199;
  return Math.max(200, max + 1);
}

/** Visual timeline stacking rank from top to bottom: effect(3) > text(2) > video(1) > audio(0). */
export function trackVisualRank(kind: TrackKind): number {
  if (kind === 'effect') return 3;
  if (kind === 'text') return 2;
  if (kind === 'video') return 1;
  return 0;
}

/** Sort tracks top-to-bottom matching Jianying: effect top, text, video (higher order on top), audio bottom. */
export function sortTracksForTimeline(tracks: Track[]): Track[] {
  return [...tracks].sort((a, b) => {
    const ra = trackVisualRank(a.kind);
    const rb = trackVisualRank(b.kind);
    if (ra !== rb) return rb - ra;
    if (a.kind === 'audio') return a.order - b.order;
    return b.order - a.order;
  });
}

/** Strict clip-to-track kind compatibility (video/image/compound stay on video tracks, etc.). */
export function isClipCompatibleWithTrack(clipKind: Clip['kind'], trackKind: TrackKind): boolean {
  if (clipKind === 'effect') return trackKind === 'effect';
  if (clipKind === 'text') return trackKind === 'text';
  if (clipKind === 'audio') return trackKind === 'audio';
  return trackKind === 'video';
}

export function createEmptyProject(name: string = 'Untitled Cutroom Project', settings?: Partial<ProjectSettings>): CutroomProject {
  const s: ProjectSettings = {
    width: settings?.width ?? 1920,
    height: settings?.height ?? 1080,
    fps: settings?.fps ?? 30,
    timebase: settings?.timebase ?? DEFAULT_TIMEBASE,
    backgroundColor: settings?.backgroundColor ?? '#000000',
    useProxy: settings?.useProxy ?? false,
  };
  return {
    schemaVersion: 1,
    id: makeId('proj'),
    name,
    revision: 0,
    updatedAt: new Date().toISOString(),
    settings: s,
    assets: [],
    // Clean default: show ONLY 1 main video track; extra tracks spawn on demand with canonical ordering
    tracks: [
      { id: 'trk_v1', kind: 'video', name: '主视频 V1', order: 0, muted: false, locked: false, hidden: false },
    ],
    clips: [],
    markers: [],
    compoundTimelines: {},
    presets: defaultPresets(),
  };
}

export function clipEnd(clip: Clip): RationalTime {
  return rtAdd(clip.start, clip.duration);
}

export function projectDuration(project: CutroomProject): RationalTime {
  let maxEnd = rt(0, project.settings.timebase);
  for (const c of project.clips) {
    const end = clipEnd(c);
    if (rtToSeconds(end) > rtToSeconds(maxEnd)) maxEnd = end;
  }
  return maxEnd;
}

export function evalKeyframes(clip: Clip, prop: string, localTime: RationalTime, fallback: number): number {
  const kfs = clip.keyframes[prop];
  if (!kfs || kfs.length === 0) return fallback;
  const t = rtToSeconds(localTime);
  const sorted = [...kfs].sort((a, b) => rtToSeconds(a.time) - rtToSeconds(b.time));
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  if (t <= rtToSeconds(first.time)) return first.value;
  if (t >= rtToSeconds(last.time)) return last.value;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const ta = rtToSeconds(a.time);
    const tb = rtToSeconds(b.time);
    if (t >= ta && t <= tb) {
      if (a.easing === 'hold' || tb === ta) return a.value;
      const u = (t - ta) / (tb - ta);
      const eased = evalEasing(u, a.easing, a.bezier);
      return a.value + (b.value - a.value) * eased;
    }
  }
  return fallback;
}

function evalEasing(u: number, easing: EasingName, bezier?: [number, number, number, number]): number {
  switch (easing) {
    case 'ease-in': return u * u * u;
    case 'ease-out': return 1 - Math.pow(1 - u, 3);
    case 'ease-in-out': return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
    case 'cubic-bezier': {
      if (!bezier) return u;
      const [, y1, , y2] = bezier;
      // Smooth cubic approximation keyed to u (adequate for preview; exact solver if needed)
      const inv = 1 - u;
      return 3 * inv * inv * u * y1 + 3 * inv * u * u * y2 + u * u * u;
    }
    default: return u;
  }
}

export function cloneProject(p: CutroomProject): CutroomProject {
  return structuredClone(p);
}

/** Return active masks for a clip, supporting both legacy single `mask` and stacked `masks[]`. */
export function getClipMasks(clip: Clip): MaskConfig[] {
  if (clip.masks && clip.masks.length > 0) {
    return clip.masks.filter((m) => m.enabled && m.shape !== 'none');
  }
  return clip.mask.enabled && clip.mask.shape !== 'none' ? [clip.mask] : [];
}

export function defaultAnimation(): ClipAnimation {
  return { in: 'none', inDuration: 0.4, out: 'none', outDuration: 0.4, combo: 'none' };
}
