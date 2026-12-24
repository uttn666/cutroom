# Cutroom

> 一间能听懂人话的剪辑室：像剪映一样顺手的开源桌面剪辑软件，无水印、免 VIP，且每个剪辑动作都原生暴露给 AI Agent。

MIT 许可 · 本地优先 · 依赖、缓存、模型与临时文件默认落在**当前仓库目录内**（如 `D:\Cutroom` 或 `E:\Cutroom`），不占系统 C 盘。

> **给 AI Agent（自助安装与调试入口）**：把 [`AI-SETUP.md`](AI-SETUP.md) 发给任意支持终端 / MCP 的 Agent 即可完成环境检查、构建、接入 24 工具 MCP 与端到端自检；精简技能包见 [`skills/cutroom/SKILL.md`](skills/cutroom/SKILL.md)。

## 3 分钟快速上手（新用户必看）

需要提前准备：**Node.js ≥ 22** 与 **FFmpeg / ffprobe 7+**（放在 `tools/ffmpeg/` 或加入系统 `PATH`；未安装本地 AI 模型时，剪辑、字幕、调色、导出与 MCP 也全部可用）。

```powershell
# 1. 克隆到任意盘符（Windows 推荐非系统盘）
git clone https://github.com/uttn666/cutroom.git D:\Cutroom
cd D:\Cutroom

# 2. （Windows PowerShell）重定向临时文件与缓存到当前仓库目录
. .\scripts\dev-env.ps1

# 3. 安装依赖、构建全部 5 个工作区并跑自检（16/16）
npm install
npm run build
npm test

# 4. 启动 Cutroom Studio（双击根目录「启动 Cutroom.bat」或运行：）
.\scripts\start-cutroom.ps1
```

默认打开 `http://127.0.0.1:4318`（可用 `CUTROOM_PORT` 环境变量改端口）。首页左侧 **「AI 与 MCP」** 会自动生成包含你本机真实路径的 MCP 配置 JSON，一键复制即可接入 Claude Code / Antigravity / Cursor。

> Windows PowerShell 5.1 不支持 `&&` / `||`，串联命令请用 `;` 并检查 `$LASTEXITCODE`。

## 已跑通的能力（v0.5.1）

- **`@cutroom/core`（零依赖纯 TS 内核）**：
  - `RationalTime` 精确整数时间基、明文工程 JSON（`schemaVersion: 1`）、新建默认单条主画面轨与标准轨序（特效 → 文字 → 画面 → 音频 + 轨型防错校验）；
  - **统一命令总线（48 条原子/复合/宏命令）**：含 `extract_audio`、`replace_clip_asset`、`relink_asset`、`set_clip_flags`（停用/8 色标签/字幕角色）、`apply_subtitle_style_all`、`resolve_overlaps`、文稿成轨/删词波纹剪/自动去水词、批处理、dry-run 与结构化错误；
  - **语义锚点**（`after_clip` / `end_of_track` / `at_marker` / `at_beat` / `at_word`）、**共享撤销栈 + 乐观锁 + 隔离草稿编辑会话**（`begin_edit_session` / `review_edit_session` / `reuseExisting`）；
  - **字幕与文本体系**：明确区分 `subtitle`（字幕）与 `title`（标题/角标/脚注），`isSubtitleClip` / `getSubtitleClips` 统一驱动 SRT 默认只导字幕轨（支持 `srtTrackId` 显式覆盖）、ASS 完整排版输出（`\pos/\an/\fn/\fs/\frz`、独立柔影层、背景框、`fade`/`pop`/`slide`/`typewriter` 及子区间绝对相位）与批量改样式；
  - **确定性时间线质检 Lint**：检测断轨、缺素材、重叠、空隙、未闪避 BGM、爆音风险、超长字幕、待办标记及 **`BLACK_TAIL`（有声无画黑尾）**。
- **`@cutroom/engine`（FFmpeg 9.1 + 本地 AI Sidecar 后端）**：
  - `ffprobe` 探针、静音/切镜/节拍/LUFS 响度/高密度波形分析、**非侵入合成视觉检查**（`inspect_frames` 默认 `composite: true`，支持暂存态 `editSessionId`、联排拼图空格黑底与特效前后对比）、受限 `node:vm` 沙箱脚本口、原子落盘与 `cutroom.lock` 文件锁、`automation.json` 双模式发现、代理生成；
  - **颜色管线一致**：Canvas 预览与 FFmpeg 导出共享 `33³` `.cube` 3D LUT 纯 TS 数学内核，高清素材输入/合成/导出统一锁定 **Rec.709 (`bt709/tv`)**（实测端到端像素差 ≤ 5–6/255）；
  - **零 VIP 本地 AI 引擎（可选按需部署至 `models/`，当前开发机已就绪 5/6）**：`SenseVoiceSmall INT8`（`sherpa-onnx`，Apache-2.0，默认中/日高速 ASR）与 `faster-whisper-small`（支持 `hotwords`，内置 `CT2_USE_MKL=0`）、`ISNet-Anime` ONNX（Apache-2.0，动漫角色/表情包透明 PNG 抠像，自动继承位置与动画并停用原图）、`Kim_Vocal_2.onnx`（MIT，UVR MDX-Net 人声/BGM 两轨分离）、`DeepFilterNet3` ONNX（MIT/Apache-2.0，`deepfilter-stream` 纯 CPU ~7× 实时降噪，原位对齐不产生黑尾）、`Practical-RIFE v4.6`（MIT，`rife-ncnn-vulkan` Vulkan GPU 2×/4× 光流补帧）；
  - **可插拔 BYOK 外部模型适配器**（配置仅存 `data/byok.json` 且脱敏展示）：零 SDK 兼容 OpenAI / Gemini 兼容口 / DeepSeek / SiliconFlow / 本地 Ollama，支持文案润色、VLM 分镜打标与 TTS 配音；
  - **多草稿与个人预设（方案 B）**：`data/projects/` 文件夹与防重名 `.cutroom.json` 导入导出；全局预设用 FFmpeg 帧精确物理切片存 `data/presets/media/`，SHA-256 去重与引用计数 GC（删原片不丢链）；
  - **无水印全分辨率 MP4（H.264/HEVC/AV1）+ SRT + 音频导出**：同步 **11 种混合模式（RGB 平面 + 透明通道精确合成，含 `线性加深`）**、矩形蒙版圆角与旋转、四角独立圆角、独立调节层、全套动效与转场、`deshake` 三档防抖、8 色相 HSL、曲线变速、四向色轮/曲线/褪色/颗粒、`.cube` LUT、零依赖 PGM 矢量蒙版（星形/爱心/钢笔）与文字蒙版、`afftdn` 降噪、`loudnorm -16 LUFS` 及 7 种音频 DSP 效果；修复 FFmpeg 9.1 `amix` 截断与旧草稿重复闪避关键帧兼容。
- **`@cutroom/mcp`（24 个高内聚 MCP 工具 + CLI）**：自动识别 **Window 实时协同** 与 **Headless 文件锁直改**。覆盖草稿切换、全局个人预设、离线转写与去水词、动漫抠图、人声/BGM 分离、神经降噪、光流补帧、暂存帧检查（`editSessionId`）、SRT 选轨导出（`srtTrackId`）、BYOK 外部模型与环境探测。
- **`apps/server` + `apps/web`（Cutroom Studio 界面）**：
  - **剪映风暗色首页**：`+ 开始创作`、草稿搜索/排序/文件夹/网格与列表视图、导入与导出草稿、个人预设与动态 MCP 接入配置页；
  - **四栏可拖拽炭黑工作台**（持久化布局）：素材卡 **`已添加`** 引用徽标 + 离线深红 **`媒体丢失 / Media Not Found`** 卡片 + 一键 **`重链`** / **`定位`**、黄文件夹个人预设、转场与 `.cube` LUT 库、实时 Canvas 预览；
  - **右侧属性面板**：按对象类型裁剪 Tab（图片仅显 `画面 / 动画 / 调节`）；未选中显 `草稿参数`；选中字幕直开 **`字幕列表 (N)` + 点击改字 + 搜索/新增** 与 **`样式`（默认勾选 `样式应用到全部字幕`，可切单独修改或一键 `套用全部`）**；四角独立圆角弹窗、8 列对齐/分布、滑块 `‹ ◆ ›` 关键帧跳转与双击重置；
  - **多轨时间线**：三色区分（**橙褐字幕 `A|` / 标题 `T` · 深青绿画面 · 深蓝浅青波形音频**）、选中白框、宽片段 `MM:SS:FF` 时长码、按时长 8 柱/秒高密度切片波形、**防重叠拖拽/裁切 + `分离重叠 (N)` 一键分轨**、右键菜单（复制/粘贴属性、停用/启用片段、8 色标签与选同色、定位/重链素材、分割/复制/粘贴/副本/分离音频/替换素材/定格/复合/删除）、常用快捷键（`Space` / `J/K/L` / `Ctrl+B` / `Ctrl+C/V/D` / `Q/W` / `M` / `Delete` / `Shift+Delete` / `Ctrl+Z` / `Ctrl+Shift+Z` / `Home/End` / `←` `→`）。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `packages/core` | 零 DOM 核心数据模型、48 条命令总线、会话事务、质检、SRT/ASS |
| `packages/engine` | FFmpeg/ffprobe 引擎、分析、抽帧对比、导出、AI sidecar、沙箱、锁与存储 |
| `packages/mcp` | stdio MCP 服务器（24 工具）与 `cutroom` CLI |
| `apps/server` | 本地 HTTP + Range 视频流 + SSE + 鉴权 Automation RPC 服务 |
| `apps/web` | React + Vite + Canvas Studio 前端界面 |
| `tools/ffmpeg/` | 可选放置本地 FFmpeg / ffprobe（已 `.gitignore`；不放则走系统 `PATH`） |
| `data/` | 本地工程 JSON、素材上传、代理、导出、LUT、BYOK 与全局预设（已 `.gitignore`） |
| `models/` | 可选本地 AI 模型与独立 Python venv（已 `.gitignore`） |
| `docs/` | 立项说明、同类项目调研、剪映功能拆解（私有截图已 `.gitignore`） |
| `skills/cutroom/` | 可供 AI Agent 直接加载的 `SKILL.md` 技能文件 |
| `AI-SETUP.md` | 面向 AI Agent 的自助安装、调试、MCP 注册与自检指南 |

## 常用 CLI 与 MCP 接入

```powershell
# CLI 常用命令（自动识别 window / headless 双模式）
npm run cli -- mode
npm run cli -- summary
npm run cli -- schema subtitle
npm run cli -- audit
```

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

- Studio 开着时自动走 `window` 模式实时协同（SSE 秒同步）；没开时自动走 `headless` 模式（加 `--headless` 可强制无头，`--project <path>` 指定工程）。
- 设环境变量 `CUTROOM_SEND_FRAMES=0` 可关闭向外部模型回传预览帧（仅返回文本路径与测量结果）。
- **零 C 盘约定**：`.npmrc` 已改为相对路径 `cache=.cache/npm`；服务端、FFmpeg 与 Python worker 均通过 `buildCutroomChildEnv()` 把缓存与临时文件锁定在仓库 `.cache/` 与 `models/.cache/`。

## 设计文档

- [`docs/00-立项与待定.md`](docs/00-立项与待定.md)
- [`docs/01-候选技能与插件.md`](docs/01-候选技能与插件.md)
- [`docs/02-AI操控架构与同类调研.md`](docs/02-AI操控架构与同类调研.md)
- [`docs/03-剪映功能拆解与复刻范围.md`](docs/03-剪映功能拆解与复刻范围.md)
- [`docs/参考-剪映专业版工程页功能清单.md`](docs/参考-剪映专业版工程页功能清单.md)
- [`docs/参考-剪映右键参数细节补充.md`](docs/参考-剪映右键参数细节补充.md)

*(说明：实机参考截图目录 `docs/refs/` 含私人界面截图，已写入 `.gitignore`，不会上传至公开仓库。)*
