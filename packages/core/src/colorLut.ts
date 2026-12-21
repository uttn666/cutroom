import type { ColorAdjust, CurvePoint, HslColorKey } from './schema.js';

export const HSL_BANDS: Array<{ key: HslColorKey; deg: number }> = [
  { key: 'red', deg: 0 },
  { key: 'orange', deg: 30 },
  { key: 'yellow', deg: 60 },
  { key: 'green', deg: 120 },
  { key: 'cyan', deg: 180 },
  { key: 'blue', deg: 240 },
  { key: 'purple', deg: 275 },
  { key: 'magenta', deg: 320 },
];

export interface CubeLut {
  title?: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  /** Flattened RGB triplets ordered with R fastest, then G, then B (Adobe .cube spec). */
  data: Float32Array;
}

export function hasHslAdjust(hsl?: ColorAdjust['hsl']): boolean {
  if (!hsl) return false;
  return HSL_BANDS.some(({ key }) => {
    const a = hsl[key];
    return Boolean(a && (Math.abs(a.h) > 0.005 || Math.abs(a.s) > 0.005 || Math.abs(a.l) > 0.005));
  });
}

/** Smooth 8-band selective HSL transform (matches PreviewCanvas and Kdenlive/Resolve math). */
export function applyHslToRgb(
  rIn: number,
  gIn: number,
  bIn: number,
  hsl: NonNullable<ColorAdjust['hsl']>,
): [number, number, number] {
  const rn = Math.max(0, Math.min(1, rIn));
  const gn = Math.max(0, Math.min(1, gIn));
  const bn = Math.max(0, Math.min(1, bIn));
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  if (delta <= 0.0005) return [rn, gn, bn];

  let hue = 0;
  if (max === rn) hue = 60 * (((gn - bn) / delta) % 6);
  else if (max === gn) hue = 60 * ((bn - rn) / delta + 2);
  else hue = 60 * ((rn - gn) / delta + 4);
  if (hue < 0) hue += 360;

  let l = (max + min) / 2;
  let s = delta / (1 - Math.abs(2 * l - 1));
  let dh = 0;
  let ds = 0;
  let dl = 0;
  for (const band of HSL_BANDS) {
    const adj = hsl[band.key];
    if (!adj || (Math.abs(adj.h) <= 0.005 && Math.abs(adj.s) <= 0.005 && Math.abs(adj.l) <= 0.005)) continue;
    let diff = Math.abs(hue - band.deg);
    if (diff > 180) diff = 360 - diff;
    if (diff < 38) {
      const wt = (1 - diff / 38) * Math.min(1, s * 2.5);
      dh += adj.h * 45 * wt;
      ds += adj.s * wt;
      dl += adj.l * 0.35 * wt;
    }
  }
  if (!dh && !ds && !dl) return [rn, gn, bn];

  hue = (hue + dh + 360) % 360;
  s = Math.max(0, Math.min(1, s * (1 + ds)));
  l = Math.max(0, Math.min(1, l + dl));
  const ch = (1 - Math.abs(2 * l - 1)) * s;
  const x = ch * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - ch / 2;
  const [rr, gg, bb] =
    hue < 60 ? [ch, x, 0]
    : hue < 120 ? [x, ch, 0]
    : hue < 180 ? [0, ch, x]
    : hue < 240 ? [0, x, ch]
    : hue < 300 ? [x, 0, ch]
    : [ch, 0, x];
  return [
    Math.max(0, Math.min(1, rr + m)),
    Math.max(0, Math.min(1, gg + m)),
    Math.max(0, Math.min(1, bb + m)),
  ];
}

/** Bake 8-band HSL adjustments into an Adobe .cube 3D LUT string for FFmpeg `lut3d`. */
export function generateHslCubeLutContent(hsl: NonNullable<ColorAdjust['hsl']>, size: number = 33): string {
  const n = Math.max(8, Math.min(65, Math.round(size)));
  const lines: string[] = [
    'TITLE "Cutroom HSL 8-Band"',
    `LUT_3D_SIZE ${n}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  const inv = 1 / (n - 1);
  for (let b = 0; b < n; b++) {
    const bf = b * inv;
    for (let g = 0; g < n; g++) {
      const gf = g * inv;
      for (let r = 0; r < n; r++) {
        const [ro, go, bo] = applyHslToRgb(r * inv, gf, bf, hsl);
        lines.push(`${ro.toFixed(5)} ${go.toFixed(5)} ${bo.toFixed(5)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

export interface ColorCurveLuts {
  l: Uint8Array | null;
  r: Uint8Array | null;
  g: Uint8Array | null;
  b: Uint8Array | null;
}

export interface PreparedColorGrade {
  active: boolean;
  bright: number;
  contrastMul: number;
  satMul: number;
  levelShift: number;
  temp: number;
  tint: number;
  highlights: number;
  shadows: number;
  wi: number;
  ws: [number, number, number];
  wm: [number, number, number];
  wh: [number, number, number];
  wo: [number, number, number];
  vibrance: number;
  hslOn: boolean;
  hsl?: ColorAdjust['hsl'];
  curves: ColorCurveLuts;
  fadeLift: number;
}

export function buildCurveLut(pts?: CurvePoint[]): Uint8Array | null {
  if (!pts || pts.length < 2) return null;
  const sorted = [...pts].sort((a, b) => a[0] - b[0]);
  if (sorted.every(([x, y]) => Math.abs(x - y) < 0.004)) return null;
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

export function hasColorGrade(c: ColorAdjust): boolean {
  if (
    c.brightness || c.contrast || c.saturation || c.vibrance
    || c.temperature || c.tint || c.highlights || c.shadows
    || c.white || c.black || c.fade
  ) return true;
  if (c.curves && (c.curves.l || c.curves.r || c.curves.g || c.curves.b)) return true;
  if (c.wheels) {
    const w = c.wheels;
    if ([...w.shadows, ...w.midtones, ...w.highlights, ...w.offset].some((v) => Math.abs(v) > 0.002)) return true;
  }
  return hasHslAdjust(c.hsl);
}

export function prepareColorGrade(c: ColorAdjust): PreparedColorGrade {
  const curves: ColorCurveLuts = {
    l: buildCurveLut(c.curves?.l),
    r: buildCurveLut(c.curves?.r),
    g: buildCurveLut(c.curves?.g),
    b: buildCurveLut(c.curves?.b),
  };
  return {
    active: hasColorGrade(c),
    bright: c.brightness,
    contrastMul: 1 + c.contrast,
    satMul: Math.max(0, 1 + c.saturation),
    levelShift: ((c.white ?? 0) + (c.black ?? 0)) * (22 / 255),
    temp: c.temperature * (30 / 255),
    tint: c.tint * (25 / 255),
    highlights: c.highlights * (45 / 255),
    shadows: c.shadows * (45 / 255),
    wi: c.wheels?.intensity ?? 1,
    ws: c.wheels?.shadows ?? [0, 0, 0],
    wm: c.wheels?.midtones ?? [0, 0, 0],
    wh: c.wheels?.highlights ?? [0, 0, 0],
    wo: c.wheels?.offset ?? [0, 0, 0],
    vibrance: c.vibrance ?? 0,
    hslOn: hasHslAdjust(c.hsl),
    hsl: c.hsl,
    curves,
    fadeLift: c.fade && c.fade > 0 ? Math.min(0.24, c.fade * 0.22) : 0,
  };
}

/** Unified RGB [0..1] color grading kernel shared by Canvas preview and FFmpeg 3D LUT export. */
export function applyColorGradeToRgb(
  rIn: number,
  gIn: number,
  bIn: number,
  p: PreparedColorGrade,
): [number, number, number] {
  let r = rIn;
  let g = gIn;
  let b = bIn;

  // 1. Brightness & Contrast (centered at 0.5)
  if (p.bright || p.contrastMul !== 1) {
    r = (r + p.bright - 0.5) * p.contrastMul + 0.5;
    g = (g + p.bright - 0.5) * p.contrastMul + 0.5;
    b = (b + p.bright - 0.5) * p.contrastMul + 0.5;
  }

  // 2. White/black, temp/tint, highlights/shadows, and 4-way wheels
  const lum = 0.2126 * Math.max(0, Math.min(1, r)) + 0.7152 * Math.max(0, Math.min(1, g)) + 0.0722 * Math.max(0, Math.min(1, b));
  const wS = (1 - lum) * (1 - lum);
  const wM = 4 * lum * (1 - lum);
  const wH = lum * lum;
  const hsShift = p.shadows * wS + p.highlights * wH;
  r += p.levelShift + p.temp + hsShift + (p.ws[0] * wS + p.wm[0] * wM + p.wh[0] * wH + p.wo[0] * 0.5) * p.wi;
  g += p.levelShift + p.tint + hsShift + (p.ws[1] * wS + p.wm[1] * wM + p.wh[1] * wH + p.wo[1] * 0.5) * p.wi;
  b += p.levelShift - p.temp + hsShift + (p.ws[2] * wS + p.wm[2] * wM + p.wh[2] * wH + p.wo[2] * 0.5) * p.wi;

  // 3. Saturation (Rec.709 luma mix)
  if (p.satMul !== 1) {
    const l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = l2 + (r - l2) * p.satMul;
    g = l2 + (g - l2) * p.satMul;
    b = l2 + (b - l2) * p.satMul;
  }

  // 4. Vibrance
  if (p.vibrance) {
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const sat = mx > 0 ? (mx - mn) / mx : 0;
    const amt = p.vibrance * (1 - sat);
    const avg = (r + g + b) / 3;
    r += (r - avg) * amt;
    g += (g - avg) * amt;
    b += (b - avg) * amt;
  }

  // 5. 8-band selective HSL
  if (p.hslOn && p.hsl) {
    [r, g, b] = applyHslToRgb(r, g, b, p.hsl);
  }

  // 6. RGB curves
  let ri = Math.max(0, Math.min(255, Math.round(r * 255)));
  let gi = Math.max(0, Math.min(255, Math.round(g * 255)));
  let bi = Math.max(0, Math.min(255, Math.round(b * 255)));
  if (p.curves.l) { ri = p.curves.l[ri]!; gi = p.curves.l[gi]!; bi = p.curves.l[bi]!; }
  if (p.curves.r) ri = p.curves.r[ri]!;
  if (p.curves.g) gi = p.curves.g[gi]!;
  if (p.curves.b) bi = p.curves.b[bi]!;

  r = ri / 255;
  g = gi / 255;
  b = bi / 255;

  // 7. Fade (lift black floor)
  if (p.fadeLift > 0) {
    const k = p.fadeLift;
    r = r * (1 - k) + k;
    g = g * (1 - k) + k;
    b = b * (1 - k) + k;
  }

  return [
    Math.max(0, Math.min(1, r)),
    Math.max(0, Math.min(1, g)),
    Math.max(0, Math.min(1, b)),
  ];
}

/** Bake the complete non-spatial ColorAdjust grade into one Adobe .cube 3D LUT for exact FFmpeg parity. */
export function generateColorCubeLutContent(c: ColorAdjust, size: number = 33): string {
  const prep = prepareColorGrade(c);
  const n = Math.max(8, Math.min(65, Math.round(size)));
  const lines: string[] = [
    'TITLE "Cutroom Unified Grade"',
    `LUT_3D_SIZE ${n}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  const inv = 1 / (n - 1);
  for (let b = 0; b < n; b++) {
    const bf = b * inv;
    for (let g = 0; g < n; g++) {
      const gf = g * inv;
      for (let r = 0; r < n; r++) {
        const [ro, go, bo] = applyColorGradeToRgb(r * inv, gf, bf, prep);
        lines.push(`${ro.toFixed(5)} ${go.toFixed(5)} ${bo.toFixed(5)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/** Parse a standard Adobe .cube 3D LUT text file into a fast trilinear lookup table. */
export function parseCubeLut(text: string): CubeLut | null {
  let title: string | undefined;
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const nums: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('TITLE')) {
      title = line.slice(5).trim().replace(/^["']|["']$/g, '');
      continue;
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1] ?? '0', 10);
      continue;
    }
    if (upper.startsWith('DOMAIN_MIN')) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) domainMin = [p[0]!, p[1]!, p[2]!];
      continue;
    }
    if (upper.startsWith('DOMAIN_MAX')) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) domainMax = [p[0]!, p[1]!, p[2]!];
      continue;
    }
    if (/^[A-Z_]+/.test(line)) continue; // skip LUT_1D_SIZE / LUT_3D_INPUT_RANGE etc.
    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        nums.push(r, g, b);
      }
    }
  }

  if (size < 2 || size > 128) return null;
  if (nums.length !== size * size * size * 3) return null;
  return { title, size, domainMin, domainMax, data: Float32Array.from(nums) };
}

/** Trilinearly sample a parsed 3D .cube LUT at normalized RGB [0..1]. */
export function sampleCubeLut(lut: CubeLut, rIn: number, gIn: number, bIn: number): [number, number, number] {
  const n = lut.size;
  const maxIdx = n - 1;
  const d = lut.data;
  const rx = Math.max(0, Math.min(1, (rIn - lut.domainMin[0]) / Math.max(1e-6, lut.domainMax[0] - lut.domainMin[0]))) * maxIdx;
  const gx = Math.max(0, Math.min(1, (gIn - lut.domainMin[1]) / Math.max(1e-6, lut.domainMax[1] - lut.domainMin[1]))) * maxIdx;
  const bx = Math.max(0, Math.min(1, (bIn - lut.domainMin[2]) / Math.max(1e-6, lut.domainMax[2] - lut.domainMin[2]))) * maxIdx;

  const r0 = Math.floor(rx); const r1 = Math.min(maxIdx, r0 + 1); const fr = rx - r0;
  const g0 = Math.floor(gx); const g1 = Math.min(maxIdx, g0 + 1); const fg = gx - g0;
  const b0 = Math.floor(bx); const b1 = Math.min(maxIdx, b0 + 1); const fb = bx - b0;

  const strideG = n * 3;
  const strideB = n * n * 3;
  const i000 = b0 * strideB + g0 * strideG + r0 * 3;
  const i100 = b0 * strideB + g0 * strideG + r1 * 3;
  const i010 = b0 * strideB + g1 * strideG + r0 * 3;
  const i110 = b0 * strideB + g1 * strideG + r1 * 3;
  const i001 = b1 * strideB + g0 * strideG + r0 * 3;
  const i101 = b1 * strideB + g0 * strideG + r1 * 3;
  const i011 = b1 * strideB + g1 * strideG + r0 * 3;
  const i111 = b1 * strideB + g1 * strideG + r1 * 3;

  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c00 = d[i000 + c]! * (1 - fr) + d[i100 + c]! * fr;
    const c10 = d[i010 + c]! * (1 - fr) + d[i110 + c]! * fr;
    const c01 = d[i001 + c]! * (1 - fr) + d[i101 + c]! * fr;
    const c11 = d[i011 + c]! * (1 - fr) + d[i111 + c]! * fr;
    const c0 = c00 * (1 - fg) + c10 * fg;
    const c1 = c01 * (1 - fg) + c11 * fg;
    out[c] = Math.max(0, Math.min(1, c0 * (1 - fb) + c1 * fb));
  }
  return out;
}
