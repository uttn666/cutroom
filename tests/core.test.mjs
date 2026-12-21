import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EditorSession,
  auditTimeline,
  createEmptyProject,
  describeCommands,
  exportProjectToAss,
  exportProjectToSrt,
  getEditorContext,
  getProjectSummary,
  getSubtitleClips,
  getTimelineWindow,
  isSubtitleClip,
  registerAsset,
  rtAdd,
  rtCmp,
  rtFormatSrt,
  rtFormatTimecode,
  rtFromFrames,
  rtFromSeconds,
  rtToSeconds,
  searchMediaAndTranscript,
  sortTracksForTimeline,
} from '../packages/core/dist/index.js';

test('RationalTime avoids float drift and formats cleanly', () => {
  const a = rtFromFrames(1, 30);
  const b = rtFromFrames(2, 30);
  const c = rtFromFrames(3, 30);
  assert.equal(rtCmp(rtAdd(a, b), c), 0);
  assert.equal(rtFormatTimecode(rtFromSeconds(65.5), 30), '01:05:15');
  assert.equal(rtFormatSrt(rtFromSeconds(1.234)), '00:00:01,234');
});

test('Command bus handles editing, masks, chroma, presets, compound clips, and structured errors', () => {
  const s = new EditorSession(createEmptyProject('测试工程'));

  // Add video & text clips
  const r1 = s.dispatch([
    { type: 'add_clip', trackId: 'trk_v1', kind: 'video', start: 0, duration: 10, name: 'EP01' },
    { type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 0, duration: 4, text: '主角登场！' },
  ], { actor: 'human', label: '初始化' });
  assert.equal(r1.ok, true);
  const [vidId, txtId] = r1.results.flatMap((r) => r.createdIds ?? []);
  assert.ok(vidId && txtId);

  // Split clip and ripple delete right half
  const sp = s.dispatch([{ type: 'split_clip', clipId: vidId, at: '4s' }]);
  assert.equal(sp.ok, true);
  const rightId = sp.results[0].createdIds[0];
  assert.ok(rightId);

  // Mask, chroma, color, preset save & apply
  const fx = s.dispatch([
    { type: 'set_mask', clipId: vidId, mask: { enabled: true, shape: 'circle', feather: 0.1 } },
    { type: 'set_chroma_key', clipId: vidId, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.3 } },
    { type: 'set_color', clipId: vidId, color: { contrast: 0.2, saturation: 0.15 } },
    { type: 'set_text', clipId: txtId, text: { color: '#FACC15', fontSize: 64 } },
    { type: 'save_preset', name: '黄金标题', kind: 'text', sourceClipId: txtId },
  ]);
  assert.equal(fx.ok, true);
  const t2 = s.dispatch([{ type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: { kind: 'after_clip', clipId: txtId }, duration: 2, text: '第二句' }]);
  const txt2Id = t2.results[0].createdIds[0];
  const applied = s.dispatch([{ type: 'apply_preset', presetIdOrName: '黄金标题', clipIds: [txt2Id] }]);
  assert.equal(applied.ok, true);
  assert.equal(s.project.clips.find((c) => c.id === txt2Id).text.color, '#FACC15');
  assert.equal(s.project.clips.find((c) => c.id === txt2Id).text.content, '第二句');

  // Compound clip
  const cmp = s.dispatch([{ type: 'create_compound_clip', clipIds: [txtId, txt2Id], name: '开场字幕组' }]);
  assert.equal(cmp.ok, true);
  assert.ok(Object.keys(s.project.compoundTimelines).length === 1);

  // Structured errors (never silent false)
  const bad = s.dispatch([{ type: 'split_clip', clipId: vidId, at: 99 }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.results[0].error.code, 'SPLIT_OUT_OF_RANGE');
  assert.ok(bad.results[0].error.hint);

  const unk = s.dispatch([{ type: 'split_something' }]);
  assert.equal(unk.ok, false);
  assert.equal(unk.results[0].error.code, 'UNKNOWN_COMMAND');
  assert.equal(unk.results[0].error.suggestedCommand, 'split_clip');
});

test('EditSession isolates drafts, guards optimistic lock, and commits as 1 Undo node', () => {
  const s = new EditorSession(createEmptyProject('会话测试'));
  s.dispatch([{ type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 0, duration: 2, text: '原始字幕' }]);
  const baseRev = s.project.revision;

  // Optimistic lock conflict check
  const conflict = s.dispatch([{ type: 'rename_project', name: 'bad' }], { expectedRevision: baseRev - 1 });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.conflict);

  // Begin isolated session & reuseExisting
  const es1 = s.beginEditSession({ label: '粗剪字幕', approvalMode: 'manual' });
  const es2 = s.beginEditSession({ label: 'ignored', reuseExisting: true });
  assert.equal(es1.id, es2.id);

  // Stage 2 commands; live project must remain untouched
  const staged = s.dispatch([
    { type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 2, duration: 2, text: '草稿1' },
    { type: 'add_clip', trackId: 'trk_t1', kind: 'text', start: 4, duration: 2, text: '草稿2' },
  ], { editSessionId: es1.id });
  assert.equal(staged.ok, true);
  assert.equal(s.project.clips.length, 1);
  assert.equal(staged.diff.addedClipIds.length, 2);

  // Commit atomically -> 1 undo reverts BOTH draft clips
  const committed = s.reviewEditSession(es1.id, 'commit');
  assert.equal(committed.ok, true);
  assert.equal(s.project.clips.length, 3);
  const u = s.undo();
  assert.equal(u.ok, true);
  assert.equal(u.label, 'Agent: 粗剪字幕');
  assert.equal(s.project.clips.length, 1);
});

test('Audit detects unducked BGM, duck macro resolves it, and SRT/queries work', () => {
  const s = new EditorSession(createEmptyProject('杂谈测试'));
  s.dispatch([
    { type: 'add_clip', trackId: 'trk_a1', kind: 'audio', start: 1, duration: 4, name: '口播', voiceRole: 'dialogue' },
    { type: 'add_clip', trackId: 'trk_a2', kind: 'audio', start: 0, duration: 10, name: 'BGM', voiceRole: 'bgm' },
    { type: 'add_marker', time: 5, label: '补特写', note: '加定格放大', kind: 'todo' },
    { type: 'import_srt', srt: '1\n00:00:00,000 --> 00:00:02,000\n你好世界\n' },
  ]);

  const a1 = auditTimeline(s.project);
  assert.ok(a1.issues.some((i) => i.code === 'BGM_NOT_DUCKED'));
  assert.ok(a1.issues.some((i) => i.code === 'OPEN_MARKER_TODO'));

  const duck = s.dispatch([{ type: 'duck_bgm_under_voice', bgmVolume: 0.15, normalVolume: 0.7 }]);
  assert.equal(duck.ok, true);
  const a2 = auditTimeline(s.project);
  assert.equal(a2.issues.some((i) => i.code === 'BGM_NOT_DUCKED'), false);

  assert.ok(exportProjectToSrt(s.project).includes('你好世界'));
  assert.equal(getProjectSummary(s.project).openTodoMarkers.length, 1);
  assert.ok(getTimelineWindow(s.project, 0, 5, 'coarse').clipCount >= 2);
  assert.ok(getEditorContext(s.project, { playheadSeconds: 1.5, selectedClipIds: [] }).visibleLayers.length >= 2);
  assert.ok(searchMediaAndTranscript(s.project, '你好', 'clips').clips.length === 1);
  assert.ok(describeCommands('mask').length >= 1);
  assert.ok(rtToSeconds(s.project.clips[0].duration) > 0);

  // Batch 1A commands: solo, multi-mask, animation, stabilize, set_color_all, adjustment layer
  const v = s.dispatch([
    { type: 'add_clip', trackId: 'trk_v1', kind: 'video', start: 0, duration: 3, name: 'V1' },
    { type: 'add_clip', trackId: 'trk_v1', kind: 'video', start: 3, duration: 3, name: 'V2' },
    { type: 'update_track', trackId: 'trk_a1', solo: true },
  ]);
  const [v1Id, v2Id] = [v.results[0].createdIds[0], v.results[1].createdIds[0]];
  assert.equal(s.project.tracks.find((t) => t.id === 'trk_a1').solo, true);
  const b1a = s.dispatch([
    { type: 'add_mask', clipId: v1Id, mask: { shape: 'rect' } },
    { type: 'add_mask', clipId: v1Id, mask: { shape: 'circle' } },
    { type: 'set_animation', clipId: v1Id, animation: { in: 'zoom-in', inDuration: 0.5, combo: 'float' } },
    { type: 'set_stabilize', clipId: v1Id, enabled: true, level: 'high' },
    { type: 'set_transform', clipId: v1Id, transform: { blendMode: 'linear-burn', blendEnabled: true, cornerRadii: [0.1, 0.2, 0.3, 0.4] } },
    { type: 'set_speed', clipId: v1Id, speedCurve: 'hero' },
    { type: 'set_color', clipId: v1Id, color: { vibrance: 0.25, fade: 0.1, grain: 0.15, white: 0.05, black: -0.05, hsl: { red: { h: 0.1, s: 0.2, l: 0 } }, curves: { l: [[0, 0], [0.5, 0.6], [1, 1]] }, wheels: { shadows: [0.05, 0, -0.05], midtones: [0, 0, 0], highlights: [0, 0, 0], offset: [0, 0, 0], intensity: 0.8 } } },
    { type: 'set_color_all', sourceClipId: v1Id },
    { type: 'add_adjustment_layer', start: 0, duration: 4 },
  ]);
  assert.equal(b1a.ok, true);
  assert.equal(s.project.clips.find((c) => c.id === v1Id).masks.length, 2);
  assert.equal(s.project.clips.find((c) => c.id === v1Id).transform.blendMode, 'linear-burn');
  assert.equal(s.project.clips.find((c) => c.id === v1Id).speedCurve, 'hero');
  assert.equal(s.project.clips.find((c) => c.id === v2Id).color.vibrance, 0.25);
  assert.ok(s.project.clips.some((c) => c.kind === 'effect'));

  // Track order & kind guard: empty project starts with 1 video track; block video->text move; effect>text>video>audio
  const fresh = new EditorSession(createEmptyProject('单轨默认测试'));
  assert.equal(fresh.project.tracks.length, 1);
  assert.equal(fresh.project.tracks[0].kind, 'video');
  const added = fresh.dispatch([
    { type: 'add_clip', kind: 'video', start: 0, duration: 3, name: 'V' },
    { type: 'add_clip', kind: 'text', start: 0, duration: 2, text: 'T' },
    { type: 'add_clip', kind: 'audio', start: 0, duration: 3, name: 'A' },
    { type: 'add_adjustment_layer', start: 0, duration: 3 },
  ]);
  assert.equal(added.ok, true);
  const sortedKinds = sortTracksForTimeline(fresh.project.tracks).map((t) => t.kind);
  assert.deepEqual(sortedKinds, ['effect', 'text', 'video', 'audio']);
  const vidId = added.results[0].createdIds[0];
  const txtTrackId = fresh.project.tracks.find((t) => t.kind === 'text').id;
  const badMove = fresh.dispatch([{ type: 'move_clip', clipId: vidId, start: 1, trackId: txtTrackId }]);
  assert.equal(badMove.ok, false);
  assert.equal(badMove.results[0].error.code, 'TRACK_KIND_MISMATCH');
});

test('extract_audio and replace_clip_asset preserve metadata, enforce track kind, and undo cleanly', () => {
  const s = new EditorSession(createEmptyProject('分离与替换测试'));
  registerAsset(s.project, {
    id: 'av1', name: 'ep1.mp4', path: 'E:\\ep1.mp4', kind: 'video',
    duration: rtFromSeconds(10), width: 1280, height: 720, fps: 24, hasAudio: true,
    tags: [], scenes: [], silences: [], beats: [], transcript: [],
  });
  registerAsset(s.project, {
    id: 'av2', name: 'ep2.mp4', path: 'E:\\ep2.mp4', kind: 'video',
    duration: rtFromSeconds(12), width: 1280, height: 720, fps: 24, hasAudio: true,
    tags: [], scenes: [], silences: [], beats: [], transcript: [],
  });
  registerAsset(s.project, {
    id: 'aud1', name: 'bgm.wav', path: 'E:\\bgm.wav', kind: 'audio',
    duration: rtFromSeconds(10), width: 0, height: 0, fps: 0, hasAudio: true,
    tags: [], scenes: [], silences: [], beats: [], transcript: [],
  });

  const vRes = s.dispatch([
    { type: 'add_clip', kind: 'video', assetId: 'av1', start: 1, duration: 4 },
  ]);
  const vId = vRes.results[0].createdIds[0];
  s.dispatch([{ type: 'set_color', clipId: vId, color: { contrast: 0.35 } }]);

  // Extract audio on a 1-track draft auto-creates an audio track and mutes original video
  const ext = s.dispatch([{ type: 'extract_audio', clipId: vId, muteOriginal: true }]);
  assert.equal(ext.ok, true);
  const aId = ext.results[0].createdIds[0];
  const vClip = s.project.clips.find((c) => c.id === vId);
  const aClip = s.project.clips.find((c) => c.id === aId);
  assert.equal(vClip.audio.muted, true);
  assert.equal(aClip.kind, 'audio');
  assert.equal(aClip.audio.muted, false);
  assert.equal(aClip.assetId, 'av1');
  s.undo();
  assert.equal(s.project.clips.find((c) => c.id === vId).audio.muted, false);
  assert.equal(s.project.clips.filter((c) => c.kind === 'audio').length, 0);

  // Replace asset keeps color/duration intact and rejects wrong track kind
  const rep = s.dispatch([{ type: 'replace_clip_asset', clipId: vId, assetId: 'av2' }]);
  assert.equal(rep.ok, true);
  assert.equal(s.project.clips.find((c) => c.id === vId).assetId, 'av2');
  assert.equal(s.project.clips.find((c) => c.id === vId).color.contrast, 0.35);
  assert.equal(rtToSeconds(s.project.clips.find((c) => c.id === vId).duration), 4);
  const badRep = s.dispatch([{ type: 'replace_clip_asset', clipId: vId, assetId: 'aud1' }]);
  assert.equal(badRep.ok, false);
  assert.equal(badRep.results[0].error.code, 'TRACK_KIND_MISMATCH');
});

test('exportProjectToAss preserves transform, shadow layer, box layer, rotation, and mid-fade phase', () => {
  const s = new EditorSession(createEmptyProject('ASS 排版测试', { width: 1920, height: 1080 }));
  const r = s.dispatch([
    { type: 'add_clip', kind: 'text', start: 0, duration: 5, text: '左栏\n主标题' },
  ]);
  const id = r.results[0].createdIds[0];
  s.dispatch([
    { type: 'set_transform', clipId: id, transform: { x: -0.305, y: -0.125, rotation: 10, opacity: 0.8 } },
    { type: 'set_text', clipId: id, text: { fontSize: 120, color: '#FFF1D6', align: 'left', shadowColor: '#000000', shadowBlur: 18, bgColor: 'rgba(12,20,32,0.5)', bgPadding: 14, animIn: 'fade', animOut: 'fade' } },
  ]);

  const fullAss = exportProjectToAss(s.project);
  assert.match(fullAss, /\\an4\\pos\(374,405\)/);
  assert.match(fullAss, /\\fs120/);
  assert.match(fullAss, /\\frz-10\.0/);
  assert.match(fullAss, /\\c&H00D6F1FF&/);
  assert.match(fullAss, /\\fad\(350,300\)/);
  assert.match(fullAss, /^Dialogue: 0,.*,Box,,/m);
  assert.match(fullAss, /^Dialogue: 1,.*\\blur8\.1/m);
  assert.match(fullAss, /^Dialogue: 2,.*\\blur0/m);
  assert.ok(fullAss.includes('左栏\\N主标题'));

  // Mid-fade slice at t=[0.175, 0.325] must start partially opaque (~40% = 0.8 * 0.5) instead of 0%
  const midFadeAss = exportProjectToAss(s.project, undefined, 0.175, 0.325);
  assert.doesNotMatch(midFadeAss, /\\fad\(/);
  assert.match(midFadeAss, /Dialogue: 2,0:00:00\.00,0:00:00\.15,.*\\1a&H99&\\3a&H99&.*\\t\(0,150,/);

  // Past fade-in slice at t=[1.0, 1.15] has no fade transition tags
  const steadyAss = exportProjectToAss(s.project, undefined, 1.0, 1.15);
  assert.doesNotMatch(steadyAss, /\\fad\(/);
  assert.doesNotMatch(steadyAss, /\\t\(/);
  assert.match(steadyAss, /\\1a&H33&/);
});

test('exportProjectToSrt excludes persistent title/kicker/footnote tracks and honors explicit trackId', () => {
  const s = new EditorSession(createEmptyProject('SRT 过滤测试', { width: 1920, height: 1080 }));
  s.dispatch([
    { type: 'add_track', kind: 'text', name: '主标题' },
    { type: 'add_track', kind: 'text', name: '脚注' },
    { type: 'add_track', kind: 'text', name: '字幕 T1' },
  ]);
  const titleTrk = s.project.tracks.find((t) => t.name === '主标题').id;
  const footTrk = s.project.tracks.find((t) => t.name === '脚注').id;
  const subTrk = s.project.tracks.find((t) => t.name === '字幕 T1').id;
  s.dispatch([
    { type: 'add_clip', trackId: titleTrk, kind: 'text', start: 0, duration: 43, text: '烂醉\n乒乓' },
    { type: 'add_clip', trackId: footTrk, kind: 'text', start: 0, duration: 43, text: '漫画陪看 · 01' },
    { type: 'add_clip', trackId: subTrk, kind: 'text', start: 0.1, duration: 1.5, text: '首先，书不接上回。' },
    { type: 'add_clip', trackId: subTrk, kind: 'text', start: 1.8, duration: 2.0, text: '我们回归正题。' },
  ]);

  const defaultSrt = exportProjectToSrt(s.project);
  assert.ok(defaultSrt.includes('首先，书不接上回。'));
  assert.ok(defaultSrt.includes('我们回归正题。'));
  assert.ok(!defaultSrt.includes('烂醉'));
  assert.ok(!defaultSrt.includes('漫画陪看'));
  assert.equal(defaultSrt.trim().split(/\n\n+/).length, 2);

  // Explicit trackId overrides default filtering
  const titleOnly = exportProjectToSrt(s.project, titleTrk);
  assert.ok(titleOnly.includes('烂醉\n乒乓'));
  assert.ok(!titleOnly.includes('首先'));

  // Tagged subtitle clip on a generic track is included without pulling in decorative tracks
  s.dispatch([{ type: 'add_track', kind: 'text', name: '补充轨' }]);
  const extraTrk = s.project.tracks.find((t) => t.name === '补充轨').id;
  const taggedAdd = s.dispatch([{ type: 'add_clip', trackId: extraTrk, kind: 'text', start: 4, duration: 1, text: '画外音' }]);
  s.project.clips.find((c) => c.id === taggedAdd.results[0].createdIds[0]).tags.push('subtitle');
  const withTagged = exportProjectToSrt(s.project);
  assert.equal(withTagged.trim().split(/\n\n+/).length, 3);
  assert.ok(withTagged.includes('画外音'));
  assert.ok(!withTagged.includes('烂醉'));
});

test('set_clip_flags disables clips in SRT/ASS, stores colorLabel, and relink_asset updates path with undo', () => {
  const s = new EditorSession(createEmptyProject('状态与重链测试'));
  registerAsset(s.project, {
    id: 'a_miss', name: '018.webp', path: 'E:\\old\\018.webp', kind: 'image',
    duration: rtFromSeconds(5), width: 850, height: 1200, fps: 0, hasAudio: false,
    tags: [], scenes: [], silences: [], beats: [], transcript: [],
  });
  const add = s.dispatch([
    { type: 'add_clip', kind: 'image', assetId: 'a_miss', start: 0, duration: 3 },
    { type: 'add_clip', kind: 'text', start: 0, duration: 2, text: '第一句' },
    { type: 'add_clip', kind: 'text', start: 2, duration: 2, text: '第二句' },
  ]);
  const [, t1, t2] = add.results.flatMap((r) => r.createdIds ?? []);
  assert.ok(t1 && t2);

  s.dispatch([{ type: 'set_clip_flags', clipId: t1, disabled: true, colorLabel: '#ef4444' }]);
  const clip1 = s.project.clips.find((c) => c.id === t1);
  assert.equal(clip1.disabled, true);
  assert.equal(clip1.colorLabel, '#ef4444');
  assert.ok(!exportProjectToSrt(s.project).includes('第一句'));
  assert.ok(exportProjectToSrt(s.project).includes('第二句'));
  assert.ok(!exportProjectToAss(s.project).includes('第一句'));

  s.dispatch([{ type: 'set_clip_flags', clipId: t1, disabled: false, colorLabel: null }]);
  const clip1After = s.project.clips.find((c) => c.id === t1);
  assert.equal(clip1After.disabled, false);
  assert.equal(clip1After.colorLabel, undefined);
  assert.ok(exportProjectToSrt(s.project).includes('第一句'));

  const rl = s.dispatch([{ type: 'relink_asset', assetId: 'a_miss', path: 'E:\\new\\018.webp' }]);
  assert.equal(rl.ok, true);
  assert.equal(s.project.assets[0].path, 'E:\\new\\018.webp');
  assert.equal(s.project.assets[0].name, '018.webp');
  s.undo();
  assert.equal(s.project.assets[0].path, 'E:\\old\\018.webp');
});

test('apply_subtitle_style_all syncs style without overwriting content, and resolve_overlaps separates colliding banners', () => {
  const s = new EditorSession(createEmptyProject('字幕与重叠测试'));
  s.dispatch([
    { type: 'add_track', kind: 'text', name: '主标题' },
    { type: 'add_track', kind: 'text', name: '副标' },
    { type: 'add_track', kind: 'text', name: '字幕 T1' },
  ]);
  const titleTrk = s.project.tracks.find((t) => t.name === '主标题').id;
  const subTrk = s.project.tracks.find((t) => t.name === '字幕 T1').id;
  const added = s.dispatch([
    { type: 'add_clip', trackId: titleTrk, kind: 'text', start: 0, duration: 40, text: '烂醉乒乓' },
    { type: 'add_clip', trackId: subTrk, kind: 'text', start: 0.1, duration: 2, text: '第一句台词' },
    { type: 'add_clip', trackId: subTrk, kind: 'text', start: 2.2, duration: 2, text: '第二句台词' },
    // Simulate accidentally overlapping a long kicker banner onto the subtitle track
    { type: 'add_clip', trackId: subTrk, kind: 'text', textRole: 'title', start: 0, duration: 40, text: '眉题横幅' },
  ]);
  const [titleId, sub1Id, sub2Id, bannerId] = added.results.flatMap((r) => r.createdIds ?? []);
  assert.equal(isSubtitleClip(s.project.clips.find((c) => c.id === titleId), s.project), false);
  assert.equal(isSubtitleClip(s.project.clips.find((c) => c.id === bannerId), s.project), false);
  assert.equal(isSubtitleClip(s.project.clips.find((c) => c.id === sub1Id), s.project), true);
  assert.equal(getSubtitleClips(s.project).length, 2);

  // Sync subtitle style across all subtitles only (title & banner untouched)
  s.dispatch([{ type: 'apply_subtitle_style_all', sourceClipId: sub1Id, text: { fontSize: 64, color: '#FFE066' }, y: 0.4 }]);
  assert.equal(s.project.clips.find((c) => c.id === sub1Id).text.fontSize, 64);
  assert.equal(s.project.clips.find((c) => c.id === sub2Id).text.fontSize, 64);
  assert.equal(s.project.clips.find((c) => c.id === sub2Id).text.content, '第二句台词');
  assert.equal(s.project.clips.find((c) => c.id === sub2Id).transform.y, 0.4);
  assert.notEqual(s.project.clips.find((c) => c.id === titleId).text.fontSize, 64);
  assert.notEqual(s.project.clips.find((c) => c.id === bannerId).text.fontSize, 64);

  // Resolve overlaps keeps both spoken subtitles on subTrk and moves banner off onto 副标
  const res = s.dispatch([{ type: 'resolve_overlaps' }]);
  assert.equal(res.ok, true);
  assert.equal(s.project.clips.find((c) => c.id === sub1Id).trackId, subTrk);
  assert.equal(s.project.clips.find((c) => c.id === sub2Id).trackId, subTrk);
  assert.notEqual(s.project.clips.find((c) => c.id === bannerId).trackId, subTrk);
  s.undo();
  assert.equal(s.project.clips.find((c) => c.id === bannerId).trackId, subTrk);
});

test('auditTimeline flags BLACK_TAIL and transcript_to_subtitles skips empty punctuation and clamps overlaps', () => {
  const s = new EditorSession(createEmptyProject('黑尾与断句测试'));
  registerAsset(s.project, {
    id: 'av_vo', name: 'vo.wav', path: 'E:\\vo.wav', kind: 'audio',
    duration: rtFromSeconds(20), width: 0, height: 0, fps: 0, hasAudio: true,
    tags: [], scenes: [], silences: [], beats: [],
    transcript: [
      { id: 'w1', word: '你好', start: rtFromSeconds(0.1), end: rtFromSeconds(0.6) },
      { id: 'w2', word: '。', start: rtFromSeconds(0.6), end: rtFromSeconds(0.7) },
      { id: 'w3', word: '世界', start: rtFromSeconds(0.72), end: rtFromSeconds(1.2) },
      { id: 'w4', word: '收尾', start: rtFromSeconds(9.6), end: rtFromSeconds(11.5) },
    ],
  });
  s.dispatch([
    { type: 'add_clip', kind: 'video', start: 0, duration: 5, name: 'V' },
    { type: 'add_clip', kind: 'audio', assetId: 'av_vo', start: 0, duration: 10, name: 'VO' },
    { type: 'transcript_to_subtitles', assetId: 'av_vo', maxChars: 16 },
  ]);
  const aud = auditTimeline(s.project);
  assert.ok(aud.issues.some((i) => i.code === 'BLACK_TAIL'));
  const subs = getSubtitleClips(s.project);
  assert.equal(subs.length, 3);
  assert.equal(subs[0].text.content, '你好');
  assert.equal(subs[1].text.content, '世界');
  assert.ok(rtToSeconds(subs[0].start) + rtToSeconds(subs[0].duration) <= rtToSeconds(subs[1].start) + 0.001);
  assert.ok(rtToSeconds(subs[2].start) + rtToSeconds(subs[2].duration) <= 10.001, 'Final subtitle must clamp to host clip end');
});
