import { useEffect, useRef, useState } from 'react';
import {
  type Clip,
  type ColorAdjust,
  type CubeLut,
  type CurvePoint,
  type CutroomProject,
  type MaskConfig,
  applyHslToRgb,
  clipEnd,
  evalKeyframes,
  getClipMasks,
  hasHslAdjust,
  parseCubeLut,
  rt,
  rtToSeconds,
  sampleCubeLut,
  trackVisualRank,
} from '@cutroom/core';
import { fetchLutContentApi } from './api.js';

interface PreviewCanvasProps {
  project: CutroomProject;
  playhead: number;
  playing: boolean;
  showSafeZone: boolean;
  selectedClipId: string | null;
  liveClipOverride: Clip | null;
  onLiveChange: (next: Clip | null) => void;
  onCommitTransform: (clipId: string, patch: { x?: number; y?: number; scaleX?: number; scaleY?: number; rotation?: number }) => void;
  onSelectClip: (id: string | null) => void;
}

function drawMaskPath(ctx: CanvasRenderingContext2D, mask: MaskConfig, w: number, h: number) {
  const cx = mask.x * w;
  const cy = mask.y * h;
  const mw = mask.width * w;
  const mh = mask.height * h;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((mask.rotation * Math.PI) / 180);
  ctx.beginPath();
  if (mask.shape === 'circle') {
    ctx.ellipse(0, 0, Math.max(1, mw / 2), Math.max(1, mh / 2), 0, 0, Math.PI * 2);
  } else if (mask.shape === 'linear') {
    ctx.rect(-w, -h * 2, w, h * 4);
  } else if (mask.shape === 'mirror') {
    ctx.rect(-w, -mh / 2, w * 2, mh);
  } else if (mask.shape === 'star') {
    const outer = Math.min(mw, mh) / 2;
    const inner = outer * 0.45;
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? outer : inner;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
  } else if (mask.shape === 'heart') {
    const s = Math.min(mw, mh) / 2;
    ctx.moveTo(0, s * 0.8);
    ctx.bezierCurveTo(-s * 1.3, s * 0.1, -s * 1.1, -s * 0.9, 0, -s * 0.3);
    ctx.bezierCurveTo(s * 1.1, -s * 0.9, s * 1.3, s * 0.1, 0, s * 0.8);
    ctx.closePath();
  } else if (mask.shape === 'bezier' && mask.points && mask.points.length >= 3) {
    mask.points.forEach((p, idx) => {
      const px = p.x * w - cx;
      const py = p.y * h - cy;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
  } else {
    const rx = Math.min(mw / 2, mh / 2) * mask.roundness;
    ctx.roundRect(-mw / 2, -mh / 2, mw, mh, rx);
  }
  ctx.restore();
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const num = parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function applyChromaKey(ctx: CanvasRenderingContext2D, w: number, h: number, keyHex: string, similarity: number, smoothness: number) {
  const [kr, kg, kb] = hexToRgb(keyHex);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const maxDist = Math.max(0.01, similarity) * 441.67;
  const soft = Math.max(1, smoothness * 120);
  for (let i = 0; i < d.length; i += 4) {
    const dr = d[i]! - kr;
    const dg = d[i + 1]! - kg;
    const db = d[i + 2]! - kb;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (dist < maxDist) d[i + 3] = 0;
    else if (dist < maxDist + soft) d[i + 3] = Math.round(d[i + 3]! * ((dist - maxDist) / soft));
  }
  ctx.putImageData(img, 0, 0);
}

const BLEND_MAP: Record<string, GlobalCompositeOperation> = {
  normal: 'source-over',
  lighten: 'lighten',
  screen: 'screen',
  darken: 'darken',
  overlay: 'overlay',
  'hard-light': 'hard-light',
  'soft-light': 'soft-light',
  'color-burn': 'color-burn',
  'color-dodge': 'color-dodge',
  multiply: 'multiply',
};

function buildCurveLut(pts?: CurvePoint[]): Uint8Array | null {
  if (!pts || pts.length < 2) return null;
  const sorted = [...pts].sort((a, b) => a[0] - b[0]);
  const isIdentity = sorted.every(([x, y]) => Math.abs(x - y) < 0.004);
  if (isIdentity) return null;
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let y = x;
    if (x <= sorted[0]![0]) y = sorted[0]![1];
    else if (x >= sorted[sorted.length - 1]![0]) y = sorted[sorted.length - 1]![1];
    else {
      for (let j = 0; j < sorted.length - 1; j++) {
        const a = sorted[j]!;
        const b = sorted[j + 1]!;
        if (x >= a[0] && x <= b[0]) {
          const t = (x - a[0]) / Math.max(0.0001, b[0] - a[0]);
          y = a[1] + (b[1] - a[1]) * t;
          break;
        }
      }
    }
    lut[i] = Math.max(0, Math.min(255, Math.round(y * 255)));
  }
  return lut;
}

function hasPixelColorAdjust(c: ColorAdjust, cubeLut: CubeLut | null): boolean {
  if (cubeLut && (c.lutIntensity ?? 1) > 0.005) return true;
  if (c.temperature || c.tint || c.white || c.black || c.vibrance || c.highlights || c.shadows || c.grain) return true;
  if (c.curves && (c.curves.l || c.curves.r || c.curves.g || c.curves.b)) return true;
  if (c.wheels) {
    const w = c.wheels;
    if ([...w.shadows, ...w.midtones, ...w.highlights, ...w.offset].some((v) => Math.abs(v) > 0.002)) return true;
  }
  if (hasHslAdjust(c.hsl)) return true;
  return false;
}

function applyPixelColorPass(ctx: CanvasRenderingContext2D, w: number, h: number, c: ColorAdjust, cubeLut: CubeLut | null) {
  if (!hasPixelColorAdjust(c, cubeLut)) return;
  const lutL = buildCurveLut(c.curves?.l);
  const lutR = buildCurveLut(c.curves?.r);
  const lutG = buildCurveLut(c.curves?.g);
  const lutB = buildCurveLut(c.curves?.b);
  const wi = c.wheels?.intensity ?? 1;
  const ws = c.wheels?.shadows ?? [0, 0, 0];
  const wm = c.wheels?.midtones ?? [0, 0, 0];
  const wh = c.wheels?.highlights ?? [0, 0, 0];
  const wo = c.wheels?.offset ?? [0, 0, 0];
  const temp = c.temperature * 30;
  const tint = c.tint * 25;
  const levelShift = ((c.white ?? 0) + (c.black ?? 0)) * 22;
  const vib = c.vibrance ?? 0;
  const grainAmp = (c.grain ?? 0) * 26;
  const hslOn = hasHslAdjust(c.hsl);
  const lutInt = cubeLut ? Math.max(0, Math.min(1, c.lutIntensity ?? 1)) : 0;

  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    let r = d[i]!;
    let g = d[i + 1]!;
    let b = d[i + 2]!;

    // White/black, temp/tint, highlights/shadows, and 4-way wheels
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const wS = (1 - lum) * (1 - lum);
    const wM = 4 * lum * (1 - lum);
    const wH = lum * lum;
    const hsShift = (c.shadows * wS + c.highlights * wH) * 45;
    r += levelShift + temp + hsShift + (ws[0] * wS + wm[0] * wM + wh[0] * wH + wo[0] * 0.5) * 255 * wi;
    g += levelShift + tint + hsShift + (ws[1] * wS + wm[1] * wM + wh[1] * wH + wo[1] * 0.5) * 255 * wi;
    b += levelShift - temp + hsShift + (ws[2] * wS + wm[2] * wM + wh[2] * wH + wo[2] * 0.5) * 255 * wi;

    // Vibrance (boosts less-saturated pixels more)
    if (vib) {
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      const amt = vib * (1 - sat);
      const avg = (r + g + b) / 3;
      r += (r - avg) * amt;
      g += (g - avg) * amt;
      b += (b - avg) * amt;
    }

    // 8-band HSL secondary color shift (shared math with @cutroom/core FFmpeg 3D LUT export)
    if (hslOn && c.hsl) {
      const [hr, hg, hb] = applyHslToRgb(r / 255, g / 255, b / 255, c.hsl);
      r = hr * 255;
      g = hg * 255;
      b = hb * 255;
    }

    r = Math.max(0, Math.min(255, Math.round(r)));
    g = Math.max(0, Math.min(255, Math.round(g)));
    b = Math.max(0, Math.min(255, Math.round(b)));

    if (lutL) { r = lutL[r]!; g = lutL[g]!; b = lutL[b]!; }
    if (lutR) r = lutR[r]!;
    if (lutG) g = lutG[g]!;
    if (lutB) b = lutB[b]!;

    // Live .cube 3D LUT preview (matches FFmpeg lut3d + mix)
    if (cubeLut && lutInt > 0.005) {
      const [lr, lg, lb] = sampleCubeLut(cubeLut, r / 255, g / 255, b / 255);
      const inv = 1 - lutInt;
      r = Math.round(r * inv + lr * 255 * lutInt);
      g = Math.round(g * inv + lg * 255 * lutInt);
      b = Math.round(b * inv + lb * 255 * lutInt);
    }

    if (grainAmp > 0.1) {
      const n = (((Math.imul(i + 1, 2654435761) >>> 24) / 255) - 0.5) * grainAmp;
      r = Math.max(0, Math.min(255, r + n));
      g = Math.max(0, Math.min(255, g + n));
      b = Math.max(0, Math.min(255, b + n));
    }

    d[i] = r; d[i + 1] = g; d[i + 2] = b;
  }
  ctx.putImageData(img, 0, 0);
}

/** Exact linear-burn compositing (dst + src - 255, alpha-weighted) since Canvas 2D lacks a native mode. */
function compositeLinearBurn(dstCtx: CanvasRenderingContext2D, srcCanvas: HTMLCanvasElement, w: number, h: number, alpha: number) {
  const dst = dstCtx.getImageData(0, 0, w, h);
  const src = srcCanvas.getContext('2d')!.getImageData(0, 0, w, h);
  const dd = dst.data;
  const sd = src.data;
  for (let i = 0; i < dd.length; i += 4) {
    const sa = (sd[i + 3]! / 255) * alpha;
    if (sa <= 0) continue;
    const inv = 1 - sa;
    dd[i] = Math.round(dd[i]! * inv + Math.max(0, dd[i]! + sd[i]! - 255) * sa);
    dd[i + 1] = Math.round(dd[i + 1]! * inv + Math.max(0, dd[i + 1]! + sd[i + 1]! - 255) * sa);
    dd[i + 2] = Math.round(dd[i + 2]! * inv + Math.max(0, dd[i + 2]! + sd[i + 2]! - 255) * sa);
    dd[i + 3] = Math.min(255, dd[i + 3]! + Math.round(sd[i + 3]! * alpha * (1 - dd[i + 3]! / 255)));
  }
  dstCtx.putImageData(dst, 0, 0);
}

export function PreviewCanvas({
  project,
  playhead,
  playing,
  showSafeZone,
  selectedClipId,
  liveClipOverride,
  onLiveChange,
  onCommitTransform,
  onSelectClip,
}: PreviewCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoCacheRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const imgCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const lutCacheRef = useRef<Map<string, CubeLut | null>>(new Map());
  const scratchRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [mediaTick, setMediaTick] = useState(0);
  const [snapGuide, setSnapGuide] = useState<{ x: boolean; y: boolean }>({ x: false, y: false });
  const [cursorStyle, setCursorStyle] = useState('default');
  const selectedBoxRef = useRef<{ clipId: string; cx: number; cy: number; w: number; h: number; rot: number; rotY: number; mask?: MaskConfig } | null>(null);
  const dragRef = useRef<{
    mode: 'move' | 'scale' | 'rotate';
    clip: Clip;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origScaleX: number;
    origScaleY: number;
    origRot: number;
    startDist: number;
    cxCanvas: number;
    cyCanvas: number;
    patch: { x?: number; y?: number; scaleX?: number; scaleY?: number; rotation?: number };
  } | null>(null);

  useEffect(() => {
    const videos = videoCacheRef.current;
    const imgs = imgCacheRef.current;
    const activeIds = new Set(project.assets.map((a) => a.id));
    for (const [id, el] of videos) {
      if (!activeIds.has(id)) { el.pause(); el.src = ''; videos.delete(id); }
    }
    const bump = () => setMediaTick((t) => t + 1);
    for (const a of project.assets) {
      const url = `/api/media?assetId=${encodeURIComponent(a.id)}`;
      if ((a.kind === 'video' || a.kind === 'audio') && !videos.has(a.id)) {
        const v = document.createElement('video');
        v.src = url;
        v.preload = 'auto';
        v.playsInline = true;
        v.muted = true;
        v.addEventListener('loadeddata', bump);
        v.addEventListener('seeked', bump);
        v.addEventListener('canplay', bump);
        v.load();
        videos.set(a.id, v);
      } else if (a.kind === 'image' && !imgs.has(a.id)) {
        const im = new Image();
        im.addEventListener('load', bump);
        im.src = url;
        imgs.set(a.id, im);
      }
    }
  }, [project.assets]);

  // Lazy-load any referenced .cube 3D LUT files for live WYSIWYG canvas preview
  useEffect(() => {
    const cache = lutCacheRef.current;
    const paths = new Set<string>();
    for (const c of project.clips) {
      if (c.color.lutPath) paths.add(c.color.lutPath);
    }
    if (liveClipOverride?.color.lutPath) paths.add(liveClipOverride.color.lutPath);
    let cancelled = false;
    for (const p of paths) {
      if (cache.has(p)) continue;
      cache.set(p, null); // mark in-flight
      fetchLutContentApi(p)
        .then((txt) => {
          if (cancelled) return;
          cache.set(p, txt ? parseCubeLut(txt) : null);
          setMediaTick((t) => t + 1);
        })
        .catch(() => { /* ignore missing LUT */ });
    }
    return () => { cancelled = true; };
  }, [project.clips, liveClipOverride]);

  // Draw current composite frame
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const previewW = 960;
    const previewH = Math.round((previewW * project.settings.height) / project.settings.width);
    if (canvas.width !== previewW || canvas.height !== previewH) {
      canvas.width = previewW;
      canvas.height = previewH;
    }

    if (!scratchRef.current) scratchRef.current = document.createElement('canvas');
    if (!maskCanvasRef.current) maskCanvasRef.current = document.createElement('canvas');
    const scratch = scratchRef.current;
    const maskCanvas = maskCanvasRef.current;
    scratch.width = previewW;
    scratch.height = previewH;
    maskCanvas.width = previewW;
    maskCanvas.height = previewH;

    ctx.fillStyle = project.settings.backgroundColor || '#000';
    ctx.fillRect(0, 0, previewW, previewH);

    const trackMap = new Map(project.tracks.map((t) => [t.id, t]));
    const hasSoloTrack = project.tracks.some((t) => t.solo);
    const activeClips = project.clips
      .map((c) => (liveClipOverride && liveClipOverride.id === c.id ? liveClipOverride : c))
      .filter((c) => {
        const tr = trackMap.get(c.trackId);
        return !tr?.hidden && playhead >= rtToSeconds(c.start) && playhead < rtToSeconds(clipEnd(c));
      })
      .sort((a, b) => {
        const ta = trackMap.get(a.trackId);
        const tb = trackMap.get(b.trackId);
        const ra = ta ? trackVisualRank(ta.kind) : 1;
        const rb = tb ? trackVisualRank(tb.kind) : 1;
        if (ra !== rb) return ra - rb;
        return (ta?.order ?? 0) - (tb?.order ?? 0);
      });

    const usedVideoIds = new Set<string>();
    for (const clip of activeClips) {
      if (clip.assetId && (clip.kind === 'video' || clip.kind === 'audio')) usedVideoIds.add(clip.assetId);
    }
    for (const [id, v] of videoCacheRef.current) {
      if (!usedVideoIds.has(id) || !playing) v.pause();
    }

    let selectedBox: { cx: number; cy: number; w: number; h: number; rot: number; mask?: MaskConfig } | null = null;

    for (const clip of activeClips) {
      const localSec = playhead - rtToSeconds(clip.start);
      const localRt = rt(Math.round(localSec * project.settings.timebase), project.settings.timebase);
      const durSec = Math.max(0.05, rtToSeconds(clip.duration));

      if (clip.assetId && (clip.kind === 'video' || clip.kind === 'audio')) {
        const v = videoCacheRef.current.get(clip.assetId);
        const tr = trackMap.get(clip.trackId);
        if (v) {
          const targetSrc = Math.max(
            0,
            rtToSeconds(clip.sourceIn) + (clip.freezeFrame ? 0 : clip.reverse ? (durSec - localSec) * clip.speed : localSec * clip.speed),
          );
          if (Math.abs(v.currentTime - targetSrc) > (playing ? 0.18 : 0.04)) {
            try { v.currentTime = targetSrc; } catch { /* wait for metadata */ }
          }
          const vol = evalKeyframes(clip, 'audio.volume', localRt, clip.audio.volume);
          v.muted = Boolean(tr?.muted || (hasSoloTrack && !tr?.solo) || clip.audio.muted || clip.freezeFrame);
          v.volume = Math.max(0, Math.min(1, vol));
          v.playbackRate = Math.max(0.25, Math.min(4, clip.speed));
          if (playing && !clip.freezeFrame && !clip.reverse) v.play().catch(() => {});
        }
      }

      if (clip.kind === 'audio') continue;

      // Live independent adjustment layer overlay (kind === 'effect')
      if (clip.kind === 'effect') {
        const c = clip.color;
        if (c.brightness || c.contrast || c.saturation) {
          ctx.save();
          const b = 1 + c.brightness;
          const ct = 1 + c.contrast;
          const sat = Math.max(0, 1 + c.saturation);
          ctx.filter = `brightness(${b}) contrast(${ct}) saturate(${sat})`;
          ctx.drawImage(canvas, 0, 0);
          ctx.restore();
        }
        applyPixelColorPass(ctx, previewW, previewH, c, c.lutPath ? (lutCacheRef.current.get(c.lutPath) ?? null) : null);
        if (c.fade && c.fade > 0) {
          ctx.save();
          ctx.globalAlpha = Math.min(0.45, c.fade * 0.35);
          ctx.fillStyle = '#9ca3af';
          ctx.fillRect(0, 0, previewW, previewH);
          ctx.restore();
        }
        continue;
      }

      let scaleX = evalKeyframes(clip, 'transform.scaleX', localRt, clip.transform.scaleX);
      let scaleY = evalKeyframes(clip, 'transform.scaleY', localRt, clip.transform.scaleY);
      let tx = evalKeyframes(clip, 'transform.x', localRt, clip.transform.x);
      let ty = evalKeyframes(clip, 'transform.y', localRt, clip.transform.y);
      const rot = evalKeyframes(clip, 'transform.rotation', localRt, clip.transform.rotation);
      let opacity = evalKeyframes(clip, 'transform.opacity', localRt, clip.transform.opacity);

      // Clip in/out/combo motion animations (Milestone 1A)
      if (clip.animation) {
        const a = clip.animation;
        const inD = Math.max(0.05, a.inDuration || 0.4);
        const outD = Math.max(0.05, a.outDuration || 0.4);
        if (a.in !== 'none' && localSec < inD) {
          const p = Math.max(0, Math.min(1, localSec / inD));
          const ease = 1 - Math.pow(1 - p, 3);
          if (a.in === 'fade') opacity *= ease;
          else if (a.in === 'pop') { const sc = 0.65 + 0.35 * ease; scaleX *= sc; scaleY *= sc; opacity *= Math.min(1, p * 2); }
          else if (a.in === 'slide-left') tx += (1 - ease) * 0.28;
          else if (a.in === 'slide-up') ty += (1 - ease) * 0.25;
          else if (a.in === 'zoom-in') { const sc = 0.8 + 0.2 * ease; scaleX *= sc; scaleY *= sc; }
        }
        const rem = durSec - localSec;
        if (a.out !== 'none' && rem < outD) {
          const p = Math.max(0, Math.min(1, rem / outD));
          const ease = 1 - Math.pow(1 - p, 3);
          if (a.out === 'fade') opacity *= ease;
          else if (a.out === 'slide-right') tx += (1 - ease) * 0.28;
          else if (a.out === 'slide-down') ty += (1 - ease) * 0.25;
          else if (a.out === 'zoom-out') { const sc = 0.8 + 0.2 * ease; scaleX *= sc; scaleY *= sc; }
        }
        if (a.combo === 'pulse') { const sc = 1 + 0.04 * Math.sin(localSec * Math.PI * 2); scaleX *= sc; scaleY *= sc; }
        else if (a.combo === 'float') ty += 0.015 * Math.sin(localSec * Math.PI * 1.4);
        else if (a.combo === 'shake') tx += 0.008 * Math.sin(localSec * 42);
      }

      if (clip.transitionIn && clip.transitionIn.type !== 'none') {
        const d = Math.max(0.05, rtToSeconds(clip.transitionIn.duration));
        if (localSec < d) opacity *= localSec / d;
      }
      if (clip.transitionOut && clip.transitionOut.type !== 'none') {
        const d = Math.max(0.05, rtToSeconds(clip.transitionOut.duration));
        if (durSec - localSec < d) opacity *= Math.max(0, (durSec - localSec) / d);
      }

      if (clip.kind === 'text' && clip.text) {
        const box = drawTextClip(ctx, clip, localSec, durSec, previewW, previewH, tx, ty, scaleX, scaleY, rot, opacity);
        if (clip.id === selectedClipId) selectedBox = { ...box, rot };
        continue;
      }

      const sourceEl = clip.assetId
        ? clip.kind === 'image'
          ? imgCacheRef.current.get(clip.assetId)
          : videoCacheRef.current.get(clip.assetId)
        : undefined;
      if (!sourceEl) continue;
      if (sourceEl instanceof HTMLVideoElement && sourceEl.readyState < 2) continue;
      if (sourceEl instanceof HTMLImageElement && !sourceEl.complete) continue;

      const natW = sourceEl instanceof HTMLVideoElement ? sourceEl.videoWidth : sourceEl.naturalWidth;
      const natH = sourceEl instanceof HTMLVideoElement ? sourceEl.videoHeight : sourceEl.naturalHeight;
      if (!natW || !natH) continue;

      const fit = Math.min(previewW / natW, previewH / natH);
      const dw = natW * fit;
      const dh = natH * fit;
      const cx = previewW / 2 + tx * previewW;
      const cy = previewH / 2 + ty * previewH;

      const sctx = scratch.getContext('2d')!;
      sctx.clearRect(0, 0, previewW, previewH);
      sctx.save();
      const b = 1 + clip.color.brightness;
      const ct = 1 + clip.color.contrast;
      const sat = Math.max(0, 1 + clip.color.saturation);
      const blurPx = clip.color.blur * 14;
      sctx.filter = `brightness(${b}) contrast(${ct}) saturate(${sat})${blurPx > 0.1 ? ` blur(${blurPx.toFixed(1)}px)` : ''}`;
      sctx.translate(cx, cy);
      sctx.rotate((rot * Math.PI) / 180);
      sctx.scale((clip.transform.mirrorX ? -1 : 1) * scaleX, (clip.transform.mirrorY ? -1 : 1) * scaleY);
      const cr = clip.transform.cornerRadius ?? 0;
      const radii = clip.transform.cornerRadii;
      const maxR = Math.min(dw, dh) * 0.5;
      if (radii && radii.some((v) => v > 0.005)) {
        sctx.beginPath();
        sctx.roundRect(-dw / 2, -dh / 2, dw, dh, radii.map((v) => v * maxR));
        sctx.clip();
      } else if (cr > 0.005) {
        sctx.beginPath();
        sctx.roundRect(-dw / 2, -dh / 2, dw, dh, maxR * cr);
        sctx.clip();
      }
      sctx.drawImage(sourceEl, -dw / 2, -dh / 2, dw, dh);
      sctx.restore();

      if (clip.chromaKey.enabled) {
        applyChromaKey(sctx, previewW, previewH, clip.chromaKey.color, clip.chromaKey.similarity, clip.chromaKey.smoothness);
      }

      applyPixelColorPass(sctx, previewW, previewH, clip.color, clip.color.lutPath ? (lutCacheRef.current.get(clip.color.lutPath) ?? null) : null);

      const activeMasks = getClipMasks(clip);
      for (const maskItem of activeMasks) {
        const mctx = maskCanvas.getContext('2d')!;
        mctx.clearRect(0, 0, previewW, previewH);
        mctx.save();
        mctx.filter = maskItem.feather > 0 ? `blur(${(maskItem.feather * 40).toFixed(1)}px)` : 'none';
        mctx.fillStyle = '#fff';
        if (maskItem.shape === 'text' && maskItem.text) {
          mctx.font = `900 ${Math.round(previewH * 0.25 * maskItem.height)}px "Microsoft YaHei", sans-serif`;
          mctx.textAlign = 'center';
          mctx.textBaseline = 'middle';
          mctx.fillText(maskItem.text, maskItem.x * previewW, maskItem.y * previewH);
        } else {
          drawMaskPath(mctx, maskItem, previewW, previewH);
          mctx.fill();
        }
        mctx.restore();
        sctx.save();
        sctx.globalCompositeOperation = maskItem.invert ? 'destination-out' : 'destination-in';
        sctx.drawImage(maskCanvas, 0, 0);
        sctx.restore();
      }

      const blendOn = clip.transform.blendEnabled !== false;
      const effAlpha = blendOn ? Math.max(0, Math.min(1, opacity)) : 1;
      if (blendOn && clip.transform.blendMode === 'linear-burn') {
        compositeLinearBurn(ctx, scratch, previewW, previewH, effAlpha);
      } else {
        ctx.save();
        ctx.globalAlpha = effAlpha;
        ctx.globalCompositeOperation = blendOn ? (BLEND_MAP[clip.transform.blendMode] ?? 'source-over') : 'source-over';
        ctx.drawImage(scratch, 0, 0);
        ctx.restore();
      }

      if (clip.color.vignette > 0) {
        const grd = ctx.createRadialGradient(
          previewW / 2, previewH / 2, previewW * 0.25,
          previewW / 2, previewH / 2, previewW * 0.72,
        );
        grd.addColorStop(0, 'rgba(0,0,0,0)');
        grd.addColorStop(1, `rgba(0,0,0,${Math.min(0.9, clip.color.vignette).toFixed(2)})`);
        ctx.fillStyle = grd;
        ctx.fillRect(0, 0, previewW, previewH);
      }

      if (clip.color.fade && clip.color.fade > 0) {
        ctx.save();
        ctx.globalAlpha = Math.min(0.45, clip.color.fade * 0.35);
        ctx.fillStyle = '#9ca3af';
        ctx.fillRect(0, 0, previewW, previewH);
        ctx.restore();
      }
      if (clip.id === selectedClipId) {
        selectedBox = { cx, cy, w: dw * Math.abs(scaleX), h: dh * Math.abs(scaleY), rot, mask: activeMasks[0] };
      }
    }

    // Center snap guides during canvas drag
    if (snapGuide.x || snapGuide.y) {
      ctx.save();
      ctx.strokeStyle = 'rgba(0, 210, 211, 0.85)';
      ctx.lineWidth = 1.5;
      if (snapGuide.x) { ctx.beginPath(); ctx.moveTo(previewW / 2, 0); ctx.lineTo(previewW / 2, previewH); ctx.stroke(); }
      if (snapGuide.y) { ctx.beginPath(); ctx.moveTo(0, previewH / 2); ctx.lineTo(previewW, previewH / 2); ctx.stroke(); }
      ctx.restore();
    }

    // Place rotation knob below bounding box, flipping cleanly inside bottom edge when clip fills frame (100% scale)
    const rotY = selectedBox
      ? (selectedBox.h / 2 + 28 > previewH / 2 - 4 && selectedBox.h > 80 ? selectedBox.h / 2 - 22 : selectedBox.h / 2 + 22)
      : 0;
    selectedBoxRef.current = selectedBox && selectedClipId ? { clipId: selectedClipId, ...selectedBox, rotY } : null;

    // Jianying-style selection box + corner scale handles + bottom rotation dial
    if (selectedBox && !playing) {
      ctx.save();
      ctx.translate(selectedBox.cx, selectedBox.cy);
      ctx.rotate((selectedBox.rot * Math.PI) / 180);
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(-selectedBox.w / 2, -selectedBox.h / 2, selectedBox.w, selectedBox.h);
      const pts = [
        [-selectedBox.w / 2, -selectedBox.h / 2],
        [selectedBox.w / 2, -selectedBox.h / 2],
        [-selectedBox.w / 2, selectedBox.h / 2],
        [selectedBox.w / 2, selectedBox.h / 2],
      ];
      ctx.fillStyle = '#fff';
      for (const [px, py] of pts) {
        ctx.beginPath();
        ctx.arc(px!, py!, 5, 0, Math.PI * 2);
        ctx.fill();
      }
      // Rotation stem + circular knob (kept inside canvas bounds at 100% scale)
      const isInside = rotY < selectedBox.h / 2;
      ctx.beginPath();
      ctx.moveTo(0, selectedBox.h / 2);
      ctx.lineTo(0, isInside ? rotY + 8 : rotY - 8);
      ctx.stroke();
      ctx.fillStyle = '#1f1f1f';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, rotY, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, rotY, 3.6, -Math.PI * 0.7, Math.PI * 0.9);
      ctx.stroke();
      ctx.restore();

      if (selectedBox.mask && selectedBox.mask.shape !== 'none' && selectedBox.mask.shape !== 'text') {
        ctx.save();
        ctx.strokeStyle = '#00d2d3';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        drawMaskPath(ctx, selectedBox.mask, previewW, previewH);
        ctx.stroke();
        ctx.restore();
      }
    }

    if (showSafeZone) {
      ctx.save();
      ctx.strokeStyle = 'rgba(0, 210, 211, 0.35)';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1;
      ctx.strokeRect(previewW * 0.05, previewH * 0.05, previewW * 0.9, previewH * 0.9);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.3)';
      ctx.strokeRect(previewW * 0.1, previewH * 0.1, previewW * 0.8, previewH * 0.8);
      ctx.restore();
    }
  }, [project, playhead, playing, showSafeZone, mediaTick, selectedClipId, liveClipOverride, snapGuide]);

  const hitTestHandle = (canvas: HTMLCanvasElement, clientX: number, clientY: number): 'move' | 'scale' | 'rotate' => {
    const box = selectedBoxRef.current;
    if (!box || playing) return 'move';
    const rect = canvas.getBoundingClientRect();
    const sx = canvas.width / rect.width;
    const sy = canvas.height / rect.height;
    const mx = (clientX - rect.left) * sx;
    const my = (clientY - rect.top) * sy;
    const dx = mx - box.cx;
    const dy = my - box.cy;
    const rad = (-box.rot * Math.PI) / 180;
    const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
    const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
    if (Math.hypot(lx, ly - box.rotY) <= 16) return 'rotate';
    const corners: Array<[number, number]> = [
      [-box.w / 2, -box.h / 2],
      [box.w / 2, -box.h / 2],
      [-box.w / 2, box.h / 2],
      [box.w / 2, box.h / 2],
    ];
    for (const [cx, cy] of corners) {
      if (Math.hypot(lx - cx, ly - cy) <= 14) return 'scale';
    }
    return 'move';
  };

  const handleMouseMoveHover = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (dragRef.current) return;
    if (!selectedClipId) { setCursorStyle('default'); return; }
    const hit = hitTestHandle(e.currentTarget, e.clientX, e.clientY);
    setCursorStyle(hit === 'rotate' ? 'grab' : hit === 'scale' ? 'nwse-resize' : 'move');
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const target = project.clips.find((c) => c.id === selectedClipId)
      ?? project.clips
        .filter((c) => c.kind !== 'audio' && c.kind !== 'effect' && playhead >= rtToSeconds(c.start) && playhead < rtToSeconds(clipEnd(c)))
        .sort((a, b) => (project.tracks.find((t) => t.id === b.trackId)?.order ?? 0) - (project.tracks.find((t) => t.id === a.trackId)?.order ?? 0))[0];
    if (!target || target.kind === 'audio' || target.kind === 'effect') return;
    if (target.id !== selectedClipId) onSelectClip(target.id);

    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const mode = target.id === selectedClipId ? hitTestHandle(canvas, e.clientX, e.clientY) : 'move';
    const box = selectedBoxRef.current;
    const cxCanvas = box && box.clipId === target.id ? box.cx : canvas.width / 2 + target.transform.x * canvas.width;
    const cyCanvas = box && box.clipId === target.id ? box.cy : canvas.height / 2 + target.transform.y * canvas.height;
    const mx0 = ((e.clientX - rect.left) * canvas.width) / rect.width;
    const my0 = ((e.clientY - rect.top) * canvas.height) / rect.height;

    dragRef.current = {
      mode,
      clip: target,
      startX: e.clientX,
      startY: e.clientY,
      origX: target.transform.x,
      origY: target.transform.y,
      origScaleX: target.transform.scaleX,
      origScaleY: target.transform.scaleY,
      origRot: target.transform.rotation,
      startDist: Math.max(12, Math.hypot(mx0 - cxCanvas, my0 - cyCanvas)),
      cxCanvas,
      cyCanvas,
      patch: {},
    };

    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.mode === 'scale') {
        const mx = ((ev.clientX - rect.left) * canvas.width) / rect.width;
        const my = ((ev.clientY - rect.top) * canvas.height) / rect.height;
        const ratio = Math.hypot(mx - d.cxCanvas, my - d.cyCanvas) / d.startDist;
        const sx = Number(Math.max(0.1, Math.min(4, d.origScaleX * ratio)).toFixed(3));
        const sy = Number(Math.max(0.1, Math.min(4, d.origScaleY * ratio)).toFixed(3));
        d.patch = { scaleX: sx, scaleY: sy };
        onLiveChange({ ...d.clip, transform: { ...d.clip.transform, scaleX: sx, scaleY: sy } });
      } else if (d.mode === 'rotate') {
        const mx = ((ev.clientX - rect.left) * canvas.width) / rect.width;
        const my = ((ev.clientY - rect.top) * canvas.height) / rect.height;
        // Rotation knob sits at +90deg (bottom center), so subtract 90deg to get clip angle
        let deg = (Math.atan2(my - d.cyCanvas, mx - d.cxCanvas) * 180) / Math.PI - 90;
        while (deg > 180) deg -= 360;
        while (deg < -180) deg += 360;
        if (Math.abs(deg) < 2) deg = 0;
        const rot = Number(deg.toFixed(1));
        d.patch = { rotation: rot };
        onLiveChange({ ...d.clip, transform: { ...d.clip.transform, rotation: rot } });
      } else {
        let nx = d.origX + (ev.clientX - d.startX) / rect.width;
        let ny = d.origY + (ev.clientY - d.startY) / rect.height;
        const sx = Math.abs(nx) < 0.02;
        const sy = Math.abs(ny) < 0.02;
        if (sx) nx = 0;
        if (sy) ny = 0;
        const cx = Number(nx.toFixed(3));
        const cy = Number(ny.toFixed(3));
        d.patch = { x: cx, y: cy };
        setSnapGuide({ x: sx, y: sy });
        onLiveChange({ ...d.clip, transform: { ...d.clip.transform, x: cx, y: cy } });
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      const d = dragRef.current;
      dragRef.current = null;
      setSnapGuide({ x: false, y: false });
      onLiveChange(null);
      if (d && Object.keys(d.patch).length > 0) {
        onCommitTransform(d.clip.id, d.patch);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <canvas
      ref={canvasRef}
      className="preview-canvas"
      style={{ cursor: cursorStyle }}
      title="拖动主体移动（居中吸附），拖四角缩放，拖底部圆钮旋转"
      onMouseMove={handleMouseMoveHover}
      onMouseDown={handleMouseDown}
    />
  );
}

function drawTextClip(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  localSec: number,
  durSec: number,
  w: number,
  h: number,
  tx: number,
  ty: number,
  scaleX: number,
  scaleY: number,
  rot: number,
  opacity: number,
): { cx: number; cy: number; w: number; h: number } {
  const st = clip.text!;
  let text = st.content;
  let animScale = 1;
  let animY = 0;
  let alpha = opacity;

  if (st.animIn === 'fade' && localSec < 0.35) alpha *= localSec / 0.35;
  if (st.animIn === 'pop' && localSec < 0.25) animScale = 0.65 + 0.35 * (localSec / 0.25);
  if (st.animIn === 'slide-up' && localSec < 0.3) animY = (1 - localSec / 0.3) * 28;
  if (st.animIn === 'typewriter') {
    const frac = Math.min(1, localSec / Math.max(0.2, durSec * 0.6));
    text = text.slice(0, Math.max(1, Math.ceil(text.length * frac)));
  }
  if (st.animOut === 'fade' && durSec - localSec < 0.3) alpha *= Math.max(0, (durSec - localSec) / 0.3);

  const fontSize = Math.max(10, (st.fontSize * h) / 1080);
  const cx = w / 2 + tx * w;
  const cy = h / 2 + ty * h + animY;
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.translate(cx, cy);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.scale(scaleX * animScale, scaleY * animScale);
  ctx.font = `${st.bold ? 700 : 400} ${fontSize}px ${st.fontFamily}`;
  ctx.textAlign = st.align;
  ctx.textBaseline = 'middle';

  const lines = text.split('\n');
  const lineH = fontSize * 1.28;
  const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width), 0);
  const totalH = lines.length * lineH;

  if (st.bgColor) {
    const pad = (st.bgPadding * h) / 1080;
    const bx = st.align === 'center' ? -maxW / 2 - pad : st.align === 'left' ? -pad : -maxW - pad;
    ctx.fillStyle = st.bgColor;
    ctx.beginPath();
    ctx.roundRect(bx, -totalH / 2 - pad * 0.5, maxW + pad * 2, totalH + pad, 8);
    ctx.fill();
  }

  lines.forEach((line, idx) => {
    const y = (idx - (lines.length - 1) / 2) * lineH;
    ctx.shadowColor = st.shadowColor || 'transparent';
    ctx.shadowBlur = (st.shadowBlur * h) / 1080;
    if (st.strokeWidth > 0) {
      ctx.lineWidth = (st.strokeWidth * 2 * h) / 1080;
      ctx.strokeStyle = st.strokeColor;
      ctx.lineJoin = 'round';
      ctx.strokeText(line, 0, y);
    }
    ctx.fillStyle = st.color;
    ctx.fillText(line, 0, y);
  });
  ctx.restore();
  return { cx, cy, w: (maxW + 20) * Math.abs(scaleX), h: (totalH + 12) * Math.abs(scaleY) };
}
