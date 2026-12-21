import { type CutroomProject, clipEnd } from './schema.js';
import { type RationalTime, parseTimeInput, rtAdd, rtClampZero } from './time.js';

export type TimeAnchor =
  | RationalTime
  | number
  | string
  | { kind: 'after_clip'; clipId: string; offset?: number }
  | { kind: 'before_clip'; clipId: string; offset?: number }
  | { kind: 'end_of_track'; trackId: string; offset?: number }
  | { kind: 'at_marker'; labelOrId: string; offset?: number }
  | { kind: 'at_beat'; index: number; assetId?: string; offset?: number }
  | { kind: 'at_word'; word: string; assetId?: string; occurrence?: number; offset?: number };

export function resolveAnchor(project: CutroomProject, input: TimeAnchor): RationalTime {
  const rate = project.settings.timebase;
  const fps = project.settings.fps;
  if (typeof input === 'number' || typeof input === 'string' || ('value' in input && 'rate' in input)) {
    return rtClampZero(parseTimeInput(input, rate, fps));
  }
  const offset = parseTimeInput(input.offset ?? 0, rate, fps);
  switch (input.kind) {
    case 'after_clip': {
      const clip = project.clips.find((c) => c.id === input.clipId);
      if (!clip) throw new Error(`Anchor error: clip "${input.clipId}" not found.`);
      return rtClampZero(rtAdd(clipEnd(clip), offset));
    }
    case 'before_clip': {
      const clip = project.clips.find((c) => c.id === input.clipId);
      if (!clip) throw new Error(`Anchor error: clip "${input.clipId}" not found.`);
      return rtClampZero(rtAdd(clip.start, offset));
    }
    case 'end_of_track': {
      const trackClips = project.clips.filter((c) => c.trackId === input.trackId);
      let maxVal = 0;
      for (const c of trackClips) {
        const end = clipEnd(c);
        if (end.value > maxVal) maxVal = end.value;
      }
      return rtClampZero(rtAdd({ value: maxVal, rate }, offset));
    }
    case 'at_marker': {
      const m = project.markers.find((x) => x.id === input.labelOrId || x.label === input.labelOrId);
      if (!m) throw new Error(`Anchor error: marker "${input.labelOrId}" not found.`);
      return rtClampZero(rtAdd(m.time, offset));
    }
    case 'at_beat': {
      const assets = input.assetId
        ? project.assets.filter((a) => a.id === input.assetId)
        : project.assets;
      const beats = assets.flatMap((a) => a.beats).sort((a, b) => a.value - b.value);
      const beat = beats[input.index];
      if (!beat) throw new Error(`Anchor error: beat index ${input.index} out of range (found ${beats.length} beats). Run analyze_media first.`);
      return rtClampZero(rtAdd(beat, offset));
    }
    case 'at_word': {
      const needle = input.word.toLowerCase();
      const targetOcc = input.occurrence ?? 0;
      let seen = 0;
      const assets = input.assetId
        ? project.assets.filter((a) => a.id === input.assetId)
        : project.assets;
      for (const asset of assets) {
        for (const w of asset.transcript) {
          if (w.word.toLowerCase().includes(needle)) {
            if (seen === targetOcc) {
              const placed = project.clips.find((c) => c.assetId === asset.id);
              const base = placed
                ? rtAdd(placed.start, { value: Math.round((w.start.value - placed.sourceIn.value) / placed.speed), rate })
                : w.start;
              return rtClampZero(rtAdd(base, offset));
            }
            seen++;
          }
        }
      }
      throw new Error(`Anchor error: word "${input.word}" (occurrence ${targetOcc}) not found in transcripts.`);
    }
  }
}
