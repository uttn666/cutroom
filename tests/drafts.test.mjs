import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDraft,
  createFolder,
  createPresetFolder,
  deleteDraft,
  deleteFolder,
  deleteGlobalPresetById,
  deletePresetFolder,
  duplicateDraft,
  exportDraftJson,
  getFfmpegPath,
  getPresetMediaDir,
  importDraftFromJson,
  insertGlobalPresetIntoProject,
  listDrafts,
  listGlobalPresets,
  moveDraftToFolder,
  movePresetToFolder,
  probeMedia,
  renameDraft,
  runBin,
  saveClipAsGlobalPreset,
} from '../packages/engine/dist/index.js';
import { EditorSession, createEmptyProject, registerAsset } from '../packages/core/dist/index.js';

test('Multi-draft manager: create, folder, move, duplicate, export, import (collision-safe), delete', async () => {
  const prev = process.env.CUTROOM_HOME;
  const tmpHome = path.join(import.meta.dirname, '..', '.cache', `cutroom-drafts-test-${Date.now()}`);
  process.env.CUTROOM_HOME = tmpHome;

  try {
    const folder = createFolder('樱花庄');
    const d1 = createDraft('EP01 杂谈', { width: 1920, height: 1080, fps: 30 }, folder.id);
    assert.equal(listDrafts().drafts.length, 1);
    assert.equal(listDrafts().drafts[0].folderId, folder.id);

    renameDraft(d1.project.id, 'EP01 精修版');
    assert.equal(listDrafts().drafts[0].name, 'EP01 精修版');

    const copy = duplicateDraft(d1.project.id);
    assert.equal(listDrafts().drafts.length, 2);
    assert.equal(copy.project.folderId, undefined);

    // Export and re-import same JSON -> must not overwrite original (assigns new id)
    const exp = exportDraftJson(d1.project.id);
    assert.ok(exp.filename.endsWith('.cutroom.json'));
    const imp = importDraftFromJson(exp.json);
    assert.notEqual(imp.project.id, d1.project.id);
    assert.ok(imp.project.name.includes('导入'));
    assert.equal(listDrafts().drafts.length, 3);

    // Invalid JSON / wrong schemaVersion rejected cleanly
    assert.throws(() => importDraftFromJson('{not-json'), /JSON/);
    assert.throws(() => importDraftFromJson(JSON.stringify({ schemaVersion: 99 })), /schemaVersion/);

    // Deleting folder moves drafts back to root instead of deleting drafts
    moveDraftToFolder(imp.project.id, folder.id);
    deleteFolder(folder.id);
    assert.equal(listDrafts().folders.length, 0);
    assert.equal(listDrafts().drafts.length, 3);
    assert.ok(listDrafts().drafts.every((d) => d.folderId === null));

    deleteDraft(copy.project.id);
    assert.equal(listDrafts().drafts.length, 2);

    // Global cross-draft personal presets + yellow folders
    const pf = createPresetFolder('四月谎言');
    const srcSession = new EditorSession(createEmptyProject('草稿A'));
    srcSession.dispatch([{ type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 0, duration: 2, text: '异议！' }]);
    const clipId = srcSession.project.clips[0].id;
    await saveClipAsGlobalPreset(srcSession.project, clipId, '异议片段', 'compound', pf.id);
    const listed = listGlobalPresets();
    assert.ok(listed.presets.some((p) => p.name === '异议片段' && p.folderId === pf.id));
    const savedPreset = listed.presets.find((p) => p.name === '异议片段');

    // Insert into a brand new Draft B -> cross-draft reuse works!
    const draftB = createEmptyProject('草稿B');
    const createdIds = insertGlobalPresetIntoProject(draftB, savedPreset.id, 1.5);
    assert.equal(createdIds.length, 1);
    assert.equal(draftB.clips[0].text.content, '异议！');

    movePresetToFolder(savedPreset.id, null);
    deletePresetFolder(pf.id);
    assert.equal(listGlobalPresets().folders.length, 0);

    // Option B physical slicing: slice [2s, 4s] out of a 6s video, DELETE original, verify preset still works & dedups & GCs!
    const rawEp = path.join(tmpHome, 'ep01_full.mp4');
    const gen = await runBin(getFfmpegPath(), [
      '-y', '-hide_banner',
      '-f', 'lavfi', '-i', 'color=c=0xdc2626:s=320x180:r=25:d=2',
      '-f', 'lavfi', '-i', 'color=c=0x2563eb:s=320x180:r=25:d=2',
      '-f', 'lavfi', '-i', 'color=c=0x16a34a:s=320x180:r=25:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map', '[v]', '-map', '3:a',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      rawEp,
    ], { timeoutMs: 30000 });
    assert.equal(gen.code, 0, gen.stderr);

    const epAsset = await probeMedia(rawEp);
    const epSession = new EditorSession(createEmptyProject('切片源草稿'));
    registerAsset(epSession.project, epAsset);
    const added = epSession.dispatch([{ type: 'add_clip', trackId: 'trk_v1', assetId: epAsset.id, start: 0, sourceIn: 2, duration: 2, name: '蓝色名场面' }]);
    const vidClipId = added.results[0].createdIds[0];

    const p1 = await saveClipAsGlobalPreset(epSession.project, vidClipId, '蓝色切片1', 'compound', null, { tags: ['名场面', '蓝色'] });
    const p2 = await saveClipAsGlobalPreset(epSession.project, vidClipId, '蓝色切片2', 'compound', null, { tags: ['副本'] });
    assert.ok(p1.sizeBytes > 1000);
    assert.equal(p1.assetSnapshots.length, 1);
    const slicedPath = p1.assetSnapshots[0].path;
    assert.ok(slicedPath.startsWith(getPresetMediaDir()));
    // SHA-256 deduplication: saving exact same clip twice shares ONE media file
    assert.equal(p1.assetSnapshots[0].path, p2.assetSnapshots[0].path);
    assert.equal(p1.clipSnapshot.sourceIn.value, 0);

    // Delete the original 6s episode completely!
    fs.unlinkSync(rawEp);
    assert.equal(fs.existsSync(rawEp), false);

    // Insert into a brand new Draft C -> must still point to the standalone ~2.0s file!
    const draftC = createEmptyProject('新草稿C');
    insertGlobalPresetIntoProject(draftC, p1.id, 1.0);
    assert.equal(draftC.assets.length, 1);
    assert.equal(fs.existsSync(draftC.assets[0].path), true);
    const slicedDur = draftC.assets[0].duration.value / draftC.assets[0].duration.rate;
    assert.ok(slicedDur >= 1.9 && slicedDur <= 2.2, `Expected ~2.0s slice, got ${slicedDur}s`);

    // Reference-counted GC: deleting p1 keeps shared file; deleting p2 removes it
    deleteGlobalPresetById(p1.id);
    assert.equal(fs.existsSync(slicedPath), true);
    deleteGlobalPresetById(p2.id);
    assert.equal(fs.existsSync(slicedPath), false);
  } finally {
    if (prev === undefined) delete process.env.CUTROOM_HOME;
    else process.env.CUTROOM_HOME = prev;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
