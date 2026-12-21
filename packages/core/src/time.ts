/**
 * Exact rational time base (inspired by OpenTimelineIO RationalTime).
 * Internally uses integer ticks per second (default 90000: divides cleanly
 * by 24, 25, 30, 50, 60, 29.97/30000/1001 ≈ 3003, 23.976, 48000Hz audio).
 */
export interface RationalTime {
  value: number; // integer ticks
  rate: number;  // positive integer ticks per second
}

export const DEFAULT_TIMEBASE = 90000;

export function rt(value: number, rate: number = DEFAULT_TIMEBASE): RationalTime {
  if (!Number.isFinite(value) || !Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Invalid RationalTime: value=${value}, rate=${rate}`);
  }
  return { value: Math.round(value), rate: Math.round(rate) };
}

export function rtFromSeconds(seconds: number, rate: number = DEFAULT_TIMEBASE): RationalTime {
  if (!Number.isFinite(seconds)) {
    throw new Error(`Invalid seconds value: ${seconds}`);
  }
  return { value: Math.round(seconds * rate), rate };
}

export function rtFromFrames(frames: number, fps: number, rate: number = DEFAULT_TIMEBASE): RationalTime {
  if (!Number.isFinite(frames) || !Number.isFinite(fps) || fps <= 0) {
    throw new Error(`Invalid frame conversion: frames=${frames}, fps=${fps}`);
  }
  return { value: Math.round((frames / fps) * rate), rate };
}

export function rtToSeconds(t: RationalTime): number {
  return t.value / t.rate;
}

export function rtToFrames(t: RationalTime, fps: number): number {
  return Math.round((t.value / t.rate) * fps);
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const tmp = x % y;
    x = y;
    y = tmp;
  }
  return x || 1;
}

export function rtRescale(t: RationalTime, targetRate: number): RationalTime {
  if (t.rate === targetRate) return { value: t.value, rate: t.rate };
  const g = gcd(t.rate, targetRate);
  const num = targetRate / g;
  const den = t.rate / g;
  return { value: Math.round((t.value * num) / den), rate: targetRate };
}

export function rtAdd(a: RationalTime, b: RationalTime): RationalTime {
  const rate = a.rate >= b.rate ? a.rate : b.rate;
  const aa = rtRescale(a, rate);
  const bb = rtRescale(b, rate);
  return { value: aa.value + bb.value, rate };
}

export function rtSub(a: RationalTime, b: RationalTime): RationalTime {
  const rate = a.rate >= b.rate ? a.rate : b.rate;
  const aa = rtRescale(a, rate);
  const bb = rtRescale(b, rate);
  return { value: aa.value - bb.value, rate };
}

export function rtCmp(a: RationalTime, b: RationalTime): number {
  const lhs = BigInt(a.value) * BigInt(b.rate);
  const rhs = BigInt(b.value) * BigInt(a.rate);
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export function rtMax(a: RationalTime, b: RationalTime): RationalTime {
  return rtCmp(a, b) >= 0 ? a : b;
}

export function rtMin(a: RationalTime, b: RationalTime): RationalTime {
  return rtCmp(a, b) <= 0 ? a : b;
}

export function rtClampZero(t: RationalTime): RationalTime {
  return t.value < 0 ? { value: 0, rate: t.rate } : t;
}

export function rtFormatTimecode(t: RationalTime, fps: number = 30): string {
  const totalSec = Math.max(0, rtToSeconds(t));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = Math.floor(totalSec % 60);
  const frames = Math.floor((totalSec - Math.floor(totalSec)) * fps + 1e-6);
  const p = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${p(hours)}:${p(mins)}:${p(secs)}:${p(frames)}` : `${p(mins)}:${p(secs)}:${p(frames)}`;
}

export function rtFormatSrt(t: RationalTime): string {
  const totalMs = Math.max(0, Math.round(rtToSeconds(t) * 1000));
  const hours = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function parseTimeInput(
  input: RationalTime | number | string,
  rate: number = DEFAULT_TIMEBASE,
  fps: number = 30,
): RationalTime {
  if (typeof input === 'object' && input !== null && 'value' in input && 'rate' in input) {
    return rtRescale(rt(input.value, input.rate), rate);
  }
  if (typeof input === 'number') {
    return rtFromSeconds(input, rate);
  }
  const s = input.trim();
  if (/^\d+(?:\.\d+)?s?$/i.test(s)) {
    return rtFromSeconds(parseFloat(s.replace(/s$/i, '')), rate);
  }
  if (/^\d+f$/i.test(s)) {
    return rtFromFrames(parseInt(s, 10), fps, rate);
  }
  const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[:.](\d{1,3}))?$/);
  if (m) {
    const h = m[1] ? parseInt(m[1], 10) : 0;
    const min = parseInt(m[2] ?? '0', 10);
    const sec = parseInt(m[3] ?? '0', 10);
    const frac = m[4] ?? '';
    let extraSec = 0;
    if (frac) {
      extraSec = s.includes('.') ? parseFloat(`0.${frac}`) : parseInt(frac, 10) / fps;
    }
    return rtFromSeconds(h * 3600 + min * 60 + sec + extraSec, rate);
  }
  throw new Error(`Unrecognized time format: "${input}". Use seconds (e.g. 12.5), frames ("45f"), HH:MM:SS:FF, or RationalTime.`);
}
