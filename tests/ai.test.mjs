import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EditorSession, createEmptyProject, generateHslCubeLutContent, hasHslAdjust, parseCubeLut, registerAsset, rt, rtFromSeconds, rtToSeconds, sampleCubeLut } from '../packages/core/dist/index.js';
import { buildCutroomChildEnv, buildSpeedCurveSegments, getAiStatus, getFfmpegPath, probeMedia, runBin, transcribeAssetWithSidecar } from '../packages/engine/dist/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const FIX_DIR = path.join(ROOT, '.cache', 'ai-test');
fs.mkdirSync(FIX_DIR, { recursive: true });

test('Transcript commands: subtitle grouping, filler preview, and ripple word-cut editing', () => {
  const session = new EditorSession(createEmptyProject('文稿联动测试'));
  const asset = {
    id: 'asset_v1',
    name: 'essay.mp4',
    path: 'E:\\dummy.mp4',
    kind: 'video',
    duration: rtFromSeconds(10),
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
    tags: [],
    scenes: [],
    silences: [],
    beats: [],
    transcript: [
      { id: 'w1', word: '大家', start: rtFromSeconds(0.0), end: rtFromSeconds(0.4) },
      { id: 'w2', word: '好。', start: rtFromSeconds(0.4), end: rtFromSeconds(0.8) },
      { id: 'w3', word: '呃', start: rtFromSeconds(1.3), end: rtFromSeconds(1.7) },
      { id: 'w4', word: '这一幕', start: rtFromSeconds(2.3), end: rtFromSeconds(2.9) },
      { id: 'w5', word: '真强20', start: rtFromSeconds(2.9), end: rtFromSeconds(3.2) },
      { id: 'w6', word: '25年', start: rtFromSeconds(3.2), end: rtFromSeconds(3.5) },
    ],
  };
  registerAsset(session.project, asset);
  session.dispatch([{ type: 'add_clip', trackId: 'trk_v1', assetId: asset.id, start: 0, duration: 5 }]);

  // 1. Convert transcript to grouped subtitle clips
  const subRes = session.dispatch([{ type: 'transcript_to_subtitles', assetId: asset.id, maxChars: 6, maxGapSeconds: 0.45 }]);
  assert.equal(subRes.ok, true);
  assert.ok(subRes.results[0].data.count >= 3);
  const subs = session.project.clips.filter((c) => c.kind === 'text');
  assert.equal(subs[0].text.content, '大家好');
  assert.ok(subs.some((c) => c.text.content.includes('2025年')), `Expected 2025年 to stay unbroken, got ${subs.map((c) => c.text.content).join('|')}`);

  // 2. Preview filler detection without mutating
  const prev = session.dispatch([{ type: 'remove_filler_words', assetId: asset.id, previewOnly: true }]);
  assert.equal(prev.results[0].data.count, 1);
  assert.equal(session.project.assets[0].transcript.length, 6);

  // 3. Real filler cut ripples timeline & removes word from transcript (single undo!)
  const cut = session.dispatch([{ type: 'remove_filler_words', assetId: asset.id, padSeconds: 0.02, ripple: true }]);
  assert.equal(cut.ok, true);
  assert.equal(session.project.assets[0].transcript.length, 5);
  const videoClips = session.project.clips.filter((c) => c.kind === 'video');
  assert.equal(videoClips.length, 2, 'Expected filler cut to split clip into 2 segments');
  const totalDur = videoClips.reduce((s, c) => s + rtToSeconds(c.duration), 0);
  assert.ok(totalDur < 4.7 && totalDur > 4.4, `Expected ~4.56s remaining, got ${totalDur}`);
  assert.equal(rtToSeconds(videoClips[1].start), rtToSeconds(rt(videoClips[0].duration.value)), 'Second clip should ripple snugly after first');

  // 4. Undo restores word + merged clip
  session.undo();
  assert.equal(session.project.assets[0].transcript.length, 6);
  assert.equal(session.project.clips.filter((c) => c.kind === 'video').length, 1);
});

test('Local AI sidecar status and offline faster-whisper worker (repo-local caches)', async () => {
  const env = buildCutroomChildEnv();
  const rootPrefix = path.resolve(ROOT).toLowerCase() + path.sep;
  for (const k of ['TEMP', 'TMP', 'TMPDIR', 'HF_HOME', 'TORCH_HOME', 'PIP_CACHE_DIR', 'U2NET_HOME', 'XDG_CACHE_HOME', 'NPM_CONFIG_CACHE']) {
    assert.ok(path.resolve(String(env[k])).toLowerCase().startsWith(rootPrefix), `Expected ${k} inside ${ROOT}, got ${env[k]}`);
  }
  const status = await getAiStatus();
  assert.ok(path.resolve(status.modelsDir).toLowerCase().startsWith(rootPrefix));
  assert.equal(status.packs.length, 6);

  // Clean clones without optional local Python/AI models skip live inference cleanly
  if (!status.pythonAvailable || !status.packages.faster_whisper || status.whisperModels.length === 0) return;

  const wav = path.join(FIX_DIR, 'silence_test.wav');
  const g = await runBin(getFfmpegPath(), [
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=1.5',
    wav,
  ], { timeoutMs: 15000 });
  assert.equal(g.code, 0, g.stderr);

  const asset = await probeMedia(wav);
  const res = await transcribeAssetWithSidecar(asset, { model: status.whisperModels[0].size, language: 'zh', allowDownload: false });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.modelUsed, status.whisperModels[0].size);
  assert.ok(Array.isArray(res.words));
});

test('HSL 8-band 3D LUT roundtrip and speedCurve duration invariants', () => {
  assert.equal(hasHslAdjust(undefined), false);
  assert.equal(hasHslAdjust({ red: { h: 0, s: 0.4, l: 0 } }), true);
  const cubeText = generateHslCubeLutContent({ red: { h: 0.4, s: 0.2, l: 0.1 } }, 9);
  const lut = parseCubeLut(cubeText);
  assert.ok(lut, 'Expected valid parsed .cube LUT');
  assert.equal(lut.size, 9);
  const [rr, gg, bb] = sampleCubeLut(lut, 0.9, 0.15, 0.15);
  assert.ok(gg > 0.18 || bb > 0.18 || Math.abs(rr - 0.9) > 0.02, `Expected red hue shift, got [${rr},${gg},${bb}]`);
  // Neutral gray should remain untouched by selective HSL
  const [nr, ng, nb] = sampleCubeLut(lut, 0.5, 0.5, 0.5);
  assert.ok(Math.abs(nr - 0.5) < 0.02 && Math.abs(ng - 0.5) < 0.02 && Math.abs(nb - 0.5) < 0.02);

  assert.equal(buildSpeedCurveSegments('none', 4, 1).length, 0);
  for (const preset of ['hero', 'bullet', 'montage', 'jump', 'flash-in', 'flash-out', 'custom']) {
    const segs = buildSpeedCurveSegments(preset, 4.0, 1.5);
    assert.ok(segs.length >= 4);
    const outSum = segs.reduce((a, s) => a + s.outDuration, 0);
    const srcSum = segs.reduce((a, s) => a + (s.srcEnd - s.srcStart), 0);
    assert.ok(Math.abs(outSum - 4.0) < 1e-6, `${preset} outSum=${outSum}`);
    assert.ok(Math.abs(srcSum - 6.0) < 1e-6, `${preset} srcSum=${srcSum}`);
  }
});
