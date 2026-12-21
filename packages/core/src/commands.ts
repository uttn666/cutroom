import {
  type AudioConfig,
  type ChromaKey,
  type Clip,
  type ClipAnimation,
  type ClipTransition,
  type ColorAdjust,
  type CutroomProject,
  type EasingName,
  type Keyframe,
  type Marker,
  type MaskConfig,
  type MediaAsset,
  type Preset,
  type PresetKind,
  type TextStyle,
  type Track,
  type TrackKind,
  type Transform,
  clipEnd,
  defaultAnimation,
  defaultAudio,
  defaultChromaKey,
  defaultColor,
  defaultMask,
  defaultTextStyle,
  defaultTrackOrder,
  defaultTransform,
  isClipCompatibleWithTrack,
  makeId,
} from './schema.js';
import { type TimeAnchor, resolveAnchor } from './anchors.js';
import { parseTimeInput, rt, rtAdd, rtClampZero, rtFromSeconds, rtSub, rtToSeconds } from './time.js';
import { SUBTITLE_TRACK_RE, getSubtitleClips, importSrtToProject } from './srt.js';

export interface CommandError {
  code: string;
  message: string;
  targetIds?: string[];
  hint?: string;
  suggestedCommand?: string;
}

export interface CommandDescriptor {
  type: string;
  category: 'track' | 'clip' | 'transform' | 'mask' | 'chroma' | 'color' | 'audio' | 'text' | 'keyframe' | 'marker' | 'preset' | 'compound' | 'macro';
  summary: string;
  params: Record<string, string>;
  example: Record<string, unknown>;
}

export interface CommandResult {
  type: string;
  ok: boolean;
  message: string;
  createdIds?: string[];
  affectedIds?: string[];
  data?: Record<string, unknown>;
  error?: CommandError;
}

export interface CutroomCommand {
  type: string;
  [key: string]: unknown;
}

export class CommandFailure extends Error {
  constructor(public detail: CommandError) {
    super(detail.message);
  }
}

export const COMMAND_SCHEMAS: CommandDescriptor[] = [
  {
    type: 'add_track',
    category: 'track',
    summary: 'Add a video, audio, text, or effect track.',
    params: { kind: 'video|audio|text|effect', name: 'string', order: 'number?' },
    example: { type: 'add_track', kind: 'text', name: '花字 T2' },
  },
  {
    type: 'update_track',
    category: 'track',
    summary: 'Update track name, muted, solo, locked, hidden, or order.',
    params: { trackId: 'string', name: 'string?', muted: 'boolean?', solo: 'boolean?', locked: 'boolean?', hidden: 'boolean?', order: 'number?' },
    example: { type: 'update_track', trackId: 'trk_a2', muted: true },
  },
  {
    type: 'remove_track',
    category: 'track',
    summary: 'Remove a track and its clips.',
    params: { trackId: 'string' },
    example: { type: 'remove_track', trackId: 'trk_v2' },
  },
  {
    type: 'add_clip',
    category: 'clip',
    summary: 'Add a video/audio/image/text clip using absolute time or semantic anchor.',
    params: {
      trackId: 'string',
      assetId: 'string? (omit for text clip)',
      name: 'string?',
      kind: 'video|audio|image|text?',
      start: 'TimeAnchor (e.g. 0, "12.5s", "45f", {kind:"after_clip",clipId:"..."}, {kind:"end_of_track",trackId:"..."}, {kind:"at_beat",index:4}, {kind:"at_word",word:"觉醒"})',
      duration: 'number|string? (defaults to asset duration or 3s)',
      sourceIn: 'number|string? (default 0)',
      speed: 'number? (default 1)',
      text: 'Partial<TextStyle>|string?',
      voiceRole: 'dialogue|bgm|sfx|other?',
      tags: 'string[]?',
    },
    example: { type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: { kind: 'end_of_track', trackId: 'trk_t1' }, duration: 3, text: '高能预警！' },
  },
  {
    type: 'split_clip',
    category: 'clip',
    summary: 'Split a clip into two at a timeline timestamp or anchor.',
    params: { clipId: 'string', at: 'TimeAnchor' },
    example: { type: 'split_clip', clipId: 'clip_abc', at: '5.5s' },
  },
  {
    type: 'move_clip',
    category: 'clip',
    summary: 'Move a clip to a new start time/anchor and optionally another track.',
    params: { clipId: 'string', start: 'TimeAnchor', trackId: 'string?' },
    example: { type: 'move_clip', clipId: 'clip_abc', start: { kind: 'at_marker', labelOrId: '高潮' } },
  },
  {
    type: 'trim_clip',
    category: 'clip',
    summary: 'Trim clip start/duration/sourceIn (optionally ripple-shift following clips on the same track).',
    params: { clipId: 'string', start: 'TimeAnchor?', duration: 'number|string?', sourceIn: 'number|string?', ripple: 'boolean?' },
    example: { type: 'trim_clip', clipId: 'clip_abc', duration: 4.5, ripple: true },
  },
  {
    type: 'delete_clip',
    category: 'clip',
    summary: 'Delete a clip; set ripple=true to close the gap on its track.',
    params: { clipId: 'string', ripple: 'boolean?' },
    example: { type: 'delete_clip', clipId: 'clip_abc', ripple: true },
  },
  {
    type: 'duplicate_clip',
    category: 'clip',
    summary: 'Duplicate a clip right after itself or at a specified anchor.',
    params: { clipId: 'string', start: 'TimeAnchor?' },
    example: { type: 'duplicate_clip', clipId: 'clip_abc' },
  },
  {
    type: 'freeze_frame',
    category: 'clip',
    summary: 'Insert a freeze-frame clip from the source moment at `at` for `duration` seconds.',
    params: { clipId: 'string', at: 'TimeAnchor', duration: 'number|string? (default 3)' },
    example: { type: 'freeze_frame', clipId: 'clip_abc', at: '3.0s', duration: 2 },
  },
  {
    type: 'set_speed',
    category: 'clip',
    summary: 'Change clip playback speed (0.1..100), reverse flag, and pitch preservation.',
    params: { clipId: 'string', speed: 'number?', reverse: 'boolean?', preservePitch: 'boolean?', keepTimelineDuration: 'boolean?' },
    example: { type: 'set_speed', clipId: 'clip_abc', speed: 1.5, preservePitch: true },
  },
  {
    type: 'set_transform',
    category: 'transform',
    summary: 'Update clip position, scale, rotation, opacity, mirror, or blend mode.',
    params: { clipId: 'string', transform: 'Partial<Transform>' },
    example: { type: 'set_transform', clipId: 'clip_abc', transform: { scaleX: 1.15, scaleY: 1.15, blendMode: 'screen' } },
  },
  {
    type: 'set_chroma_key',
    category: 'chroma',
    summary: 'Configure green/blue/custom color chroma key matting.',
    params: { clipId: 'string', chromaKey: 'Partial<ChromaKey>' },
    example: { type: 'set_chroma_key', clipId: 'clip_abc', chromaKey: { enabled: true, color: '#00ff00', similarity: 0.28, smoothness: 0.12 } },
  },
  {
    type: 'set_mask',
    category: 'mask',
    summary: 'Configure clip mask (linear/mirror/rect/circle/star/heart/bezier/text, feather, invert, roundness). width/height are normalized independently per axis (for a true circle on 16:9, set height = width * 16/9).',
    params: { clipId: 'string', mask: 'Partial<MaskConfig>' },
    example: { type: 'set_mask', clipId: 'clip_abc', mask: { enabled: true, shape: 'circle', x: 0.5, y: 0.5, width: 0.5, height: 0.5, feather: 0.08 } },
  },
  {
    type: 'set_color',
    category: 'color',
    summary: 'Update clip color grading parameters and optional .cube LUT path.',
    params: { clipId: 'string', color: 'Partial<ColorAdjust>' },
    example: { type: 'set_color', clipId: 'clip_abc', color: { contrast: 0.15, saturation: 0.2, vignette: 0.2 } },
  },
  {
    type: 'set_audio',
    category: 'audio',
    summary: 'Update clip audio volume, pan, mute, fades, voiceRole, denoiseStrength, targetLufs.',
    params: { clipId: 'string', audio: 'Partial<AudioConfig> & { fadeInSeconds?: number, fadeOutSeconds?: number }' },
    example: { type: 'set_audio', clipId: 'clip_abc', audio: { volume: 0.85, fadeInSeconds: 0.2, voiceRole: 'dialogue' } },
  },
  {
    type: 'set_text',
    category: 'text',
    summary: 'Update text clip content, font, colors, stroke, shadow, bg, align, and animation.',
    params: { clipId: 'string', text: 'Partial<TextStyle>', name: 'string?' },
    example: { type: 'set_text', clipId: 'clip_t1', text: { content: '这一幕封神了', color: '#FACC15', animIn: 'pop' } },
  },
  {
    type: 'set_transition',
    category: 'clip',
    summary: 'Set transitionIn and/or transitionOut on a clip.',
    params: { clipId: 'string', side: 'in|out', transitionType: 'none|crossfade|fade-black|fade-white|slide-left|wipe-left', duration: 'number|string?' },
    example: { type: 'set_transition', clipId: 'clip_abc', side: 'in', transitionType: 'crossfade', duration: 0.4 },
  },
  {
    type: 'set_keyframes',
    category: 'keyframe',
    summary: 'Replace or append keyframes for a numeric property (e.g. transform.scaleX, transform.x, transform.opacity, audio.volume).',
    params: { clipId: 'string', property: 'string', mode: 'replace|upsert?', keyframes: 'Array<{ time: number|string, value: number, easing?: EasingName, bezier?: [n,n,n,n] }>' },
    example: { type: 'set_keyframes', clipId: 'clip_abc', property: 'transform.scaleX', keyframes: [{ time: 0, value: 1, easing: 'ease-in-out' }, { time: 3, value: 1.1 }] },
  },
  {
    type: 'clear_keyframes',
    category: 'keyframe',
    summary: 'Remove keyframes for one property or all properties on a clip.',
    params: { clipId: 'string', property: 'string?' },
    example: { type: 'clear_keyframes', clipId: 'clip_abc', property: 'transform.scaleX' },
  },
  {
    type: 'add_marker',
    category: 'marker',
    summary: 'Add a timeline marker (chapter, beat, todo, review).',
    params: { time: 'TimeAnchor', label: 'string', note: 'string?', kind: 'chapter|beat|todo|review?', color: 'string?' },
    example: { type: 'add_marker', time: '12.0s', label: '补特写', note: '节奏太干，加定格缓推', kind: 'todo' },
  },
  {
    type: 'update_marker',
    category: 'marker',
    summary: 'Update marker label, note, time, or resolved status.',
    params: { markerId: 'string', label: 'string?', note: 'string?', resolved: 'boolean?', time: 'TimeAnchor?' },
    example: { type: 'update_marker', markerId: 'mkr_1', resolved: true },
  },
  {
    type: 'remove_marker',
    category: 'marker',
    summary: 'Delete a marker.',
    params: { markerId: 'string' },
    example: { type: 'remove_marker', markerId: 'mkr_1' },
  },
  {
    type: 'save_preset',
    category: 'preset',
    summary: 'Save a clip property set or compound clip as a reusable open-JSON preset ("我的预设").',
    params: { name: 'string', kind: 'text|color|effect|audio|compound', sourceClipId: 'string?', description: 'string?', tags: 'string[]?', payload: 'object?' },
    example: { type: 'save_preset', name: '我的主字幕', kind: 'text', sourceClipId: 'clip_t1' },
  },
  {
    type: 'apply_preset',
    category: 'preset',
    summary: 'Apply a saved preset by id or name to one or more clips (or instantiate a compound preset).',
    params: { presetIdOrName: 'string', clipIds: 'string[]?', start: 'TimeAnchor?' },
    example: { type: 'apply_preset', presetIdOrName: '杂谈主字幕', clipIds: ['clip_t1'] },
  },
  {
    type: 'delete_preset',
    category: 'preset',
    summary: 'Delete a preset by id or name.',
    params: { presetIdOrName: 'string' },
    example: { type: 'delete_preset', presetIdOrName: '我的旧预设' },
  },
  {
    type: 'create_compound_clip',
    category: 'compound',
    summary: 'Group selected clips into a reusable compound clip (nested timeline).',
    params: { clipIds: 'string[]', name: 'string?', targetTrackId: 'string?' },
    example: { type: 'create_compound_clip', clipIds: ['clip_1', 'clip_2'], name: '固定片头' },
  },
  {
    type: 'duck_bgm_under_voice',
    category: 'macro',
    summary: 'Automatically keyframe BGM clips lower wherever dialogue clips play, and restore during pauses.',
    params: { bgmVolume: 'number? (default 0.2)', normalVolume: 'number? (default 0.7)', attackSeconds: 'number? (default 0.2)', releaseSeconds: 'number? (default 0.35)' },
    example: { type: 'duck_bgm_under_voice', bgmVolume: 0.18, normalVolume: 0.65 },
  },
  {
    type: 'split_by_silence',
    category: 'macro',
    summary: 'Remove detected silence intervals from a clip and optionally ripple-close gaps (using asset.silences from analyze_media).',
    params: { clipId: 'string', minSilenceSeconds: 'number? (default 0.4)', padSeconds: 'number? (default 0.08)', ripple: 'boolean? (default true)' },
    example: { type: 'split_by_silence', clipId: 'clip_a1', minSilenceSeconds: 0.45, ripple: true },
  },
  {
    type: 'import_srt',
    category: 'macro',
    summary: 'Import SRT subtitle text onto a text track, optionally applying a text preset.',
    params: { srt: 'string', trackId: 'string? (default trk_t1)', presetIdOrName: 'string?' },
    example: { type: 'import_srt', srt: '1\n00:00:00,000 --> 00:00:02,000\n大家好\n', trackId: 'trk_t1' },
  },
  {
    type: 'apply_ken_burns_all',
    category: 'macro',
    summary: 'Apply subtle alternating zoom-in/zoom-out keyframes to all image/freeze-frame clips on a track.',
    params: { trackId: 'string? (default trk_v1)', zoomDelta: 'number? (default 0.08)' },
    example: { type: 'apply_ken_burns_all', trackId: 'trk_v1', zoomDelta: 0.08 },
  },
  {
    type: 'rename_project',
    category: 'clip',
    summary: 'Rename project or update resolution/fps/background/useProxy settings.',
    params: { name: 'string?', width: 'number?', height: 'number?', fps: 'number?', backgroundColor: 'string?', useProxy: 'boolean?' },
    example: { type: 'rename_project', name: '第 1 期动漫杂谈', fps: 30 },
  },
  {
    type: 'set_animation',
    category: 'transform',
    summary: 'Set clip in/out/combo motion animation (fade, pop, slide, zoom, pulse, float, shake).',
    params: { clipId: 'string', animation: 'Partial<ClipAnimation>' },
    example: { type: 'set_animation', clipId: 'clip_abc', animation: { in: 'zoom-in', inDuration: 0.45, combo: 'float' } },
  },
  {
    type: 'set_color_all',
    category: 'color',
    summary: 'Copy a clip color grading (or explicit ColorAdjust) to every video/image clip ("应用全部").',
    params: { sourceClipId: 'string?', color: 'Partial<ColorAdjust>?' },
    example: { type: 'set_color_all', sourceClipId: 'clip_abc' },
  },
  {
    type: 'set_stabilize',
    category: 'clip',
    summary: 'Toggle single-pass FFmpeg deshake stabilization on a video clip.',
    params: { clipId: 'string', enabled: 'boolean' },
    example: { type: 'set_stabilize', clipId: 'clip_abc', enabled: true },
  },
  {
    type: 'set_clip_flags',
    category: 'clip',
    summary: 'Enable/disable a clip (skips preview/export), assign/clear colorLabel, or set textRole (subtitle|title).',
    params: { clipId: 'string', disabled: 'boolean?', colorLabel: 'string|null?', textRole: 'subtitle|title|null?' },
    example: { type: 'set_clip_flags', clipId: 'clip_abc', disabled: true, colorLabel: '#ef4444', textRole: 'subtitle' },
  },
  {
    type: 'apply_subtitle_style_all',
    category: 'text',
    summary: 'Sync text style (excluding content) and optional Y/X/scale transform across all subtitle clips in 1 Undo node.',
    params: { sourceClipId: 'string?', text: 'Partial<TextStyle>?', x: 'number?', y: 'number?', scaleX: 'number?', scaleY: 'number?' },
    example: { type: 'apply_subtitle_style_all', sourceClipId: 'clip_sub1', text: { fontSize: 52, color: '#FFE066' } },
  },
  {
    type: 'resolve_overlaps',
    category: 'clip',
    summary: 'Move overlapping clips on the same track onto empty/new compatible tracks so no two clips collide.',
    params: { trackId: 'string?' },
    example: { type: 'resolve_overlaps' },
  },
  {
    type: 'relink_asset',
    category: 'clip',
    summary: 'Relink an existing MediaAsset to a new local file path without breaking timeline clip references.',
    params: { assetId: 'string', path: 'string' },
    example: { type: 'relink_asset', assetId: 'asset_abc', path: 'E:\\media\\018.webp' },
  },
  {
    type: 'add_mask',
    category: 'mask',
    summary: 'Append an extra mask to a clip (multi-mask stacking like Jianying).',
    params: { clipId: 'string', mask: 'Partial<MaskConfig>?' },
    example: { type: 'add_mask', clipId: 'clip_abc', mask: { shape: 'circle', width: 0.4, height: 0.4 } },
  },
  {
    type: 'update_mask_at',
    category: 'mask',
    summary: 'Update one mask in a clip multi-mask stack by index.',
    params: { clipId: 'string', index: 'number', mask: 'Partial<MaskConfig>' },
    example: { type: 'update_mask_at', clipId: 'clip_abc', index: 1, mask: { feather: 0.15 } },
  },
  {
    type: 'remove_mask',
    category: 'mask',
    summary: 'Remove a mask from a clip multi-mask stack by index.',
    params: { clipId: 'string', index: 'number' },
    example: { type: 'remove_mask', clipId: 'clip_abc', index: 1 },
  },
  {
    type: 'add_adjustment_layer',
    category: 'color',
    summary: 'Add an independent adjustment layer clip on an effect track.',
    params: { start: 'TimeAnchor?', duration: 'number|string?', color: 'Partial<ColorAdjust>?' },
    example: { type: 'add_adjustment_layer', start: 0, duration: 5 },
  },
  {
    type: 'transcript_to_subtitles',
    category: 'text',
    summary: 'Convert an asset word-level transcript into grouped subtitle clips on a text track.',
    params: { assetId: 'string', trackId: 'string? (default trk_t1)', maxChars: 'number? (default 16)', maxGapSeconds: 'number? (default 0.45)', replaceExisting: 'boolean?', presetIdOrName: 'string?' },
    example: { type: 'transcript_to_subtitles', assetId: 'asset_abc', maxChars: 16, maxGapSeconds: 0.45 },
  },
  {
    type: 'cut_transcript_words',
    category: 'macro',
    summary: 'Delete specified transcript word IDs and ripple-cut the matching source intervals on timeline clips (text-based editing).',
    params: { assetId: 'string', wordIds: 'string[]', padSeconds: 'number? (default 0.04)', ripple: 'boolean? (default true)' },
    example: { type: 'cut_transcript_words', assetId: 'asset_abc', wordIds: ['w_1', 'w_2'], ripple: true },
  },
  {
    type: 'remove_filler_words',
    category: 'macro',
    summary: 'Detect and cut common Chinese/English filler words (嗯/啊/呃/那个/就是/uh/um) from transcript and timeline clips.',
    params: { assetId: 'string', fillers: 'string[]?', padSeconds: 'number? (default 0.03)', ripple: 'boolean? (default true)', previewOnly: 'boolean?' },
    example: { type: 'remove_filler_words', assetId: 'asset_abc', previewOnly: true },
  },
  {
    type: 'extract_audio',
    category: 'audio',
    summary: 'Extract a video clip audio stream into a standalone audio clip on an audio track (creates an audio track if none exists) and optionally mutes the original video clip.',
    params: { clipId: 'string', trackId: 'string?', muteOriginal: 'boolean? (default true)' },
    example: { type: 'extract_audio', clipId: 'clip_abc', muteOriginal: true },
  },
  {
    type: 'replace_clip_asset',
    category: 'clip',
    summary: 'Swap a clip source assetId while preserving timeline position, duration, sourceIn, speed, transform, color, mask, audio, and keyframes.',
    params: { clipId: 'string', assetId: 'string', name: 'string?' },
    example: { type: 'replace_clip_asset', clipId: 'clip_abc', assetId: 'asset_new' },
  },
];

export function describeCommands(nameOrCategory?: string): CommandDescriptor[] {
  if (!nameOrCategory) return COMMAND_SCHEMAS;
  const q = nameOrCategory.toLowerCase();
  const exact = COMMAND_SCHEMAS.filter((c) => c.type.toLowerCase() === q);
  if (exact.length > 0) return exact;
  return COMMAND_SCHEMAS.filter(
    (c) =>
      c.type.toLowerCase().includes(q) ||
      c.category.toLowerCase() === q ||
      c.summary.toLowerCase().includes(q),
  );
}

function findClip(project: CutroomProject, clipId: unknown): Clip {
  if (typeof clipId !== 'string' || !clipId) {
    throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Missing required string parameter "clipId".' });
  }
  const clip = project.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new CommandFailure({
      code: 'CLIP_NOT_FOUND',
      message: `Clip "${clipId}" not found.`,
      targetIds: [clipId],
      hint: 'Use timeline_window or search_media_and_transcript to inspect valid clip IDs.',
    });
  }
  return clip;
}

function findTrack(project: CutroomProject, trackId: unknown): Track {
  if (typeof trackId !== 'string' || !trackId) {
    throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Missing required string parameter "trackId".' });
  }
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track) {
    throw new CommandFailure({
      code: 'TRACK_NOT_FOUND',
      message: `Track "${trackId}" not found.`,
      targetIds: [trackId],
      hint: `Available tracks: ${project.tracks.map((t) => t.id).join(', ')}`,
    });
  }
  if (track.locked) {
    throw new CommandFailure({
      code: 'TRACK_LOCKED',
      message: `Track "${track.name}" (${track.id}) is locked.`,
      targetIds: [track.id],
      hint: 'Unlock it with update_track({ trackId, locked: false }) first.',
    });
  }
  return track;
}

const DEFAULT_TRACK_SLOTS: Record<string, { kind: TrackKind; name: string }> = {
  trk_v1: { kind: 'video', name: '主视频 V1' },
  trk_v2: { kind: 'video', name: '画中画 V2' },
  trk_t1: { kind: 'text', name: '字幕 T1' },
  trk_a1: { kind: 'audio', name: '配音 A1' },
  trk_a2: { kind: 'audio', name: 'BGM A2' },
  trk_e1: { kind: 'effect', name: '调节层 E1' },
};

/** Ensure a canonical track exists for a clip kind or standard default slot ID (e.g. trk_t1/trk_a1). */
function ensureTrackForKind(project: CutroomProject, kind: TrackKind, preferredId?: string): Track {
  if (preferredId) {
    const existing = project.tracks.find((t) => t.id === preferredId);
    if (existing) return findTrack(project, preferredId);
    const slot = DEFAULT_TRACK_SLOTS[preferredId];
    if (slot) {
      const tr: Track = {
        id: preferredId,
        kind: slot.kind,
        name: slot.name,
        order: defaultTrackOrder(slot.kind, project.tracks),
        muted: false,
        locked: false,
        hidden: false,
      };
      project.tracks.push(tr);
      return tr;
    }
  }
  const byKind = project.tracks.find((t) => t.kind === kind);
  if (byKind) return findTrack(project, byKind.id);
  const label = kind === 'effect' ? '调节层 E' : kind === 'text' ? '字幕 T' : kind === 'audio' ? '音频 A' : '视频 V';
  const count = project.tracks.filter((t) => t.kind === kind).length + 1;
  const tr: Track = {
    id: makeId('trk'),
    kind,
    name: `${label}${count}`,
    order: defaultTrackOrder(kind, project.tracks),
    muted: false,
    locked: false,
    hidden: false,
  };
  project.tracks.push(tr);
  return tr;
}

function findPreset(project: CutroomProject, idOrName: unknown): Preset {
  if (typeof idOrName !== 'string' || !idOrName) {
    throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Missing "presetIdOrName".' });
  }
  const p = project.presets.find((x) => x.id === idOrName || x.name === idOrName);
  if (!p) {
    throw new CommandFailure({
      code: 'PRESET_NOT_FOUND',
      message: `Preset "${idOrName}" not found.`,
      hint: `Available presets: ${project.presets.map((x) => x.name).join(', ')}`,
    });
  }
  return p;
}

function applyPresetToClip(project: CutroomProject, preset: Preset, clip: Clip): void {
  const rate = project.settings.timebase;
  if (preset.kind === 'text' && clip.kind === 'text') {
    const content = clip.text?.content ?? '';
    clip.text = { ...defaultTextStyle(content), ...(clip.text ?? {}), ...(preset.payload as Partial<TextStyle>), content };
  } else if (preset.kind === 'color') {
    clip.color = { ...clip.color, ...(preset.payload as Partial<ColorAdjust>) };
  } else if (preset.kind === 'audio') {
    clip.audio = { ...clip.audio, ...(preset.payload as Partial<AudioConfig>) };
  } else if (preset.kind === 'effect') {
    const payload = preset.payload as {
      transform?: Partial<Transform>;
      mask?: Partial<MaskConfig>;
      chromaKey?: Partial<ChromaKey>;
      relativeKeyframes?: Record<string, Array<{ frac: number; value: number; easing?: EasingName }>>;
    };
    if (payload.transform) clip.transform = { ...clip.transform, ...payload.transform };
    if (payload.mask) clip.mask = { ...clip.mask, ...payload.mask };
    if (payload.chromaKey) clip.chromaKey = { ...clip.chromaKey, ...payload.chromaKey };
    if (payload.relativeKeyframes) {
      const durSec = rtToSeconds(clip.duration);
      for (const [prop, items] of Object.entries(payload.relativeKeyframes)) {
        clip.keyframes[prop] = items.map((it) => ({
          id: makeId('kf'),
          time: rtFromSeconds(Math.max(0, Math.min(1, it.frac)) * durSec, rate),
          value: it.value,
          easing: it.easing ?? 'ease-in-out',
        }));
      }
    }
  }
}

export function executeCommand(project: CutroomProject, cmd: CutroomCommand): CommandResult {
  const rate = project.settings.timebase;
  const fps = project.settings.fps;

  try {
    switch (cmd.type) {
      case 'rename_project': {
        if (typeof cmd.name === 'string' && cmd.name.trim()) project.name = cmd.name.trim();
        if (typeof cmd.width === 'number' && cmd.width >= 64) project.settings.width = Math.round(cmd.width);
        if (typeof cmd.height === 'number' && cmd.height >= 64) project.settings.height = Math.round(cmd.height);
        if (typeof cmd.fps === 'number' && cmd.fps > 0 && cmd.fps <= 240) project.settings.fps = cmd.fps;
        if (typeof cmd.backgroundColor === 'string') project.settings.backgroundColor = cmd.backgroundColor;
        if (typeof cmd.useProxy === 'boolean') project.settings.useProxy = cmd.useProxy;
        return { type: cmd.type, ok: true, message: `Updated project settings (${project.name}, ${project.settings.width}x${project.settings.height}@${project.settings.fps}fps).` };
      }

      case 'add_track': {
        const kind = cmd.kind as TrackKind;
        if (!['video', 'audio', 'text', 'effect'].includes(kind)) {
          throw new CommandFailure({ code: 'INVALID_PARAM', message: `Invalid track kind "${String(cmd.kind)}". Use video|audio|text|effect.` });
        }
        const order = typeof cmd.order === 'number' ? cmd.order : defaultTrackOrder(kind, project.tracks);
        const track: Track = {
          id: makeId('trk'),
          kind,
          name: typeof cmd.name === 'string' && cmd.name.trim() ? cmd.name.trim() : `${kind.toUpperCase()} ${project.tracks.length + 1}`,
          order,
          muted: false,
          locked: false,
          hidden: false,
        };
        project.tracks.push(track);
        return { type: cmd.type, ok: true, message: `Added track "${track.name}" (${track.id}).`, createdIds: [track.id] };
      }

      case 'update_track': {
        const track = project.tracks.find((t) => t.id === cmd.trackId);
        if (!track) throw new CommandFailure({ code: 'TRACK_NOT_FOUND', message: `Track "${String(cmd.trackId)}" not found.` });
        if (typeof cmd.name === 'string') track.name = cmd.name;
        if (typeof cmd.muted === 'boolean') track.muted = cmd.muted;
        if (typeof cmd.solo === 'boolean') track.solo = cmd.solo;
        if (typeof cmd.locked === 'boolean') track.locked = cmd.locked;
        if (typeof cmd.hidden === 'boolean') track.hidden = cmd.hidden;
        if (typeof cmd.order === 'number') {
          track.order = cmd.order;
          project.tracks.sort((a, b) => a.order - b.order);
        }
        return { type: cmd.type, ok: true, message: `Updated track "${track.name}".`, affectedIds: [track.id] };
      }

      case 'remove_track': {
        const idx = project.tracks.findIndex((t) => t.id === cmd.trackId);
        if (idx < 0) throw new CommandFailure({ code: 'TRACK_NOT_FOUND', message: `Track "${String(cmd.trackId)}" not found.` });
        const removed = project.tracks.splice(idx, 1)[0]!;
        const before = project.clips.length;
        project.clips = project.clips.filter((c) => c.trackId !== removed.id);
        return { type: cmd.type, ok: true, message: `Removed track "${removed.name}" and ${before - project.clips.length} clips.`, affectedIds: [removed.id] };
      }

      case 'add_clip': {
        const asset = typeof cmd.assetId === 'string'
          ? project.assets.find((a) => a.id === cmd.assetId)
          : undefined;
        if (typeof cmd.assetId === 'string' && !asset) {
          throw new CommandFailure({
            code: 'ASSET_NOT_FOUND',
            message: `Asset "${cmd.assetId}" not found.`,
            hint: `Available assets: ${project.assets.map((a) => `${a.id}(${a.name})`).join(', ') || '(none)'}`,
          });
        }
        const rawTrackId = typeof cmd.trackId === 'string' && cmd.trackId ? cmd.trackId : undefined;
        const inferredTrackKind: TrackKind =
          cmd.kind === 'effect' ? 'effect'
            : cmd.kind === 'text' ? 'text'
              : cmd.kind === 'audio' ? 'audio'
                : asset?.kind === 'audio' ? 'audio'
                  : (rawTrackId && DEFAULT_TRACK_SLOTS[rawTrackId]?.kind) || 'video';
        const track = rawTrackId
          ? (DEFAULT_TRACK_SLOTS[rawTrackId] ? ensureTrackForKind(project, inferredTrackKind, rawTrackId) : findTrack(project, rawTrackId))
          : ensureTrackForKind(project, inferredTrackKind);
        const start = resolveAnchor(project, (cmd.start as TimeAnchor) ?? 0);
        const sourceIn = cmd.sourceIn !== undefined ? parseTimeInput(cmd.sourceIn as number | string, rate, fps) : rt(0, rate);
        const speed = typeof cmd.speed === 'number' && cmd.speed >= 0.1 && cmd.speed <= 100 ? cmd.speed : 1;
        let kind: Clip['kind'] = (cmd.kind as Clip['kind']) ?? (asset ? asset.kind : track.kind === 'text' ? 'text' : track.kind);
        if (!isClipCompatibleWithTrack(kind, track.kind)) {
          throw new CommandFailure({
            code: 'TRACK_KIND_MISMATCH',
            message: `不能把「${kind}」片段放到「${track.name}（${track.kind}）」轨道上。`,
            targetIds: [track.id],
            hint: '特效放特效轨，文字放文字轨，视频/图片放画面轨，音频放音频轨。',
          });
        }
        let duration = cmd.duration !== undefined
          ? parseTimeInput(cmd.duration as number | string, rate, fps)
          : asset && asset.kind !== 'image' && asset.duration.value > 0
            ? rtFromSeconds(Math.max(0.1, (rtToSeconds(asset.duration) - rtToSeconds(sourceIn)) / speed), rate)
            : rtFromSeconds(3, rate);
        if (duration.value <= 0) {
          throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Clip duration must be positive.' });
        }
        let textStyle: TextStyle | undefined;
        if (kind === 'text') {
          if (typeof cmd.text === 'string') textStyle = defaultTextStyle(cmd.text);
          else if (typeof cmd.text === 'object' && cmd.text !== null) {
            textStyle = { ...defaultTextStyle(''), ...(cmd.text as Partial<TextStyle>) };
          } else {
            textStyle = defaultTextStyle(typeof cmd.name === 'string' ? cmd.name : '新字幕');
          }
        }
        const audio = defaultAudio(rate);
        if (kind === 'text' || kind === 'image') audio.muted = true;
        if (typeof cmd.voiceRole === 'string') audio.voiceRole = cmd.voiceRole as AudioConfig['voiceRole'];

        const inferredTextRole: Clip['textRole'] = kind === 'text'
          ? (cmd.textRole === 'subtitle' || cmd.textRole === 'title'
            ? cmd.textRole
            : (track.id === 'trk_t1' || SUBTITLE_TRACK_RE.test(track.name) ? 'subtitle' : 'title'))
          : undefined;
        const baseTags = Array.isArray(cmd.tags) ? cmd.tags.map(String) : [];
        if (inferredTextRole === 'subtitle' && !baseTags.includes('subtitle')) baseTags.push('subtitle');

        const clip: Clip = {
          id: makeId('clip'),
          trackId: track.id,
          assetId: asset?.id,
          name: typeof cmd.name === 'string' && cmd.name.trim()
            ? cmd.name.trim()
            : textStyle ? textStyle.content.slice(0, 16) : asset?.name ?? 'Clip',
          kind,
          start,
          duration,
          sourceIn,
          speed,
          reverse: false,
          freezeFrame: false,
          transform: kind === 'text' ? { ...defaultTransform(), y: 0.36 } : defaultTransform(),
          chromaKey: defaultChromaKey(),
          mask: defaultMask(),
          color: defaultColor(),
          audio,
          text: textStyle,
          textRole: inferredTextRole,
          keyframes: {},
          tags: Array.isArray(cmd.tags) ? cmd.tags.filter((x): x is string => typeof x === 'string') : [],
        };
        project.clips.push(clip);
        return {
          type: cmd.type,
          ok: true,
          message: `Added ${clip.kind} clip "${clip.name}" (${clip.id}) at ${rtToSeconds(clip.start).toFixed(2)}s for ${rtToSeconds(clip.duration).toFixed(2)}s.`,
          createdIds: [clip.id],
          affectedIds: [clip.id, track.id],
        };
      }

      case 'split_clip': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const at = resolveAnchor(project, cmd.at as TimeAnchor);
        const s = clip.start.value;
        const e = clipEnd(clip).value;
        if (at.value <= s || at.value >= e) {
          throw new CommandFailure({
            code: 'SPLIT_OUT_OF_RANGE',
            message: `Split point ${rtToSeconds(at).toFixed(3)}s is outside clip "${clip.name}" (${rtToSeconds(clip.start).toFixed(3)}s–${rtToSeconds(clipEnd(clip)).toFixed(3)}s).`,
            targetIds: [clip.id],
            hint: 'Choose a split point strictly inside the clip start and end times.',
          });
        }
        const leftDur = rtSub(at, clip.start);
        const rightDur = rtSub(clipEnd(clip), at);
        const rightSourceDelta = rtFromSeconds(rtToSeconds(leftDur) * clip.speed, rate);
        const right: Clip = structuredClone(clip);
        right.id = makeId('clip');
        right.name = `${clip.name} (2)`;
        right.start = at;
        right.duration = rightDur;
        right.sourceIn = clip.freezeFrame ? clip.sourceIn : rtAdd(clip.sourceIn, rightSourceDelta);
        // Split keyframes relative to left/right
        const leftSec = rtToSeconds(leftDur);
        const rightKfs: Record<string, Keyframe[]> = {};
        for (const [prop, list] of Object.entries(clip.keyframes)) {
          const lList: Keyframe[] = [];
          const rList: Keyframe[] = [];
          for (const kf of list) {
            if (rtToSeconds(kf.time) <= leftSec) lList.push(kf);
            else rList.push({ ...kf, id: makeId('kf'), time: rtSub(kf.time, leftDur) });
          }
          if (lList.length) clip.keyframes[prop] = lList; else delete clip.keyframes[prop];
          if (rList.length) rightKfs[prop] = rList;
        }
        right.keyframes = rightKfs;
        clip.duration = leftDur;
        project.clips.push(right);
        return {
          type: cmd.type,
          ok: true,
          message: `Split "${clip.name}" at ${rtToSeconds(at).toFixed(2)}s into ${clip.id} and ${right.id}.`,
          createdIds: [right.id],
          affectedIds: [clip.id, right.id],
        };
      }

      case 'move_clip': {
        const clip = findClip(project, cmd.clipId);
        const newTrackId = typeof cmd.trackId === 'string' ? cmd.trackId : clip.trackId;
        const targetTrack = findTrack(project, newTrackId);
        if (!isClipCompatibleWithTrack(clip.kind, targetTrack.kind)) {
          throw new CommandFailure({
            code: 'TRACK_KIND_MISMATCH',
            message: `不能把「${clip.name}（${clip.kind}）」拖到「${targetTrack.name}（${targetTrack.kind}）」轨道上。`,
            targetIds: [clip.id, targetTrack.id],
            hint: '特效放特效轨，文字放文字轨，视频/图片放画面轨，音频放音频轨。',
          });
        }
        const newStart = resolveAnchor(project, cmd.start as TimeAnchor);
        clip.trackId = newTrackId;
        clip.start = newStart;
        return { type: cmd.type, ok: true, message: `Moved "${clip.name}" to ${rtToSeconds(newStart).toFixed(2)}s on ${newTrackId}.`, affectedIds: [clip.id] };
      }

      case 'trim_clip': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const oldEnd = clipEnd(clip);
        if (cmd.start !== undefined) clip.start = resolveAnchor(project, cmd.start as TimeAnchor);
        if (cmd.sourceIn !== undefined) clip.sourceIn = rtClampZero(parseTimeInput(cmd.sourceIn as number | string, rate, fps));
        if (cmd.duration !== undefined) {
          const d = parseTimeInput(cmd.duration as number | string, rate, fps);
          if (d.value <= 0) throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Duration must be > 0.' });
          clip.duration = d;
        }
        const delta = rtSub(clipEnd(clip), oldEnd);
        if (cmd.ripple === true && delta.value !== 0) {
          for (const other of project.clips) {
            if (other.id !== clip.id && other.trackId === clip.trackId && other.start.value >= oldEnd.value - 1) {
              other.start = rtClampZero(rtAdd(other.start, delta));
            }
          }
        }
        return { type: cmd.type, ok: true, message: `Trimmed "${clip.name}" (start=${rtToSeconds(clip.start).toFixed(2)}s, dur=${rtToSeconds(clip.duration).toFixed(2)}s).`, affectedIds: [clip.id] };
      }

      case 'delete_clip': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const startVal = clip.start.value;
        const dur = clip.duration;
        project.clips = project.clips.filter((c) => c.id !== clip.id);
        let shifted = 0;
        if (cmd.ripple === true) {
          for (const other of project.clips) {
            if (other.trackId === clip.trackId && other.start.value > startVal) {
              other.start = rtClampZero(rtSub(other.start, dur));
              shifted++;
            }
          }
        }
        return { type: cmd.type, ok: true, message: `Deleted "${clip.name}"${cmd.ripple ? ` (rippled ${shifted} clips)` : ''}.`, affectedIds: [clip.id] };
      }

      case 'duplicate_clip': {
        const clip = findClip(project, cmd.clipId);
        const copy: Clip = structuredClone(clip);
        copy.id = makeId('clip');
        copy.name = `${clip.name} 副本`;
        copy.start = cmd.start !== undefined ? resolveAnchor(project, cmd.start as TimeAnchor) : clipEnd(clip);
        project.clips.push(copy);
        return { type: cmd.type, ok: true, message: `Duplicated "${clip.name}" -> ${copy.id}.`, createdIds: [copy.id], affectedIds: [copy.id] };
      }

      case 'extract_audio': {
        const clip = findClip(project, cmd.clipId);
        if (clip.kind !== 'video' || !clip.assetId) {
          throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Only video clips with an asset can extract audio.' });
        }
        const asset = project.assets.find((a) => a.id === clip.assetId);
        if (!asset || !asset.hasAudio) {
          throw new CommandFailure({ code: 'INVALID_PARAM', message: `Asset "${clip.assetId}" has no audio stream.` });
        }
        const targetTrack = typeof cmd.trackId === 'string' && cmd.trackId
          ? findTrack(project, cmd.trackId)
          : ensureTrackForKind(project, 'audio');
        if (!isClipCompatibleWithTrack('audio', targetTrack.kind)) {
          throw new CommandFailure({ code: 'TRACK_KIND_MISMATCH', message: `Track "${targetTrack.name}" is not an audio track.` });
        }
        const audioClip: Clip = {
          ...structuredClone(clip),
          id: makeId('clip'),
          trackId: targetTrack.id,
          kind: 'audio',
          name: `${clip.name} [音频]`,
          audio: { ...structuredClone(clip.audio), muted: false },
          text: undefined,
          animation: undefined,
          keyframes: clip.keyframes['audio.volume'] ? { 'audio.volume': structuredClone(clip.keyframes['audio.volume']) } : {},
        };
        project.clips.push(audioClip);
        const muteOriginal = cmd.muteOriginal !== false;
        if (muteOriginal) clip.audio.muted = true;
        return {
          type: cmd.type,
          ok: true,
          message: `Extracted audio from "${clip.name}" to "${targetTrack.name}".`,
          createdIds: [audioClip.id],
          affectedIds: muteOriginal ? [clip.id, audioClip.id] : [audioClip.id],
        };
      }

      case 'replace_clip_asset': {
        const clip = findClip(project, cmd.clipId);
        if (typeof cmd.assetId !== 'string' || !cmd.assetId) {
          throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Missing required string parameter "assetId".' });
        }
        const nextAsset = project.assets.find((a) => a.id === cmd.assetId);
        if (!nextAsset) {
          throw new CommandFailure({ code: 'ASSET_NOT_FOUND', message: `Asset "${cmd.assetId}" not found.` });
        }
        const track = findTrack(project, clip.trackId);
        if (!isClipCompatibleWithTrack(nextAsset.kind, track.kind)) {
          throw new CommandFailure({
            code: 'TRACK_KIND_MISMATCH',
            message: `Cannot replace clip on "${track.name}" (${track.kind}) with ${nextAsset.kind} asset.`,
          });
        }
        clip.assetId = nextAsset.id;
        clip.kind = nextAsset.kind;
        clip.name = typeof cmd.name === 'string' && cmd.name.trim() ? cmd.name.trim() : nextAsset.name;
        return {
          type: cmd.type,
          ok: true,
          message: `Replaced "${clip.id}" source with "${nextAsset.name}".`,
          affectedIds: [clip.id],
        };
      }

      case 'freeze_frame': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const at = resolveAnchor(project, cmd.at as TimeAnchor);
        const dur = cmd.duration !== undefined ? parseTimeInput(cmd.duration as number | string, rate, fps) : rtFromSeconds(3, rate);
        const localOffset = Math.max(0, rtToSeconds(rtSub(at, clip.start))) * clip.speed;
        const frozen: Clip = structuredClone(clip);
        frozen.id = makeId('clip');
        frozen.name = `${clip.name} [定格]`;
        frozen.freezeFrame = true;
        frozen.sourceIn = rtAdd(clip.sourceIn, rtFromSeconds(localOffset, rate));
        frozen.start = at;
        frozen.duration = dur;
        frozen.audio = { ...frozen.audio, muted: true };
        frozen.keyframes = {};
        project.clips.push(frozen);
        return { type: cmd.type, ok: true, message: `Created freeze-frame "${frozen.name}" at ${rtToSeconds(at).toFixed(2)}s for ${rtToSeconds(dur).toFixed(2)}s.`, createdIds: [frozen.id] };
      }

      case 'set_speed': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        if (typeof cmd.speed === 'number') {
          if (cmd.speed < 0.1 || cmd.speed > 100) {
            throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Speed must be between 0.1 and 100.' });
          }
          if (!cmd.keepTimelineDuration && clip.speed !== cmd.speed) {
            const srcDur = rtToSeconds(clip.duration) * clip.speed;
            clip.duration = rtFromSeconds(Math.max(0.05, srcDur / cmd.speed), rate);
          }
          clip.speed = cmd.speed;
        }
        if (typeof cmd.speedCurve === 'string') clip.speedCurve = cmd.speedCurve as Clip['speedCurve'];
        if (typeof cmd.reverse === 'boolean') clip.reverse = cmd.reverse;
        if (typeof cmd.preservePitch === 'boolean') clip.audio.preservePitch = cmd.preservePitch;
        return { type: cmd.type, ok: true, message: `Updated speed for "${clip.name}" (${clip.speed}x, curve=${clip.speedCurve ?? 'none'}, reverse=${clip.reverse}).`, affectedIds: [clip.id] };
      }

      case 'set_transform': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        clip.transform = { ...clip.transform, ...(cmd.transform as Partial<Transform>) };
        return { type: cmd.type, ok: true, message: `Updated transform for "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_chroma_key': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        clip.chromaKey = { ...clip.chromaKey, ...(cmd.chromaKey as Partial<ChromaKey>) };
        return { type: cmd.type, ok: true, message: `Updated chromaKey (${clip.chromaKey.enabled ? 'on' : 'off'}) for "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_mask': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        clip.mask = { ...clip.mask, ...(cmd.mask as Partial<MaskConfig>) };
        if (clip.masks && clip.masks.length > 0) clip.masks[0] = { ...clip.mask };
        return { type: cmd.type, ok: true, message: `Updated mask (${clip.mask.enabled ? clip.mask.shape : 'off'}) for "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'add_mask': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const list = clip.masks && clip.masks.length > 0 ? [...clip.masks] : (clip.mask.enabled && clip.mask.shape !== 'none' ? [{ ...clip.mask }] : []);
        const nextMask: MaskConfig = { ...defaultMask(), enabled: true, shape: 'rect', ...(cmd.mask as Partial<MaskConfig>) };
        list.push(nextMask);
        clip.masks = list;
        clip.mask = { ...list[0]! };
        return { type: cmd.type, ok: true, message: `Added mask #${list.length} (${nextMask.shape}) to "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'update_mask_at': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const list = clip.masks && clip.masks.length > 0 ? [...clip.masks] : [{ ...clip.mask }];
        const idx = Math.max(0, Math.min(list.length - 1, Math.round(Number(cmd.index ?? 0))));
        list[idx] = { ...list[idx]!, ...(cmd.mask as Partial<MaskConfig>) };
        clip.masks = list;
        clip.mask = { ...list[0]! };
        return { type: cmd.type, ok: true, message: `Updated mask #${idx + 1} on "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'remove_mask': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const list = clip.masks && clip.masks.length > 0 ? [...clip.masks] : (clip.mask.enabled ? [{ ...clip.mask }] : []);
        const idx = Math.round(Number(cmd.index ?? 0));
        if (idx >= 0 && idx < list.length) list.splice(idx, 1);
        clip.masks = list;
        clip.mask = list[0] ? { ...list[0] } : defaultMask();
        return { type: cmd.type, ok: true, message: `Removed mask #${idx + 1} from "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_animation': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        clip.animation = { ...defaultAnimation(), ...(clip.animation ?? {}), ...(cmd.animation as Partial<ClipAnimation>) };
        return { type: cmd.type, ok: true, message: `Updated animation for "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_stabilize': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        clip.stabilize = Boolean(cmd.enabled);
        if (cmd.level === 'low' || cmd.level === 'medium' || cmd.level === 'high') {
          clip.stabilizeLevel = cmd.level;
        }
        return { type: cmd.type, ok: true, message: `Set stabilize=${clip.stabilize} (${clip.stabilizeLevel ?? 'medium'}) for "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_color_all': {
        let base: Partial<ColorAdjust> = (cmd.color as Partial<ColorAdjust>) ?? {};
        if (typeof cmd.sourceClipId === 'string') {
          base = { ...findClip(project, cmd.sourceClipId).color, ...base };
        }
        const targets = project.clips.filter((c) => c.kind === 'video' || c.kind === 'image');
        for (const t of targets) t.color = { ...t.color, ...base };
        return { type: cmd.type, ok: true, message: `Applied color grading to ${targets.length} clip(s).`, affectedIds: targets.map((t) => t.id) };
      }

      case 'add_adjustment_layer': {
        const effTrack = ensureTrackForKind(project, 'effect', 'trk_e1');
        const start = resolveAnchor(project, (cmd.start as TimeAnchor) ?? 0);
        const duration = cmd.duration !== undefined ? parseTimeInput(cmd.duration as number | string, rate, fps) : rtFromSeconds(5, rate);
        const adj: Clip = {
          id: makeId('clip'),
          trackId: effTrack.id,
          name: '调节层',
          kind: 'effect',
          start,
          duration,
          sourceIn: rt(0, rate),
          speed: 1,
          reverse: false,
          freezeFrame: false,
          transform: defaultTransform(),
          chromaKey: defaultChromaKey(),
          mask: defaultMask(),
          color: { ...defaultColor(), ...(cmd.color as Partial<ColorAdjust>) },
          audio: { ...defaultAudio(rate), muted: true },
          keyframes: {},
          tags: ['adjustment'],
        };
        project.clips.push(adj);
        return { type: cmd.type, ok: true, message: `Added adjustment layer "${adj.name}" (${adj.id}).`, createdIds: [adj.id] };
      }

      case 'set_color': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        clip.color = { ...clip.color, ...(cmd.color as Partial<ColorAdjust>) };
        return { type: cmd.type, ok: true, message: `Updated color grading for "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_audio': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const patch = (cmd.audio ?? {}) as Partial<AudioConfig> & { fadeInSeconds?: number; fadeOutSeconds?: number };
        const { fadeInSeconds, fadeOutSeconds, ...rest } = patch;
        clip.audio = { ...clip.audio, ...rest };
        if (typeof fadeInSeconds === 'number') clip.audio.fadeIn = rtFromSeconds(Math.max(0, fadeInSeconds), rate);
        if (typeof fadeOutSeconds === 'number') clip.audio.fadeOut = rtFromSeconds(Math.max(0, fadeOutSeconds), rate);
        return { type: cmd.type, ok: true, message: `Updated audio for "${clip.name}" (vol=${clip.audio.volume}, muted=${clip.audio.muted}).`, affectedIds: [clip.id] };
      }

      case 'set_text': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        if (clip.kind !== 'text') {
          throw new CommandFailure({ code: 'INVALID_CLIP_KIND', message: `Clip "${clip.name}" is ${clip.kind}, not text.` });
        }
        clip.text = { ...defaultTextStyle(''), ...(clip.text ?? {}), ...(cmd.text as Partial<TextStyle>) };
        if (typeof cmd.name === 'string') clip.name = cmd.name;
        else if (clip.text.content) clip.name = clip.text.content.slice(0, 16);
        return { type: cmd.type, ok: true, message: `Updated text clip "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'set_transition': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const side = cmd.side === 'out' ? 'out' : 'in';
        const transitionType = (cmd.transitionType ?? 'none') as ClipTransition['type'];
        const duration = cmd.duration !== undefined ? parseTimeInput(cmd.duration as number | string, rate, fps) : rtFromSeconds(0.4, rate);
        const value = transitionType === 'none' ? undefined : { type: transitionType, duration };
        if (side === 'in') clip.transitionIn = value; else clip.transitionOut = value;
        return { type: cmd.type, ok: true, message: `Set ${side} transition on "${clip.name}" to ${transitionType}.`, affectedIds: [clip.id] };
      }

      case 'set_keyframes': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const prop = String(cmd.property ?? '');
        if (!prop) throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Missing "property".' });
        const list = Array.isArray(cmd.keyframes) ? cmd.keyframes : [];
        const parsed: Keyframe[] = list.map((it) => {
          const item = it as { time: number | string; value: number; easing?: EasingName; bezier?: [number, number, number, number] };
          return {
            id: makeId('kf'),
            time: rtClampZero(parseTimeInput(item.time, rate, fps)),
            value: Number(item.value),
            easing: item.easing ?? 'ease-in-out',
            bezier: item.bezier,
          };
        });
        if (cmd.mode === 'upsert' && clip.keyframes[prop]) {
          const existing = [...clip.keyframes[prop]!];
          for (const kf of parsed) {
            const idx = existing.findIndex((x) => Math.abs(x.time.value - kf.time.value) < rate / 1000);
            if (idx >= 0) existing[idx] = kf; else existing.push(kf);
          }
          clip.keyframes[prop] = existing.sort((a, b) => a.time.value - b.time.value);
        } else {
          clip.keyframes[prop] = parsed.sort((a, b) => a.time.value - b.time.value);
        }
        return { type: cmd.type, ok: true, message: `Set ${clip.keyframes[prop]!.length} keyframes on "${clip.name}".${prop}.`, affectedIds: [clip.id] };
      }

      case 'clear_keyframes': {
        const clip = findClip(project, cmd.clipId);
        if (typeof cmd.property === 'string') delete clip.keyframes[cmd.property];
        else clip.keyframes = {};
        return { type: cmd.type, ok: true, message: `Cleared keyframes on "${clip.name}".`, affectedIds: [clip.id] };
      }

      case 'add_marker': {
        const time = resolveAnchor(project, cmd.time as TimeAnchor);
        const kind = (['chapter', 'beat', 'todo', 'review'].includes(String(cmd.kind)) ? cmd.kind : 'chapter') as Marker['kind'];
        const marker: Marker = {
          id: makeId('mkr'),
          time,
          label: typeof cmd.label === 'string' && cmd.label.trim() ? cmd.label.trim() : kind,
          note: typeof cmd.note === 'string' ? cmd.note : undefined,
          kind,
          resolved: false,
          color: typeof cmd.color === 'string' ? cmd.color : kind === 'todo' ? '#F59E0B' : kind === 'beat' ? '#22D3EE' : '#A78BFA',
        };
        project.markers.push(marker);
        return { type: cmd.type, ok: true, message: `Added marker "${marker.label}" at ${rtToSeconds(time).toFixed(2)}s.`, createdIds: [marker.id] };
      }

      case 'update_marker': {
        const m = project.markers.find((x) => x.id === cmd.markerId);
        if (!m) throw new CommandFailure({ code: 'MARKER_NOT_FOUND', message: `Marker "${String(cmd.markerId)}" not found.` });
        if (typeof cmd.label === 'string') m.label = cmd.label;
        if (typeof cmd.note === 'string') m.note = cmd.note;
        if (typeof cmd.resolved === 'boolean') m.resolved = cmd.resolved;
        if (cmd.time !== undefined) m.time = resolveAnchor(project, cmd.time as TimeAnchor);
        return { type: cmd.type, ok: true, message: `Updated marker "${m.label}" (resolved=${m.resolved}).`, affectedIds: [m.id] };
      }

      case 'remove_marker': {
        const before = project.markers.length;
        project.markers = project.markers.filter((x) => x.id !== cmd.markerId);
        if (project.markers.length === before) {
          throw new CommandFailure({ code: 'MARKER_NOT_FOUND', message: `Marker "${String(cmd.markerId)}" not found.` });
        }
        return { type: cmd.type, ok: true, message: `Removed marker ${String(cmd.markerId)}.` };
      }

      case 'save_preset': {
        const kind = cmd.kind as PresetKind;
        if (!['text', 'color', 'effect', 'audio', 'compound'].includes(kind)) {
          throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Preset kind must be text|color|effect|audio|compound.' });
        }
        const name = String(cmd.name ?? '').trim();
        if (!name) throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Preset name is required.' });
        let payload: Record<string, unknown> = (cmd.payload as Record<string, unknown>) ?? {};
        if (typeof cmd.sourceClipId === 'string') {
          const src = findClip(project, cmd.sourceClipId);
          if (kind === 'text' && src.text) {
            const { content: _ignore, ...styleOnly } = src.text;
            payload = styleOnly;
          } else if (kind === 'color') {
            payload = { ...src.color };
          } else if (kind === 'audio') {
            payload = { ...src.audio };
          } else if (kind === 'effect') {
            const durSec = Math.max(0.001, rtToSeconds(src.duration));
            const relKfs: Record<string, Array<{ frac: number; value: number; easing: EasingName }>> = {};
            for (const [prop, list] of Object.entries(src.keyframes)) {
              relKfs[prop] = list.map((k) => ({ frac: rtToSeconds(k.time) / durSec, value: k.value, easing: k.easing }));
            }
            payload = { transform: { ...src.transform }, mask: { ...src.mask }, chromaKey: { ...src.chromaKey }, relativeKeyframes: relKfs };
          } else if (kind === 'compound' && src.compoundTimelineId) {
            payload = { compoundTimeline: structuredClone(project.compoundTimelines[src.compoundTimelineId]) };
          }
        }
        const preset: Preset = {
          id: makeId('preset'),
          name,
          kind,
          description: typeof cmd.description === 'string' ? cmd.description : undefined,
          tags: Array.isArray(cmd.tags) ? cmd.tags.filter((x): x is string => typeof x === 'string') : [],
          payload,
        };
        project.presets.push(preset);
        return { type: cmd.type, ok: true, message: `Saved ${kind} preset "${name}" (${preset.id}).`, createdIds: [preset.id] };
      }

      case 'apply_preset': {
        const preset = findPreset(project, cmd.presetIdOrName);
        if (preset.kind === 'compound' && preset.payload.compoundTimeline) {
          const start = resolveAnchor(project, (cmd.start as TimeAnchor) ?? 0);
          const container = structuredClone(preset.payload.compoundTimeline as CutroomProject['compoundTimelines'][string]);
          const createdIds: string[] = [];
          for (const c of container.clips) {
            const targetTrack = project.tracks.find((t) => t.id === c.trackId || t.kind === c.kind) ?? project.tracks[0]!;
            const nc: Clip = { ...c, id: makeId('clip'), trackId: targetTrack.id, start: rtAdd(start, c.start) };
            project.clips.push(nc);
            createdIds.push(nc.id);
          }
          return { type: cmd.type, ok: true, message: `Instantiated compound preset "${preset.name}" (${createdIds.length} clips).`, createdIds };
        }
        const ids = Array.isArray(cmd.clipIds) ? (cmd.clipIds as string[]) : [];
        if (ids.length === 0) throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Provide non-empty "clipIds" array.' });
        for (const id of ids) applyPresetToClip(project, preset, findClip(project, id));
        return { type: cmd.type, ok: true, message: `Applied preset "${preset.name}" to ${ids.length} clip(s).`, affectedIds: ids };
      }

      case 'delete_preset': {
        const preset = findPreset(project, cmd.presetIdOrName);
        project.presets = project.presets.filter((p) => p.id !== preset.id);
        return { type: cmd.type, ok: true, message: `Deleted preset "${preset.name}".`, affectedIds: [preset.id] };
      }

      case 'create_compound_clip': {
        const ids = Array.isArray(cmd.clipIds) ? (cmd.clipIds as string[]) : [];
        if (ids.length < 1) throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Provide at least 1 clipId.' });
        const members = ids.map((id) => findClip(project, id));
        const minStart = members.reduce((m, c) => (c.start.value < m.value ? c.start : m), members[0]!.start);
        const maxEnd = members.reduce((m, c) => (clipEnd(c).value > m.value ? clipEnd(c) : m), clipEnd(members[0]!));
        const compoundId = makeId('cmp');
        project.compoundTimelines[compoundId] = {
          tracks: structuredClone(project.tracks),
          clips: members.map((c) => ({ ...structuredClone(c), start: rtSub(c.start, minStart) })),
          markers: [],
        };
        project.clips = project.clips.filter((c) => !ids.includes(c.id));
        const targetTrackId = typeof cmd.targetTrackId === 'string' ? cmd.targetTrackId : members[0]!.trackId;
        const wrapper: Clip = {
          id: makeId('clip'),
          trackId: targetTrackId,
          name: typeof cmd.name === 'string' && cmd.name.trim() ? cmd.name.trim() : '复合片段',
          kind: 'compound',
          start: minStart,
          duration: rtSub(maxEnd, minStart),
          sourceIn: rt(0, rate),
          speed: 1,
          reverse: false,
          freezeFrame: false,
          transform: defaultTransform(),
          chromaKey: defaultChromaKey(),
          mask: defaultMask(),
          color: defaultColor(),
          audio: defaultAudio(rate),
          keyframes: {},
          compoundTimelineId: compoundId,
          tags: ['compound'],
        };
        project.clips.push(wrapper);
        return { type: cmd.type, ok: true, message: `Created compound clip "${wrapper.name}" from ${members.length} clips.`, createdIds: [wrapper.id], affectedIds: ids };
      }

      case 'duck_bgm_under_voice': {
        const bgmVol = typeof cmd.bgmVolume === 'number' ? cmd.bgmVolume : 0.2;
        const normalVol = typeof cmd.normalVolume === 'number' ? cmd.normalVolume : 0.7;
        const attack = typeof cmd.attackSeconds === 'number' ? cmd.attackSeconds : 0.2;
        const release = typeof cmd.releaseSeconds === 'number' ? cmd.releaseSeconds : 0.35;
        const dialogues = project.clips
          .filter((c) => c.audio.voiceRole === 'dialogue' && !c.audio.muted)
          .map((c) => ({ start: rtToSeconds(c.start), end: rtToSeconds(clipEnd(c)) }))
          .sort((a, b) => a.start - b.start);
        // Merge nearby dialogue ranges (< 0.6s gap) so BGM stays smooth
        const merged: Array<{ start: number; end: number }> = [];
        for (const d of dialogues) {
          const last = merged[merged.length - 1];
          if (last && d.start - last.end < 0.6) last.end = Math.max(last.end, d.end);
          else merged.push({ ...d });
        }
        const bgms = project.clips.filter((c) => c.audio.voiceRole === 'bgm' && !c.audio.muted);
        if (bgms.length === 0) {
          throw new CommandFailure({
            code: 'NO_BGM_CLIPS',
            message: 'No clips have audio.voiceRole = "bgm".',
            hint: 'Tag BGM clips with set_audio({ clipId, audio: { voiceRole: "bgm" } }) and dialogue clips with "dialogue".',
          });
        }
        const affected: string[] = [];
        for (const bgm of bgms) {
          const bs = rtToSeconds(bgm.start);
          const be = rtToSeconds(clipEnd(bgm));
          const kfs: Keyframe[] = [{ id: makeId('kf'), time: rt(0, rate), value: normalVol, easing: 'ease-in-out' }];
          for (const d of merged) {
            if (d.end <= bs || d.start >= be) continue;
            const s = Math.max(0, d.start - bs - attack);
            const sDown = Math.max(s, d.start - bs);
            const eHold = Math.min(be - bs, d.end - bs);
            const eUp = Math.min(be - bs, d.end - bs + release);
            kfs.push(
              { id: makeId('kf'), time: rtFromSeconds(s, rate), value: normalVol, easing: 'ease-in-out' },
              { id: makeId('kf'), time: rtFromSeconds(sDown, rate), value: bgmVol, easing: 'ease-in-out' },
              { id: makeId('kf'), time: rtFromSeconds(eHold, rate), value: bgmVol, easing: 'ease-in-out' },
              { id: makeId('kf'), time: rtFromSeconds(eUp, rate), value: normalVol, easing: 'ease-in-out' },
            );
          }
          const sortedKfs = kfs.sort((a, b) => a.time.value - b.time.value);
          // Keep distinct step-boundary values at identical timestamps; collapse only identical (time, value) duplicates
          const deduped: Keyframe[] = [];
          for (const kf of sortedKfs) {
            const prev = deduped[deduped.length - 1];
            if (prev && Math.abs(prev.time.value - kf.time.value) < 90 && Math.abs(prev.value - kf.value) < 0.0001) {
              continue;
            }
            deduped.push(kf);
          }
          bgm.keyframes['audio.volume'] = deduped;
          affected.push(bgm.id);
        }
        return { type: cmd.type, ok: true, message: `Ducked ${affected.length} BGM clip(s) under ${merged.length} dialogue region(s).`, affectedIds: affected };
      }

      case 'split_by_silence': {
        const clip = findClip(project, cmd.clipId);
        findTrack(project, clip.trackId);
        const asset = clip.assetId ? project.assets.find((a) => a.id === clip.assetId) : undefined;
        if (!asset || asset.silences.length === 0) {
          throw new CommandFailure({
            code: 'NO_SILENCE_DATA',
            message: 'Clip asset has no analyzed silence intervals.',
            hint: 'Run analyze_media first to detect silences.',
          });
        }
        const minSil = typeof cmd.minSilenceSeconds === 'number' ? cmd.minSilenceSeconds : 0.4;
        const pad = typeof cmd.padSeconds === 'number' ? cmd.padSeconds : 0.08;
        const ripple = cmd.ripple !== false;
        const cSrcStart = rtToSeconds(clip.sourceIn);
        const cSrcEnd = cSrcStart + rtToSeconds(clip.duration) * clip.speed;
        const cuts = asset.silences
          .map((s) => ({ start: rtToSeconds(s.start) + pad, end: rtToSeconds(s.end) - pad }))
          .filter((s) => s.end - s.start >= minSil && s.end > cSrcStart && s.start < cSrcEnd)
          .sort((a, b) => a.start - b.start);
        if (cuts.length === 0) {
          return { type: cmd.type, ok: true, message: `No silence segments >= ${minSil}s found inside "${clip.name}".`, affectedIds: [clip.id] };
        }
        // Build kept source intervals
        const kept: Array<{ start: number; end: number }> = [];
        let cursor = cSrcStart;
        for (const cut of cuts) {
          const cs = Math.max(cSrcStart, cut.start);
          const ce = Math.min(cSrcEnd, cut.end);
          if (cs > cursor + 0.05) kept.push({ start: cursor, end: cs });
          cursor = Math.max(cursor, ce);
        }
        if (cSrcEnd > cursor + 0.05) kept.push({ start: cursor, end: cSrcEnd });
        if (kept.length === 0) {
          throw new CommandFailure({ code: 'ALL_SILENCE', message: 'Every moment in clip is silent under these thresholds.' });
        }
        const originalEnd = clipEnd(clip);
        project.clips = project.clips.filter((c) => c.id !== clip.id);
        let timelineCursor = rtToSeconds(clip.start);
        const createdIds: string[] = [];
        for (let i = 0; i < kept.length; i++) {
          const seg = kept[i]!;
          const segDur = (seg.end - seg.start) / clip.speed;
          const nc: Clip = structuredClone(clip);
          nc.id = makeId('clip');
          nc.name = `${clip.name} [${i + 1}]`;
          nc.sourceIn = rtFromSeconds(seg.start, rate);
          nc.start = rtFromSeconds(ripple ? timelineCursor : rtToSeconds(clip.start) + (seg.start - cSrcStart) / clip.speed, rate);
          nc.duration = rtFromSeconds(segDur, rate);
          project.clips.push(nc);
          createdIds.push(nc.id);
          timelineCursor += segDur;
        }
        const removedSec = rtToSeconds(clip.duration) - (timelineCursor - rtToSeconds(clip.start));
        if (ripple && removedSec > 0) {
          const delta = rtFromSeconds(-removedSec, rate);
          for (const other of project.clips) {
            if (!createdIds.includes(other.id) && other.trackId === clip.trackId && other.start.value >= originalEnd.value - 1) {
              other.start = rtClampZero(rtAdd(other.start, delta));
            }
          }
        }
        return {
          type: cmd.type,
          ok: true,
          message: `Removed ${cuts.length} silence region(s) from "${clip.name}" (-${removedSec.toFixed(2)}s), created ${createdIds.length} clip(s).`,
          createdIds,
          data: { removedSeconds: Number(removedSec.toFixed(3)), cutCount: cuts.length },
        };
      }

      case 'import_srt': {
        const srt = String(cmd.srt ?? '');
        const track = typeof cmd.trackId === 'string'
          ? (DEFAULT_TRACK_SLOTS[cmd.trackId] ? ensureTrackForKind(project, 'text', cmd.trackId) : findTrack(project, cmd.trackId))
          : ensureTrackForKind(project, 'text', 'trk_t1');
        const trackId = track.id;
        let styleOverride: Partial<TextStyle> | undefined;
        if (typeof cmd.presetIdOrName === 'string') {
          const p = findPreset(project, cmd.presetIdOrName);
          if (p.kind === 'text') styleOverride = p.payload as Partial<TextStyle>;
        }
        const added = importSrtToProject(project, srt, trackId, styleOverride);
        return { type: cmd.type, ok: true, message: `Imported ${added} subtitle clip(s) onto track ${trackId}.`, data: { added } };
      }

      case 'apply_ken_burns_all': {
        const trackId = typeof cmd.trackId === 'string' ? cmd.trackId : 'trk_v1';
        const delta = typeof cmd.zoomDelta === 'number' ? cmd.zoomDelta : 0.08;
        const targets = project.clips
          .filter((c) => c.trackId === trackId && (c.kind === 'image' || c.freezeFrame))
          .sort((a, b) => a.start.value - b.start.value);
        targets.forEach((c, idx) => {
          const a = idx % 2 === 0 ? 1 : 1 + delta;
          const b = idx % 2 === 0 ? 1 + delta : 1;
          c.keyframes['transform.scaleX'] = [
            { id: makeId('kf'), time: rt(0, rate), value: a, easing: 'ease-in-out' },
            { id: makeId('kf'), time: c.duration, value: b, easing: 'ease-in-out' },
          ];
          c.keyframes['transform.scaleY'] = [
            { id: makeId('kf'), time: rt(0, rate), value: a, easing: 'ease-in-out' },
            { id: makeId('kf'), time: c.duration, value: b, easing: 'ease-in-out' },
          ];
        });
        return { type: cmd.type, ok: true, message: `Applied alternating Ken Burns zoom to ${targets.length} still/freeze clip(s).`, affectedIds: targets.map((c) => c.id) };
      }

      case 'transcript_to_subtitles': {
        const assetId = typeof cmd.assetId === 'string' ? cmd.assetId : '';
        const asset = project.assets.find((a) => a.id === assetId);
        if (!asset) throw new CommandFailure({ code: 'ASSET_NOT_FOUND', message: `Asset "${assetId}" not found.` });
        if (asset.transcript.length === 0) {
          throw new CommandFailure({ code: 'NO_TRANSCRIPT', message: `Asset "${asset.name}" has no transcript words yet.`, hint: 'Run offline ASR transcription first.' });
        }
        const track = typeof cmd.trackId === 'string'
          ? (DEFAULT_TRACK_SLOTS[cmd.trackId] ? ensureTrackForKind(project, 'text', cmd.trackId) : findTrack(project, cmd.trackId))
          : ensureTrackForKind(project, 'text', 'trk_t1');
        const trackId = track.id;
        const maxChars = Math.max(4, Math.min(60, Number(cmd.maxChars ?? 16)));
        const maxGap = Math.max(0.1, Number(cmd.maxGapSeconds ?? 0.45));
        let styleOverride: Partial<TextStyle> | undefined;
        if (typeof cmd.presetIdOrName === 'string') {
          const p = findPreset(project, cmd.presetIdOrName);
          if (p.kind === 'text') styleOverride = p.payload as Partial<TextStyle>;
        }
        if (cmd.replaceExisting) {
          project.clips = project.clips.filter((c) => !(c.trackId === trackId && c.tags.includes('asr')));
        }
        // Align generated subtitles to the first placed clip of this asset on the timeline (if any)
        const hostClip = project.clips.find((c) => c.assetId === asset.id);
        const toTimelineSec = (srcSec: number) =>
          hostClip
            ? rtToSeconds(hostClip.start) + (srcSec - rtToSeconds(hostClip.sourceIn)) / hostClip.speed
            : srcSec;

        const groups: Array<{ text: string; start: number; end: number }> = [];
        for (const w of asset.transcript) {
          const ws = rtToSeconds(w.start);
          const we = Math.max(ws + 0.04, rtToSeconds(w.end));
          const txt = w.word.trim();
          if (!txt) continue;
          const prev = groups[groups.length - 1];
          // Keep standalone punctuation attached to the preceding group instead of emitting blank caption clips
          if (!txt.replace(/[，。！？、；：,.!?;:\s]+/g, '')) {
            if (prev) { prev.text += txt; prev.end = we; }
            continue;
          }
          const gap = prev ? ws - prev.end : 0;
          const breaksPunct = prev
            ? (/[。！？!?；;]$/.test(prev.text) || (/[，,、]$/.test(prev.text) && prev.text.length >= 6))
            : false;
          const midNumber = prev ? (/\d$/.test(prev.text) && /^\d/.test(txt)) : false;
          if (!prev || gap > maxGap || breaksPunct || (!midNumber && (prev.text + txt).length > maxChars)) {
            groups.push({ text: txt, start: ws, end: we });
          } else {
            // Avoid splitting Chinese years like "20" + "25" with a space; only space ASCII letter runs
            const needsSpace = /^[A-Za-z]/.test(txt) && /[A-Za-z]$/.test(prev.text);
            prev.text = needsSpace ? `${prev.text} ${txt}` : `${prev.text}${txt}`;
            prev.end = we;
          }
        }

        const createdIds: string[] = [];
        const cleanGroups = groups
          .map((g) => ({ ...g, text: g.text.replace(/^[，。；、,.;\s]+|[，。；、,.;\s]+$/g, '') }))
          .filter((g) => g.text.length > 0);
        for (let gi = 0; gi < cleanGroups.length; gi++) {
          const g = cleanGroups[gi]!;
          const hostStart = hostClip ? rtToSeconds(hostClip.start) : 0;
          const hostEnd = hostClip ? rtToSeconds(clipEnd(hostClip)) : Infinity;
          const tStart = toTimelineSec(g.start);
          const tEnd = toTimelineSec(g.end);
          if (hostClip && (tEnd <= hostStart || tStart >= hostEnd)) continue;
          const clampedStart = Math.max(hostStart, tStart);
          const clampedEnd = Math.min(hostEnd, tEnd);
          if (clampedEnd - clampedStart < 0.08) continue;
          const nextStart = gi + 1 < cleanGroups.length ? Math.max(clampedStart + 0.08, toTimelineSec(cleanGroups[gi + 1]!.start)) : hostEnd;
          const rawDur = Math.min(nextStart - clampedStart, hostEnd - clampedStart, Math.max(0.2, clampedEnd - clampedStart));
          const dur = Math.max(0.08, rawDur);
          const cleanText = g.text;
          const clip: Clip = {
            id: makeId('clip'),
            trackId,
            name: cleanText.slice(0, 16) || '字幕',
            kind: 'text',
            start: rtFromSeconds(clampedStart, rate),
            duration: rtFromSeconds(dur, rate),
            sourceIn: rt(0, rate),
            speed: 1,
            reverse: false,
            freezeFrame: false,
            transform: { ...defaultTransform(), y: 0.36 },
            chromaKey: defaultChromaKey(),
            mask: defaultMask(),
            color: defaultColor(),
            audio: { ...defaultAudio(rate), muted: true },
            text: { ...defaultTextStyle(cleanText), ...styleOverride, content: cleanText },
            textRole: 'subtitle',
            keyframes: {},
            tags: ['subtitle', 'asr'],
          };
          project.clips.push(clip);
          createdIds.push(clip.id);
        }
        return { type: cmd.type, ok: true, message: `Generated ${createdIds.length} subtitle clip(s) from "${asset.name}".`, createdIds, data: { count: createdIds.length } };
      }

      case 'cut_transcript_words': {
        const assetId = typeof cmd.assetId === 'string' ? cmd.assetId : '';
        const asset = project.assets.find((a) => a.id === assetId);
        if (!asset) throw new CommandFailure({ code: 'ASSET_NOT_FOUND', message: `Asset "${assetId}" not found.` });
        const ids = new Set(Array.isArray(cmd.wordIds) ? cmd.wordIds.filter((x): x is string => typeof x === 'string') : []);
        if (ids.size === 0) throw new CommandFailure({ code: 'INVALID_PARAM', message: 'Missing non-empty "wordIds" array.' });
        const pad = Math.max(0, Number(cmd.padSeconds ?? 0.04));
        const ripple = cmd.ripple !== false;

        const targetWords = asset.transcript.filter((w) => ids.has(w.id));
        if (targetWords.length === 0) {
          return { type: cmd.type, ok: true, message: 'No matching transcript words found.', data: { removedWords: 0, removedSeconds: 0 } };
        }
        // Merge overlapping cut ranges in source time
        const rawCuts = targetWords
          .map((w) => ({ start: Math.max(0, rtToSeconds(w.start) - pad), end: rtToSeconds(w.end) + pad }))
          .sort((a, b) => a.start - b.start);
        const cuts: Array<{ start: number; end: number }> = [];
        for (const c of rawCuts) {
          const last = cuts[cuts.length - 1];
          if (last && c.start <= last.end + 0.05) last.end = Math.max(last.end, c.end);
          else cuts.push({ ...c });
        }
        asset.transcript = asset.transcript.filter((w) => !ids.has(w.id));

        const hostClips = project.clips.filter((c) => c.assetId === asset.id);
        let removedSec = 0;
        const createdIds: string[] = [];
        for (const clip of hostClips) {
          const tr = project.tracks.find((t) => t.id === clip.trackId);
          if (tr?.locked) continue;
          const cSrcStart = rtToSeconds(clip.sourceIn);
          const cSrcEnd = cSrcStart + rtToSeconds(clip.duration) * clip.speed;
          const overlapping = cuts.filter((s) => s.end > cSrcStart && s.start < cSrcEnd);
          if (overlapping.length === 0) continue;

          const kept: Array<{ start: number; end: number }> = [];
          let cursor = cSrcStart;
          for (const cut of overlapping) {
            const cs = Math.max(cSrcStart, cut.start);
            const ce = Math.min(cSrcEnd, cut.end);
            if (cs > cursor + 0.04) kept.push({ start: cursor, end: cs });
            cursor = Math.max(cursor, ce);
          }
          if (cSrcEnd > cursor + 0.04) kept.push({ start: cursor, end: cSrcEnd });

          const originalEnd = clipEnd(clip);
          project.clips = project.clips.filter((c) => c.id !== clip.id);
          let timelineCursor = rtToSeconds(clip.start);
          const localCreated: string[] = [];
          for (let i = 0; i < kept.length; i++) {
            const seg = kept[i]!;
            const segDur = (seg.end - seg.start) / clip.speed;
            const nc: Clip = structuredClone(clip);
            nc.id = makeId('clip');
            nc.name = kept.length > 1 ? `${clip.name} [${i + 1}]` : clip.name;
            nc.sourceIn = rtFromSeconds(seg.start, rate);
            nc.start = rtFromSeconds(ripple ? timelineCursor : rtToSeconds(clip.start) + (seg.start - cSrcStart) / clip.speed, rate);
            nc.duration = rtFromSeconds(segDur, rate);
            project.clips.push(nc);
            createdIds.push(nc.id);
            localCreated.push(nc.id);
            timelineCursor += segDur;
          }
          const deltaRemoved = rtToSeconds(clip.duration) - (timelineCursor - rtToSeconds(clip.start));
          if (deltaRemoved > 0) {
            removedSec += deltaRemoved;
            if (ripple) {
              const delta = rtFromSeconds(-deltaRemoved, rate);
              for (const other of project.clips) {
                if (!localCreated.includes(other.id) && other.trackId === clip.trackId && other.start.value >= originalEnd.value - 1) {
                  other.start = rtClampZero(rtAdd(other.start, delta));
                }
              }
            }
          }
        }
        return {
          type: cmd.type,
          ok: true,
          message: `Removed ${targetWords.length} word(s) (-${removedSec.toFixed(2)}s across ${hostClips.length} clip(s)).`,
          createdIds,
          data: { removedWords: targetWords.length, removedSeconds: Number(removedSec.toFixed(3)), cutCount: cuts.length },
        };
      }

      case 'set_clip_flags': {
        const clip = findClip(project, cmd.clipId);
        if (typeof cmd.disabled === 'boolean') clip.disabled = cmd.disabled;
        if (cmd.colorLabel === null || cmd.colorLabel === '') clip.colorLabel = undefined;
        else if (typeof cmd.colorLabel === 'string') clip.colorLabel = cmd.colorLabel.trim();
        if (cmd.textRole === 'subtitle' || cmd.textRole === 'title') {
          clip.textRole = cmd.textRole;
          clip.tags = clip.tags.filter((t) => t !== 'subtitle' && t !== 'title');
          clip.tags.push(cmd.textRole);
        } else if (cmd.textRole === null) {
          clip.textRole = undefined;
        }
        return {
          type: cmd.type,
          ok: true,
          message: `Updated flags on clip "${clip.name}".`,
          affectedIds: [clip.id],
          data: { disabled: Boolean(clip.disabled), colorLabel: clip.colorLabel ?? null, textRole: clip.textRole ?? null },
        };
      }

      case 'apply_subtitle_style_all': {
        const src = typeof cmd.sourceClipId === 'string' && cmd.sourceClipId ? findClip(project, cmd.sourceClipId) : undefined;
        const stylePatch: Partial<TextStyle> = {};
        if (src?.text) {
          const { content: _keep, ...rest } = src.text;
          Object.assign(stylePatch, rest);
        }
        if (cmd.text && typeof cmd.text === 'object') {
          const { content: _keep2, ...rest2 } = cmd.text as Partial<TextStyle>;
          Object.assign(stylePatch, rest2);
        }
        const targets = getSubtitleClips(project, true);
        for (const c of targets) {
          if (!c.text) continue;
          c.text = { ...c.text, ...stylePatch, content: c.text.content };
          if (typeof cmd.y === 'number') c.transform.y = cmd.y;
          if (typeof cmd.x === 'number') c.transform.x = cmd.x;
          if (typeof cmd.scaleX === 'number') c.transform.scaleX = cmd.scaleX;
          if (typeof cmd.scaleY === 'number') c.transform.scaleY = cmd.scaleY;
        }
        return {
          type: cmd.type,
          ok: true,
          message: `Applied subtitle style to ${targets.length} subtitle clip(s).`,
          affectedIds: targets.map((c) => c.id),
          data: { count: targets.length },
        };
      }

      case 'resolve_overlaps': {
        const targetTrackIds = typeof cmd.trackId === 'string' && cmd.trackId
          ? [cmd.trackId]
          : project.tracks.map((t) => t.id);
        let movedCount = 0;
        const movedIds: string[] = [];
        for (const tid of targetTrackIds) {
          const tr = project.tracks.find((t) => t.id === tid);
          if (!tr) continue;
          const isSubTr = tr.id === 'trk_t1' || SUBTITLE_TRACK_RE.test(tr.name);
          const onTrack = project.clips
            .filter((c) => c.trackId === tid)
            .sort((a, b) => {
              if (isSubTr) {
                // Keep shorter / explicit subtitle clips on the subtitle track; eject long banners
                const aScore = (a.textRole === 'subtitle' || a.tags.includes('subtitle')) ? 0 : rtToSeconds(a.duration) > 12 ? 2 : 1;
                const bScore = (b.textRole === 'subtitle' || b.tags.includes('subtitle')) ? 0 : rtToSeconds(b.duration) > 12 ? 2 : 1;
                if (aScore !== bScore) return aScore - bScore;
              }
              if (a.start.value !== b.start.value) return a.start.value - b.start.value;
              return a.duration.value - b.duration.value;
            });
          const kept: Array<{ s: number; e: number }> = [];
          for (const clip of onTrack) {
            const s = rtToSeconds(clip.start);
            const e = rtToSeconds(clipEnd(clip));
            const collides = kept.some((k) => s < k.e - 0.005 && e > k.s + 0.005);
            if (!collides) {
              kept.push({ s, e });
              continue;
            }
            // Prefer an existing empty compatible track (non-subtitle for banners), else add a new track
            const candidates = project.tracks.filter(
              (t) => t.id !== tid && isClipCompatibleWithTrack(clip.kind, t.kind)
                && !(isSubTr && (t.id === 'trk_t1' || SUBTITLE_TRACK_RE.test(t.name))),
            );
            const fitTrack = candidates.find((t) =>
              !project.clips.some((x) => x.trackId === t.id && s < rtToSeconds(clipEnd(x)) - 0.005 && e > rtToSeconds(x.start) + 0.005),
            );
            if (fitTrack) {
              clip.trackId = fitTrack.id;
            } else {
              const kindTracks = project.tracks.filter((t) => t.kind === tr.kind).length;
              const newTr = {
                id: makeId('trk'),
                kind: tr.kind,
                name: `${tr.kind === 'text' ? '文本' : tr.kind === 'audio' ? '音频' : tr.kind === 'effect' ? '特效' : '画面'} ${kindTracks + 1}`,
                order: Math.max(0, ...project.tracks.filter((t) => t.kind === tr.kind).map((t) => t.order)) + 1,
                muted: false,
                locked: false,
                hidden: false,
              };
              project.tracks.push(newTr);
              clip.trackId = newTr.id;
            }
            movedCount++;
            movedIds.push(clip.id);
          }
        }
        return {
          type: cmd.type,
          ok: true,
          message: movedCount > 0 ? `Separated ${movedCount} overlapping clip(s) onto clean tracks.` : 'No overlapping clips found.',
          affectedIds: movedIds,
          data: { movedCount },
        };
      }

      case 'relink_asset': {
        const assetId = typeof cmd.assetId === 'string' ? cmd.assetId : '';
        const newPath = typeof cmd.path === 'string' ? cmd.path.trim() : '';
        const asset = project.assets.find((a) => a.id === assetId);
        if (!asset) throw new CommandFailure({ code: 'ASSET_NOT_FOUND', message: `Asset "${assetId}" not found.` });
        if (!newPath) throw new CommandFailure({ code: 'INVALID_PATH', message: 'Relink path cannot be empty.' });
        const prevPath = asset.path;
        asset.path = newPath;
        return {
          type: cmd.type,
          ok: true,
          message: `Relinked "${asset.name}" to ${newPath}.`,
          affectedIds: [asset.id],
          data: { prevPath, path: newPath },
        };
      }

      case 'remove_filler_words': {
        const assetId = typeof cmd.assetId === 'string' ? cmd.assetId : '';
        const asset = project.assets.find((a) => a.id === assetId);
        if (!asset) throw new CommandFailure({ code: 'ASSET_NOT_FOUND', message: `Asset "${assetId}" not found.` });
        const defaultFillers = ['嗯', '啊', '呃', '额', '哦', '那个', '就是', '然后', 'uh', 'um', 'er', 'ah'];
        const list = Array.isArray(cmd.fillers) && cmd.fillers.length > 0
          ? cmd.fillers.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
          : defaultFillers;
        const matched = asset.transcript.filter((w) => {
          const clean = w.word.trim().toLowerCase().replace(/[，。！？、,.!?\s]+/g, '');
          return list.includes(clean);
        });
        if (cmd.previewOnly || matched.length === 0) {
          return {
            type: cmd.type,
            ok: true,
            message: `Found ${matched.length} filler word(s) in "${asset.name}".`,
            data: { count: matched.length, wordIds: matched.map((w) => w.id), words: matched.map((w) => ({ id: w.id, word: w.word, startSeconds: rtToSeconds(w.start) })) },
          };
        }
        return executeCommand(project, {
          type: 'cut_transcript_words',
          assetId,
          wordIds: matched.map((w) => w.id),
          padSeconds: cmd.padSeconds ?? 0.03,
          ripple: cmd.ripple !== false,
        });
      }

      default: {
        const close = COMMAND_SCHEMAS.find((c) => c.type.includes(String(cmd.type).split('_')[0] ?? ''));
        throw new CommandFailure({
          code: 'UNKNOWN_COMMAND',
          message: `Unknown command type "${String(cmd.type)}".`,
          hint: close ? `Did you mean "${close.type}"? Call command_schema() to list all commands.` : 'Call command_schema() to list all commands.',
          suggestedCommand: close?.type,
        });
      }
    }
  } catch (err) {
    if (err instanceof CommandFailure) {
      return { type: cmd.type, ok: false, message: err.detail.message, error: err.detail };
    }
    return {
      type: cmd.type,
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      error: { code: 'COMMAND_ERROR', message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export function registerAsset(project: CutroomProject, asset: MediaAsset): void {
  const existing = project.assets.findIndex((a) => a.path === asset.path);
  if (existing >= 0) project.assets[existing] = asset;
  else project.assets.push(asset);
}
