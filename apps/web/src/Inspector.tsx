import { type ReactNode, useEffect, useState } from 'react';
import {
  type AudioFxPreset,
  type BlendMode,
  type Clip,
  type ClipAnimation,
  type CurvePoint,
  type CutroomCommand,
  type CutroomProject,
  type HslColorKey,
  type MaskShape,
  type PresetKind,
  type SpeedCurvePreset,
  defaultAnimation,
  getSubtitleClips,
  isSubtitleClip,
  projectDuration,
  rtFormatTimecode,
  rtToSeconds,
} from '@cutroom/core';
import {
  type AiStatusPayload,
  type LutItem,
  type PresetFolder,
  cutoutClipApi,
  denoiseClipApi,
  downloadMattingModelApi,
  fetchAiStatusApi,
  getExportDraftUrl,
  interpolateClipApi,
  separateClipApi,
} from './api.js';
import { IconExport } from './icons.js';

interface InspectorProps {
  project: CutroomProject;
  projectPath: string;
  clip: Clip | null;
  selectedClipIds: string[];
  playhead: number;
  presetFolders: PresetFolder[];
  luts: LutItem[];
  onSeek: (t: number) => void;
  onSelectClip: (id: string) => void;
  onUploadLut: (file: File) => void;
  onLiveChange: (next: Clip | null) => void;
  onDispatch: (cmds: CutroomCommand[], label?: string) => void;
  onSaveGlobalPreset: (clipId: string, name: string, kind: PresetKind, folderId: string | null, tags: string[], description: string) => Promise<void>;
  onRefreshState: () => void;
  onToast: (msg: string) => void;
}

type MainTab = 'video' | 'audio' | 'speed' | 'anim' | 'color' | 'text';
type VideoSub = 'basic' | 'chroma' | 'mask';
type AnimSub = 'in' | 'out' | 'combo';
type SpeedSub = 'normal' | 'curve' | 'beat';
type ColorSub = 'basic' | 'hsl' | 'curves' | 'wheels';
type WheelKey = 'shadows' | 'midtones' | 'highlights' | 'offset';

/** Exact 11 Jianying Pro blend modes in official menu order (§1.2). */
const BLEND_MODES: Array<{ value: BlendMode; label: string }> = [
  { value: 'normal', label: '正常' },
  { value: 'lighten', label: '变亮' },
  { value: 'screen', label: '滤色' },
  { value: 'darken', label: '变暗' },
  { value: 'overlay', label: '叠加' },
  { value: 'hard-light', label: '强光' },
  { value: 'soft-light', label: '柔光' },
  { value: 'color-burn', label: '颜色加深' },
  { value: 'linear-burn', label: '线性加深' },
  { value: 'color-dodge', label: '颜色减淡' },
  { value: 'multiply', label: '正片叠底' },
];

const HSL_COLORS: Array<{ key: HslColorKey; hex: string; label: string }> = [
  { key: 'red', hex: '#ef4444', label: '红' },
  { key: 'orange', hex: '#f97316', label: '橙' },
  { key: 'yellow', hex: '#eab308', label: '黄' },
  { key: 'green', hex: '#22c55e', label: '绿' },
  { key: 'cyan', hex: '#06b6d4', label: '青' },
  { key: 'blue', hex: '#3b82f6', label: '蓝' },
  { key: 'purple', hex: '#8b5cf6', label: '紫' },
  { key: 'magenta', hex: '#ec4899', label: '品红' },
];

const SPEED_CURVES: Array<{ id: SpeedCurvePreset; label: string; d: string }> = [
  { id: 'none', label: '无', d: 'M4 16 L36 16' },
  { id: 'custom', label: '自定义', d: 'M4 16 L14 16 L24 8 L36 16' },
  { id: 'montage', label: '蒙太奇', d: 'M4 10 Q12 22 20 8 T36 18' },
  { id: 'hero', label: '英雄时刻', d: 'M4 8 L14 8 L20 24 L26 24 L36 8' },
  { id: 'bullet', label: '子弹时间', d: 'M4 6 Q20 26 36 6' },
  { id: 'jump', label: '跳接', d: 'M4 18 L12 6 L20 18 L28 6 L36 18' },
  { id: 'flash-in', label: '闪进', d: 'M4 6 Q16 20 36 22' },
  { id: 'flash-out', label: '闪出', d: 'M4 22 Q24 20 36 6' },
];

const MASK_OPTIONS: Array<{ shape: MaskShape; label: string; icon: ReactNode }> = [
  { shape: 'linear', label: '线性', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="4" y="4" width="16" height="16" rx="2" /><line x1="4" y1="12" x2="20" y2="12" /></svg> },
  { shape: 'mirror', label: '镜面', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="4" y="4" width="16" height="16" rx="2" /><line x1="4" y1="9" x2="20" y2="9" /><line x1="4" y1="15" x2="20" y2="15" /></svg> },
  { shape: 'circle', label: '圆形', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="4" y="4" width="16" height="16" rx="2" /><circle cx="12" cy="12" r="5" /></svg> },
  { shape: 'rect', label: '矩形', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="4" y="4" width="16" height="16" rx="2" /><rect x="8" y="8" width="8" height="8" rx="1" /></svg> },
  { shape: 'bezier', label: '钢笔', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="m12 19 7-7-3-3-7 7v3h3Z" /><path d="m14 6 4 4" /></svg> },
  { shape: 'text', label: '文字', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M6 6h12M12 6v12M9 18h6" /></svg> },
  { shape: 'star', label: '星形', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="m12 4 2.3 4.8 5.2.7-3.8 3.6.9 5.2-4.6-2.5-4.6 2.5.9-5.2L4.5 9.5l5.2-.7L12 4Z" /></svg> },
  { shape: 'heart', label: '爱心', icon: <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M12 19s-7-4.4-7-9.5A4 4 0 0 1 12 7a4 4 0 0 1 7 2.5C19 14.6 12 19 12 19Z" /></svg> },
];

function gainToDb(gain: number): string {
  if (gain <= 0.001) return '-∞';
  const db = 20 * Math.log10(gain);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)}dB`;
}

export function Inspector({
  project,
  projectPath,
  clip,
  selectedClipIds,
  playhead,
  presetFolders,
  luts,
  onSeek,
  onSelectClip,
  onUploadLut,
  onLiveChange,
  onDispatch,
  onSaveGlobalPreset,
  onRefreshState,
  onToast,
}: InspectorProps) {
  const [mainTab, setMainTab] = useState<MainTab>('video');
  const [videoSub, setVideoSub] = useState<VideoSub>('basic');
  const [audioSub, setAudioSub] = useState<'basic' | 'fx'>('basic');
  const [animSub, setAnimSub] = useState<AnimSub>('in');
  const [speedSub, setSpeedSub] = useState<SpeedSub>('normal');
  const [colorSub, setColorSub] = useState<ColorSub>('basic');
  const [textSub, setTextSub] = useState<'list' | 'style'>('list');
  const [subSyncAll, setSubSyncAll] = useState(true);
  const [subSearch, setSubSearch] = useState('');
  const [editingSubId, setEditingSubId] = useState<string | null>(null);
  const [editingSubVal, setEditingSubVal] = useState('');
  const [activeHsl, setActiveHsl] = useState<HslColorKey>('red');
  const [activeCurveCh, setActiveCurveCh] = useState<'l' | 'r' | 'g' | 'b'>('l');
  const [activeMaskIdx, setActiveMaskIdx] = useState(0);
  const [uniformScale, setUniformScale] = useState(true);
  const [showCorners, setShowCorners] = useState(false);
  const [openMix, setOpenMix] = useState(true);
  const [openChroma, setOpenChroma] = useState(true);
  const [aiStatus, setAiStatus] = useState<AiStatusPayload | null>(null);
  const [mattingBusy, setMattingBusy] = useState(false);
  const [sepBusy, setSepBusy] = useState(false);
  const [denoiseBusy, setDenoiseBusy] = useState(false);
  const [rifeBusy, setRifeBusy] = useState(false);
  const [matFeather, setMatFeather] = useState(0.08);
  const [matEdge, setMatEdge] = useState(0);

  useEffect(() => {
    if ((mainTab === 'video' && videoSub === 'chroma') || mainTab === 'audio' || mainTab === 'speed') {
      fetchAiStatusApi().then((r) => { if (r.ok) setAiStatus(r.status); }).catch(() => {});
    }
  }, [mainTab, videoSub]);
  const [draft, setDraft] = useState<Clip | null>(null);
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaDraft, setMetaDraft] = useState({ width: project.settings.width, height: project.settings.height, fps: project.settings.fps });
  const [showPresetModal, setShowPresetModal] = useState(false);
  const [presetForm, setPresetForm] = useState<{ name: string; kind: PresetKind; folderId: string; tags: string; description: string }>({ name: '', kind: 'compound', folderId: '', tags: '', description: '' });

  useEffect(() => {
    setDraft(clip);
    if (!clip) return;
    if (clip.kind === 'text') setMainTab('text');
    else if (clip.kind === 'audio') setMainTab('audio');
    else if (clip.kind === 'effect') setMainTab('color');
    else if (clip.kind === 'image' && (mainTab === 'text' || mainTab === 'audio' || mainTab === 'speed')) setMainTab('video');
    else if (mainTab === 'text') setMainTab('video');
  }, [clip?.id, project.revision]);

  if (!clip || !draft) {
    const dur = projectDuration(project);
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    const g = gcd(project.settings.width, project.settings.height) || 1;
    const ratio = `${project.settings.width / g}:${project.settings.height / g}`;

    return (
      <aside className="panel right">
        <div className="panel-header">
          <strong style={{ color: 'var(--text)' }}>草稿参数</strong>
          <span className="pill">rev {project.revision}</span>
        </div>
        <div className="panel-body">
          {!editingMeta ? (
            <div className="param-list">
              <div className="param-row"><span className="param-k">草稿名称</span><span className="param-v">{project.name}</span></div>
              <div className="param-row"><span className="param-k">保存位置</span><span className="param-v" title={projectPath}>{projectPath}</span></div>
              <div className="param-row"><span className="param-k">色彩空间</span><span className="param-v">Rec.709 SDR</span></div>
              <div className="param-row"><span className="param-k">画布比例</span><span className="param-v">{ratio}</span></div>
              <div className="param-row"><span className="param-k">分辨率</span><span className="param-v">{project.settings.width} × {project.settings.height}</span></div>
              <div className="param-row"><span className="param-k">草稿帧率</span><span className="param-v">{project.settings.fps.toFixed(2)} 帧/秒</span></div>
              <div className="param-row"><span className="param-k">总时长</span><span className="param-v">{rtFormatTimecode(dur, project.settings.fps)}</span></div>
              <div className="param-row"><span className="param-k">代理模式</span><span className="param-v">{project.settings.useProxy ? '已开启' : '未开启'}</span></div>
              <div className="param-row"><span className="param-k">素材 / 片段</span><span className="param-v">{project.assets.length} / {project.clips.length}</span></div>
            </div>
          ) : (
            <div className="card">
              <div className="grid-2">
                <div className="field"><div className="field-head"><span>宽度</span></div><input className="input" type="number" value={metaDraft.width} onChange={(e) => setMetaDraft({ ...metaDraft, width: Number(e.target.value) })} /></div>
                <div className="field"><div className="field-head"><span>高度</span></div><input className="input" type="number" value={metaDraft.height} onChange={(e) => setMetaDraft({ ...metaDraft, height: Number(e.target.value) })} /></div>
              </div>
              <div className="field"><div className="field-head"><span>帧率 (fps)</span></div><input className="input" type="number" value={metaDraft.fps} onChange={(e) => setMetaDraft({ ...metaDraft, fps: Number(e.target.value) })} /></div>
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn sm" onClick={() => setEditingMeta(false)}>取消</button>
                <button className="btn primary sm" onClick={() => {
                  onDispatch([{ type: 'rename_project', width: metaDraft.width, height: metaDraft.height, fps: metaDraft.fps }], '修改草稿参数');
                  setEditingMeta(false);
                }}>保存</button>
              </div>
            </div>
          )}
          <div className="row" style={{ marginTop: 'auto' }}>
            <a className="btn sm" href={getExportDraftUrl()} download style={{ flex: 1, justifyContent: 'center' }}><IconExport size={13} /> 导出草稿</a>
            <button className="btn sm" style={{ flex: 1, justifyContent: 'center' }} onClick={() => {
              setMetaDraft({ width: project.settings.width, height: project.settings.height, fps: project.settings.fps });
              setEditingMeta((v) => !v);
            }}>修改</button>
          </div>
        </div>
      </aside>
    );
  }

  const localTime = Math.max(0, Number((playhead - rtToSeconds(clip.start)).toFixed(3)));
  const updateLocal = (next: Clip) => { setDraft(next); onLiveChange(next); };
  const commitCmd = (cmd: CutroomCommand, label?: string) => { onLiveChange(null); onDispatch([cmd], label); };
  const stampKf = (prop: string, value: number) => {
    onDispatch([{ type: 'set_keyframes', clipId: clip.id, property: prop, mode: 'upsert', keyframes: [{ time: localTime, value, easing: 'ease-in-out' }] }], `关键帧 ${prop}`);
  };

  const jumpKf = (prop: string, dir: -1 | 1) => {
    const kfs = (clip.keyframes[prop] ?? []).map((k) => rtToSeconds(k.time)).sort((a, b) => a - b);
    if (kfs.length === 0) return;
    const clipStart = rtToSeconds(clip.start);
    const target = dir === -1
      ? [...kfs].reverse().find((t) => t < localTime - 0.04)
      : kfs.find((t) => t > localTime + 0.04);
    if (target !== undefined) onSeek(clipStart + target);
  };

  const distributeSelected = (axis: 'x' | 'y') => {
    const targets = project.clips.filter((c) => selectedClipIds.includes(c.id) && c.kind !== 'audio' && c.kind !== 'effect');
    if (targets.length < 3) return;
    const sorted = [...targets].sort((a, b) => a.transform[axis] - b.transform[axis]);
    const min = sorted[0]!.transform[axis];
    const max = sorted[sorted.length - 1]!.transform[axis];
    const span = max - min || 0.6;
    const base = max - min > 0.001 ? min : -span / 2;
    const cmds: CutroomCommand[] = sorted.map((c, idx) => ({
      type: 'set_transform',
      clipId: c.id,
      transform: { [axis]: Number((base + (span * idx) / (sorted.length - 1)).toFixed(3)) },
    }));
    onDispatch(cmds, axis === 'x' ? '水平分布' : '垂直分布');
  };

  const canDistribute = selectedClipIds.length >= 3;

  const jySlider = (
    label: string,
    val: number,
    min: number,
    max: number,
    step: number,
    display: string,
    onDrag: (v: number) => void,
    onCommit: (v: number) => void,
    kfProp?: string,
    defaultVal?: number,
  ) => {
    const kfs = kfProp ? (clip.keyframes[kfProp] ?? []).map((k) => rtToSeconds(k.time)) : [];
    const atKf = kfs.some((t) => Math.abs(t - localTime) < 0.05);
    const hasPrev = kfs.some((t) => t < localTime - 0.04);
    const hasNext = kfs.some((t) => t > localTime + 0.04);
    return (
      <div className="jy-row">
        <span
          className="jy-label"
          title={defaultVal !== undefined ? '双击重置默认值' : undefined}
          style={defaultVal !== undefined ? { cursor: 'pointer' } : undefined}
          onDoubleClick={() => { if (defaultVal !== undefined) onCommit(defaultVal); }}
        >{label}</span>
        <input
          type="range"
          className="jy-slider"
          min={min}
          max={max}
          step={step}
          value={val}
          onChange={(e) => onDrag(Number(e.target.value))}
          onPointerUp={(e) => onCommit(Number((e.target as HTMLInputElement).value))}
          onKeyUp={(e) => onCommit(Number((e.target as HTMLInputElement).value))}
        />
        <span className="jy-val">{display}</span>
        {kfProp ? (
          <span className="kf-nav">
            <button className="kf-step" disabled={!hasPrev} title="上一关键帧" onClick={() => jumpKf(kfProp, -1)}>‹</button>
            <button className={`kf-btn ${atKf ? 'at' : kfs.length ? 'on' : ''}`} title={`在 ${localTime}s 打关键帧`} onClick={() => stampKf(kfProp, val)}>◆</button>
            <button className="kf-step" disabled={!hasNext} title="下一关键帧" onClick={() => jumpKf(kfProp, 1)}>›</button>
          </span>
        ) : defaultVal !== undefined && Math.abs(val - defaultVal) > step * 0.5 ? (
          <button className="icon-ghost" style={{ width: 14, padding: 0, fontSize: 11 }} title="重置" onClick={() => onCommit(defaultVal)}>↺</button>
        ) : <span style={{ width: 14 }} />}
      </div>
    );
  };

  const tabs: Array<{ key: MainTab; label: string }> = clip.kind === 'audio'
    ? [{ key: 'audio', label: '音频' }, { key: 'speed', label: '变速' }]
    : clip.kind === 'effect'
      ? [{ key: 'color', label: '调节' }]
      : clip.kind === 'image'
        ? [{ key: 'video', label: '画面' }, { key: 'anim', label: '动画' }, { key: 'color', label: '调节' }]
        : clip.kind === 'text'
          ? [{ key: 'text', label: '文本' }, { key: 'video', label: '画面' }, { key: 'anim', label: '动画' }, { key: 'color', label: '调节' }]
          : [{ key: 'video', label: '画面' }, { key: 'audio', label: '音频' }, { key: 'speed', label: '变速' }, { key: 'anim', label: '动画' }, { key: 'color', label: '调节' }];

  const maskList = draft.masks && draft.masks.length > 0
    ? draft.masks
    : draft.mask.enabled && draft.mask.shape !== 'none' ? [draft.mask] : [];
  const safeMaskIdx = Math.min(activeMaskIdx, Math.max(0, maskList.length - 1));
  const curMask = maskList[safeMaskIdx] ?? draft.mask;
  const anim: ClipAnimation = draft.animation ?? defaultAnimation();
  const radii: [number, number, number, number] = draft.transform.cornerRadii ?? [
    draft.transform.cornerRadius ?? 0,
    draft.transform.cornerRadius ?? 0,
    draft.transform.cornerRadius ?? 0,
    draft.transform.cornerRadius ?? 0,
  ];
  const blendOn = draft.transform.blendEnabled !== false;
  const curHsl = draft.color.hsl?.[activeHsl] ?? { h: 0, s: 0, l: 0 };
  const curvePts: CurvePoint[] = draft.color.curves?.[activeCurveCh] ?? [[0, 0], [1, 1]];
  const wheels = draft.color.wheels ?? { shadows: [0, 0, 0], midtones: [0, 0, 0], highlights: [0, 0, 0], offset: [0, 0, 0], intensity: 1 };

  const openSavePreset = (defaultKind: PresetKind) => {
    setPresetForm({ name: clip.name, kind: defaultKind, folderId: '', tags: '', description: '' });
    setShowPresetModal(true);
  };

  return (
    <aside className="panel right">
      <div className="tabs">
        {tabs.map((t) => (
          <button key={t.key} className={`tab ${mainTab === t.key ? 'active' : ''}`} onClick={() => setMainTab(t.key)}>{t.label}</button>
        ))}
      </div>

      <div className="panel-body">
        {/* ================= 画面 (基础 / 抠像 / 蒙版) ================= */}
        {mainTab === 'video' && (
          <>
            <div className="sub-seg">
              <button className={`sub-seg-btn ${videoSub === 'basic' ? 'active' : ''}`} onClick={() => setVideoSub('basic')}>基础</button>
              <button className={`sub-seg-btn ${videoSub === 'chroma' ? 'active' : ''}`} onClick={() => setVideoSub('chroma')}>抠像</button>
              <button className={`sub-seg-btn ${videoSub === 'mask' ? 'active' : ''}`} onClick={() => setVideoSub('mask')}>蒙版</button>
            </div>

            {videoSub === 'basic' && (
              <>
                <div className="jy-sec-head">
                  <span>位置大小</span>
                  <button className="icon-ghost" title="重置位置大小" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, cornerRadius: 0, cornerRadii: undefined } }, '重置位置大小')}>↺</button>
                </div>

                {jySlider('缩放', draft.transform.scaleX, 0.1, 4, 0.01, `${Math.round(draft.transform.scaleX * 100)}%`,
                  (s) => updateLocal({ ...draft, transform: { ...draft.transform, scaleX: s, scaleY: uniformScale ? s : draft.transform.scaleY } }),
                  (s) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { scaleX: s, scaleY: uniformScale ? s : draft.transform.scaleY } }, '缩放'),
                  'transform.scaleX',
                  1,
                )}

                <div className="jy-row between">
                  <span className="jy-label">等比缩放</span>
                  <label className="jy-toggle"><input type="checkbox" checked={uniformScale} onChange={(e) => setUniformScale(e.target.checked)} /><span className="jy-toggle-track" /></label>
                </div>

                <div className="jy-row">
                  <span className="jy-label">位置</span>
                  <div className="xy-inputs">
                    <label><span>X</span><input type="number" step={10} value={Math.round(draft.transform.x * project.settings.width)}
                      onChange={(e) => updateLocal({ ...draft, transform: { ...draft.transform, x: Number(e.target.value) / project.settings.width } })}
                      onBlur={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { x: Number(e.target.value) / project.settings.width } }, '移动 X')}
                    /></label>
                    <label><span>Y</span><input type="number" step={10} value={Math.round(draft.transform.y * project.settings.height)}
                      onChange={(e) => updateLocal({ ...draft, transform: { ...draft.transform, y: Number(e.target.value) / project.settings.height } })}
                      onBlur={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { y: Number(e.target.value) / project.settings.height } }, '移动 Y')}
                    /></label>
                  </div>
                  <button className="kf-btn" title="给 X 打关键帧" onClick={() => stampKf('transform.x', draft.transform.x)}>◇</button>
                </div>

                <div className="jy-row">
                  <span className="jy-label" title="双击重置默认值" style={{ cursor: 'pointer' }} onDoubleClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { rotation: 0 } }, '重置旋转')}>旋转</span>
                  <input type="range" className="jy-slider" min={-180} max={180} step={0.5} value={draft.transform.rotation}
                    onChange={(e) => updateLocal({ ...draft, transform: { ...draft.transform, rotation: Number(e.target.value) } })}
                    onPointerUp={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { rotation: Number((e.target as HTMLInputElement).value) } }, '旋转')}
                    onKeyUp={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { rotation: Number((e.target as HTMLInputElement).value) } }, '旋转')}
                  />
                  <span className="rot-dial" title={`角度 ${draft.transform.rotation.toFixed(1)}°`}>
                    <span className="rot-dial-hand" style={{ transform: `translateY(-50%) rotate(${draft.transform.rotation - 90}deg)` }} />
                  </span>
                  <span className="jy-val" style={{ width: 50 }}>{draft.transform.rotation.toFixed(1)}°</span>
                  <span className="kf-nav">
                    <button className={`kf-btn ${clip.keyframes['transform.rotation']?.length ? 'on' : ''}`} title={`在 ${localTime}s 打关键帧`} onClick={() => stampKf('transform.rotation', draft.transform.rotation)}>◆</button>
                  </span>
                </div>

                <div className="jy-row">
                  <span className="jy-label">圆角</span>
                  <input type="range" className="jy-slider" min={0} max={1} step={0.01} value={draft.transform.cornerRadius ?? 0}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      updateLocal({ ...draft, transform: { ...draft.transform, cornerRadius: v, cornerRadii: undefined } });
                    }}
                    onPointerUp={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { cornerRadius: Number((e.target as HTMLInputElement).value), cornerRadii: undefined } }, '圆角')}
                  />
                  <span className="jy-val">{Math.round((draft.transform.cornerRadius ?? 0) * 100)}</span>
                  <button className={`btn sm icon ${showCorners ? 'active' : ''}`} title="四角独立圆角" style={{ padding: '2px 5px', fontSize: 10 }} onClick={() => setShowCorners((v) => !v)}>四角</button>
                </div>

                {showCorners && (
                  <div className="corner-grid">
                    {(['左上', '右上', '右下', '左下'] as const).map((lbl, idx) => (
                      <label key={lbl}>
                        <span>{lbl}</span>
                        <input
                          type="number" min={0} max={100} value={Math.round(radii[idx]! * 100)}
                          onChange={(e) => {
                            const next: [number, number, number, number] = [...radii] as [number, number, number, number];
                            next[idx] = Math.max(0, Math.min(1, Number(e.target.value) / 100));
                            updateLocal({ ...draft, transform: { ...draft.transform, cornerRadii: next } });
                          }}
                          onBlur={(e) => {
                            const next: [number, number, number, number] = [...radii] as [number, number, number, number];
                            next[idx] = Math.max(0, Math.min(1, Number(e.target.value) / 100));
                            commitCmd({ type: 'set_transform', clipId: clip.id, transform: { cornerRadii: next } }, '独立圆角');
                          }}
                        />
                      </label>
                    ))}
                  </div>
                )}

                {/* 6 align + separator + 2 disabled distribute buttons (§1.1 & §6.4) */}
                <div className="align-bar-8">
                  <button title="左对齐" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { x: -0.25 } })}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="3" y1="2.5" x2="3" y2="15.5" /><rect x="6" y="4.5" width="9" height="3" rx="0.8" fill="currentColor" stroke="none" /><rect x="6" y="10.5" width="6" height="3" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button title="水平居中" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { x: 0 } })}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="9" y1="2.5" x2="9" y2="15.5" /><rect x="4" y="4.5" width="10" height="3" rx="0.8" fill="currentColor" stroke="none" /><rect x="5.5" y="10.5" width="7" height="3" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button title="右对齐" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { x: 0.25 } })}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="15" y1="2.5" x2="15" y2="15.5" /><rect x="3" y="4.5" width="9" height="3" rx="0.8" fill="currentColor" stroke="none" /><rect x="6" y="10.5" width="6" height="3" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button title="顶对齐" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { y: -0.25 } })}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="2.5" y1="3" x2="15.5" y2="3" /><rect x="4.5" y="6" width="3" height="9" rx="0.8" fill="currentColor" stroke="none" /><rect x="10.5" y="6" width="3" height="6" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button title="垂直居中" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { y: 0 } })}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="2.5" y1="9" x2="15.5" y2="9" /><rect x="4.5" y="4" width="3" height="10" rx="0.8" fill="currentColor" stroke="none" /><rect x="10.5" y="5.5" width="3" height="7" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button title="底对齐" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { y: 0.25 } })}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="2.5" y1="15" x2="15.5" y2="15" /><rect x="4.5" y="3" width="3" height="9" rx="0.8" fill="currentColor" stroke="none" /><rect x="10.5" y="6" width="3" height="6" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button disabled={!canDistribute} title={canDistribute ? '水平分布（已多选片段）' : '水平分布（Shift/Ctrl 多选 ≥3 个片段启用）'} onClick={() => distributeSelected('x')}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4"><line x1="2.5" y1="3" x2="2.5" y2="15" /><line x1="15.5" y1="3" x2="15.5" y2="15" /><rect x="7" y="5" width="4" height="8" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                  <button disabled={!canDistribute} title={canDistribute ? '垂直分布（已多选片段）' : '垂直分布（Shift/Ctrl 多选 ≥3 个片段启用）'} onClick={() => distributeSelected('y')}><svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4"><line x1="3" y1="2.5" x2="15" y2="2.5" /><line x1="3" y1="15.5" x2="15" y2="15.5" /><rect x="5" y="7" width="8" height="4" rx="0.8" fill="currentColor" stroke="none" /></svg></button>
                </div>

                {/* Collapsible ☑ 混合 section: 混合模式 ABOVE 不透明度 (§1.2 & §6.2) */}
                <div className="jy-check-card">
                  <div className="row between">
                    <label className="row" style={{ cursor: 'pointer' }}>
                      <input type="checkbox" checked={blendOn} onChange={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { blendEnabled: e.target.checked } }, '混合开关')} />
                      <strong>混合</strong>
                    </label>
                    <span className="row" style={{ gap: 2 }}>
                      <button className="icon-ghost" title="重置混合" onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { blendEnabled: true, blendMode: 'normal', opacity: 1 } })}>↺</button>
                      <button className="icon-ghost" onClick={() => setOpenMix((o) => !o)}>{openMix ? '▾' : '▸'}</button>
                    </span>
                  </div>
                  {openMix && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, opacity: blendOn ? 1 : 0.45 }}>
                      <div className="jy-row">
                        <span className="jy-label">混合模式</span>
                        <select
                          className="input compact"
                          style={{ flex: 1 }}
                          value={draft.transform.blendMode}
                          onChange={(e) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { blendMode: e.target.value as BlendMode } }, '混合模式')}
                        >
                          {BLEND_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                        </select>
                      </div>
                      {jySlider('不透明度', draft.transform.opacity, 0, 1, 0.01, `${Math.round(draft.transform.opacity * 100)}%`,
                        (opacity) => updateLocal({ ...draft, transform: { ...draft.transform, opacity } }),
                        (opacity) => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { opacity } }, '不透明度'),
                        'transform.opacity',
                      )}
                    </div>
                  )}
                </div>

                <div className="grid-2">
                  <button className={`btn sm ${draft.transform.mirrorX ? 'active' : ''}`} onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { mirrorX: !draft.transform.mirrorX } })}>水平镜像</button>
                  <button className={`btn sm ${draft.transform.mirrorY ? 'active' : ''}`} onClick={() => commitCmd({ type: 'set_transform', clipId: clip.id, transform: { mirrorY: !draft.transform.mirrorY } })}>垂直翻转</button>
                </div>

                {clip.kind === 'video' && (
                  <div className="jy-check-card">
                    <div className="row between">
                      <label className="row" style={{ cursor: 'pointer' }}>
                        <input type="checkbox" checked={Boolean(draft.stabilize)} onChange={(e) => commitCmd({ type: 'set_stabilize', clipId: clip.id, enabled: e.target.checked }, '视频防抖')} />
                        <strong>视频防抖</strong>
                      </label>
                      <select
                        className="input compact"
                        disabled={!draft.stabilize}
                        value={draft.stabilizeLevel ?? 'medium'}
                        onChange={(e) => commitCmd({ type: 'set_stabilize', clipId: clip.id, enabled: true, level: e.target.value })}
                      >
                        <option value="low">轻微</option>
                        <option value="medium">推荐</option>
                        <option value="high">强力</option>
                      </select>
                    </div>
                  </div>
                )}
              </>
            )}

            {videoSub === 'chroma' && (() => {
              const matPack = aiStatus?.packs.find((p) => p.id === 'isnet-anime');
              const matReady = matPack?.status === 'ready';
              return (
                <>
                  <div className="jy-check-card">
                    <div className="row between">
                      <strong style={{ fontSize: 12 }}>智能抠像（动漫/表情包）</strong>
                      <span className={`pill ${matReady ? 'ok' : ''}`} style={{ fontSize: 10 }}>{matReady ? '模型就绪' : 'Apache-2.0'}</span>
                    </div>
                    <div className="card-meta" style={{ fontSize: 10.5 }}>
                      {matReady ? matPack?.detail : '基于 onnxruntime 本地 CPU 运行（ISNet-Anime ~176MB，存往 E:\\Cutroom\\models\\matting\\）。'}
                    </div>
                    {!matReady ? (
                      <button
                        className="btn primary sm"
                        style={{ justifyContent: 'center' }}
                        disabled={mattingBusy}
                        onClick={async () => {
                          setMattingBusy(true);
                          onToast('正在下载 isnet-anime.onnx 至 E:\\Cutroom\\models\\matting\\ …');
                          try {
                            const r = await downloadMattingModelApi();
                            if (r.ok && r.status) { setAiStatus(r.status); onToast(`下载完成（${((r.bytes ?? 0) / 1024 / 1024).toFixed(1)} MB）`); }
                            else onToast(`下载失败：${r.error}`);
                          } finally { setMattingBusy(false); }
                        }}
                      >{mattingBusy ? '下载中…' : '下载轻量抠像模型到 E:'}</button>
                    ) : (
                      <>
                        {jySlider('羽化', matFeather, 0, 0.5, 0.02, `${Math.round(matFeather * 100)}`, setMatFeather, setMatFeather)}
                        {jySlider('边缘缩放', matEdge, -8, 8, 1, `${matEdge}`, setMatEdge, setMatEdge)}
                        <button
                          className="btn primary sm"
                          style={{ justifyContent: 'center' }}
                          disabled={mattingBusy || (clip.kind !== 'image' && clip.kind !== 'video')}
                          onClick={async () => {
                            setMattingBusy(true);
                            onToast('正在本地抠出透明 PNG…');
                            try {
                              const r = await cutoutClipApi({ clipId: clip.id, playheadSeconds: playhead, feather: matFeather, edge: matEdge });
                              if (r.ok && r.result) { onRefreshState(); onToast(`抠图完成（${(r.result.elapsedMs / 1000).toFixed(1)}s），已叠加至画中画轨道`); }
                              else onToast(`抠图失败：${r.error}`);
                            } finally { setMattingBusy(false); }
                          }}
                        >{mattingBusy ? '正在抠图…' : clip.kind === 'video' ? '抠出当前帧透明 PNG' : '一键抠出透明 PNG'}</button>
                      </>
                    )}
                  </div>
                <div className="jy-check-card">
                  <div className="row between">
                    <label className="row" style={{ cursor: 'pointer' }}>
                      <input type="checkbox" checked={draft.chromaKey.enabled} onChange={(e) => commitCmd({ type: 'set_chroma_key', clipId: clip.id, chromaKey: { enabled: e.target.checked } }, '色度抠图')} />
                      <strong>色度抠图</strong>
                    </label>
                    <button className="icon-ghost" onClick={() => setOpenChroma((o) => !o)}>{openChroma ? '▾' : '▸'}</button>
                  </div>
                  {openChroma && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                      <div className="jy-row between">
                        <span className="jy-label">取色</span>
                        <input type="color" value={draft.chromaKey.color} onChange={(e) => commitCmd({ type: 'set_chroma_key', clipId: clip.id, chromaKey: { color: e.target.value } })} />
                      </div>
                      {jySlider('强度', draft.chromaKey.similarity, 0.01, 0.8, 0.01, `${Math.round(draft.chromaKey.similarity * 100)}`,
                        (similarity) => updateLocal({ ...draft, chromaKey: { ...draft.chromaKey, similarity } }),
                        (similarity) => commitCmd({ type: 'set_chroma_key', clipId: clip.id, chromaKey: { similarity } }),
                      )}
                      {jySlider('羽化', draft.chromaKey.smoothness, 0.01, 0.6, 0.01, `${Math.round(draft.chromaKey.smoothness * 100)}`,
                        (smoothness) => updateLocal({ ...draft, chromaKey: { ...draft.chromaKey, smoothness } }),
                        (smoothness) => commitCmd({ type: 'set_chroma_key', clipId: clip.id, chromaKey: { smoothness } }),
                      )}
                      {jySlider('溢色', draft.chromaKey.spill, 0, 1, 0.02, `${Math.round(draft.chromaKey.spill * 100)}`,
                        (spill) => updateLocal({ ...draft, chromaKey: { ...draft.chromaKey, spill } }),
                        (spill) => commitCmd({ type: 'set_chroma_key', clipId: clip.id, chromaKey: { spill } }),
                      )}
                    </div>
                  )}
                </div>
                </>
              );
            })()}

            {videoSub === 'mask' && (
              <>
                <div className="row between">
                  <strong>蒙版 ({maskList.length})</strong>
                  <div className="row" style={{ gap: 4 }}>
                    <button className="btn sm" onClick={() => { commitCmd({ type: 'add_mask', clipId: clip.id, mask: { shape: 'rect' } }, '添加蒙版'); setActiveMaskIdx(maskList.length); }}>+ 添加</button>
                    {maskList.length > 0 && <button className="btn sm danger" onClick={() => { commitCmd({ type: 'remove_mask', clipId: clip.id, index: safeMaskIdx }, '移除蒙版'); setActiveMaskIdx(0); }}>删</button>}
                  </div>
                </div>
                {maskList.length > 0 && (
                  <div className="filter-chips">
                    {maskList.map((m, idx) => (
                      <button key={idx} className={`chip ${idx === safeMaskIdx ? 'active' : ''}`} onClick={() => setActiveMaskIdx(idx)}>
                        蒙版{idx + 1} · {MASK_OPTIONS.find((o) => o.shape === m.shape)?.label ?? m.shape}
                      </button>
                    ))}
                  </div>
                )}
                <div className="mask-grid">
                  {MASK_OPTIONS.map((opt) => {
                    const active = maskList.length > 0 && curMask.enabled && curMask.shape === opt.shape;
                    return (
                      <button key={opt.shape} className={`mask-tile ${active ? 'active' : ''}`} onClick={() => {
                        if (maskList.length === 0) { commitCmd({ type: 'add_mask', clipId: clip.id, mask: { shape: opt.shape } }, `蒙版 ${opt.label}`); setActiveMaskIdx(0); }
                        else commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { enabled: true, shape: opt.shape } }, `蒙版 ${opt.label}`);
                      }}>
                        {opt.icon}
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
                {maskList.length > 0 && (
                  <>
                    <div className="divider" />
                    <div className="jy-sec-head">
                      <span>蒙版{safeMaskIdx + 1} 参数</span>
                      <button className="btn sm" onClick={() => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { invert: !curMask.invert } })}>{curMask.invert ? '取消反转' : '反转'}</button>
                    </div>
                    {curMask.shape === 'text' && (
                      <input className="input" value={curMask.text ?? ''} placeholder="输入镂空文字" onChange={(e) => {
                        const nextList = maskList.map((m, i) => (i === safeMaskIdx ? { ...m, text: e.target.value } : m));
                        updateLocal({ ...draft, mask: nextList[0]!, masks: nextList });
                      }} onBlur={(e) => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { text: e.target.value } })} />
                    )}
                    <div className="jy-row">
                      <span className="jy-label">位置</span>
                      <div className="xy-inputs">
                        <label><span>X</span><input type="number" step={1} value={Math.round((curMask.x - 0.5) * 100)}
                          onChange={(e) => {
                            const nextList = maskList.map((m, i) => (i === safeMaskIdx ? { ...m, x: Math.max(0, Math.min(1, 0.5 + Number(e.target.value) / 100)) } : m));
                            updateLocal({ ...draft, mask: nextList[0]!, masks: nextList });
                          }}
                          onBlur={(e) => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { x: Math.max(0, Math.min(1, 0.5 + Number(e.target.value) / 100)) } })}
                        /></label>
                        <label><span>Y</span><input type="number" step={1} value={Math.round((curMask.y - 0.5) * 100)}
                          onChange={(e) => {
                            const nextList = maskList.map((m, i) => (i === safeMaskIdx ? { ...m, y: Math.max(0, Math.min(1, 0.5 + Number(e.target.value) / 100)) } : m));
                            updateLocal({ ...draft, mask: nextList[0]!, masks: nextList });
                          }}
                          onBlur={(e) => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { y: Math.max(0, Math.min(1, 0.5 + Number(e.target.value) / 100)) } })}
                        /></label>
                      </div>
                    </div>
                    <div className="jy-row">
                      <span className="jy-label">大小</span>
                      <div className="xy-inputs">
                        <label><span>宽</span><input type="number" min={5} max={150} value={Math.round(curMask.width * 100)}
                          onChange={(e) => {
                            const nextList = maskList.map((m, i) => (i === safeMaskIdx ? { ...m, width: Math.max(0.05, Math.min(1.5, Number(e.target.value) / 100)) } : m));
                            updateLocal({ ...draft, mask: nextList[0]!, masks: nextList });
                          }}
                          onBlur={(e) => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { width: Math.max(0.05, Math.min(1.5, Number(e.target.value) / 100)) } })}
                        /></label>
                        <label><span>高</span><input type="number" min={5} max={150} value={Math.round(curMask.height * 100)}
                          onChange={(e) => {
                            const nextList = maskList.map((m, i) => (i === safeMaskIdx ? { ...m, height: Math.max(0.05, Math.min(1.5, Number(e.target.value) / 100)) } : m));
                            updateLocal({ ...draft, mask: nextList[0]!, masks: nextList });
                          }}
                          onBlur={(e) => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { height: Math.max(0.05, Math.min(1.5, Number(e.target.value) / 100)) } })}
                        /></label>
                      </div>
                    </div>
                    {(['rotation', 'roundness', 'feather'] as const).map((field) => {
                      const spec = field === 'rotation' ? ['旋转', -180, 180, 0.5, `${curMask.rotation.toFixed(1)}°`]
                        : field === 'roundness' ? ['圆角', 0, 1, 0.02, `${Math.round(curMask.roundness * 100)}`]
                        : ['羽化', 0, 0.5, 0.01, `${Math.round(curMask.feather * 100)}`];
                      return jySlider(
                        spec[0] as string, curMask[field], spec[1] as number, spec[2] as number, spec[3] as number, spec[4] as string,
                        (v) => {
                          const nextList = maskList.map((m, i) => (i === safeMaskIdx ? { ...m, [field]: v } : m));
                          updateLocal({ ...draft, mask: nextList[0]!, masks: nextList });
                        },
                        (v) => commitCmd({ type: 'update_mask_at', clipId: clip.id, index: safeMaskIdx, mask: { [field]: v } }),
                      );
                    })}
                    <div className="card-meta">蒙版跟踪（双向跟踪）将在 P2 接入 SAM 2 本地模型包。</div>
                  </>
                )}
              </>
            )}
          </>
        )}

        {/* ================= 音频 (基础 / 声音效果 · Board 05) ================= */}
        {mainTab === 'audio' && (
          <>
            <div className="sub-seg" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
              <button className={`sub-seg-btn ${audioSub === 'basic' ? 'active' : ''}`} onClick={() => setAudioSub('basic')}>基础</button>
              <button className={`sub-seg-btn ${audioSub === 'fx' ? 'active' : ''}`} onClick={() => setAudioSub('fx')}>声音效果</button>
            </div>
            {audioSub === 'basic' ? (
              <>
                <div className="jy-sec-head">
                  <span>基础</span>
                  <button className="icon-ghost" title="重置音频" onClick={() => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { volume: 1, pan: 0, fadeInSeconds: 0, fadeOutSeconds: 0, muted: false } })}>↺</button>
                </div>
                {jySlider('音量', draft.audio.volume, 0, 4, 0.05, gainToDb(draft.audio.volume),
                  (volume) => updateLocal({ ...draft, audio: { ...draft.audio, volume } }),
                  (volume) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { volume } }, '音量'),
                  'audio.volume',
                  1,
                )}
                {jySlider('淡入时长', rtToSeconds(draft.audio.fadeIn), 0, 5, 0.1, `${rtToSeconds(draft.audio.fadeIn).toFixed(1)}s`,
                  (fadeInSeconds) => updateLocal({ ...draft, audio: { ...draft.audio, fadeIn: { value: Math.round(fadeInSeconds * project.settings.timebase), rate: project.settings.timebase } } }),
                  (fadeInSeconds) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { fadeInSeconds } }, '淡入'),
                  undefined,
                  0,
                )}
                {jySlider('淡出时长', rtToSeconds(draft.audio.fadeOut), 0, 5, 0.1, `${rtToSeconds(draft.audio.fadeOut).toFixed(1)}s`,
                  (fadeOutSeconds) => updateLocal({ ...draft, audio: { ...draft.audio, fadeOut: { value: Math.round(fadeOutSeconds * project.settings.timebase), rate: project.settings.timebase } } }),
                  (fadeOutSeconds) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { fadeOutSeconds } }, '淡出'),
                  undefined,
                  0,
                )}
                {jySlider('声像 Pan', draft.audio.pan, -1, 1, 0.05, draft.audio.pan.toFixed(2),
                  (pan) => updateLocal({ ...draft, audio: { ...draft.audio, pan } }),
                  (pan) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { pan } }),
                  undefined,
                  0,
                )}
                <div className="jy-row">
                  <span className="jy-label">音轨角色</span>
                  <select className="input compact" style={{ flex: 1 }} value={draft.audio.voiceRole ?? 'other'} onChange={(e) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { voiceRole: e.target.value } })}>
                    <option value="dialogue">口播 / 配音</option><option value="bgm">背景音乐</option><option value="sfx">音效</option><option value="other">其他</option>
                  </select>
                </div>
                <div className="divider" />
                <div className="jy-row between">
                  <span className="jy-label" style={{ width: 'auto' }}>响度统一 (-16 LUFS)</span>
                  <label className="jy-toggle"><input type="checkbox" checked={Boolean(draft.audio.loudnessNormalize)} onChange={(e) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { loudnessNormalize: e.target.checked, targetLufs: -16 } }, '响度统一')} /><span className="jy-toggle-track" /></label>
                </div>
                <div className="jy-row between">
                  <span className="jy-label" style={{ width: 'auto' }} title="导出时应用 FFmpeg afftdn 自适应 FFT 降噪">音频降噪 (FFT 实时)</span>
                  <label className="jy-toggle"><input type="checkbox" checked={(draft.audio.denoiseStrength ?? 0) > 0.05} onChange={(e) => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { denoiseStrength: e.target.checked ? 0.5 : 0 } }, '音频降噪')} /><span className="jy-toggle-track" /></label>
                </div>
                <div className="jy-check-card" style={{ marginTop: 4 }}>
                  <div className="row between">
                    <strong style={{ fontSize: 11.5 }}>人声 / BGM 分离</strong>
                    <span className={`pill ${aiStatus?.packs.find((p) => p.id === 'demucs')?.status === 'ready' ? 'ok' : ''}`} style={{ fontSize: 9.5 }}>
                      {aiStatus?.packs.find((p) => p.id === 'demucs')?.status === 'ready' ? '模型就绪' : 'MIT'}
                    </span>
                  </div>
                  <div className="card-meta" style={{ fontSize: 10 }}>本地 Kim_Vocal_2.onnx 拆出干净人声与伴奏两轨（零 VIP）。</div>
                  <button
                    className="btn sm"
                    style={{ justifyContent: 'center' }}
                    disabled={sepBusy || !clip.assetId}
                    onClick={async () => {
                      setSepBusy(true);
                      onToast('正在本地分离人声与 BGM…');
                      try {
                        const r = await separateClipApi({ clipId: clip.id });
                        if (r.ok && r.result) { onRefreshState(); onToast(`分离完成（${(r.result.elapsedMs / 1000).toFixed(1)}s），已拆出人声与伴奏两轨`); }
                        else onToast(`分离失败：${r.error}`);
                      } finally { setSepBusy(false); }
                    }}
                  >{sepBusy ? '分离中…' : '一键分离人声 / BGM'}</button>
                </div>
                <div className="jy-check-card" style={{ marginTop: 4 }}>
                  <div className="row between">
                    <strong style={{ fontSize: 11.5 }}>AI 神经降噪</strong>
                    <span className={`pill ${aiStatus?.packs.find((p) => p.id === 'deepfilternet')?.status === 'ready' ? 'ok' : ''}`} style={{ fontSize: 9.5 }}>
                      {aiStatus?.packs.find((p) => p.id === 'deepfilternet')?.status === 'ready' ? '模型就绪' : 'MIT/Apache'}
                    </span>
                  </div>
                  <div className="card-meta" style={{ fontSize: 10 }}>本地 DeepFilterNet3 ONNX 强力去除底噪与麦噪（零 VIP / 无 PyTorch）。</div>
                  <button
                    className="btn sm"
                    style={{ justifyContent: 'center' }}
                    disabled={denoiseBusy || !clip.assetId}
                    onClick={async () => {
                      setDenoiseBusy(true);
                      onToast('正在用 DeepFilterNet3 降噪…');
                      try {
                        const r = await denoiseClipApi({ clipId: clip.id, strength: 0.85, muteOriginal: true });
                        if (r.ok && r.result) { onRefreshState(); onToast(`降噪完成（${(r.result.elapsedMs / 1000).toFixed(1)}s），已输出干净音轨`); }
                        else onToast(`降噪失败：${r.error}`);
                      } finally { setDenoiseBusy(false); }
                    }}
                  >{denoiseBusy ? '降噪中…' : '一键 AI 神经降噪'}</button>
                </div>
              </>
            ) : (
              <>
                <div className="jy-sec-head">
                  <span>场景音（零 VIP 本地 DSP）</span>
                  <button className="icon-ghost" title="清除音效" onClick={() => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { audioFx: 'none' } })}>↺</button>
                </div>
                <div className="fx-preset-grid">
                  {([
                    ['none', '无效果'],
                    ['clear-voice', '清澈人声'],
                    ['echo', '回声'],
                    ['delay', '延迟回声'],
                    ['radio', '无线电'],
                    ['pitch-up', '升高音调'],
                    ['pitch-down', '降低音调'],
                  ] as Array<[AudioFxPreset, string]>).map(([fx, lbl]) => (
                    <button
                      key={fx}
                      className={`fx-preset-card ${(draft.audio.audioFx ?? 'none') === fx ? 'active' : ''}`}
                      onClick={() => commitCmd({ type: 'set_audio', clipId: clip.id, audio: { audioFx: fx } }, `声音效果 ${lbl}`)}
                    >{lbl}</button>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {/* ================= 变速 (常规 / 曲线 / 卡点 §2 & §6.5) ================= */}
        {mainTab === 'speed' && (
          <>
            <div className="sub-seg">
              <button className={`sub-seg-btn ${speedSub === 'normal' ? 'active' : ''}`} onClick={() => setSpeedSub('normal')}>常规变速</button>
              <button className={`sub-seg-btn ${speedSub === 'curve' ? 'active' : ''}`} onClick={() => setSpeedSub('curve')}>曲线变速</button>
              <button className={`sub-seg-btn ${speedSub === 'beat' ? 'active' : ''}`} onClick={() => setSpeedSub('beat')}>变速卡点</button>
            </div>
            {speedSub === 'normal' && (
              <>
                {jySlider('倍数', draft.speed, 0.25, 8, 0.05, `${draft.speed.toFixed(2)}x`,
                  (speed) => updateLocal({ ...draft, speed }),
                  (speed) => commitCmd({ type: 'set_speed', clipId: clip.id, speed }, '变速'),
                )}
                <div className="jy-row between"><span className="jy-label">时长</span><span className="jy-val" style={{ width: 'auto' }}>{((rtToSeconds(clip.duration) * clip.speed) / draft.speed).toFixed(1)}s</span></div>
                <div className="jy-row between"><span className="jy-label">声音变调</span><label className="jy-toggle"><input type="checkbox" checked={!draft.audio.preservePitch} onChange={(e) => commitCmd({ type: 'set_speed', clipId: clip.id, preservePitch: !e.target.checked })} /><span className="jy-toggle-track" /></label></div>
                <div className="jy-row between"><span className="jy-label">倒放</span><label className="jy-toggle"><input type="checkbox" checked={draft.reverse} onChange={(e) => commitCmd({ type: 'set_speed', clipId: clip.id, reverse: e.target.checked })} /><span className="jy-toggle-track" /></label></div>
                <button className="btn sm" style={{ alignSelf: 'flex-end' }} onClick={() => commitCmd({ type: 'set_speed', clipId: clip.id, speed: 1, speedCurve: 'none', reverse: false, preservePitch: true }, '重置变速')}>重置</button>
                <div className="jy-check-card" style={{ marginTop: 6 }}>
                  <div className="row between">
                    <strong style={{ fontSize: 11.5 }}>光流补帧 (RIFE)</strong>
                    <span className={`pill ${aiStatus?.packs.find((p) => p.id === 'practical-rife')?.status === 'ready' ? 'ok' : ''}`} style={{ fontSize: 9.5 }}>
                      {aiStatus?.packs.find((p) => p.id === 'practical-rife')?.status === 'ready' ? '模型就绪' : 'MIT'}
                    </span>
                  </div>
                  <div className="card-meta" style={{ fontSize: 10 }}>本地 rife-ncnn-vulkan (v4.6，Vulkan GPU) 生成 2× 丝滑慢动作（≤12s）。</div>
                  <button
                    className="btn sm"
                    style={{ justifyContent: 'center' }}
                    disabled={rifeBusy || !clip.assetId || clip.kind !== 'video'}
                    onClick={async () => {
                      setRifeBusy(true);
                      onToast('正在用 RIFE Vulkan GPU 光流补帧…');
                      try {
                        const r = await interpolateClipApi({ clipId: clip.id, factor: 2, slowMo: true });
                        if (r.ok && r.result) { onRefreshState(); onToast(`补帧完成（${(r.result.elapsedMs / 1000).toFixed(1)}s），已插入 2× 慢放片段`); }
                        else onToast(`补帧失败：${r.error}`);
                      } finally { setRifeBusy(false); }
                    }}
                  >{rifeBusy ? '补帧中…' : '生成 2× 丝滑慢动作'}</button>
                </div>
              </>
            )}
            {speedSub === 'curve' && (
              <>
                <div className="mask-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                  {SPEED_CURVES.map((sc) => (
                    <button key={sc.id} className={`mask-tile ${(draft.speedCurve ?? 'none') === sc.id ? 'active' : ''}`} onClick={() => commitCmd({ type: 'set_speed', clipId: clip.id, speedCurve: sc.id }, `曲线变速 ${sc.label}`)}>
                      {sc.id === 'none' ? (
                        <svg viewBox="0 0 28 28" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="14" cy="14" r="9" /><line x1="8" y1="20" x2="20" y2="8" /></svg>
                      ) : (
                        <svg viewBox="0 0 40 28" width="46" height="26" fill="none">
                          <line x1="2" y1="8" x2="38" y2="8" stroke="#454545" strokeDasharray="2 2" strokeWidth="1" />
                          <line x1="2" y1="16" x2="38" y2="16" stroke="#555" strokeWidth="1" />
                          <line x1="2" y1="23" x2="38" y2="23" stroke="#454545" strokeDasharray="2 2" strokeWidth="1" />
                          <path d={sc.d} stroke="#eab308" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      )}
                      <span>{sc.label}</span>
                    </button>
                  ))}
                </div>
                <div className="card-meta">注：曲线重映射采样导出将在 P2 对接 FFmpeg 时间重映射。</div>
              </>
            )}
            {speedSub === 'beat' && (
              <div className="empty-hint" style={{ padding: '16px 6px' }}>变速卡点预设（闪光 / 摇摆模糊 / 闪黑变焦 / 复古运镜 / 彩虹）将联动素材「分析」出的节拍点自动生成速度曲线（P2）。</div>
            )}
          </>
        )}

        {/* ================= 动画 ================= */}
        {mainTab === 'anim' && (
          <>
            <div className="sub-seg">
              <button className={`sub-seg-btn ${animSub === 'in' ? 'active' : ''}`} onClick={() => setAnimSub('in')}>入场</button>
              <button className={`sub-seg-btn ${animSub === 'out' ? 'active' : ''}`} onClick={() => setAnimSub('out')}>出场</button>
              <button className={`sub-seg-btn ${animSub === 'combo' ? 'active' : ''}`} onClick={() => setAnimSub('combo')}>组合</button>
            </div>
            {animSub === 'in' && (
              <>
                <div className="mask-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                  {([['none', '无'], ['fade', '渐显'], ['pop', '弹入'], ['slide-left', '左滑'], ['slide-up', '上滑'], ['zoom-in', '缩放']] as const).map(([k, lbl]) => (
                    <button key={k} className={`mask-tile ${anim.in === k ? 'active' : ''}`} onClick={() => commitCmd({ type: 'set_animation', clipId: clip.id, animation: { in: k } }, `入场动画 ${lbl}`)}>{lbl}</button>
                  ))}
                </div>
                {anim.in !== 'none' && jySlider('时长', anim.inDuration, 0.1, 2, 0.05, `${anim.inDuration.toFixed(2)}s`,
                  (inDuration) => updateLocal({ ...draft, animation: { ...anim, inDuration } }),
                  (inDuration) => commitCmd({ type: 'set_animation', clipId: clip.id, animation: { inDuration } }),
                )}
              </>
            )}
            {animSub === 'out' && (
              <>
                <div className="mask-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                  {([['none', '无'], ['fade', '渐隐'], ['slide-right', '右滑'], ['slide-down', '下滑'], ['zoom-out', '缩小']] as const).map(([k, lbl]) => (
                    <button key={k} className={`mask-tile ${anim.out === k ? 'active' : ''}`} onClick={() => commitCmd({ type: 'set_animation', clipId: clip.id, animation: { out: k } }, `出场动画 ${lbl}`)}>{lbl}</button>
                  ))}
                </div>
                {anim.out !== 'none' && jySlider('时长', anim.outDuration, 0.1, 2, 0.05, `${anim.outDuration.toFixed(2)}s`,
                  (outDuration) => updateLocal({ ...draft, animation: { ...anim, outDuration } }),
                  (outDuration) => commitCmd({ type: 'set_animation', clipId: clip.id, animation: { outDuration } }),
                )}
              </>
            )}
            {animSub === 'combo' && (
              <div className="mask-grid" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
                {([['none', '无'], ['pulse', '呼吸脉冲'], ['float', '轻微悬浮'], ['shake', '震动']] as const).map(([k, lbl]) => (
                  <button key={k} className={`mask-tile ${anim.combo === k ? 'active' : ''}`} onClick={() => commitCmd({ type: 'set_animation', clipId: clip.id, animation: { combo: k } }, `组合动画 ${lbl}`)}>{lbl}</button>
                ))}
              </div>
            )}
          </>
        )}

        {/* ================= 调节 (基础 / HSL / 曲线 / 色轮 §3 & §6.6) ================= */}
        {mainTab === 'color' && (
          <>
            <div className="sub-seg" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
              <button className={`sub-seg-btn ${colorSub === 'basic' ? 'active' : ''}`} onClick={() => setColorSub('basic')}>基础</button>
              <button className={`sub-seg-btn ${colorSub === 'hsl' ? 'active' : ''}`} onClick={() => setColorSub('hsl')}>HSL</button>
              <button className={`sub-seg-btn ${colorSub === 'curves' ? 'active' : ''}`} onClick={() => setColorSub('curves')}>曲线</button>
              <button className={`sub-seg-btn ${colorSub === 'wheels' ? 'active' : ''}`} onClick={() => setColorSub('wheels')}>色轮</button>
            </div>

            {colorSub === 'basic' && (
              <>
                <div className="jy-sec-head">
                  <span>调整</span>
                  <button className="icon-ghost" title="重置调色" onClick={() => commitCmd({ type: 'set_color', clipId: clip.id, color: { temperature: 0, tint: 0, saturation: 0, vibrance: 0, brightness: 0, contrast: 0, highlights: 0, shadows: 0, white: 0, black: 0, sharpness: 0, clarity: 0, grain: 0, fade: 0, vignette: 0, blur: 0 } })}>↺</button>
                </div>
                {([
                  ['色温', 'temperature', -1, 1], ['色调', 'tint', -1, 1], ['饱和度', 'saturation', -1, 1], ['自然饱和', 'vibrance', -1, 1],
                  ['亮度', 'brightness', -0.5, 0.5], ['对比度', 'contrast', -0.8, 1], ['高光', 'highlights', -1, 1], ['阴影', 'shadows', -1, 1], ['白色', 'white', -1, 1], ['黑色', 'black', -1, 1],
                  ['锐化', 'sharpness', 0, 1], ['清晰', 'clarity', 0, 1], ['颗粒', 'grain', 0, 1], ['褪色', 'fade', 0, 1], ['暗角', 'vignette', 0, 1],
                ] as const).map(([lbl, key, min, max]) => {
                  const v = Number(draft.color[key] ?? 0);
                  return jySlider(lbl, v, min, max, 0.01, `${Math.round(v * 100)}`,
                    (val) => updateLocal({ ...draft, color: { ...draft.color, [key]: val } }),
                    (val) => commitCmd({ type: 'set_color', clipId: clip.id, color: { [key]: val } }),
                    undefined,
                    0,
                  );
                })}
                <div className="field">
                  <div className="field-head">
                    <span>.cube LUT 滤镜库</span>
                    <label className="btn sm" style={{ padding: '1px 6px', fontSize: 10, cursor: 'pointer' }}>
                      上传 .cube
                      <input type="file" accept=".cube" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onUploadLut(f); e.target.value = ''; }} />
                    </label>
                  </div>
                  {luts.length > 0 && (
                    <select className="input compact" style={{ width: '100%' }} value={draft.color.lutPath ?? ''} onChange={(e) => commitCmd({ type: 'set_color', clipId: clip.id, color: { lutPath: e.target.value || undefined } }, '应用 LUT')}>
                      <option value="">不使用 LUT</option>
                      {luts.map((l) => <option key={l.path} value={l.path}>{l.name}</option>)}
                    </select>
                  )}
                  <input className="input" defaultValue={draft.color.lutPath ?? ''} key={draft.color.lutPath ?? 'no-lut'} placeholder="或填写本地路径 E:\LUTs\film.cube" onBlur={(e) => commitCmd({ type: 'set_color', clipId: clip.id, color: { lutPath: e.target.value || undefined } })} />
                </div>
                {draft.color.lutPath && jySlider('LUT 强度', draft.color.lutIntensity ?? 1, 0, 1, 0.02, `${Math.round((draft.color.lutIntensity ?? 1) * 100)}%`,
                  (lutIntensity) => updateLocal({ ...draft, color: { ...draft.color, lutIntensity } }),
                  (lutIntensity) => commitCmd({ type: 'set_color', clipId: clip.id, color: { lutIntensity } }, 'LUT 强度'),
                  undefined,
                  1,
                )}
              </>
            )}

            {colorSub === 'hsl' && (
              <>
                <div className="jy-sec-head">
                  <span>HSL基础</span>
                  <button className="icon-ghost" title="重置当前色相" onClick={() => {
                    const nextHsl = { ...(draft.color.hsl ?? {}), [activeHsl]: { h: 0, s: 0, l: 0 } };
                    commitCmd({ type: 'set_color', clipId: clip.id, color: { hsl: nextHsl } });
                  }}>↺</button>
                </div>
                <div className="hsl-dots">
                  {HSL_COLORS.map((c) => (
                    <button
                      key={c.key}
                      title={c.label}
                      className={`hsl-dot ${activeHsl === c.key ? 'active' : ''}`}
                      style={{ '--hsl-color': c.hex } as React.CSSProperties}
                      onClick={() => setActiveHsl(c.key)}
                    />
                  ))}
                </div>
                {(['h', 's', 'l'] as const).map((ch) => {
                  const lbl = ch === 'h' ? '色相' : ch === 's' ? '饱和度' : '亮度';
                  const activeHex = HSL_COLORS.find((c) => c.key === activeHsl)?.hex ?? '#ef4444';
                  return (
                    <div key={ch} className="jy-row">
                      <span className="jy-label">{lbl}</span>
                      <input
                        type="range"
                        className={`jy-slider hsl-slider-${ch}`}
                        style={{ '--hsl-active': activeHex } as React.CSSProperties}
                        min={-1} max={1} step={0.01}
                        value={curHsl[ch]}
                        onChange={(e) => {
                          const nextHsl = { ...(draft.color.hsl ?? {}), [activeHsl]: { ...curHsl, [ch]: Number(e.target.value) } };
                          updateLocal({ ...draft, color: { ...draft.color, hsl: nextHsl } });
                        }}
                        onPointerUp={(e) => {
                          const nextHsl = { ...(draft.color.hsl ?? {}), [activeHsl]: { ...curHsl, [ch]: Number((e.target as HTMLInputElement).value) } };
                          commitCmd({ type: 'set_color', clipId: clip.id, color: { hsl: nextHsl } }, 'HSL 调节');
                        }}
                      />
                      <span className="jy-val">{Math.round(curHsl[ch] * 100)}</span>
                    </div>
                  );
                })}
              </>
            )}

            {colorSub === 'curves' && (
              <>
                <div className="jy-sec-head">
                  <span>RGB曲线</span>
                  <button className="icon-ghost" title="重置曲线" onClick={() => commitCmd({ type: 'set_color', clipId: clip.id, color: { curves: { ...(draft.color.curves ?? {}), [activeCurveCh]: [[0, 0], [1, 1]] } } })}>↺</button>
                </div>
                <div className="row" style={{ gap: 5 }}>
                  {([['l', 'L'], ['r', 'R'], ['g', 'G'], ['b', 'B']] as const).map(([k, lbl]) => (
                    <button
                      key={k}
                      className={`curve-ch-btn ch-${k} ${activeCurveCh === k ? 'active' : ''}`}
                      onClick={() => setActiveCurveCh(k)}
                    >{lbl}</button>
                  ))}
                </div>
                <svg
                  className="curve-box"
                  viewBox="0 0 200 200"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    const x = Math.max(0.02, Math.min(0.98, (e.clientX - r.left) / r.width));
                    const y = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
                    const nextPts = [...curvePts, [Number(x.toFixed(3)), Number(y.toFixed(3))] as CurvePoint].sort((a, b) => a[0] - b[0]);
                    commitCmd({ type: 'set_color', clipId: clip.id, color: { curves: { ...(draft.color.curves ?? {}), [activeCurveCh]: nextPts } } }, 'RGB 曲线');
                  }}
                >
                  {[50, 100, 150].map((v) => <g key={v}><line x1={v} y1={0} x2={v} y2={200} stroke="#696969" strokeWidth="1" /><line x1={0} y1={v} x2={200} y2={v} stroke="#696969" strokeWidth="1" /></g>)}
                  <polyline
                    fill="none"
                    stroke={activeCurveCh === 'r' ? '#ef4444' : activeCurveCh === 'g' ? '#22c55e' : activeCurveCh === 'b' ? '#3b82f6' : '#ffffff'}
                    strokeWidth="2.2"
                    points={[...curvePts].sort((a, b) => a[0] - b[0]).map(([x, y]) => `${x * 200},${(1 - y) * 200}`).join(' ')}
                  />
                  {curvePts.map(([x, y], i) => <circle key={i} cx={x * 200} cy={(1 - y) * 200} r={4} fill="#fff" stroke="#111" strokeWidth="1" />)}
                </svg>
                <div className="card-meta">点击网格添加控制点（画布实时预览，导出走 FFmpeg curves 滤镜）。</div>
              </>
            )}

            {colorSub === 'wheels' && (
              <>
                <div className="jy-sec-head">
                  <span>色轮</span>
                  <button className="icon-ghost" title="重置全部色轮" onClick={() => commitCmd({ type: 'set_color', clipId: clip.id, color: { wheels: { shadows: [0, 0, 0], midtones: [0, 0, 0], highlights: [0, 0, 0], offset: [0, 0, 0], intensity: 1 } } })}>↺</button>
                </div>
                {jySlider('强度', wheels.intensity, 0, 1, 0.02, `${Math.round(wheels.intensity * 100)}`,
                  (intensity) => updateLocal({ ...draft, color: { ...draft.color, wheels: { ...wheels, intensity } } }),
                  (intensity) => commitCmd({ type: 'set_color', clipId: clip.id, color: { wheels: { ...wheels, intensity } } }),
                  undefined,
                  1,
                )}
                <div className="wheel-grid">
                  {([['shadows', '暗部'], ['midtones', '中灰'], ['highlights', '亮部'], ['offset', '偏移']] as Array<[WheelKey, string]>).map(([wk, lbl]) => {
                    const rgb = wheels[wk];
                    return (
                      <div key={wk} className="wheel-card">
                        <div className="row between" style={{ fontSize: 11 }}>
                          <span>{lbl}</span>
                          <button className="icon-ghost" onClick={() => commitCmd({ type: 'set_color', clipId: clip.id, color: { wheels: { ...wheels, [wk]: [0, 0, 0] } } })}>↺</button>
                        </div>
                        <div
                          className="color-wheel"
                          onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            const dx = ((e.clientX - r.left) / r.width) * 2 - 1;
                            const dy = ((e.clientY - r.top) / r.height) * 2 - 1;
                            const dist = Math.min(1, Math.hypot(dx, dy));
                            const angle = Math.atan2(dy, dx);
                            const next: [number, number, number] = [
                              Number((Math.cos(angle) * dist * 0.4).toFixed(2)),
                              Number((Math.cos(angle - 2.094) * dist * 0.4).toFixed(2)),
                              Number((Math.cos(angle + 2.094) * dist * 0.4).toFixed(2)),
                            ];
                            commitCmd({ type: 'set_color', clipId: clip.id, color: { wheels: { ...wheels, [wk]: next } } }, `色轮 ${lbl}`);
                          }}
                        >
                          <span className="wheel-dot" style={{ left: `${50 + (rgb[0] - rgb[2] * 0.5) * 90}%`, top: `${50 + (rgb[1] - rgb[2] * 0.5) * 90}%` }} />
                        </div>
                        <div className="wheel-rgb-row">
                          <span className="wheel-rgb-cell r">{rgb[0].toFixed(2)}</span>
                          <span className="wheel-rgb-cell g">{rgb[1].toFixed(2)}</span>
                          <span className="wheel-rgb-cell b">{rgb[2].toFixed(2)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/* Pinned across ALL 4 调节 sub-tabs (matches Board 06!) */}
            <div className="row" style={{ marginTop: 4 }}>
              <button className="btn sm" style={{ flex: 1, justifyContent: 'center' }} onClick={() => openSavePreset('color')}>保存预设</button>
              <button className="btn sm" style={{ flex: 1, justifyContent: 'center' }} onClick={() => commitCmd({ type: 'set_color_all', sourceClipId: clip.id }, '调色应用全部')}>应用全部</button>
            </div>
          </>
        )}

        {/* ================= 文本 / 字幕 ================= */}
        {mainTab === 'text' && clip.kind === 'text' && draft.text && (() => {
          const isSub = isSubtitleClip(clip, project);
          const allSubs = getSubtitleClips(project, true);
          const q = subSearch.trim().toLowerCase();
          const filteredSubs = q ? allSubs.filter((s) => (s.text?.content ?? '').toLowerCase().includes(q)) : allSubs;
          const activeTextSub: 'list' | 'style' = isSub ? textSub : 'style';
          const syncStyle = isSub && subSyncAll;
          const commitTextStyle = (patch: Partial<NonNullable<Clip['text']>>, label?: string) => {
            if (syncStyle) {
              commitCmd({ type: 'apply_subtitle_style_all', sourceClipId: clip.id, text: patch }, label ?? '统一修改字幕样式');
            } else {
              commitCmd({ type: 'set_text', clipId: clip.id, text: patch }, label);
            }
          };
          const commitTextY = (y: number) => {
            if (syncStyle) {
              commitCmd({ type: 'apply_subtitle_style_all', y }, '统一调整字幕高度');
            } else {
              commitCmd({ type: 'set_transform', clipId: clip.id, transform: { y } }, '字幕位置 Y');
            }
          };
          const commitSubContent = (targetId: string, nextVal: string) => {
            setEditingSubId(null);
            const target = allSubs.find((s) => s.id === targetId);
            if (!target || (target.text?.content ?? '') === nextVal) return;
            commitCmd({ type: 'set_text', clipId: targetId, text: { content: nextVal } }, '编辑字幕文案');
          };
          return (
            <>
              <div className="row between" style={{ gap: 6 }}>
                <span className="pill" style={isSub ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}>
                  {isSub ? '字幕类型' : '普通文本'}
                </span>
                <button
                  className="btn sm"
                  style={{ fontSize: 10.5, padding: '2px 7px' }}
                  onClick={() => commitCmd({ type: 'set_clip_flags', clipId: clip.id, textRole: isSub ? 'title' : 'subtitle' }, isSub ? '转为普通文本' : '转为字幕')}
                >{isSub ? '转为普通文本' : '设为字幕'}</button>
              </div>

              {isSub && (
                <div className="sub-seg">
                  <button className={`sub-seg-btn ${activeTextSub === 'list' ? 'active' : ''}`} onClick={() => setTextSub('list')}>字幕列表 ({allSubs.length})</button>
                  <button className={`sub-seg-btn ${activeTextSub === 'style' ? 'active' : ''}`} onClick={() => setTextSub('style')}>样式</button>
                </div>
              )}

              {activeTextSub === 'list' && isSub ? (
                <>
                  <div className="row" style={{ gap: 5 }}>
                    <input className="input compact" style={{ flex: 1 }} placeholder="搜索字幕文案…" value={subSearch} onChange={(e) => setSubSearch(e.target.value)} />
                    <button
                      className="btn sm"
                      title="在播放头新增字幕"
                      onClick={() => commitCmd({ type: 'add_clip', trackId: clip.trackId, kind: 'text', textRole: 'subtitle', start: playhead, duration: 2.5, text: '输入新字幕' }, '新增字幕')}
                    >+ 新增</button>
                  </div>
                  <div className="sub-list">
                    {filteredSubs.map((sc, idx) => {
                      const sSec = rtToSeconds(sc.start);
                      const isSel = sc.id === clip.id;
                      const isEd = editingSubId === sc.id;
                      return (
                        <div
                          key={sc.id}
                          className={`sub-item ${isSel ? 'active' : ''} ${sc.disabled ? 'is-disabled' : ''}`}
                          onClick={() => {
                            onSeek(sSec);
                            onSelectClip(sc.id);
                          }}
                        >
                          <div className="sub-item-head">
                            <span className="sub-item-idx">#{idx + 1}</span>
                            <span className="sub-item-tc">{rtFormatTimecode(sc.start, project.settings.fps)}</span>
                            {sc.disabled && <span className="tl-clip-flag">停用</span>}
                          </div>
                          {isEd ? (
                            <textarea
                              className="input sub-item-edit"
                              rows={2}
                              autoFocus
                              value={editingSubVal}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setEditingSubVal(e.target.value)}
                              onBlur={() => commitSubContent(sc.id, editingSubVal)}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') { e.stopPropagation(); setEditingSubId(null); }
                                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitSubContent(sc.id, editingSubVal); }
                              }}
                            />
                          ) : (
                            <div
                              className="sub-item-text"
                              title="点击直接修改字幕内容"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSeek(sSec);
                                onSelectClip(sc.id);
                                setEditingSubId(sc.id);
                                setEditingSubVal(sc.text?.content ?? '');
                              }}
                            >{sc.text?.content}</div>
                          )}
                        </div>
                      );
                    })}
                    {filteredSubs.length === 0 && <div className="empty-hint" style={{ padding: 14 }}>无匹配字幕</div>}
                  </div>
                </>
              ) : (
                <>
                  {isSub && (
                    <div className="sub-sync-bar">
                      <label className="row" style={{ gap: 6, cursor: 'pointer', fontSize: 11.5 }}>
                        <input type="checkbox" checked={subSyncAll} onChange={(e) => setSubSyncAll(e.target.checked)} />
                        <span>样式应用到全部字幕 ({allSubs.length})</span>
                      </label>
                      <button
                        className="btn sm"
                        style={{ fontSize: 10.5, padding: '1px 7px' }}
                        title="立即把当前字幕样式同步给全部字幕（不改文案）"
                        onClick={() => commitCmd({ type: 'apply_subtitle_style_all', sourceClipId: clip.id, y: draft.transform.y }, '样式同步全部字幕')}
                      >套用全部</button>
                    </div>
                  )}
                  <div className="field"><div className="field-head"><span>{isSub ? '当前句文案' : '文本内容'}</span></div>
                    <textarea className="input" rows={2} value={draft.text.content} onChange={(e) => updateLocal({ ...draft, text: { ...draft.text!, content: e.target.value } })} onBlur={(e) => commitCmd({ type: 'set_text', clipId: clip.id, text: { content: e.target.value } }, '修改字幕')} />
                  </div>
                  <div className="jy-row">
                    <span className="jy-label">字体</span>
                    <select className="input compact" style={{ flex: 1 }} value={draft.text.fontFamily} onChange={(e) => commitTextStyle({ fontFamily: e.target.value }, '字体')}>
                      <option value="Microsoft YaHei, PingFang SC, sans-serif">微软雅黑</option>
                      <option value="PingFang SC, Microsoft YaHei, sans-serif">苹方</option>
                      <option value="Source Han Sans SC, Microsoft YaHei, sans-serif">思源黑体</option>
                      <option value="Noto Sans SC, Microsoft YaHei, sans-serif">Noto Sans SC</option>
                      <option value="SimHei, Microsoft YaHei, sans-serif">黑体</option>
                    </select>
                  </div>
                  {jySlider('字号', draft.text.fontSize, 18, 220, 1, `${draft.text.fontSize}`,
                    (fontSize) => updateLocal({ ...draft, text: { ...draft.text!, fontSize } }),
                    (fontSize) => commitTextStyle({ fontSize }, '字号'),
                  )}
                  {jySlider('垂直位置', draft.transform.y, -0.48, 0.48, 0.01, `${Math.round(draft.transform.y * 100)}%`,
                    (y) => updateLocal({ ...draft, transform: { ...draft.transform, y } }),
                    (y) => commitTextY(y),
                  )}
                  <div className="jy-row between">
                    <span className="jy-label">样式 / 对齐</span>
                    <span className="row" style={{ gap: 4 }}>
                      <button className={`btn sm ${draft.text.bold ? 'active' : ''}`} style={{ padding: '2px 7px', fontWeight: 700 }} onClick={() => commitTextStyle({ bold: !draft.text!.bold }, '加粗')}>B</button>
                      {(['left', 'center', 'right'] as const).map((al) => (
                        <button key={al} className={`btn sm ${draft.text!.align === al ? 'active' : ''}`} style={{ padding: '2px 6px', fontSize: 10.5 }} onClick={() => commitTextStyle({ align: al }, '对齐')}>
                          {al === 'left' ? '左' : al === 'center' ? '中' : '右'}
                        </button>
                      ))}
                    </span>
                  </div>
                  <div className="jy-row between">
                    <span className="jy-label">字 / 描边 / 背景</span>
                    <span className="row" style={{ gap: 4 }}>
                      <input type="color" title="文字颜色" value={draft.text.color} onChange={(e) => commitTextStyle({ color: e.target.value }, '文字颜色')} />
                      <input type="color" title="描边颜色" value={draft.text.strokeColor} onChange={(e) => commitTextStyle({ strokeColor: e.target.value }, '描边颜色')} />
                      <input type="color" title="背景色" value={draft.text.bgColor || '#000000'} onChange={(e) => commitTextStyle({ bgColor: e.target.value }, '背景色')} />
                      {draft.text.bgColor && (
                        <button className="btn sm" style={{ padding: '1px 5px', fontSize: 10 }} title="清除背景框" onClick={() => commitTextStyle({ bgColor: '' }, '清除背景')}>无底</button>
                      )}
                    </span>
                  </div>
                  {jySlider('描边', draft.text.strokeWidth, 0, 12, 1, `${draft.text.strokeWidth}`,
                    (strokeWidth) => updateLocal({ ...draft, text: { ...draft.text!, strokeWidth } }),
                    (strokeWidth) => commitTextStyle({ strokeWidth }, '描边'),
                  )}
                  {jySlider('阴影模糊', draft.text.shadowBlur, 0, 32, 1, `${draft.text.shadowBlur}`,
                    (shadowBlur) => updateLocal({ ...draft, text: { ...draft.text!, shadowBlur } }),
                    (shadowBlur) => commitTextStyle({ shadowBlur }, '阴影'),
                  )}
                  <div className="jy-row">
                    <span className="jy-label">入场动画</span>
                    <select className="input compact" style={{ flex: 1 }} value={draft.text.animIn} onChange={(e) => commitTextStyle({ animIn: e.target.value as NonNullable<Clip['text']>['animIn'] }, '入场动画')}>
                      <option value="none">无</option><option value="fade">渐显</option><option value="pop">弹入</option><option value="slide-up">上滑</option><option value="typewriter">打字机</option>
                    </select>
                  </div>
                </>
              )}
            </>
          );
        })()}

        <div style={{ marginTop: 'auto', paddingTop: 10 }}>
          <div className="divider" style={{ marginBottom: 8 }} />
          <div className="row">
            <button className="btn sm" style={{ flex: 1, justifyContent: 'center' }} onClick={() => openSavePreset('compound')}>存为个人预设 (片段)</button>
            <button className="btn sm" style={{ flex: 1, justifyContent: 'center' }} onClick={() => openSavePreset(clip.kind === 'text' ? 'text' : mainTab === 'color' ? 'color' : mainTab === 'audio' ? 'audio' : 'effect')}>存样式预设</button>
          </div>
        </div>
      </div>

      {showPresetModal && (
        <div className="modal-backdrop" onClick={() => setShowPresetModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>保存到全局「个人预设」</h3>
            <div className="card-meta">片段预设会用 FFmpeg 精确切出独立小文件存到 E:\Cutroom\data\presets\media\，删掉整集原片也不会丢链。</div>
            <div className="field"><div className="field-head"><span>预设名称</span></div><input className="input" autoFocus value={presetForm.name} onChange={(e) => setPresetForm({ ...presetForm, name: e.target.value })} /></div>
            <div className="grid-2">
              <div className="field"><div className="field-head"><span>类型</span></div>
                <select className="input" value={presetForm.kind} onChange={(e) => setPresetForm({ ...presetForm, kind: e.target.value as PresetKind })}>
                  <option value="compound">独立切片（物理分割 + 封面）</option><option value="text">文本样式</option><option value="color">调色参数</option><option value="effect">动效 / 蒙版 / 抠像</option><option value="audio">音频参数</option>
                </select>
              </div>
              <div className="field"><div className="field-head"><span>放入文件夹</span></div>
                <select className="input" value={presetForm.folderId} onChange={(e) => setPresetForm({ ...presetForm, folderId: e.target.value })}>
                  <option value="">根目录</option>{presetFolders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </div>
            </div>
            <div className="field"><div className="field-head"><span>标签（逗号分隔）</span></div><input className="input" placeholder="如：异议, 震惊, 四月谎言" value={presetForm.tags} onChange={(e) => setPresetForm({ ...presetForm, tags: e.target.value })} /></div>
            <div className="field"><div className="field-head"><span>台词 / 备注（可选）</span></div><input className="input" placeholder="如：主角拍桌大喊异议" value={presetForm.description} onChange={(e) => setPresetForm({ ...presetForm, description: e.target.value })} /></div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button className="btn sm" onClick={() => setShowPresetModal(false)}>取消</button>
              <button className="btn primary sm" onClick={async () => {
                const tags = presetForm.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
                await onSaveGlobalPreset(clip.id, presetForm.name, presetForm.kind, presetForm.folderId || null, tags, presetForm.description);
                setShowPresetModal(false);
              }}>切片并保存</button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
