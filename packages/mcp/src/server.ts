#!/usr/bin/env node
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CutroomBackend } from './adapter.js';
import type { InspectResult } from '@cutroom/engine';

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined;
}

const backend = new CutroomBackend({
  projectPath: parseArg('--project'),
  forceHeadless: process.argv.includes('--headless'),
});

const server = new McpServer({
  name: 'cutroom',
  version: '0.5.0',
});

function jsonText(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function errText(err: unknown) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
  };
}

// 1. project_summary
server.tool(
  'project_summary',
  'Get lightweight overview of the active Cutroom project (tracks, assets, presets, open TODO markers, duration, lint summary, and execution mode). Always call this first instead of dumping raw project JSON.',
  {},
  async () => {
    try {
      const mode = backend.getMode();
      const summary = await backend.invoke('project_summary');
      return jsonText({ mode, summary });
    } catch (e) { return errText(e); }
  },
);

// 2. timeline_window
server.tool(
  'timeline_window',
  'Read clips and markers within a specific time window (progressive disclosure to keep context small).',
  {
    startSeconds: z.number().default(0),
    endSeconds: z.number().default(60),
    detail: z.enum(['coarse', 'full']).default('coarse'),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('timeline_window', params)); } catch (e) { return errText(e); }
  },
);

// 3. editor_context
server.tool(
  'editor_context',
  'Inspect current Studio session state: playhead position, selected clip IDs, and visible layered clips at the playhead.',
  {},
  async () => {
    try { return jsonText(await backend.invoke('editor_context')); } catch (e) { return errText(e); }
  },
);

// 4. search_media_and_transcript
server.tool(
  'search_media_and_transcript',
  'Search clips, imported assets, scene labels, transcript words, markers, or saved presets ("我的预设").',
  {
    query: z.string().default(''),
    scope: z.enum(['all', 'clips', 'assets', 'transcript', 'markers', 'presets']).default('all'),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('search_media_and_transcript', params)); } catch (e) { return errText(e); }
  },
);

// 5. command_schema
server.tool(
  'command_schema',
  'Look up exact parameter schemas and examples for Cutroom commands (track, clip, transform, mask, chroma, color, audio, text, keyframe, marker, preset, compound, macro).',
  { query: z.string().optional() },
  async (params) => {
    try { return jsonText(await backend.invoke('command_schema', params)); } catch (e) { return errText(e); }
  },
);

// 6. import_media
server.tool(
  'import_media',
  'Probe a local video/audio/image file with ffprobe and import it into the project media pool.',
  {
    path: z.string(),
    tags: z.array(z.string()).optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('import_media', params)); } catch (e) { return errText(e); }
  },
);

// 7. dispatch_commands
server.tool(
  'dispatch_commands',
  'Execute one or more unified Cutroom commands (same command bus used by the GUI). Supports dryRun, optimistic lock expectedRevision, isolated editSessionId, and returns structured diff + deterministic lint report.',
  {
    commands: z.array(z.record(z.unknown())).min(1),
    label: z.string().optional(),
    dryRun: z.boolean().optional(),
    expectedRevision: z.number().optional(),
    editSessionId: z.string().optional(),
    stopOnError: z.boolean().optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('dispatch_commands', params)); } catch (e) { return errText(e); }
  },
);

// 8. run_sandbox_script
server.tool(
  'run_sandbox_script',
  'Run restricted JavaScript inside a safe VM sandbox (no fs/net/require, 3s timeout) with read-only `project` snapshot and `dispatch(cmd)` to queue bulk timeline edits in 1 call.',
  {
    code: z.string(),
    label: z.string().optional(),
    dryRun: z.boolean().optional(),
    editSessionId: z.string().optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('run_sandbox_script', params)); } catch (e) { return errText(e); }
  },
);

// 9. begin_edit_session
server.tool(
  'begin_edit_session',
  'Start an isolated draft sandbox session before large edits. Supports reuseExisting for reconnect safety and manual/auto approval.',
  {
    label: z.string().optional(),
    approvalMode: z.enum(['manual', 'auto']).default('manual'),
    reuseExisting: z.boolean().default(true),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('begin_edit_session', params)); } catch (e) { return errText(e); }
  },
);

// 10. review_edit_session
server.tool(
  'review_edit_session',
  'Inspect, commit (atomically as 1 single Undo node), or discard an isolated edit session.',
  {
    editSessionId: z.string(),
    decision: z.enum(['inspect', 'commit', 'discard']).default('inspect'),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('review_edit_session', params)); } catch (e) { return errText(e); }
  },
);

// 11. undo_redo
server.tool(
  'undo_redo',
  'Undo or redo the latest action on the shared human+agent history stack.',
  { action: z.enum(['undo', 'redo']).default('undo') },
  async (params) => {
    try { return jsonText(await backend.invoke('undo_redo', params)); } catch (e) { return errText(e); }
  },
);

// 12. inspect_frames
server.tool(
  'inspect_frames',
  'Non-intrusively extract frames (<=9) as a single frame, contact-sheet collage, or bypassed-vs-applied effect diff (<=4 pairs) without moving the UI playhead.',
  {
    assetId: z.string().optional(),
    timestamps: z.array(z.number()).optional(),
    rangeStart: z.number().optional(),
    rangeEnd: z.number().optional(),
    count: z.number().int().min(1).max(9).optional(),
    mode: z.enum(['single', 'contact-sheet', 'effect-diff']).default('contact-sheet'),
    maxWidth: z.number().int().min(160).max(1280).optional(),
    composite: z.boolean().default(true),
    includeImage: z.boolean().default(true),
    editSessionId: z.string().optional().describe('Inspect an uncommitted staged edit session draft instead of the committed timeline.'),
  },
  async (params) => {
    try {
      const res = await backend.invoke<InspectResult>('inspect_frames', params);
      const sendFrames = params.includeImage !== false && process.env.CUTROOM_SEND_FRAMES !== '0';
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
        { type: 'text', text: JSON.stringify(res, null, 2) },
      ];
      if (sendFrames) {
        for (const p of res.imagePaths) {
          if (fs.existsSync(p)) {
            content.push({
              type: 'image',
              data: fs.readFileSync(p).toString('base64'),
              mimeType: p.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
            });
          }
        }
      }
      return { content };
    } catch (e) { return errText(e); }
  },
);

// 13. analyze_media
server.tool(
  'analyze_media',
  'Run local FFmpeg analysis on an imported asset: silence intervals, scene cut detection, beat/onset estimation, and EBU R128 integrated LUFS loudness.',
  {
    assetId: z.string(),
    detectSilence: z.boolean().default(true),
    detectScenes: z.boolean().default(true),
    detectBeats: z.boolean().default(true),
    measureLoudness: z.boolean().default(true),
    silenceNoiseDb: z.number().optional(),
    silenceMinSec: z.number().optional(),
    sceneThreshold: z.number().optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('analyze_media', params)); } catch (e) { return errText(e); }
  },
);

// 14. audit_timeline
server.tool(
  'audit_timeline',
  'Run deterministic timeline lint checks (black gaps, short cuts, missing media, source overrun, caption overlap/length, audio clipping risk, unducked BGM, open TODO markers).',
  {},
  async () => {
    try { return jsonText(await backend.invoke('audit_timeline')); } catch (e) { return errText(e); }
  },
);

// 15. export_project
server.tool(
  'export_project',
  'Render the timeline to MP4 (H.264/HEVC/AV1, no watermark, no resolution/fps lock), optional audio-only or SRT sidecar export.',
  {
    outputPath: z.string().optional(),
    codec: z.enum(['h264', 'hevc', 'av1']).default('h264'),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().optional(),
    crf: z.number().int().min(0).max(51).optional(),
    burnSubtitles: z.boolean().default(true),
    exportSrt: z.boolean().default(false),
    srtTrackId: z.string().optional().describe('Optional text trackId to export into the sidecar .srt; defaults to subtitle-tagged clips / subtitle tracks only.'),
    audioOnly: z.boolean().default(false),
    rangeStart: z.number().optional(),
    rangeEnd: z.number().optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('export_project', params)); } catch (e) { return errText(e); }
  },
);

// 16. manage_personal_presets (Option B physical slicing global library)
server.tool(
  'manage_personal_presets',
  'Search, physically slice-save (FFmpeg Option B, SHA-256 dedup), apply/insert, or delete global reusable Personal Presets ("个人预设", e.g. anime reaction clips across drafts).',
  {
    action: z.enum(['list', 'save_slice', 'apply', 'delete']).default('list'),
    query: z.string().optional(),
    presetId: z.string().optional(),
    clipId: z.string().optional(),
    name: z.string().optional(),
    kind: z.enum(['compound', 'text', 'color', 'effect', 'audio']).optional(),
    folderId: z.string().nullable().optional(),
    tags: z.array(z.string()).optional(),
    description: z.string().optional(),
    startSeconds: z.number().optional(),
    targetTrackId: z.string().optional(),
    clipIds: z.array(z.string()).optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('manage_personal_presets', params)); } catch (e) { return errText(e); }
  },
);

// 17. manage_drafts (multi-draft switcher)
server.tool(
  'manage_drafts',
  'List, create, open/switch, or duplicate local .cutroom.json drafts in E:\\Cutroom\\data\\projects\\ (live-switches open Studio UI in window mode).',
  {
    action: z.enum(['list', 'create', 'open', 'duplicate']).default('list'),
    draftId: z.string().optional(),
    name: z.string().optional(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().optional(),
    folderId: z.string().nullable().optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('manage_drafts', params)); } catch (e) { return errText(e); }
  },
);

// 18. transcribe_media (offline faster-whisper ASR + filler cut + subtitles)
server.tool(
  'transcribe_media',
  'Run offline faster-whisper ASR (CPU int8, zero cloud/VIP, zero C: writes) with word-level timestamps, optional anime hotwords, auto filler-word removal, and auto subtitle track creation.',
  {
    assetId: z.string(),
    model: z.string().optional(),
    language: z.string().optional(),
    hotwords: z.string().optional(),
    autoRemoveFillers: z.boolean().default(false),
    autoSubtitles: z.boolean().default(true),
    maxChars: z.number().int().min(4).max(60).optional(),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('transcribe_media', params)); } catch (e) { return errText(e); }
  },
);

// 19. cutout_media (local ISNet-Anime ONNX character/meme matting)
server.tool(
  'cutout_media',
  'Cut out an anime character or meme from an image clip or video frame into a transparent RGBA PNG using local ISNet-Anime ONNX (Apache-2.0, zero VIP), optionally placing it onto the PIP track.',
  {
    clipId: z.string(),
    frameTimeSeconds: z.number().optional(),
    feather: z.number().min(0).max(1).optional(),
    edge: z.number().int().min(-10).max(10).optional(),
    placeOnTimeline: z.boolean().default(true),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('cutout_media', params)); } catch (e) { return errText(e); }
  },
);

// 20. ai_status (local runtime & model pack readiness)
server.tool(
  'ai_status',
  'Check local AI runtime readiness (Python, GPU, E:/C: free space, installed packages, cached Whisper/ISNet-Anime models under E:\\Cutroom\\models\\).',
  {},
  async () => {
    try { return jsonText(await backend.invoke('ai_status')); } catch (e) { return errText(e); }
  },
);

// 21. separate_audio (local UVR MDX-Net Kim_Vocal_2 vocal/BGM separation)
server.tool(
  'separate_audio',
  'Split a video/audio clip into separate vocals and instrumental/BGM stereo WAV stems using local Kim_Vocal_2.onnx (MIT, zero VIP, zero C: writes) and place both stems onto audio tracks.',
  { clipId: z.string() },
  async (params) => {
    try { return jsonText(await backend.invoke('separate_audio', params)); } catch (e) { return errText(e); }
  },
);

// 22. denoise_audio (local DeepFilterNet3 ONNX neural speech enhancement)
server.tool(
  'denoise_audio',
  'Suppress background hiss and room noise on a video/audio clip using local DeepFilterNet3 ONNX via deepfilter-stream (MIT/Apache-2.0, zero PyTorch, zero C: writes), outputting a clean 48kHz WAV onto an audio track.',
  {
    clipId: z.string(),
    strength: z.number().min(0).max(1).default(0.85),
    muteOriginal: z.boolean().default(true),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('denoise_audio', params)); } catch (e) { return errText(e); }
  },
);

// 23. interpolate_video (local Practical-RIFE NCNN Vulkan GPU frame interpolation)
server.tool(
  'interpolate_video',
  'Interpolate a video clip (up to 12s) 2x or 4x using local rife-ncnn-vulkan (MIT, Vulkan GPU, zero PyTorch) for smooth slow-motion or higher FPS.',
  {
    clipId: z.string(),
    factor: z.union([z.literal(2), z.literal(4)]).default(2),
    slowMo: z.boolean().default(true),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('interpolate_video', params)); } catch (e) { return errText(e); }
  },
);

// 24. byok_ai (pluggable OpenAI-compatible external model adapter: status / rewrite / vision / tts)
server.tool(
  'byok_ai',
  'Call the user-configured BYOK OpenAI-compatible API (OpenAI / Gemini compat / DeepSeek / Ollama; stored locally in E:\\Cutroom\\data\\byok.json, API key masked). Actions: status | rewrite_text | describe_frame | generate_tts.',
  {
    action: z.enum(['status', 'rewrite_text', 'describe_frame', 'generate_tts']),
    text: z.string().optional(),
    instruction: z.string().optional(),
    clipId: z.string().optional(),
    imagePath: z.string().optional(),
    timeSeconds: z.number().optional(),
    prompt: z.string().optional(),
    voice: z.string().optional(),
    speed: z.number().min(0.25).max(4).optional(),
    startSeconds: z.number().optional(),
    placeOnTimeline: z.boolean().default(true),
  },
  async (params) => {
    try { return jsonText(await backend.invoke('byok_ai', params)); } catch (e) { return errText(e); }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
