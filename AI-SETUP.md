# Cutroom · AI Agent 自助安装、调试与使用指南

> 把本文（或本仓库链接）直接发给任意支持终端 / MCP 的 AI Agent（例如 Claude Code、Antigravity、Cursor、Codex 或带 GUI 能力的私人 Agent），并说：
> **「请按 `AI-SETUP.md` 检查本机环境，把 Cutroom 安装并构建好（缓存留在仓库目录内，不要占系统盘），接入 `cutroom` MCP 服务，跑通自检并打开 Studio 界面。」**

Cutroom 是一间**白盒、本地优先、MIT 开源、零 VIP、零水印**的 AI 原生剪辑室：
- **48 条透明原子命令总线**（Human GUI 与 AI Agent 同源，非黑盒自然语言派单壳）
- **24 个高内聚 MCP 工具**（自动识别 **Window 实时协同** 与 **Headless 无窗口直改**）
- **可选零 VIP 本地 AI 引擎**（`SenseVoiceSmall` / `faster-whisper`、`ISNet-Anime`、`Kim_Vocal_2`、`DeepFilterNet3`、`Practical-RIFE`）+ 可选 **BYOK**（兼容 OpenAI / Gemini / DeepSeek / Ollama）

---

## 1. 前置检查（安装前必做）

在目标电脑检查：
1. **Node.js ≥ 22**（`node --version`、`npm --version`）
2. **磁盘位置**：Windows 下建议克隆到非系统盘（如 `D:\Cutroom` 或 `E:\Cutroom`）。仓库 `.npmrc` 已采用相对缓存路径 `cache=.cache/npm`；PowerShell 加载 `. .\scripts\dev-env.ps1` 后，会把 `TEMP`/`TMP`/`NPM_CONFIG_CACHE`/`PIP_CACHE_DIR`/`HF_HOME`/`U2NET_HOME`/`CUTROOM_MODELS_DIR` 全部定向到仓库内部 `.cache/` 和 `models/`，**不往 C 盘写缓存**。
3. **FFmpeg / ffprobe**：放置于 `tools/ffmpeg/ffmpeg.exe` 与 `tools/ffmpeg/ffprobe.exe`（macOS/Linux 或已配好系统 `PATH` 的机器直接复用 `PATH` 即可；建议 FFmpeg 7+，本仓已适配 FFmpeg 9.1）。也可通过环境变量 `CUTROOM_FFMPEG_DIR` 指定目录。
4. **PowerShell 5.1 提醒**：Windows 默认 PowerShell 5.1 不支持 `&&` / `||`，串联命令请用 `;` 并检查 `$LASTEXITCODE`。

```powershell
node --version
npm --version
git --version
if (Test-Path .\tools\ffmpeg\ffmpeg.exe) { "Local FFmpeg OK" } else { Get-Command ffmpeg -ErrorAction SilentlyContinue }
Get-PSDrive -PSProvider FileSystem | Select-Object Name, @{N='FreeGB';E={[math]::Round($_.Free/1GB,2)}}
```

---

## 2. 克隆、构建与自检测试

```powershell
# 盘符可按本机空间自选（macOS/Linux 去掉 .ps1 步骤直接 npm install && npm run build && npm test）
git clone https://github.com/uttn666/cutroom.git D:\Cutroom
cd D:\Cutroom

# 锁定所有缓存、临时目录与模型目录到当前仓库内
. .\scripts\dev-env.ps1

# 安装依赖并构建全部 5 个工作区包（core / engine / mcp / server / web）
npm install
npm run build

# 跑核心单测 + 多草稿 + FFmpeg 导出 E2E + stdio MCP（24 工具）自检
npm test
```

**预期结果**：
- `npm run build` 退出码 `0`
- `npm test` 全部通过（当前基线 **`16/16` pass**；未安装可选 Python/AI 模型包的干净克隆电脑会自动跳过推理调用，不会误报红）

---

## 3. 启动 Cutroom Studio（GUI）

- **Windows 一键启动**：双击 [启动 Cutroom.bat](启动%20Cutroom.bat)，或执行：
  ```powershell
  .\scripts\start-cutroom.ps1
  ```
- **手动启动（全平台通用）**：
  ```powershell
  # Windows 先 . .\scripts\dev-env.ps1
  node apps/server/dist/index.js
  ```
- 默认地址：`http://127.0.0.1:4318`（可通过环境变量 `CUTROOM_PORT` 修改）。
- 启动后会自动写入 `data/automation.json`（含鉴权 token），供 MCP 自动进入 **Window 实时协同模式**（Agent 改时间线时浏览器页面通过 SSE 秒同步）。

---

## 4. 注册本地 MCP 服务（24 个高内聚工具）

服务名统一为 `cutroom`，传输方式为 `stdio`。**打开 Studio 首页左侧「AI 与 MCP」可直接一键复制带本机真实路径的配置**；手动填写格式如下：

```json
{
  "mcpServers": {
    "cutroom": {
      "command": "node",
      "args": ["<你的仓库路径>/packages/mcp/dist/server.js"]
    }
  }
}
```

- 可选参数：`--headless`（强制无头文件锁直改工程）、`--project <path>`（指定 `.cutroom.json` 路径）。
- 若不希望向外部模型回传画面帧（仅返回路径与测量值），设置环境变量 `CUTROOM_SEND_FRAMES=0`。
- 也可直接走 CLI 调试：
  ```powershell
  npm run cli -- mode
  npm run cli -- summary
  npm run cli -- schema subtitle
  npm run cli -- audit
  ```

### 24 个 MCP 工具速查

| 分类 | 工具 |
|---|---|
| 读与检索 | `project_summary` · `timeline_window` · `editor_context` · `search_media_and_transcript` · `command_schema` |
| 写与事务 | `import_media` · `dispatch_commands` · `run_sandbox_script` · `begin_edit_session` · `review_edit_session` · `undo_redo` |
| 草稿与预设 | `manage_drafts` · `manage_personal_presets` |
| 感知与输出 | `inspect_frames`（默认 `composite: true`，支持暂存态 `editSessionId`）· `analyze_media` · `audit_timeline` · `export_project`（支持 `srtTrackId` 指定外挂字幕轨） |
| 本地 AI / BYOK | `ai_status` · `transcribe_media` · `cutout_media` · `separate_audio` · `denoise_audio` · `interpolate_video` · `byok_ai` |

### 新手常问的 4 个核心命令（48 条之一）

- **`set_clip_flags`**：停用/启用片段（`disabled`）、8 色标签（`colorLabel`）与切换 `textRole: 'subtitle' | 'title'`。
- **`apply_subtitle_style_all`**：同步全部字幕样式与位置（保留各句文案，不碰标题/角标/脚注）。
- **`resolve_overlaps`**：一键把同轨重叠片段分离到独立轨道（可撤销）。
- **`relink_asset`**：搬盘后重链离线素材路径而不破坏时间线片段。

配套 Skill 位于 [`skills/cutroom/SKILL.md`](skills/cutroom/SKILL.md)，可复制到客户端扫描的 Skill 目录中直接加载。

---

## 5. 可选：部署零 VIP 本地 AI 模型（全部落盘 `models/`）

**不装这些模型时，剪辑、字幕导入/编辑、调色、导出与 MCP 全部可用。** 按需配置即可，不要往 C 盘装 PyTorch：

| 能力 | 开源组件与许可 | 存放目录（相对仓库根） | 体积 | 说明 |
|---|---|---|---|---|
| 离线字幕 ASR（首选） | `sherpa-onnx` + `SenseVoiceSmall INT8`（Apache-2.0） | `models/venv/` + `models/asr/sensevoice/`（`model.int8.onnx`、`tokens.txt`） | ~228 MB | 默认中/日高速 ASR，~6× 实时 CPU |
| 离线字幕 ASR（备选） | `faster-whisper-small`（MIT） | `models/.cache/hf/hub/`（或只读复用已有 HF 缓存） | ~460 MB | 支持 `hotwords` 角色/番名偏置，内置 `CT2_USE_MKL=0` 防内存溢出 |
| 动漫角色/表情包抠像 | `ISNet-Anime` ONNX（Apache-2.0） | `models/matting/isnet-anime.onnx` | ~168 MB | 自动兼容 10-bit HEVC 抽帧，抠图自动继承原位置/动画；UI 亦支持一键下载 |
| 人声 / BGM 分离 | `Kim_Vocal_2.onnx`（MIT，UVR MDX-Net） | `models/separate/Kim_Vocal_2.onnx` | ~64 MB | 纯 `onnxruntime + numpy`，无需 PyTorch/Demucs |
| AI 神经语音降噪 | `deepfilter-stream` / DeepFilterNet3（MIT / Apache-2.0） | `models/venv/` 装 `deepfilter-stream`，权重放 `models/deepfilternet/` | ~13 MB | ~7× 实时 CPU，`0.0 ms` 延迟对齐，降噪轨原位对齐不产黑尾 |
| 慢动作光流补帧 | `rife-ncnn-vulkan` + `rife-v4.6`（MIT） | `models/rife/`（`.exe` + `vcomp140.dll` + `rife-v4.6/`） | ~18 MB | Vulkan GPU 加速，无需 PyTorch |

> 安装任何 Python 包到 `models/venv/` 时，务必先 `. .\scripts\dev-env.ps1` 并显式加 `--cache-dir .\.cache\pip`。调用 `ai_status` 即可验证哪些模型已就绪（5/6 就绪即完整形态；第 6 项 `SAM 2` 为后续可选追踪包）。

### 可选：BYOK 外部模型（无厂商绑定）

在 Studio 首页 **`AI 与 MCP`** 面板填写任意 OpenAI 兼容接口（OpenAI、Gemini 兼容口、DeepSeek、硅基流动或本地 Ollama `http://127.0.0.1:11434/v1`）。配置保存在 `data/byok.json`（已 `.gitignore`，API Key 脱敏返回），支持文案润色、VLM 分镜打标与 TTS 配音。

---

## 6. 端到端验收清单（Agent 自检）

1. `GET http://127.0.0.1:4318/api/state` 返回 HTTP `200`（含 `missingAssetIds` 与 `automation.mcpServerPath`）
2. 浏览器打开 `http://127.0.0.1:4318/`：首页正常、0 console 报错、0 HTTP 4xx/5xx
3. MCP `tools/list` 返回 **24** 个工具，调用 `project_summary` 确认 `mode.mode === "window"`（GUI 开启时）或 `"headless"`
4. 调用 `ai_status` 检查 `modelsDir` 位于仓库 `models/` 下及各模型 `status`
5. 新建测试草稿（**不要污染用户已有工程**），试跑一次：导入素材 → `split_clip` → `extract_audio` → `add_clip` 字幕（`textRole: "subtitle"`）→ `apply_subtitle_style_all` → `audit_timeline`（注意是否有 `BLACK_TAIL`）→ `inspect_frames`（`composite: true`，可传 `editSessionId`）→ `export_project`（`exportSrt: true` 验证只含字幕不含标题）

---

## 7. 常见排障

| 现象 | 原因与处理 |
|---|---|
| `npm install` 报找不到 `E:\` | 旧版 `.npmrc` 曾写死盘符；现已改为相对路径 `cache=.cache/npm`，拉取最新代码后直接重试 |
| `npm install` 或 `pip` 占用 C 盘 | 执行前先 `. .\scripts\dev-env.ps1`；确认 `.npmrc` 为 `cache=.cache/npm` |
| 找不到 `ffmpeg` / `ffprobe` | 放到 `tools/ffmpeg/` 下，或加入系统 `PATH`，或设置环境变量 `CUTROOM_FFMPEG_DIR` |
| `faster-whisper` 报 `mkl_malloc: failed to allocate memory` | 低虚拟内存时触发；本仓已在 `asr_worker.py` 设置 `CT2_USE_MKL=0` 与 `cpu_threads=2`，若仍发生请改用默认 `sensevoice-int8` |
| FFmpeg 报 `Unrecognized option 'vsync'` | FFmpeg 9+ 已移除 `-vsync`，本仓已统一改用 `-fps_mode passthrough` |
| `4318` 端口被占用 | 设置 `$env:CUTROOM_PORT = 4320` 后重跑 `start-cutroom.ps1` 或 `node apps/server/dist/index.js` |
| Headless 报 `cutroom.lock` 锁冲突 | 已有 Cutroom 窗口或进程占用工程；关闭占用进程或切到 Window 模式 |
| 单轨新草稿下某操作找不到 `trk_a1` / `trk_t1` | 请先用 `project_summary` 读取真实 `trackId`，或使用会自动建轨的命令（省略 `trackId`） |
| 搬盘后素材变红卡「媒体丢失」 | 点击卡片上的「重链」（或时间线右键「重链丢失素材…」）输入新绝对路径即可无损恢复 |
| 时间线出现旧草稿重叠提示 | 点击时间线工具栏橙色「分离重叠 (N)」一键分轨（支持 `Ctrl+Z` 撤销） |
| 导出 `.srt` 想包含特定文字轨 | 默认仅导出字幕轨/带 `subtitle` 标签的文本；需要自定义时传 `srtTrackId`（或 `GET /api/srt/export?trackId=...`） |
| 10-bit HEVC 番剧预览卡顿 | 在素材卡点击生成 H.264 代理（`useProxy`）后再编辑，导出仍使用原片画质 |
