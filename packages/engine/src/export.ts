import fs from 'node:fs';
import path from 'node:path';
import {
  type Clip,
  type ColorAdjust,
  type CutroomProject,
  type MaskConfig,
  type SpeedCurvePreset,
  clipEnd,
  exportProjectToAss,
  exportProjectToSrt,
  generateHslCubeLutContent,
  getClipMasks,
  hasHslAdjust,
  projectDuration,
  rtToSeconds,
  trackVisualRank,
} from '@cutroom/core';
import { escapeFfmpegFilterPath, getFfmpegPath, runBin } from './ffmpeg.js';

export interface ExportOptions {
  outputPath: string;
  codec?: 'h264' | 'hevc' | 'av1';
  preset?: 'ultrafast' | 'superfast' | 'veryfast' | 'fast' | 'medium';
  width?: number;
  height?: number;
  fps?: number;
  crf?: number;
  burnSubtitles?: boolean;
  exportSrt?: boolean;
  audioOnly?: boolean;
  rangeStart?: number;
  rangeEnd?: number;
}

export interface ExportResult {
  outputPath: string;
  srtPath?: string;
  durationSeconds: number;
  bytes: number;
  codec: string;
}

const SPEED_CURVE_PROFILES: Record<Exclude<SpeedCurvePreset, 'none'>, number[]> = {
  custom: [1.0, 1.0, 1.8, 1.0, 1.0],
  montage: [1.4, 0.7, 1.8, 0.65, 1.2],
  hero: [1.6, 1.6, 0.45, 0.45, 1.6],
  bullet: [2.0, 1.2, 0.5, 1.2, 2.0],
  jump: [0.75, 2.0, 0.75, 2.0, 0.75],
  'flash-in': [2.2, 1.4, 1.0, 0.75, 0.65],
  'flash-out': [0.65, 0.75, 1.0, 1.4, 2.2],
};

export interface SpeedCurveSegment {
  srcStart: number;
  srcEnd: number;
  speed: number;
  outDuration: number;
}

/** Split a clip into equal-output-time slices whose source consumption sums to `clipDur * baseSpeed`. */
export function buildSpeedCurveSegments(
  preset: SpeedCurvePreset | undefined,
  clipDur: number,
  baseSpeed: number = 1,
): SpeedCurveSegment[] {
  if (!preset || preset === 'none' || clipDur <= 0.1) return [];
  const raw = SPEED_CURVE_PROFILES[preset];
  if (!raw || raw.length === 0) return [];
  const mean = raw.reduce((a, b) => a + b, 0) / raw.length;
  const outDur = clipDur / raw.length;
  let cursor = 0;
  return raw.map((r) => {
    const speed = Math.max(0.2, Math.min(8, (baseSpeed * r) / mean));
    const srcLen = outDur * speed;
    const seg = { srcStart: cursor, srcEnd: cursor + srcLen, speed, outDuration: outDur };
    cursor += srcLen;
    return seg;
  });
}

function buildAtempoChain(speed: number): string[] {
  const parts: string[] = [];
  let s = Math.max(0.1, Math.min(100, speed));
  while (s > 2.0) {
    parts.push('atempo=2.0');
    s /= 2.0;
  }
  while (s < 0.5) {
    parts.push('atempo=0.5');
    s /= 0.5;
  }
  if (Math.abs(s - 1.0) > 0.001) {
    parts.push(`atempo=${s.toFixed(4)}`);
  }
  return parts;
}

function buildVolumeExpression(clip: Clip, localOffset: number = 0): string {
  const kfs = clip.keyframes['audio.volume'];
  if (!kfs || kfs.length === 0) return String(Math.max(0, clip.audio.volume).toFixed(4));
  const sorted = [...kfs].sort((a, b) => a.time.value - b.time.value);
  // Deduplicate identical timestamps (keep last value at that timestamp) so segments are never degenerate
  const pts: Array<{ t: number; v: number }> = [];
  for (const k of sorted) {
    const t = rtToSeconds(k.time);
    const v = Math.max(0, k.value);
    const prev = pts[pts.length - 1];
    if (prev && Math.abs(t - prev.t) < 0.001) {
      prev.v = v;
    } else {
      pts.push({ t, v });
    }
  }
  if (pts.length === 1) return pts[0]!.v.toFixed(4);
  const tVar = localOffset > 0.001 ? `(t+${localOffset.toFixed(4)})` : 't';
  let expr = pts[pts.length - 1]!.v.toFixed(4);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dt = Math.max(0.001, b.t - a.t);
    const seg = `(${a.v.toFixed(4)}+(${(b.v - a.v).toFixed(4)})*(${tVar}-${a.t.toFixed(4)})/${dt.toFixed(4)})`;
    expr = `if(lt(${tVar},${b.t.toFixed(4)}),${seg},${expr})`;
  }
  expr = `if(lt(${tVar},${pts[0]!.t.toFixed(4)}),${pts[0]!.v.toFixed(4)},${expr})`;
  return expr;
}

function buildSingleMaskFilter(m: MaskConfig): string {
  const cx = m.x.toFixed(4);
  const cy = m.y.toFixed(4);
  const hw = Math.max(0.01, m.width / 2).toFixed(4);
  const hh = Math.max(0.01, m.height / 2).toFixed(4);
  const f = Math.max(0.001, m.feather).toFixed(4);
  const rad = ((m.rotation || 0) * Math.PI) / 180;
  const hasRot = Math.abs(rad) > 0.001;
  const cos = Math.cos(-rad).toFixed(5);
  const sin = Math.sin(-rad).toFixed(5);
  const dx = `(X/W-${cx})`;
  const dy = `(Y/H-${cy})`;
  const lx = hasRot ? `(${dx}*${cos}-${dy}*${sin})` : dx;
  const ly = hasRot ? `(${dx}*${sin}+${dy}*${cos})` : dy;
  let inside: string;
  if (m.shape === 'circle') {
    inside = `clip((1-(hypot(${lx}/${hw},${ly}/${hh})-1)/${f}),0,1)`;
  } else if (m.shape === 'linear') {
    inside = `clip(0.5+${lx}/${f},0,1)`;
  } else if (m.shape === 'mirror') {
    inside = `clip(1-(abs(${ly})-${hh})/${f},0,1)`;
  } else {
    const rnd = Math.max(0, Math.min(1, m.roundness || 0));
    if (rnd > 0.005) {
      const rVal = (Math.min(m.width, m.height) * 0.5 * rnd).toFixed(4);
      const qx = `max(0,abs(${lx})-(${hw}-${rVal}))`;
      const qy = `max(0,abs(${ly})-(${hh}-${rVal}))`;
      inside = `clip(1-(hypot(${qx},${qy})-${rVal})/${f},0,1)`;
    } else {
      inside = `clip(1-max(abs(${lx})-${hw},abs(${ly})-${hh})/${f},0,1)`;
    }
  }
  const alphaExpr = m.invert ? `255*(1-${inside})` : `255*${inside}`;
  return `format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(${alphaExpr})/255'`;
}

const FFMPEG_BLEND_MODE: Record<string, string> = {
  lighten: 'lighten',
  screen: 'screen',
  darken: 'darken',
  overlay: 'overlay',
  'hard-light': 'hardlight',
  'soft-light': 'softlight',
  'color-burn': 'burn',
  'color-dodge': 'dodge',
  multiply: 'multiply',
};

function buildPolygonPoints(m: MaskConfig, w: number, h: number): Array<[number, number]> {
  const cx = m.x * w;
  const cy = m.y * h;
  const mw = m.width * w;
  const mh = m.height * h;
  const rad = (m.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rot = (x: number, y: number): [number, number] => [cx + x * cos - y * sin, cy + x * sin + y * cos];
  if (m.shape === 'star') {
    const outer = Math.min(mw, mh) / 2;
    const inner = outer * 0.45;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? outer : inner;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      pts.push(rot(Math.cos(a) * r, Math.sin(a) * r));
    }
    return pts;
  }
  if (m.shape === 'heart') {
    const s = Math.min(mw, mh) / 2;
    const bez = (t: number, p0: number, p1: number, p2: number, p3: number) =>
      (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3 * p3;
    const pts: Array<[number, number]> = [];
    const steps = 20;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      pts.push(rot(bez(t, 0, -s * 1.3, -s * 1.1, 0), bez(t, s * 0.8, s * 0.1, -s * 0.9, -s * 0.3)));
    }
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      pts.push(rot(bez(t, 0, s * 1.1, s * 1.3, 0), bez(t, -s * 0.3, -s * 0.9, s * 0.1, s * 0.8)));
    }
    return pts;
  }
  if (m.shape === 'bezier' && m.points && m.points.length >= 3) {
    return m.points.map((p) => rot(p.x * w - cx, p.y * h - cy));
  }
  return [];
}

/** Write a binary PGM (P5) grayscale mask for exact vector shapes (star/heart/bezier) with zero extra deps. */
function writeVectorMaskPgm(filePath: string, m: MaskConfig, w: number, h: number): boolean {
  const pts = buildPolygonPoints(m, w, h);
  if (pts.length < 3) return false;
  const buf = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    const py = y + 0.5;
    for (let x = 0; x < w; x++) {
      const px = x + 0.5;
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i]!;
        const [xj, yj] = pts[j]!;
        if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi) {
          inside = !inside;
        }
      }
      const on = m.invert ? !inside : inside;
      buf[y * w + x] = on ? 255 : 0;
    }
  }
  const header = Buffer.from(`P5\n${w} ${h}\n255\n`, 'ascii');
  fs.writeFileSync(filePath, Buffer.concat([header, buf]));
  return true;
}

function buildColorFilterChain(c: ColorAdjust): string[] {
  const f: string[] = [];
  const effBright = c.brightness + (c.white ?? 0) * 0.08 + (c.black ?? 0) * 0.08;
  const effSat = Math.max(0, 1 + c.saturation);
  if (effBright || c.contrast || c.saturation) {
    f.push(`eq=brightness=${effBright.toFixed(3)}:contrast=${(1 + c.contrast).toFixed(3)}:saturation=${effSat.toFixed(3)}`);
  }
  if (c.vibrance) {
    f.push(`vibrance=intensity=${Math.max(-2, Math.min(2, c.vibrance)).toFixed(3)}`);
  }
  if (c.temperature || c.tint || c.highlights || c.shadows || c.wheels) {
    const wi = c.wheels?.intensity ?? 1;
    const ws = c.wheels?.shadows ?? [0, 0, 0];
    const wm = c.wheels?.midtones ?? [0, 0, 0];
    const wh = c.wheels?.highlights ?? [0, 0, 0];
    const wo = c.wheels?.offset ?? [0, 0, 0];
    const rs = c.temperature * 0.25 + c.shadows * 0.1 + (ws[0] + wo[0] * 0.5) * wi;
    const gs = c.tint * 0.25 + (ws[1] + wo[1] * 0.5) * wi;
    const bs = -c.temperature * 0.25 + (ws[2] + wo[2] * 0.5) * wi;
    const rm = (wm[0] + wo[0] * 0.5) * wi;
    const gm = (wm[1] + wo[1] * 0.5) * wi;
    const bm = (wm[2] + wo[2] * 0.5) * wi;
    const rh = c.highlights * 0.15 + (wh[0] + wo[0] * 0.5) * wi;
    const gh = c.highlights * 0.15 + (wh[1] + wo[1] * 0.5) * wi;
    const bh = c.highlights * 0.15 + (wh[2] + wo[2] * 0.5) * wi;
    f.push(`colorbalance=rs=${rs.toFixed(3)}:gs=${gs.toFixed(3)}:bs=${bs.toFixed(3)}:rm=${rm.toFixed(3)}:gm=${gm.toFixed(3)}:bm=${bm.toFixed(3)}:rh=${rh.toFixed(3)}:gh=${gh.toFixed(3)}:bh=${bh.toFixed(3)}`);
  }
  if (c.curves) {
    const fmt = (pts?: Array<[number, number]>) =>
      pts && pts.length >= 2
        ? [...pts].sort((a, b) => a[0] - b[0]).map(([x, y]) => `${Math.max(0, Math.min(1, x)).toFixed(3)}/${Math.max(0, Math.min(1, y)).toFixed(3)}`).join(' ')
        : '';
    const parts: string[] = [];
    const ml = fmt(c.curves.l); if (ml) parts.push(`m='${ml}'`);
    const rl = fmt(c.curves.r); if (rl) parts.push(`r='${rl}'`);
    const gl = fmt(c.curves.g); if (gl) parts.push(`g='${gl}'`);
    const bl = fmt(c.curves.b); if (bl) parts.push(`b='${bl}'`);
    if (parts.length > 0) f.push(`curves=${parts.join(':')}`);
  }
  if (c.sharpness > 0) f.push(`unsharp=5:5:${(c.sharpness * 2).toFixed(2)}`);
  if (c.clarity && c.clarity > 0) f.push(`unsharp=7:7:${(c.clarity * 1.1).toFixed(2)}`);
  if (c.blur > 0) f.push(`boxblur=${Math.max(1, Math.round(c.blur * 12))}:1`);
  if (c.fade && c.fade > 0) {
    const lift = Math.min(0.25, c.fade * 0.22).toFixed(3);
    f.push(`curves=all='0/${lift} 1/1'`);
  }
  if (c.grain && c.grain > 0) {
    f.push(`noise=alls=${Math.round(c.grain * 24)}:allf=t`);
  }
  if (c.vignette > 0) {
    const angle = Math.max(0.02, Math.min(Math.PI / 2, c.vignette * Math.PI * 0.45));
    f.push(`vignette=angle=${angle.toFixed(3)}`);
  }
  return f;
}

function escapeDrawtext(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:').replace(/%/g, '\\%');
}

function buildOverlayMotionExpr(clip: Clip, width: number, height: number, clipStart: number, clipDur: number, clipLocalOffset: number = 0): { ox: string; oy: string; needsFrameEval: boolean } {
  let ox = `(${width}-w)/2+(${(clip.transform.x * width).toFixed(2)})`;
  let oy = `(${height}-h)/2+(${(clip.transform.y * height).toFixed(2)})`;
  let needsFrameEval = false;
  const a = clip.animation;
  if (!a) return { ox, oy, needsFrameEval };

  const inD = Math.max(0.05, a.inDuration || 0.4);
  const outD = Math.max(0.05, a.outDuration || 0.4);
  // Real clip timeline start relative to rangeStart (may be negative when rangeStart > clip.start)
  const t0 = clipStart;
  const tEnd = t0 + clipDur;
  void clipLocalOffset;

  if (a.in === 'slide-left') {
    ox += `+if(lt(t,${(t0 + inD).toFixed(3)}),pow(1-clip((t-${t0.toFixed(3)})/${inD.toFixed(3)},0,1),3)*${(width * 0.28).toFixed(1)},0)`;
    needsFrameEval = true;
  } else if (a.in === 'slide-up') {
    oy += `+if(lt(t,${(t0 + inD).toFixed(3)}),pow(1-clip((t-${t0.toFixed(3)})/${inD.toFixed(3)},0,1),3)*${(height * 0.25).toFixed(1)},0)`;
    needsFrameEval = true;
  }
  if (a.out === 'slide-right') {
    ox += `+if(gt(t,${(tEnd - outD).toFixed(3)}),pow(1-clip((${tEnd.toFixed(3)}-t)/${outD.toFixed(3)},0,1),3)*${(width * 0.28).toFixed(1)},0)`;
    needsFrameEval = true;
  } else if (a.out === 'slide-down') {
    oy += `+if(gt(t,${(tEnd - outD).toFixed(3)}),pow(1-clip((${tEnd.toFixed(3)}-t)/${outD.toFixed(3)},0,1),3)*${(height * 0.25).toFixed(1)},0)`;
    needsFrameEval = true;
  }
  if (a.combo === 'float') {
    oy += `+(${(height * 0.015).toFixed(1)}*sin((t-${t0.toFixed(3)})*4.398))`;
    needsFrameEval = true;
  } else if (a.combo === 'shake') {
    ox += `+(${(width * 0.008).toFixed(1)}*sin((t-${t0.toFixed(3)})*42))`;
    needsFrameEval = true;
  } else if (a.combo === 'pulse') {
    needsFrameEval = true;
  }
  if (a.in === 'pop' || a.in === 'zoom-in' || a.out === 'zoom-out') {
    needsFrameEval = true;
  }
  if (clip.transitionIn?.type === 'slide-left') {
    const td = Math.max(0.05, Math.min(clipDur / 2, rtToSeconds(clip.transitionIn.duration)));
    ox += `+if(lt(t,${(t0 + td).toFixed(3)}),pow(1-clip((t-${t0.toFixed(3)})/${td.toFixed(3)},0,1),3)*${width},0)`;
    needsFrameEval = true;
  }
  return { ox, oy, needsFrameEval };
}

function buildAudioFxChain(fx?: Clip['audio']['audioFx']): string[] {
  switch (fx) {
    case 'clear-voice':
      return ['highpass=f=85', 'equalizer=f=3200:width_type=o:width=1.2:g=4', 'acompressor=threshold=-18dB:ratio=3:attack=5:release=60'];
    case 'echo':
      return ['aecho=0.8:0.7:180:0.35'];
    case 'delay':
      return ['aecho=0.8:0.75:420:0.4'];
    case 'radio':
      return ['highpass=f=350', 'lowpass=f=3000', 'acompressor=threshold=-16dB:ratio=4'];
    case 'pitch-up':
      return ['aresample=48000', 'asetrate=60000', 'aresample=48000', 'atempo=0.8'];
    case 'pitch-down':
      return ['aresample=48000', 'asetrate=38400', 'aresample=48000', 'atempo=1.25'];
    default:
      return [];
  }
}

function buildVideoFiltersForClip(clip: Clip, outW: number, outH: number, fps: number, isImage: boolean, skipSpeed: boolean = false, clipLocalOffset: number = 0): string[] {
  const f: string[] = [];
  const durSec = Math.max(0.05, rtToSeconds(clip.duration));
  const tExpr = clipLocalOffset > 0.001 ? `(t+${clipLocalOffset.toFixed(4)})` : 't';
  const capTExpr = clipLocalOffset > 0.001 ? `(T+${clipLocalOffset.toFixed(4)})` : 'T';

  if (isImage || clip.freezeFrame) {
    f.push(`fps=${fps}`);
  } else {
    if (clip.reverse) f.push('reverse');
    if (!skipSpeed) {
      if (Math.abs(clip.speed - 1) > 0.001) {
        f.push(`setpts=${(1 / clip.speed).toFixed(6)}*(PTS-STARTPTS)`);
      } else {
        f.push('setpts=PTS-STARTPTS');
      }
      f.push(`fps=${fps}`);
    }
  }

  const targetW = Math.max(2, Math.round((outW * Math.abs(clip.transform.scaleX)) / 2) * 2);
  const targetH = Math.max(2, Math.round((outH * Math.abs(clip.transform.scaleY)) / 2) * 2);
  f.push(`scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`);
  if (clip.stabilize && !isImage && !clip.freezeFrame) {
    const r = clip.stabilizeLevel === 'low' ? 16 : clip.stabilizeLevel === 'high' ? 48 : 32;
    f.push(`deshake=rx=${r}:ry=${r}`);
  }
  if (clip.transform.mirrorX) f.push('hflip');
  if (clip.transform.mirrorY) f.push('vflip');

  // Color grading (shared with independent adjustment layers)
  f.push(...buildColorFilterChain(clip.color));

  // Chroma key matting
  if (clip.chromaKey.enabled) {
    const hex = clip.chromaKey.color.replace('#', '0x');
    f.push(`chromakey=${hex}:${Math.max(0.01, clip.chromaKey.similarity).toFixed(2)}:${Math.max(0.01, clip.chromaKey.smoothness).toFixed(2)}`);
  }

  // Rounded corner clipping (supports independent 4-corner radii or unified cornerRadius)
  const radii = clip.transform.cornerRadii;
  if (radii && radii.some((v) => v > 0.005)) {
    const [r0, r1, r2, r3] = radii.map((v) => (Math.max(0, Math.min(1, v)) * 0.5).toFixed(4));
    const rq = `if(lt(Y,H/2),if(lt(X,W/2),${r0},${r1}),if(lt(X,W/2),${r3},${r2}))*min(W,H)`;
    f.push(`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(gt(hypot(max(0,abs(X-W/2)-(W/2-(${rq}))),max(0,abs(Y-H/2)-(H/2-(${rq})))),(${rq})),0,alpha(X,Y))'`);
  } else {
    const cr = clip.transform.cornerRadius ?? 0;
    if (cr > 0.005) {
      const rf = (cr * 0.5).toFixed(4);
      f.push(`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(gt(hypot(max(0,abs(X-W/2)-(W/2-${rf}*min(W,H))),max(0,abs(Y-H/2)-(H/2-${rf}*min(W,H)))),${rf}*min(W,H)),0,alpha(X,Y))'`);
    }
  }

  // Analytic masks (vector/text masks are attached as alphamerge stages in exportProject)
  for (const m of getClipMasks(clip)) {
    if (m.shape === 'star' || m.shape === 'heart' || m.shape === 'bezier' || (m.shape === 'text' && m.text)) continue;
    f.push(buildSingleMaskFilter(m));
  }

  // Opacity / fade transitions & animation fades (respect outer blendEnabled checkbox)
  if (clip.transform.blendEnabled !== false && clip.transform.opacity < 0.999) {
    f.push(`format=rgba,colorchannelmixer=aa=${Math.max(0, Math.min(1, clip.transform.opacity)).toFixed(3)}`);
  }
  if (clip.animation?.in === 'fade' || clip.animation?.in === 'pop') {
    const d = Math.min(durSec / 2, Math.max(0.05, clip.animation.inDuration || 0.4));
    if (clipLocalOffset <= 0.001) {
      f.push(`format=rgba,fade=t=in:st=0:d=${d.toFixed(3)}:alpha=1`);
    } else if (clipLocalOffset < d) {
      // Mid-fade sub-range (e.g. inspect_frames): preserve true phase instead of resetting alpha to 0
      f.push(`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip(${capTExpr}/${d.toFixed(3)},0,1)'`);
    }
  }
  if (clip.animation?.out === 'fade') {
    const d = Math.min(durSec / 2, Math.max(0.05, clip.animation.outDuration || 0.4));
    const st = Math.max(0, durSec - d);
    if (clipLocalOffset <= 0.001) {
      f.push(`format=rgba,fade=t=out:st=${st.toFixed(3)}:d=${d.toFixed(3)}:alpha=1`);
    } else if (clipLocalOffset + 0.001 > st) {
      f.push(`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip((${durSec.toFixed(3)}-${capTExpr})/${d.toFixed(3)},0,1)'`);
    }
  }
  // Dynamic scale animations (pop / zoom-in / zoom-out / pulse)
  const scaleTerms: string[] = [];
  if (clip.animation?.in === 'pop') {
    const d = Math.min(durSec / 2, Math.max(0.05, clip.animation.inDuration || 0.4));
    scaleTerms.push(`if(lt(${tExpr},${d.toFixed(3)}),0.65+0.35*(1-pow(1-${tExpr}/${d.toFixed(3)},3)),1)`);
  } else if (clip.animation?.in === 'zoom-in') {
    const d = Math.min(durSec / 2, Math.max(0.05, clip.animation.inDuration || 0.4));
    scaleTerms.push(`if(lt(${tExpr},${d.toFixed(3)}),0.8+0.2*(1-pow(1-${tExpr}/${d.toFixed(3)},3)),1)`);
  }
  if (clip.animation?.out === 'zoom-out') {
    const d = Math.min(durSec / 2, Math.max(0.05, clip.animation.outDuration || 0.4));
    const st = Math.max(0, durSec - d);
    scaleTerms.push(`if(gt(${tExpr},${st.toFixed(3)}),0.8+0.2*(1-pow(1-clip((${durSec.toFixed(3)}-${tExpr})/${d.toFixed(3)},0,1),3)),1)`);
  }
  if (clip.animation?.combo === 'pulse') {
    scaleTerms.push(`(1+0.04*sin(${tExpr}*6.283))`);
  }
  if (scaleTerms.length > 0) {
    const mul = scaleTerms.join('*');
    f.push(`scale=w='max(2,trunc(iw*(${mul})/2)*2)':h='max(2,trunc(ih*(${mul})/2)*2)':eval=frame`);
  }
  if (clip.transitionIn && clip.transitionIn.type !== 'none') {
    const d = Math.min(durSec / 2, Math.max(0.05, rtToSeconds(clip.transitionIn.duration)));
    if (clip.transitionIn.type === 'wipe-left') {
      f.push(`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X/W,clip(${capTExpr}/${d.toFixed(3)},0,1)),alpha(X,Y),0)'`);
    } else if (clip.transitionIn.type !== 'slide-left' && clipLocalOffset < d) {
      f.push(`fade=t=in:st=0:d=${d.toFixed(3)}${clip.transitionIn.type === 'fade-white' ? ':c=white' : ''}`);
    }
  }
  if (clip.transitionOut && clip.transitionOut.type !== 'none') {
    const d = Math.min(durSec / 2, Math.max(0.05, rtToSeconds(clip.transitionOut.duration)));
    if (clip.transitionOut.type === 'wipe-left') {
      f.push(`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X/W,clip((${durSec.toFixed(3)}-${capTExpr})/${d.toFixed(3)},0,1)),alpha(X,Y),0)'`);
    } else if (clip.transitionOut.type !== 'slide-left' && clipLocalOffset <= 0.001) {
      f.push(`fade=t=out:st=${Math.max(0, durSec - d).toFixed(3)}:d=${d.toFixed(3)}${clip.transitionOut.type === 'fade-white' ? ':c=white' : ''}`);
    }
  }
  return f;
}

export async function exportProject(project: CutroomProject, options: ExportOptions): Promise<ExportResult> {
  const outAbs = path.resolve(options.outputPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const width = options.width ?? project.settings.width;
  const height = options.height ?? project.settings.height;
  const fps = options.fps ?? project.settings.fps;
  const codec = options.codec ?? 'h264';
  const crf = options.crf ?? 20;

  const fullDur = Math.max(0.1, rtToSeconds(projectDuration(project)));
  const rangeStart = Math.max(0, options.rangeStart ?? 0);
  const rangeEnd = Math.min(fullDur, options.rangeEnd ?? fullDur);
  const totalDur = Math.max(0.1, rangeEnd - rangeStart);

  let srtPath: string | undefined;
  if (options.exportSrt) {
    srtPath = outAbs.replace(/\.[^.]+$/, '') + '.srt';
    fs.writeFileSync(srtPath, exportProjectToSrt(project), 'utf8');
  }

  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));
  const assetMap = new Map(project.assets.map((a) => [a.id, a]));

  const visualClips = options.audioOnly
    ? []
    : project.clips
        .filter((c) => {
          const tr = trackMap.get(c.trackId);
          if (tr?.hidden) return false;
          if (!(rtToSeconds(clipEnd(c)) > rangeStart && rtToSeconds(c.start) < rangeEnd)) return false;
          if (c.kind === 'effect') return true;
          return (c.kind === 'video' || c.kind === 'image') && Boolean(c.assetId && assetMap.has(c.assetId));
        })
        .sort((a, b) => {
          const ta = trackMap.get(a.trackId);
          const tb = trackMap.get(b.trackId);
          const ra = ta ? trackVisualRank(ta.kind) : 1;
          const rb = tb ? trackVisualRank(tb.kind) : 1;
          if (ra !== rb) return ra - rb;
          return (ta?.order ?? 0) - (tb?.order ?? 0) || a.start.value - b.start.value;
        });

  const hasSoloTrack = project.tracks.some((t) => t.solo);
  const audioClips = project.clips.filter((c) => {
    const tr = trackMap.get(c.trackId);
    if (tr?.muted || (hasSoloTrack && !tr?.solo) || c.audio.muted || !c.assetId) return false;
    const asset = assetMap.get(c.assetId);
    return Boolean(asset?.hasAudio) && rtToSeconds(clipEnd(c)) > rangeStart && rtToSeconds(c.start) < rangeEnd;
  });

  const args: string[] = ['-y', '-hide_banner'];
  const fc: string[] = [];
  const tempFiles: string[] = [];
  let inputIdx = 0;

  if (!options.audioOnly) {
    const bgHex = project.settings.backgroundColor.replace('#', '0x');
    args.push('-f', 'lavfi', '-i', `color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${totalDur.toFixed(3)}`);
    fc.push(`[${inputIdx}:v]format=rgba[base]`);
    inputIdx++;
  }

  // Video layers & independent adjustment layers (effect)
  let lastVideoLabel = 'base';
  for (let i = 0; i < visualClips.length; i++) {
    const clip = visualClips[i]!;
    const clipStart = rtToSeconds(clip.start) - rangeStart;
    const clipDur = rtToSeconds(clip.duration);
    const enableStart = Math.max(0, clipStart);
    const enableEnd = Math.min(totalDur, clipStart + clipDur);

    if (clip.kind === 'effect') {
      const cf = buildColorFilterChain(clip.color);
      const hasLut = Boolean(clip.color.lutPath && fs.existsSync(clip.color.lutPath));
      const hasHsl = hasHslAdjust(clip.color.hsl);
      if (cf.length === 0 && !hasLut && !hasHsl) continue;
      let hslLutPath: string | undefined;
      if (hasHsl) {
        hslLutPath = `${outAbs}.tmp.hsl_adj_${i}.cube`;
        fs.writeFileSync(hslLutPath, generateHslCubeLutContent(clip.color.hsl!, 33), 'utf8');
        tempFiles.push(hslLutPath);
      }
      const nextLabel = `adj${i}`;
      const baseSplitA = `adjA${i}`;
      const baseSplitB = `adjB${i}`;
      const graded = `adjG${i}`;
      const extraLuts: string[] = [];
      if (hslLutPath) extraLuts.push(`lut3d='${escapeFfmpegFilterPath(hslLutPath)}'`);
      if (hasLut) extraLuts.push(`lut3d='${escapeFfmpegFilterPath(clip.color.lutPath!)}'`);
      const chainAll = [...cf, ...extraLuts].join(',');
      fc.push(`[${lastVideoLabel}]split=2[${baseSplitA}][${baseSplitB}]`);
      fc.push(`[${baseSplitB}]${chainAll}[${graded}]`);
      fc.push(`[${baseSplitA}][${graded}]overlay=enable='between(t,${enableStart.toFixed(3)},${enableEnd.toFixed(3)})'[${nextLabel}]`);
      lastVideoLabel = nextLabel;
      continue;
    }

    const asset = assetMap.get(clip.assetId!)!;
    const isImage = asset.kind === 'image';
    const srcIn = rtToSeconds(clip.sourceIn);
    const clipLocalOffset = Math.max(0, -clipStart);
    const visDur = Math.max(0.05, enableEnd - enableStart);
    const seekSrc = srcIn + clipLocalOffset * clip.speed;
    const curveSegs = !isImage && !clip.freezeFrame && clipLocalOffset <= 0.001 ? buildSpeedCurveSegments(clip.speedCurve, clipDur, clip.speed) : [];

    if (isImage) {
      args.push('-loop', '1', '-t', visDur.toFixed(3), '-i', asset.path);
    } else if (clip.freezeFrame) {
      args.push('-ss', srcIn.toFixed(3), '-i', asset.path);
    } else {
      args.push('-ss', seekSrc.toFixed(3), '-t', (visDur * clip.speed + 0.1).toFixed(3), '-i', asset.path);
    }
    const idx = inputIdx++;
    let curLabel = `v${i}`;
    if (curveSegs.length > 0) {
      const splitOuts = curveSegs.map((_, k) => `[vsp${i}_${k}]`).join('');
      const preFilters = clip.reverse ? 'reverse,' : '';
      fc.push(`[${idx}:v]${preFilters}setpts=PTS-STARTPTS,split=${curveSegs.length}${splitOuts}`);
      const segLabels: string[] = [];
      for (let k = 0; k < curveSegs.length; k++) {
        const sg = curveSegs[k]!;
        const sl = `vsc${i}_${k}`;
        fc.push(`[vsp${i}_${k}]trim=start=${sg.srcStart.toFixed(3)}:end=${sg.srcEnd.toFixed(3)},setpts=${(1 / sg.speed).toFixed(6)}*(PTS-STARTPTS),fps=${fps}[${sl}]`);
        segLabels.push(`[${sl}]`);
      }
      const postFilters = buildVideoFiltersForClip(clip, width, height, fps, false, true, clipLocalOffset);
      fc.push(`${segLabels.join('')}concat=n=${curveSegs.length}:v=1:a=0${postFilters.length ? `,${postFilters.join(',')}` : ''}[${curLabel}]`);
    } else {
      const vFilters = buildVideoFiltersForClip(clip, width, height, fps, isImage, false, clipLocalOffset);
      if (clip.freezeFrame) {
        vFilters.push(`trim=end_frame=1`, `tpad=stop_mode=clone:stop_duration=${visDur.toFixed(3)}`);
      }
      fc.push(`[${idx}:v]${vFilters.join(',')}[${curLabel}]`);
    }

    // 8-band HSL selective color baked into a temporary 33^3 .cube LUT
    if (hasHslAdjust(clip.color.hsl)) {
      const hslLutPath = `${outAbs}.tmp.hsl_${i}.cube`;
      fs.writeFileSync(hslLutPath, generateHslCubeLutContent(clip.color.hsl!, 33), 'utf8');
      tempFiles.push(hslLutPath);
      const nextHsl = `vhsl${i}`;
      fc.push(`[${curLabel}]lut3d='${escapeFfmpegFilterPath(hslLutPath)}'[${nextHsl}]`);
      curLabel = nextHsl;
    }

    // Optional .cube LUT with intensity blending
    if (clip.color.lutPath && fs.existsSync(clip.color.lutPath)) {
      const lutInt = Math.max(0, Math.min(1, clip.color.lutIntensity ?? 1));
      const escaped = escapeFfmpegFilterPath(clip.color.lutPath);
      const nextLut = `vlut${i}`;
      if (lutInt >= 0.99) {
        fc.push(`[${curLabel}]lut3d='${escaped}'[${nextLut}]`);
      } else {
        fc.push(`[${curLabel}]split=2[la${i}][lb${i}];[lb${i}]lut3d='${escaped}'[lc${i}];[la${i}][lc${i}]mix=inputs=2:weights='${(1 - lutInt).toFixed(3)} ${lutInt.toFixed(3)}'[${nextLut}]`);
      }
      curLabel = nextLut;
    }

    // Exact vector (star/heart/bezier via PGM) and text masks (via drawtext)
    const extMasks = getClipMasks(clip).filter(
      (m) => m.shape === 'star' || m.shape === 'heart' || m.shape === 'bezier' || (m.shape === 'text' && m.text),
    );
    for (let mi = 0; mi < extMasks.length; mi++) {
      const m = extMasks[mi]!;
      let maskIdx = -1;
      const maskW = Math.min(480, width);
      const maskH = Math.max(2, Math.round((maskW * height) / width));
      if (m.shape === 'text' && m.text) {
        const bg = m.invert ? 'white' : 'black';
        const fg = m.invert ? 'black' : 'white';
        const fsz = Math.max(18, Math.round(height * 0.25 * m.height));
        const tx = `(w*${m.x.toFixed(4)}-text_w/2)`;
        const ty = `(h*${m.y.toFixed(4)}-text_h/2)`;
        args.push('-f', 'lavfi', '-i', `color=c=${bg}:s=${width}x${height}:r=${fps}:d=${clipDur.toFixed(3)},drawtext=text='${escapeDrawtext(m.text)}':fontcolor=${fg}:fontsize=${fsz}:x=${tx}:y=${ty}`);
        maskIdx = inputIdx++;
      } else {
        const pgmPath = `${outAbs}.tmp.mask_${i}_${mi}.pgm`;
        if (writeVectorMaskPgm(pgmPath, m, maskW, maskH)) {
          tempFiles.push(pgmPath);
          args.push('-loop', '1', '-t', clipDur.toFixed(3), '-i', pgmPath);
          maskIdx = inputIdx++;
        }
      }
      if (maskIdx >= 0) {
        const mLabel = `msk_${i}_${mi}`;
        const featherPx = m.feather > 0.005 ? `,boxblur=${Math.max(1, Math.round(m.feather * 24))}:1` : '';
        const refLabel = `vref_${i}_${mi}`;
        const outMaskLabel = `vm_${i}_${mi}`;
        // Scale mask to clip dimensions via scale2ref so alphamerge matches pixel-for-pixel
        fc.push(`[${maskIdx}:v]format=gray${featherPx}[${mLabel}raw]`);
        fc.push(`[${mLabel}raw][${curLabel}]scale2ref=iw:ih[${mLabel}][${refLabel}]`);
        fc.push(`[${refLabel}]format=rgba[${refLabel}a]`);
        fc.push(`[${refLabel}a][${mLabel}]alphamerge[${outMaskLabel}]`);
        curLabel = outMaskLabel;
      }
    }

    const offsetSec = Math.max(0, clipStart);
    const shiftedLabel = `vs${i}`;
    fc.push(`[${curLabel}]setpts=PTS+${offsetSec.toFixed(3)}/TB[${shiftedLabel}]`);

    const motion = buildOverlayMotionExpr(clip, width, height, clipStart, clipDur, clipLocalOffset);
    const nextLabel = `comp${i}`;
    const blendMode = clip.transform.blendEnabled !== false ? clip.transform.blendMode : 'normal';
    const ffBlend = blendMode !== 'normal'
      ? (blendMode === 'linear-burn' ? `all_expr='max(0,A+B-255)'` : FFMPEG_BLEND_MODE[blendMode] ? `all_mode=${FFMPEG_BLEND_MODE[blendMode]}` : '')
      : '';
    if (ffBlend) {
      args.push('-f', 'lavfi', '-i', `color=c=black@0.0:s=${width}x${height}:r=${fps}:d=${totalDur.toFixed(3)},format=rgba`);
      const padIdx = inputIdx++;
      fc.push(`[${padIdx}:v][${shiftedLabel}]overlay=x='${motion.ox}':y='${motion.oy}':format=rgb:shortest=0${motion.needsFrameEval ? ':eval=frame' : ''},split=2[fgA${i}][fgB${i}]`);
      fc.push(`[${lastVideoLabel}]split=2[bsA${i}][bsB${i}]`);
      fc.push(`[bsB${i}]format=gbrp[bsR${i}]`);
      fc.push(`[fgA${i}]format=gbrp[fgR${i}]`);
      fc.push(`[bsR${i}][fgR${i}]blend=${ffBlend},format=rgba[bl${i}]`);
      fc.push(`[fgB${i}]alphaextract[al${i}]`);
      fc.push(`[bl${i}][al${i}]alphamerge[bla${i}]`);
      fc.push(`[bsA${i}][bla${i}]overlay=format=rgb:enable='between(t,${enableStart.toFixed(3)},${enableEnd.toFixed(3)})'[${nextLabel}]`);
    } else {
      fc.push(
        `[${lastVideoLabel}][${shiftedLabel}]overlay=x='${motion.ox}':y='${motion.oy}':shortest=0${motion.needsFrameEval ? ':eval=frame' : ''}:enable='between(t,${enableStart.toFixed(3)},${enableEnd.toFixed(3)})'[${nextLabel}]`,
      );
    }
    lastVideoLabel = nextLabel;
  }

  // Burn in styled subtitles via temporary ASS file
  let tempAssPath: string | undefined;
  const hasText = project.clips.some((c) => c.kind === 'text' && c.text && !trackMap.get(c.trackId)?.hidden);
  if (!options.audioOnly && options.burnSubtitles !== false && hasText) {
    tempAssPath = `${outAbs}.tmp.ass`;
    // Shift text clips when exporting a sub-range
    const shifted = rangeStart > 0
      ? {
          ...project,
          clips: project.clips
            .filter((c) => c.kind === 'text' && rtToSeconds(clipEnd(c)) > rangeStart && rtToSeconds(c.start) < rangeEnd)
            .map((c) => ({
              ...c,
              start: { value: Math.max(0, c.start.value - Math.round(rangeStart * project.settings.timebase)), rate: project.settings.timebase },
            })),
        }
      : project;
    fs.writeFileSync(tempAssPath, exportProjectToAss(shifted), 'utf8');
    fc.push(`[${lastVideoLabel}]ass='${escapeFfmpegFilterPath(tempAssPath)}'[vsub]`);
    lastVideoLabel = 'vsub';
  }

  if (!options.audioOnly) {
    fc.push(`[${lastVideoLabel}]format=yuv420p[vout]`);
  }

  // Audio mix (normalize sample rate/layout and apply apad ONCE after amix to avoid FFmpeg 9.1 adelay+amix truncation)
  const audioLabels: string[] = [];
  for (let i = 0; i < audioClips.length; i++) {
    const clip = audioClips[i]!;
    const asset = assetMap.get(clip.assetId!)!;
    const srcIn = rtToSeconds(clip.sourceIn);
    const clipStart = rtToSeconds(clip.start) - rangeStart;
    const clipDur = rtToSeconds(clip.duration);
    const clipLocalOffset = Math.max(0, -clipStart);
    const effDur = Math.max(0.05, Math.min(totalDur, clipStart + clipDur) - Math.max(0, clipStart));
    args.push('-ss', (srcIn + clipLocalOffset * clip.speed).toFixed(3), '-t', (effDur * clip.speed + 0.1).toFixed(3), '-i', asset.path);
    const idx = inputIdx++;
    const aCurveSegs = clip.audio.preservePitch && clipLocalOffset <= 0.001 ? buildSpeedCurveSegments(clip.speedCurve, clipDur, clip.speed) : [];
    const af: string[] = [`atrim=0:${effDur.toFixed(3)}`, 'asetpts=PTS-STARTPTS'];
    if (aCurveSegs.length === 0) {
      if (clip.reverse) af.push('areverse');
      if (clip.audio.preservePitch && Math.abs(clip.speed - 1) > 0.001) {
        af.push(...buildAtempoChain(clip.speed));
      }
    }
    af.push(...buildAudioFxChain(clip.audio.audioFx));
    if (clip.audio.denoiseStrength && clip.audio.denoiseStrength > 0.02) {
      const nf = Math.round(-15 - Math.min(1, clip.audio.denoiseStrength) * 20);
      af.push(`afftdn=nf=${nf}:nt=w`);
    }
    if (clip.audio.loudnessNormalize) {
      const target = clip.audio.targetLufs ?? -16;
      af.push(`loudnorm=I=${target}:TP=-1.5:LRA=11`);
    }
    const volExpr = buildVolumeExpression(clip, clipLocalOffset);
    af.push(`volume='${volExpr}':eval=frame`);
    const fadeIn = rtToSeconds(clip.audio.fadeIn);
    const fadeOut = rtToSeconds(clip.audio.fadeOut);
    if (fadeIn > 0.01 && clipLocalOffset <= 0.001) af.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
    if (fadeOut > 0.01 && clipLocalOffset + effDur > clipDur - fadeOut) {
      const outStart = Math.max(0, clipDur - fadeOut - clipLocalOffset);
      af.push(`afade=t=out:st=${outStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`);
    }
    if (Math.abs(clip.audio.pan) > 0.01) {
      const left = Math.min(1, 1 - clip.audio.pan);
      const right = Math.min(1, 1 + clip.audio.pan);
      af.push(`pan=stereo|c0=${left.toFixed(2)}*c0|c1=${right.toFixed(2)}*c1`);
    }
    const delayMs = Math.max(0, Math.round(clipStart * 1000));
    if (delayMs > 0) af.push(`adelay=${delayMs}:all=1`);
    af.push('aresample=48000', 'aformat=channel_layouts=stereo');
    const lbl = `a${i}`;
    if (aCurveSegs.length > 0) {
      const splitOuts = aCurveSegs.map((_, k) => `[asp${i}_${k}]`).join('');
      const rev = clip.reverse ? 'areverse,' : '';
      fc.push(`[${idx}:a]${rev}asetpts=PTS-STARTPTS,asplit=${aCurveSegs.length}${splitOuts}`);
      const segLabels: string[] = [];
      for (let k = 0; k < aCurveSegs.length; k++) {
        const sg = aCurveSegs[k]!;
        const sl = `asc${i}_${k}`;
        const tempo = buildAtempoChain(sg.speed).join(',');
        fc.push(`[asp${i}_${k}]atrim=start=${sg.srcStart.toFixed(3)}:end=${sg.srcEnd.toFixed(3)},asetpts=PTS-STARTPTS${tempo ? `,${tempo}` : ''}[${sl}]`);
        segLabels.push(`[${sl}]`);
      }
      fc.push(`${segLabels.join('')}concat=n=${aCurveSegs.length}:v=0:a=1,${af.join(',')}[${lbl}]`);
    } else {
      fc.push(`[${idx}:a]${af.join(',')}[${lbl}]`);
    }
    audioLabels.push(`[${lbl}]`);
  }

  let hasAudioOut = false;
  if (audioLabels.length === 1) {
    fc.push(`${audioLabels[0]}apad=whole_dur=${totalDur.toFixed(3)},atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`);
    hasAudioOut = true;
  } else if (audioLabels.length > 1) {
    fc.push(`${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0,apad=whole_dur=${totalDur.toFixed(3)},atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`);
    hasAudioOut = true;
  } else if (!options.audioOnly) {
    // Silent track ensures broad player compatibility
    args.push('-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${totalDur.toFixed(3)}`);
    fc.push(`[${inputIdx}:a]anull[aout]`);
    inputIdx++;
    hasAudioOut = true;
  }

  args.push('-filter_complex', fc.join(';'));
  if (!options.audioOnly) {
    args.push('-map', '[vout]');
    if (codec === 'hevc') args.push('-c:v', 'libx265', '-crf', String(crf), '-preset', options.preset ?? 'medium');
    else if (codec === 'av1') args.push('-c:v', 'libaom-av1', '-crf', String(crf), '-cpu-used', '6');
    else args.push('-c:v', 'libx264', '-crf', String(crf), '-preset', options.preset ?? 'medium', '-movflags', '+faststart');
  }
  if (hasAudioOut) {
    args.push('-map', '[aout]');
    if (options.audioOnly && outAbs.endsWith('.wav')) args.push('-c:a', 'pcm_s16le');
    else if (options.audioOnly && outAbs.endsWith('.mp3')) args.push('-c:a', 'libmp3lame', '-b:a', '192k');
    else args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  }
  args.push('-t', totalDur.toFixed(3), outAbs);

  try {
    const res = await runBin(getFfmpegPath(), args, { timeoutMs: 600000 });
    if (res.code !== 0 || !fs.existsSync(outAbs)) {
      throw new Error(`FFmpeg export failed (exit ${res.code}): ${res.stderr.slice(-1500)}`);
    }
    const stat = fs.statSync(outAbs);
    return { outputPath: outAbs, srtPath, durationSeconds: Number(totalDur.toFixed(3)), bytes: stat.size, codec };
  } finally {
    if (tempAssPath && fs.existsSync(tempAssPath)) {
      try { fs.unlinkSync(tempAssPath); } catch { /* ignore */ }
    }
    for (const tf of tempFiles) {
      if (fs.existsSync(tf)) {
        try { fs.unlinkSync(tf); } catch { /* ignore */ }
      }
    }
  }
}

export async function generateProxy(inputPath: string, outPath: string, width: number = 640): Promise<string> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = await runBin(getFfmpegPath(), [
    '-y', '-hide_banner', '-i', inputPath,
    '-vf', `scale=${width}:-2`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-g', '15',
    '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
    outPath,
  ], { timeoutMs: 300000 });
  if (res.code !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`Proxy generation failed: ${res.stderr.slice(-800)}`);
  }
  return outPath;
}
