import { useEffect, useState } from 'react';
import { type CutroomCommand, type CutroomProject, rtToSeconds } from '@cutroom/core';
import { type AiStatusPayload, fetchAiStatusApi, transcribeAssetApi } from './api.js';

interface SubtitlesTabProps {
  project: CutroomProject;
  playhead: number;
  onSeek: (t: number) => void;
  onDispatch: (cmds: CutroomCommand[], label?: string) => void;
  onProjectSynced: (project: CutroomProject) => void;
  onToast: (msg: string) => void;
}

const FILLER_SET = new Set(['嗯', '啊', '呃', '额', '哦', '那个', '就是', '然后', 'uh', 'um', 'er', 'ah']);

export function SubtitlesTab({
  project,
  onSeek,
  onDispatch,
  onProjectSynced,
  onToast,
}: SubtitlesTabProps) {
  const audioAssets = project.assets.filter((a) => a.hasAudio || a.kind === 'audio');
  const [aiStatus, setAiStatus] = useState<AiStatusPayload | null>(null);
  const [assetId, setAssetId] = useState<string>(audioAssets[0]?.id ?? '');
  const [language, setLanguage] = useState('');
  const [model, setModel] = useState('small');
  const [hotwords, setHotwords] = useState('');
  const [autoSubtitles, setAutoSubtitles] = useState(true);
  const [autoRemoveFillers, setAutoRemoveFillers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectedWords, setSelectedWords] = useState<Set<string>>(new Set());
  const [showPacks, setShowPacks] = useState(false);

  useEffect(() => {
    fetchAiStatusApi().then((r) => {
      if (r.ok) {
        setAiStatus(r.status);
        if (r.status.whisperModels[0]?.size) setModel(r.status.whisperModels[0].size);
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!audioAssets.some((a) => a.id === assetId)) {
      setAssetId(audioAssets[0]?.id ?? '');
    }
  }, [audioAssets, assetId]);

  const activeAsset = project.assets.find((a) => a.id === assetId);
  const transcript = activeAsset?.transcript ?? [];
  const hostClip = activeAsset ? project.clips.find((c) => c.assetId === activeAsset.id) : undefined;
  const wordToTimeline = (srcSec: number) =>
    hostClip ? rtToSeconds(hostClip.start) + (srcSec - rtToSeconds(hostClip.sourceIn)) / hostClip.speed : srcSec;

  const fillerCount = transcript.filter((w) =>
    FILLER_SET.has(w.word.trim().toLowerCase().replace(/[，。！？、,.!?\s]+/g, '')),
  ).length;

  const handleTranscribe = async () => {
    if (!activeAsset) return;
    setBusy(true);
    try {
      onToast(`正在离线识别「${activeAsset.name}」…`);
      const res = await transcribeAssetApi({
        assetId: activeAsset.id,
        model,
        language,
        hotwords,
        autoSubtitles,
        autoRemoveFillers,
        maxChars: 16,
      });
      if (res.ok && res.project && res.result) {
        onProjectSynced(res.project);
        setSelectedWords(new Set());
        onToast(`识别完成：${res.result.wordCount} 词 · ${res.result.subtitleCount} 条字幕（${(res.result.elapsedMs / 1000).toFixed(1)}s）`);
      } else {
        onToast(`识别失败：${res.error || '未知错误'}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const toggleWord = (id: string) => {
    setSelectedWords((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const asrPack = aiStatus?.packs.find((p) => p.id === 'faster-whisper');

  return (
    <>
      <div className="card" style={{ gap: 5 }}>
        <div className="row between">
          <span style={{ fontSize: 11.5, fontWeight: 600 }}>离线语音转写</span>
          <span className={`pill ${asrPack?.status === 'ready' ? 'ok' : 'warn'}`} style={{ fontSize: 10 }}>
            {asrPack?.status === 'ready' ? 'ASR 就绪' : '需模型'}
          </span>
        </div>
        <div className="card-meta" style={{ fontSize: 10.5, lineHeight: 1.4 }}>
          {aiStatus
            ? `${aiStatus.whisperModels.length ? `已缓存: ${aiStatus.whisperModels.map((m) => m.size).join('/')}` : '未检出本地模型'} · ${aiStatus.gpuName ?? 'CPU'} · E: ${aiStatus.diskFreeGb.e ?? '?'}GB / C: ${aiStatus.diskFreeGb.c ?? '?'}GB`
            : '正在检测本地 AI 运行环境…'}
        </div>
        {aiStatus?.diskFreeGb.c !== undefined && aiStatus.diskFreeGb.c < 5 && (
          <div style={{ fontSize: 10.5, color: 'var(--amber)' }}>C 盘仅剩 {aiStatus.diskFreeGb.c}GB，新模型将强制存往 {aiStatus.modelsDir}</div>
        )}
      </div>

      {audioAssets.length === 0 ? (
        <div className="empty-hint">暂无含音轨的视频或音频素材</div>
      ) : (
        <div className="card">
          <div className="field">
            <div className="field-head"><span>识别素材</span></div>
            <select className="input compact" style={{ width: '100%' }} value={assetId} onChange={(e) => { setAssetId(e.target.value); setSelectedWords(new Set()); }}>
              {audioAssets.map((a) => <option key={a.id} value={a.id}>{a.name} ({rtToSeconds(a.duration).toFixed(1)}s)</option>)}
            </select>
          </div>
          <div className="grid-2">
            <div className="field">
              <div className="field-head"><span>语言</span></div>
              <select className="input compact" style={{ width: '100%' }} value={language} onChange={(e) => setLanguage(e.target.value)}>
                <option value="">自动识别</option>
                <option value="zh">中文</option>
                <option value="ja">日语</option>
                <option value="en">英语</option>
              </select>
            </div>
            <div className="field">
              <div className="field-head"><span>模型</span></div>
              <select className="input compact" style={{ width: '100%' }} value={model} onChange={(e) => setModel(e.target.value)}>
                {(aiStatus?.whisperModels.length ? aiStatus.whisperModels.map((m) => m.size) : ['sensevoice-int8', 'small']).map((sz) => (
                  <option key={sz} value={sz}>{sz === 'sensevoice-int8' ? 'SenseVoice 中/日' : `${sz} (Whisper)`}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <div className="field-head"><span>番剧/角色热词</span></div>
            <input className="input compact" style={{ width: '100%' }} placeholder="如：芙莉莲, 菲伦, 辛美尔" value={hotwords} onChange={(e) => setHotwords(e.target.value)} />
          </div>
          <label className="row" style={{ fontSize: 11.5, cursor: 'pointer' }}>
            <input type="checkbox" checked={autoRemoveFillers} onChange={(e) => setAutoRemoveFillers(e.target.checked)} />
            智能去水词（自动剔除 嗯/啊/呃 等并波纹剪辑）
          </label>
          <label className="row" style={{ fontSize: 11.5, cursor: 'pointer' }}>
            <input type="checkbox" checked={autoSubtitles} onChange={(e) => setAutoSubtitles(e.target.checked)} />
            同时清空旧 AI 字幕并自动上轨
          </label>
          <button className="btn primary sm" style={{ justifyContent: 'center' }} disabled={busy || !activeAsset} onClick={handleTranscribe}>
            {busy ? '离线识别中（CPU int8）…' : '开始离线识别'}
          </button>
        </div>
      )}

      {transcript.length > 0 && (
        <div className="card" style={{ gap: 8 }}>
          <div className="row between">
            <strong style={{ fontSize: 11.5 }}>文稿联动 ({transcript.length} 词)</strong>
            <div className="row" style={{ gap: 4 }}>
              <button className="btn sm" style={{ padding: '2px 6px', fontSize: 10.5 }} onClick={() => onDispatch([{ type: 'transcript_to_subtitles', assetId, maxChars: 16, replaceExisting: true }], '生成字幕轨')}>生成字幕</button>
              <button className="btn sm" style={{ padding: '2px 6px', fontSize: 10.5 }} disabled={fillerCount === 0} onClick={() => onDispatch([{ type: 'remove_filler_words', assetId }], '一键删口癖')}>删口癖({fillerCount})</button>
            </div>
          </div>
          {selectedWords.size > 0 && (
            <div className="row between">
              <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>已选 {selectedWords.size} 词</span>
              <button className="btn sm danger" onClick={() => {
                onDispatch([{ type: 'cut_transcript_words', assetId, wordIds: [...selectedWords], ripple: true }], '删词剪辑');
                setSelectedWords(new Set());
              }}>删词并剪时间线</button>
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, maxHeight: 200, overflowY: 'auto' }}>
            {transcript.map((w) => {
              const isFiller = FILLER_SET.has(w.word.trim().toLowerCase().replace(/[，。！？、,.!?\s]+/g, ''));
              const isSel = selectedWords.has(w.id);
              return (
                <button
                  key={w.id}
                  title={`点击跳转 ${wordToTimeline(rtToSeconds(w.start)).toFixed(2)}s · Ctrl/Shift 点击勾选删除`}
                  className={`chip ${isSel ? 'active' : ''}`}
                  style={isFiller && !isSel ? { borderColor: 'rgba(230,162,60,0.55)', color: '#f3c26b' } : undefined}
                  onClick={(e) => {
                    if (e.shiftKey || e.ctrlKey || e.metaKey) toggleWord(w.id);
                    else onSeek(wordToTimeline(rtToSeconds(w.start)));
                  }}
                >{w.word}</button>
              );
            })}
          </div>
          <div className="card-meta" style={{ fontSize: 10 }}>单击跳到对应画面；Shift/Ctrl 单击勾选词语，可同步剪掉音视频片段。</div>
        </div>
      )}

      <div className="jy-check-card">
        <div className="row between" style={{ cursor: 'pointer' }} onClick={() => setShowPacks((v) => !v)}>
          <strong style={{ fontSize: 11.5 }}>本地 AI 模型包（零 VIP）</strong>
          <span className="icon-ghost">{showPacks ? '▾' : '▸'}</span>
        </div>
        {showPacks && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
            {(aiStatus?.packs ?? []).map((p) => (
              <div key={p.id} style={{ borderTop: '1px solid var(--border)', paddingTop: 5 }}>
                <div className="row between">
                  <span style={{ fontSize: 11 }}>{p.name}</span>
                  <span className={`pill ${p.status === 'ready' ? 'ok' : ''}`} style={{ fontSize: 9.5 }}>{p.status === 'ready' ? '已就绪' : p.license}</span>
                </div>
                <div className="card-meta" style={{ fontSize: 10 }}>{p.detail}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
