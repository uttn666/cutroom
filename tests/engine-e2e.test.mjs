import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { EditorSession, createEmptyProject, registerAsset } from '../packages/core/dist/index.js';
import {
  analyzeMedia,
  exportProject,
  getFfmpegPath,
  inspectFrames,
  probeMedia,
  runBin,
  runSandboxScript,
} from '../packages/engine/dist/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const FIX_DIR = path.join(ROOT, '.cache', 'test-fixtures');
fs.mkdirSync(FIX_DIR, { recursive: true });

const sampleVideo = path.join(FIX_DIR, 'sample_video.mp4');
const sampleBgm = path.join(FIX_DIR, 'sample_bgm.wav');
const outMp4 = path.join(FIX_DIR, 'exported.mp4');
const mcpProj = path.join(FIX_DIR, 'mcp_test.cutroom.json');

test('FFmpeg pipeline: generate, probe, analyze, inspect, sandbox, export MP4+SRT', async () => {
  // Generate 4s synthetic video with a scene change at 2s and audio tone + silence
  const g1 = await runBin(getFfmpegPath(), [
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'color=c=0x1e40af:s=640x360:r=25:d=2',
    '-f', 'lavfi', '-i', 'color=c=0x059669:s=640x360:r=25:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=0.8',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2.0',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a][3:a][4:a]concat=n=3:v=0:a=1[a]',
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    sampleVideo,
  ], { timeoutMs: 30000 });
  assert.equal(g1.code, 0, g1.stderr);

  const g2 = await runBin(getFfmpegPath(), [
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'sine=frequency=220:duration=4',
    '-ar', '44100', '-ac', '2', sampleBgm,
  ], { timeoutMs: 20000 });
  assert.equal(g2.code, 0, g2.stderr);

  const vAsset = await probeMedia(sampleVideo);
  const aAsset = await probeMedia(sampleBgm);
  assert.equal(vAsset.kind, 'video');
  assert.equal(vAsset.width, 640);
  assert.equal(vAsset.hasAudio, true);
  assert.equal(aAsset.kind, 'audio');

  // Analyze silence, scene change, beats, LUFS
  const analysis = await analyzeMedia(vAsset, { silenceMinSec: 0.4, sceneThreshold: 0.25, waveformBins: 40 });
  assert.ok(analysis.silenceCount >= 1, 'Expected silence detection >= 1');
  assert.ok(analysis.sceneCount >= 2, 'Expected scene cut detection >= 2');
  assert.ok(typeof analysis.integratedLufs === 'number');
  assert.equal(analysis.waveformPeaks.length, 40);

  // Build project & dispatch edits
  const session = new EditorSession(createEmptyProject('E2E成片测试', { width: 640, height: 360, fps: 25 }));
  registerAsset(session.project, vAsset);
  registerAsset(session.project, aAsset);
  const res = session.dispatch([
    { type: 'add_clip', trackId: 'trk_v1', assetId: vAsset.id, start: 0, duration: 3, voiceRole: 'dialogue' },
    { type: 'add_clip', trackId: 'trk_a2', assetId: aAsset.id, start: 0, duration: 3.5, voiceRole: 'bgm' },
    { type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 0.3, duration: 2.2, text: 'Cutroom 实测成片' },
    { type: 'duck_bgm_under_voice', bgmVolume: 0.15, normalVolume: 0.6 },
  ]);
  assert.equal(res.ok, true);
  const vidClipId = res.results[0].createdIds[0];
  session.dispatch([
    { type: 'set_color', clipId: vidClipId, color: { contrast: 0.2, saturation: 0.25, vibrance: 0.15, fade: 0.08, grain: 0.08, hsl: { blue: { h: 0.25, s: 0.3, l: 0.05 } }, curves: { l: [[0, 0], [0.5, 0.58], [1, 1]] }, wheels: { shadows: [0.05, 0, -0.05], midtones: [0, 0, 0], highlights: [0, 0, 0], offset: [0, 0, 0], intensity: 0.8 } } },
    { type: 'set_speed', clipId: vidClipId, speed: 1, speedCurve: 'bullet' },
    { type: 'set_transform', clipId: vidClipId, transform: { cornerRadii: [0.18, 0.04, 0.12, 0.0], blendMode: 'linear-burn' } },
    { type: 'set_animation', clipId: vidClipId, animation: { in: 'pop', inDuration: 0.3, out: 'zoom-out', outDuration: 0.3, combo: 'pulse' } },
    { type: 'set_transition', clipId: vidClipId, side: 'in', transitionType: 'wipe-left', duration: 0.3 },
    { type: 'set_mask', clipId: vidClipId, mask: { enabled: true, shape: 'rect', x: 0.5, y: 0.5, width: 0.85, height: 0.85, roundness: 0.3, rotation: 15, feather: 0.03 } },
    { type: 'add_mask', clipId: vidClipId, mask: { shape: 'star', x: 0.5, y: 0.5, width: 0.8, height: 0.8, feather: 0.04 } },
    { type: 'add_mask', clipId: vidClipId, mask: { shape: 'text', text: 'CUT', x: 0.5, y: 0.5, width: 0.9, height: 0.9, feather: 0.02 } },
    { type: 'add_adjustment_layer', start: 0.2, duration: 1.5, color: { brightness: 0.05, contrast: 0.12 } },
    { type: 'set_stabilize', clipId: vidClipId, enabled: true, level: 'low' },
    { type: 'set_audio', clipId: vidClipId, audio: { loudnessNormalize: true, audioFx: 'clear-voice' } },
  ]);

  // Sandbox script check (bulk edit + security isolation)
  const badSb = runSandboxScript(session, 'return typeof require;');
  assert.equal(badSb.returnValue, 'undefined');
  const goodSb = runSandboxScript(session, `
    for (const c of project.clips) {
      if (c.kind === 'text') dispatch({ type: 'set_text', clipId: c.id, text: { color: '#FACC15' } });
    }
    return project.clips.length;
  `);
  assert.equal(goodSb.ok, true);
  assert.equal(goodSb.commandCount, 1);

  // Frame inspection: contact sheet + effect-diff
  const sheet = await inspectFrames(session.project, FIX_DIR, { mode: 'contact-sheet', count: 4, rangeStart: 0, rangeEnd: 3 });
  assert.equal(sheet.imagePaths.length, 1);
  assert.ok(fs.existsSync(sheet.imagePaths[0]));

  const diff = await inspectFrames(session.project, FIX_DIR, { mode: 'effect-diff', timestamps: [0.5] });
  assert.equal(diff.imagePaths.length, 1);
  assert.ok(fs.existsSync(diff.imagePaths[0]));

  // Export real MP4 + SRT
  const exported = await exportProject(session.project, {
    outputPath: outMp4,
    codec: 'h264',
    crf: 26,
    burnSubtitles: true,
    exportSrt: true,
  });
  assert.ok(exported.bytes > 5000, `Expected non-empty MP4, got ${exported.bytes}`);
  assert.ok(fs.existsSync(exported.srtPath));

  const probedOut = await probeMedia(outMp4);
  assert.equal(probedOut.kind, 'video');
  assert.equal(probedOut.hasAudio, true);
  assert.ok(probedOut.duration.value / probedOut.duration.rate >= 3.0);
});

test('MCP stdio server exposes 24 high-cohesion tools and edits project in headless mode', async () => {
  if (fs.existsSync(mcpProj)) fs.unlinkSync(mcpProj);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'packages', 'mcp', 'dist', 'server.js'), '--project', mcpProj, '--headless'],
  });
  const client = new Client({ name: 'cutroom-test', version: '0.1.0' });
  await client.connect(transport);

  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 24);
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes('dispatch_commands'));
    assert.ok(names.includes('inspect_frames'));
    assert.ok(names.includes('begin_edit_session'));
    assert.ok(names.includes('manage_personal_presets'));
    assert.ok(names.includes('manage_drafts'));
    assert.ok(names.includes('transcribe_media'));
    assert.ok(names.includes('cutout_media'));
    assert.ok(names.includes('separate_audio'));
    assert.ok(names.includes('denoise_audio'));
    assert.ok(names.includes('interpolate_video'));
    assert.ok(names.includes('byok_ai'));
    assert.ok(names.includes('ai_status'));

    const presetsRes = await client.callTool({ name: 'manage_personal_presets', arguments: { action: 'list' } });
    const parsedPresets = JSON.parse(presetsRes.content[0].text);
    assert.equal(parsedPresets.ok, true);
    assert.ok(Array.isArray(parsedPresets.presets));

    const draftsRes = await client.callTool({ name: 'manage_drafts', arguments: { action: 'list' } });
    const parsedDrafts = JSON.parse(draftsRes.content[0].text);
    assert.equal(parsedDrafts.ok, true);
    assert.ok(Array.isArray(parsedDrafts.drafts));

    const aiRes = await client.callTool({ name: 'ai_status', arguments: {} });
    const parsedAi = JSON.parse(aiRes.content[0].text);
    assert.equal(parsedAi.packs.length, 6);
    assert.ok(path.resolve(parsedAi.modelsDir).toLowerCase().startsWith(path.resolve(ROOT).toLowerCase() + path.sep));
    // Verify pack readiness strictly only when the optional pack is actually installed locally
    for (const id of ['deepfilternet', 'practical-rife']) {
      const pack = parsedAi.packs.find((p) => p.id === id);
      assert.ok(pack && ['ready', 'missing_model', 'missing_pkg'].includes(pack.status));
    }

    const byokRes = await client.callTool({ name: 'byok_ai', arguments: { action: 'status' } });
    const parsedByok = JSON.parse(byokRes.content[0].text);
    assert.equal(parsedByok.ok, true);
    assert.equal('apiKey' in parsedByok.config, false, 'Raw API key must never leak');

    const sum = await client.callTool({ name: 'project_summary', arguments: {} });
    const parsedSum = JSON.parse(sum.content[0].text);
    assert.equal(parsedSum.mode.mode, 'headless');

    const added = await client.callTool({
      name: 'dispatch_commands',
      arguments: {
        label: 'MCP 写入测试',
        commands: [{ type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 0, duration: 2, text: 'Hello MCP' }],
      },
    });
    const parsedAdd = JSON.parse(added.content[0].text);
    assert.equal(parsedAdd.ok, true);
    assert.equal(parsedAdd.revision, 1);
    assert.ok(fs.existsSync(mcpProj));

    // Staged inspect_frames({ editSessionId }) renders uncommitted draft and rejects invalid session IDs
    const beg = JSON.parse((await client.callTool({ name: 'begin_edit_session', arguments: { label: '暂存检查' } })).content[0].text);
    assert.ok(beg.id);
    const stageAdd = JSON.parse((await client.callTool({
      name: 'dispatch_commands',
      arguments: {
        editSessionId: beg.id,
        commands: [{ type: 'add_clip', kind: 'text', start: 2, duration: 2, text: 'STAGED ONLY' }],
      },
    })).content[0].text);
    assert.equal(stageAdd.ok, true);
    const stagedInspect = await client.callTool({
      name: 'inspect_frames',
      arguments: { editSessionId: beg.id, timestamps: [2.5], mode: 'single', composite: true, maxWidth: 640, includeImage: false },
    });
    assert.equal(stagedInspect.isError ?? false, false);
    const stagedMeta = JSON.parse(stagedInspect.content[0].text);
    assert.ok(stagedMeta.imagePaths.length === 1 && fs.existsSync(stagedMeta.imagePaths[0]));
    const countBright = (imgPath) => {
      const rgb = execFileSync(getFfmpegPath(), ['-v', 'error', '-i', imgPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 5 * 1024 * 1024 });
      let n = 0;
      for (let i = 0; i < rgb.length; i += 3) if (rgb[i] + rgb[i + 1] + rgb[i + 2] > 300) n++;
      return n;
    };
    const stagedBright = countBright(stagedMeta.imagePaths[0]);
    assert.ok(stagedBright > 100, `Staged inspect frame should render staged text pixels, got ${stagedBright}`);

    const liveAfterStage = JSON.parse((await client.callTool({
      name: 'inspect_frames',
      arguments: { timestamps: [2.5], mode: 'single', composite: true, maxWidth: 640, includeImage: false },
    })).content[0].text);
    assert.equal(countBright(liveAfterStage.imagePaths[0]), 0, 'Live timeline must stay untouched before commit');

    const badInspect = await client.callTool({
      name: 'inspect_frames',
      arguments: { editSessionId: 'es_missing_id', timestamps: [0.5], mode: 'single', includeImage: false },
    });
    assert.equal(badInspect.isError, true);
  } finally {
    await client.close();
  }
});
