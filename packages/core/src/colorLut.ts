import type { ColorAdjust, HslColorKey } from './schema.js';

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
