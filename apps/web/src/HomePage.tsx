import { useEffect, useMemo, useRef, useState } from 'react';
import type { CutroomProject } from '@cutroom/core';
import {
  type ByokPublicConfig,
  type DraftFolder,
  type DraftSummary,
  createDraftApi,
  createFolderApi,
  deleteDraftApi,
  deleteFolderApi,
  duplicateDraftApi,
  fetchByokConfigApi,
  getExportDraftUrl,
  importDraftApi,
  moveDraftApi,
  renameDraftApi,
  renameFolderApi,
  saveByokConfigApi,
} from './api.js';
import {
  IconCopy,
  IconExport,
  IconFilm,
  IconFolder,
  IconFolderPlus,
  IconGrid,
  IconHome,
  IconImport,
  IconList,
  IconPlus,
  IconPreset,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconTrash,
} from './icons.js';

interface HomePageProps {
  drafts: DraftSummary[];
  folders: DraftFolder[];
  projectsDir: string;
  activeDraftId?: string;
  activeProject: CutroomProject | null;
  automation?: { host: string; port: number; mode: 'window' | 'headless'; mcpServerPath?: string };
  onRefreshDrafts: () => Promise<void>;
  onOpenDraft: (id: string) => Promise<void>;
  onCreatedOrImported: (project: CutroomProject, path: string) => void;
  onToast: (msg: string) => void;
}

type HomeNav = 'home' | 'presets' | 'mcp';

function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function fmtRelative(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function HomePage({
  drafts,
  folders,
  projectsDir,
  activeDraftId,
  activeProject,
  automation,
  onRefreshDrafts,
  onOpenDraft,
  onCreatedOrImported,
  onToast,
}: HomePageProps) {
  const [nav, setNav] = useState<HomeNav>('home');
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [sortBy, setSortBy] = useState<'updated' | 'name' | 'duration'>('updated');
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [showNested, setShowNested] = useState(false);
  const [byok, setByok] = useState<ByokPublicConfig | null>(null);
  const [byokKeyInput, setByokKeyInput] = useState('');
  const [byokSaving, setByokSaving] = useState(false);

  useEffect(() => {
    if (nav !== 'mcp' || byok) return;
    fetchByokConfigApi().then((r) => { if (r.ok) setByok(r.config); }).catch(() => {});
  }, [nav, byok]);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [movingDraftId, setMovingDraftId] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const visibleFolders = currentFolderId === null ? folders : [];

  const filteredDrafts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return drafts
      .filter((d) => {
        if (currentFolderId !== null) return d.folderId === currentFolderId;
        if (!showNested && d.folderId !== null) return false;
        return true;
      })
      .filter((d) => !q || d.name.toLowerCase().includes(q))
      .sort((a, b) => {
        if (sortBy === 'name') return a.name.localeCompare(b.name, 'zh-CN');
        if (sortBy === 'duration') return b.durationSeconds - a.durationSeconds;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }, [drafts, currentFolderId, showNested, search, sortBy]);

  const handleStartCreate = async () => {
    const name = `未命名草稿 ${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}`;
    const res = await createDraftApi({ name, folderId: currentFolderId });
    if (res.ok && res.project) {
      onCreatedOrImported(res.project, res.projectPath);
      onToast(`已创建草稿「${res.project.name}」`);
    } else {
      onToast(`创建失败：${res.error}`);
    }
  };

  const handleImportDraftFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await importDraftApi(text, { folderId: currentFolderId, open: true });
      if (res.ok && res.project) {
        await onRefreshDrafts();
        onCreatedOrImported(res.project, res.projectPath ?? '');
        onToast(`已导入草稿「${res.project.name}」`);
      } else {
        onToast(`导入失败：${res.error}`);
      }
    } catch (e) {
      onToast(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (importInputRef.current) importInputRef.current.value = '';
    }
  };

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) { setCreatingFolder(false); return; }
    await createFolderApi(name);
    setNewFolderName('');
    setCreatingFolder(false);
    await onRefreshDrafts();
    onToast(`已新建文件夹「${name}」`);
  };

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        cutroom: {
          command: 'node',
          args: [automation?.mcpServerPath || '<仓库路径>/packages/mcp/dist/server.js'],
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="home-shell">
      <input
        ref={importInputRef}
        type="file"
        accept=".json,.cutroom.json"
        hidden
        onChange={(e) => handleImportDraftFile(e.target.files)}
      />

      {/* Left Navigation Rail */}
      <aside className="home-rail">
        <div className="home-brand">
          <span className="brand-mark">C</span>
          <div>
            <div className="home-brand-name">Cutroom</div>
            <div className="home-brand-sub">开源 · 免 VIP · 本地优先</div>
          </div>
        </div>

        <nav className="home-nav">
          <button className={`home-nav-item ${nav === 'home' ? 'active' : ''}`} onClick={() => setNav('home')}>
            <IconHome size={16} /> 首页
          </button>
          <button className={`home-nav-item ${nav === 'presets' ? 'active' : ''}`} onClick={() => setNav('presets')}>
            <IconPreset size={16} /> 我的预设
          </button>
          <button className={`home-nav-item ${nav === 'mcp' ? 'active' : ''}`} onClick={() => setNav('mcp')}>
            <IconTerminal size={16} /> AI 与 MCP
          </button>
        </nav>

        <div className="home-rail-footer">
          <div className="rail-info-card">
            <div className="rail-info-title">本地草稿目录</div>
            <div className="rail-info-path" title={projectsDir}>{projectsDir}</div>
          </div>
          {activeDraftId && (
            <button className="btn primary" style={{ width: '100%', justifyContent: 'center' }} onClick={() => onOpenDraft(activeDraftId)}>
              返回当前编辑
            </button>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="home-main">
        {nav === 'home' && (
          <>
            {/* Hero Create Banner */}
            <button className="hero-banner" onClick={handleStartCreate}>
              <span className="hero-plus"><IconPlus size={18} /></span>
              <span className="hero-text">开始创作</span>
              <span className="hero-sub">新建本地多轨草稿 · 无水印 · 全分辨率导出</span>
            </button>

            {/* Quick Action Tiles (Real working tools, zero cloud promo clutter) */}
            <div className="home-quick-row">
              <button className="quick-tile" onClick={() => importInputRef.current?.click()}>
                <span className="quick-icon"><IconImport size={18} /></span>
                <span>导入草稿</span>
                <small>.cutroom.json</small>
              </button>
              <button
                className="quick-tile"
                onClick={() => {
                  if (activeDraftId) {
                    const a = document.createElement('a');
                    a.href = getExportDraftUrl(activeDraftId);
                    a.click();
                    onToast('正在导出当前草稿 JSON…');
                  } else {
                    onToast('暂无可导出的草稿');
                  }
                }}
              >
                <span className="quick-icon"><IconExport size={18} /></span>
                <span>导出当前草稿</span>
                <small>备份 / 分享给他人</small>
              </button>
              <button className="quick-tile" onClick={() => setNav('presets')}>
                <span className="quick-icon"><IconPreset size={18} /></span>
                <span>我的预设库</span>
                <small>{activeProject?.presets.length ?? 0} 个预设</small>
              </button>
              <button className="quick-tile" onClick={() => setNav('mcp')}>
                <span className="quick-icon"><IconTerminal size={18} /></span>
                <span>AI Agent 接入</span>
                <small>{automation ? `Window · :${automation.port}` : '24 个 MCP 工具'}</small>
              </button>
            </div>

            {/* Local Drafts Section */}
            <section className="drafts-section">
              <div className="drafts-header">
                <div className="row" style={{ gap: 8 }}>
                  <h2>本地草稿</h2>
                  {currentFolderId && (
                    <div className="row" style={{ gap: 6 }}>
                      <span style={{ color: 'var(--text-muted)' }}>/</span>
                      <span className="pill">{folders.find((f) => f.id === currentFolderId)?.name ?? '文件夹'}</span>
                      <button className="btn sm" onClick={() => setCurrentFolderId(null)}>返回全部</button>
                    </div>
                  )}
                </div>

                <div className="row wrap" style={{ gap: 6 }}>
                  <div className="search-wrap">
                    <IconSearch size={13} />
                    <input
                      className="search-input"
                      placeholder="搜索草稿…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <div className="seg-group">
                    <button className={`seg-btn ${viewMode === 'grid' ? 'active' : ''}`} title="网格视图" onClick={() => setViewMode('grid')}><IconGrid size={14} /></button>
                    <button className={`seg-btn ${viewMode === 'list' ? 'active' : ''}`} title="列表视图" onClick={() => setViewMode('list')}><IconList size={14} /></button>
                  </div>
                  <select className="input compact" value={sortBy} onChange={(e) => setSortBy(e.target.value as typeof sortBy)}>
                    <option value="updated">最近修改</option>
                    <option value="name">按名称</option>
                    <option value="duration">按时长</option>
                  </select>
                  <button className="btn sm" onClick={() => setCreatingFolder(true)} title="新建文件夹">
                    <IconFolderPlus size={14} /> 文件夹
                  </button>
                  <button className="btn sm" onClick={() => importInputRef.current?.click()} title="导入草稿">
                    <IconImport size={14} /> 导入
                  </button>
                  <button className="btn sm icon" title="刷新列表" onClick={() => onRefreshDrafts()}>
                    <IconRefresh size={14} />
                  </button>
                </div>
              </div>

              {creatingFolder && (
                <div className="row" style={{ maxWidth: 340 }}>
                  <input
                    className="input"
                    autoFocus
                    placeholder="输入文件夹名称，如：樱花庄"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleCreateFolder();
                      if (e.key === 'Escape') setCreatingFolder(false);
                    }}
                  />
                  <button className="btn primary sm" onClick={handleCreateFolder}>创建</button>
                  <button className="btn sm" onClick={() => setCreatingFolder(false)}>取消</button>
                </div>
              )}

              {/* Folders Row */}
              {visibleFolders.length > 0 && (
                <div>
                  <div className="sub-heading">文件夹 ({visibleFolders.length})</div>
                  <div className="folders-grid">
                    {visibleFolders.map((f) => {
                      const count = drafts.filter((d) => d.folderId === f.id).length;
                      return (
                        <div key={f.id} className="folder-card" onClick={() => setCurrentFolderId(f.id)}>
                          <span className="folder-icon"><IconFolder size={28} /></span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="folder-name">{f.name}</div>
                            <div className="folder-meta">{count} 个草稿</div>
                          </div>
                          <div className="folder-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              className="icon-ghost"
                              title="重命名文件夹"
                              onClick={async () => {
                                const next = window.prompt('重命名文件夹', f.name);
                                if (next?.trim()) { await renameFolderApi(f.id, next.trim()); await onRefreshDrafts(); }
                              }}
                            >✎</button>
                            <button
                              className="icon-ghost danger"
                              title="删除文件夹（不会删除草稿）"
                              onClick={async () => {
                                if (!window.confirm(`删除文件夹「${f.name}」？（里面的草稿会移回根目录）`)) return;
                                await deleteFolderApi(f.id);
                                await onRefreshDrafts();
                              }}
                            ><IconTrash size={12} /></button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Drafts Header Toggle */}
              <div className="row between" style={{ marginTop: 4 }}>
                <div className="sub-heading">草稿 ({filteredDrafts.length})</div>
                {currentFolderId === null && folders.length > 0 && (
                  <label className="switch-label">
                    <span>展示文件夹内草稿</span>
                    <input type="checkbox" checked={showNested} onChange={(e) => setShowNested(e.target.checked)} />
                  </label>
                )}
              </div>

              {filteredDrafts.length === 0 ? (
                <div className="drafts-empty">
                  <IconFilm size={28} style={{ opacity: 0.35 }} />
                  <div>这里还没有草稿，点击上方「开始创作」或「导入草稿」</div>
                </div>
              ) : viewMode === 'grid' ? (
                <div className="drafts-grid">
                  {filteredDrafts.map((d) => (
                    <article key={d.id} className={`draft-card ${d.id === activeDraftId ? 'is-active' : ''}`} onClick={() => onOpenDraft(d.id)}>
                      <div className="draft-cover">
                        {d.coverAssetId ? (
                          <img src={`/api/thumb?assetId=${encodeURIComponent(d.coverAssetId)}&draftId=${encodeURIComponent(d.id)}`} alt={d.name} loading="lazy" />
                        ) : (
                          <div className="draft-cover-fallback">
                            <IconFilm size={26} />
                            <span>{d.clipCount} 片段</span>
                          </div>
                        )}
                        <span className="draft-dur-pill">{fmtDuration(d.durationSeconds)}</span>
                        {d.id === activeDraftId && <span className="draft-live-pill">当前</span>}
                        <div className="draft-hover-bar" onClick={(e) => e.stopPropagation()}>
                          <a className="hover-btn" href={getExportDraftUrl(d.id)} download title="导出草稿 (.cutroom.json)"><IconExport size={13} /></a>
                          <button className="hover-btn" title="复制草稿" onClick={async () => { await duplicateDraftApi(d.id); await onRefreshDrafts(); onToast('已复制草稿'); }}><IconCopy size={13} /></button>
                          <button className="hover-btn" title="移动到文件夹" onClick={() => setMovingDraftId(d.id)}><IconFolder size={13} /></button>
                          <button className="hover-btn" title="重命名" onClick={() => { setRenamingId(d.id); setRenameText(d.name); }}>✎</button>
                          <button
                            className="hover-btn danger"
                            title="删除草稿"
                            onClick={async () => {
                              if (!window.confirm(`确定永久删除草稿「${d.name}」吗？`)) return;
                              await deleteDraftApi(d.id);
                              await onRefreshDrafts();
                              onToast('已删除草稿');
                            }}
                          ><IconTrash size={13} /></button>
                        </div>
                      </div>
                      <div className="draft-meta-box">
                        {renamingId === d.id ? (
                          <input
                            className="input compact"
                            autoFocus
                            value={renameText}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setRenameText(e.target.value)}
                            onBlur={async () => {
                              if (renameText.trim()) await renameDraftApi(d.id, renameText.trim());
                              setRenamingId(null);
                              await onRefreshDrafts();
                            }}
                            onKeyDown={async (e) => {
                              if (e.key === 'Enter') {
                                if (renameText.trim()) await renameDraftApi(d.id, renameText.trim());
                                setRenamingId(null);
                                await onRefreshDrafts();
                              } else if (e.key === 'Escape') setRenamingId(null);
                            }}
                          />
                        ) : (
                          <div className="draft-title" title={d.name}>{d.name}</div>
                        )}
                        <div className="draft-sub">{d.width}×{d.height} · {d.fps}fps · {fmtRelative(d.updatedAt)}</div>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="drafts-list">
                  {filteredDrafts.map((d) => (
                    <div key={d.id} className="draft-row" onClick={() => onOpenDraft(d.id)}>
                      <div className="draft-row-thumb">
                        {d.coverAssetId ? (
                          <img src={`/api/thumb?assetId=${encodeURIComponent(d.coverAssetId)}&draftId=${encodeURIComponent(d.id)}`} alt="" />
                        ) : <IconFilm size={16} />}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="draft-title">{d.name}</div>
                        <div className="draft-sub">{d.width}×{d.height} · {d.fps}fps · {d.clipCount} 片段 · rev {d.revision}</div>
                      </div>
                      <div className="draft-sub" style={{ width: 64, textAlign: 'right' }}>{fmtDuration(d.durationSeconds)}</div>
                      <div className="draft-sub" style={{ width: 84, textAlign: 'right' }}>{fmtRelative(d.updatedAt)}</div>
                      <div className="row" onClick={(e) => e.stopPropagation()}>
                        <a className="btn sm" href={getExportDraftUrl(d.id)} download><IconExport size={12} /> 导出</a>
                        <button className="btn sm danger" onClick={async () => {
                          if (!window.confirm(`确定删除草稿「${d.name}」吗？`)) return;
                          await deleteDraftApi(d.id);
                          await onRefreshDrafts();
                        }}>删</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {nav === 'presets' && (
          <section className="drafts-section">
            <div className="drafts-header">
              <h2>我的预设（明文 JSON · 跨草稿复用）</h2>
              {activeDraftId && (
                <button className="btn primary sm" onClick={() => onOpenDraft(activeDraftId)}>去编辑页套用/新建</button>
              )}
            </div>
            <div className="drafts-grid">
              {(activeProject?.presets ?? []).map((p) => (
                <div key={p.id} className="preset-home-card">
                  <div className="row between">
                    <span className="draft-title">{p.name}</span>
                    <span className="pill">{p.kind}</span>
                  </div>
                  <div className="draft-sub">{p.description || '自定义本地预设'}</div>
                </div>
              ))}
            </div>
          </section>
        )}

        {nav === 'mcp' && (
          <section className="drafts-section" style={{ maxWidth: 760 }}>
            <div className="drafts-header">
              <h2>AI Agent 与 MCP 接入</h2>
              <span className="pill ok">{automation ? `Window 模式运行中 · :${automation.port}` : 'Headless 模式'}</span>
            </div>
            <div className="card">
              <div className="card-title">连接配置（Claude Code / Antigravity / Cursor 通用）</div>
              <pre className="code-block">{mcpSnippet}</pre>
              <div className="row">
                <button
                  className="btn primary sm"
                  onClick={() => { navigator.clipboard.writeText(mcpSnippet); onToast('已复制 MCP 配置 JSON'); }}
                >
                  <IconCopy size={13} /> 复制配置
                </button>
              </div>
            </div>
            <div className="card">
              <div className="card-title">当前暴露的 24 个高内聚工具</div>
              <div className="draft-sub" style={{ lineHeight: 1.7 }}>
                读与检索：project_summary · timeline_window · editor_context · search_media_and_transcript · command_schema<br />
                写与事务：import_media · dispatch_commands · run_sandbox_script · begin_edit_session · review_edit_session · undo_redo<br />
                草稿与预设：manage_drafts · manage_personal_presets<br />
                感知与输出：inspect_frames · analyze_media · audit_timeline · export_project<br />
                本地 AI / BYOK：ai_status · transcribe_media · cutout_media · separate_audio · denoise_audio · interpolate_video · byok_ai
              </div>
            </div>
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="row between">
                <div className="card-title" style={{ margin: 0 }}>BYOK 外部模型适配器（OpenAI 兼容，无绑定）</div>
                <span className={`pill ${byok?.enabled ? 'ok' : ''}`}>{byok?.enabled ? '已启用' : '未启用'}</span>
              </div>
              <div className="draft-sub">
                仅保存在本地 <code>data/byok.json</code>（已 gitignore，API Key 脱敏展示）。支持 OpenAI、Gemini 兼容口、DeepSeek、硅基流动与本地 Ollama。
              </div>
              {byok && (
                <>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {([
                      ['OpenAI', 'https://api.openai.com/v1', 'gpt-4o-mini', 'tts-1'],
                      ['Gemini 兼容', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-flash', 'tts-1'],
                      ['DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat', 'tts-1'],
                      ['本地 Ollama', 'http://127.0.0.1:11434/v1', 'qwen2.5:7b', 'tts-1'],
                    ] as const).map(([label, url, chat, tts]) => (
                      <button
                        key={label}
                        className="btn sm"
                        onClick={() => setByok({ ...byok, baseUrl: url, chatModel: chat, ttsModel: tts })}
                      >{label}</button>
                    ))}
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <label className="jy-label" style={{ width: 72 }}>启用</label>
                    <label className="jy-toggle">
                      <input type="checkbox" checked={byok.enabled} onChange={(e) => setByok({ ...byok, enabled: e.target.checked })} />
                      <span className="jy-toggle-track" />
                    </label>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <label className="jy-label" style={{ width: 72 }}>Base URL</label>
                    <input className="input" style={{ flex: 1 }} value={byok.baseUrl} onChange={(e) => setByok({ ...byok, baseUrl: e.target.value })} />
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <label className="jy-label" style={{ width: 72 }}>API Key</label>
                    <input
                      className="input"
                      type="password"
                      style={{ flex: 1 }}
                      placeholder={byok.apiKeySet ? `已保存：${byok.apiKeyMask}（留空保持不变）` : 'sk-...（本地 Ollama 可留空）'}
                      value={byokKeyInput}
                      onChange={(e) => setByokKeyInput(e.target.value)}
                    />
                    {byok.apiKeySet && (
                      <button className="btn sm" onClick={async () => {
                        const r = await saveByokConfigApi({ clearApiKey: true });
                        if (r.ok) { setByok(r.config); setByokKeyInput(''); onToast('已清除 API Key'); }
                      }}>清除</button>
                    )}
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <label className="jy-label" style={{ width: 72 }}>对话模型</label>
                    <input className="input" style={{ flex: 1 }} value={byok.chatModel} onChange={(e) => setByok({ ...byok, chatModel: e.target.value })} />
                    <label className="jy-label" style={{ width: 64 }}>视觉模型</label>
                    <input className="input" style={{ flex: 1 }} placeholder="默认同对话" value={byok.visionModel} onChange={(e) => setByok({ ...byok, visionModel: e.target.value })} />
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <label className="jy-label" style={{ width: 72 }}>TTS 模型</label>
                    <input className="input" style={{ flex: 1 }} value={byok.ttsModel} onChange={(e) => setByok({ ...byok, ttsModel: e.target.value })} />
                    <label className="jy-label" style={{ width: 64 }}>音色</label>
                    <input className="input" style={{ flex: 1 }} value={byok.ttsVoice} onChange={(e) => setByok({ ...byok, ttsVoice: e.target.value })} />
                  </div>
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button
                      className="btn primary sm"
                      disabled={byokSaving}
                      onClick={async () => {
                        setByokSaving(true);
                        try {
                          const r = await saveByokConfigApi({ ...byok, apiKey: byokKeyInput || undefined });
                          if (r.ok) { setByok(r.config); setByokKeyInput(''); onToast('已保存 BYOK 配置至 data/byok.json'); }
                          else onToast(`保存失败：${r.error}`);
                        } finally { setByokSaving(false); }
                      }}
                    >{byokSaving ? '保存中…' : '保存模型配置'}</button>
                  </div>
                </>
              )}
            </div>
          </section>
        )}
      </main>

      {/* Move draft to folder modal */}
      {movingDraftId && (
        <div className="modal-backdrop" onClick={() => setMovingDraftId(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>移动草稿到文件夹</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <button className="btn" onClick={async () => { await moveDraftApi(movingDraftId, null); setMovingDraftId(null); await onRefreshDrafts(); onToast('已移回根目录'); }}>
                <IconHome size={14} /> 根目录（不在文件夹内）
              </button>
              {folders.map((f) => (
                <button key={f.id} className="btn" onClick={async () => { await moveDraftApi(movingDraftId, f.id); setMovingDraftId(null); await onRefreshDrafts(); onToast(`已移动到「${f.name}」`); }}>
                  <IconFolder size={14} /> {f.name}
                </button>
              ))}
              {folders.length === 0 && <div className="empty-hint">还没有文件夹，先点「+ 文件夹」创建一个</div>}
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button className="btn sm" onClick={() => setMovingDraftId(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
