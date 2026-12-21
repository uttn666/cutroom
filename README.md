# Cutroom（暂定名）

> 一间能听懂人话的剪辑室：像剪映一样顺手的开源桌面剪辑软件，无水印、免 VIP，且每个剪辑动作都原生暴露给 AI Agent。

MIT 许可 · 本地优先 · 所有依赖、缓存、模型与 FFmpeg 均默认放在非系统盘（如 `E:\Cutroom`），不占 C 盘。

> **给 AI Agent（自助安装与调试入口）**：把 [`AI-SETUP.md`](AI-SETUP.md) 发给任意支持终端 / MCP 的 Agent 即可完成环境检查、构建、接入 24 工具 MCP 与端到端自检；可加载的精简技能包见 [`skills/cutroom/SKILL.md`](skills/cutroom/SKILL.md)。

## 已跑通的能力（v0.5 · 首页多草稿 + 剪映对齐 Batch 1–6）

- **`@cutroom/core`（零依赖纯 TS 内核）**：`RationalTime` 精确整数时间基、明文工程 JSON（`schemaVersion: 1`）、新建工程默认单条主画面轨与标准轨道顺序（特效 → 文字 → 画面 → 音频 + 轨型防错校验）、**统一命令总线**（44 条原子/复合/宏命令，含分离音频 `extract_audio`、无损替换素材 `replace_clip_asset`、文稿成轨/删词波纹剪/自动去水词 + 批处理 + dry-run + 结构化错误）、语义锚点（`after_clip` / `end_of_track` / `at_marker` / `at_beat` / `at_word`）、**共享撤销栈 + 乐观锁 + 隔离草稿编辑会话**（`begin_edit_session` / `review_edit_session` / `reuseExisting`）、确定性时间线质检 Lint、渐进式查询、SRT/ASS 导入导出、轨道独奏（`solo`）、多蒙版栈、11 种剪映混合模式、四角独立圆角、8 曲线变速预设、HSL/RGB 曲线/四向色轮调色模型。
- **`@cutroom/engine`（FFmpeg 9.1 + 本地 AI Sidecar 后端）**：
  - `ffprobe` 探针、静音/切镜/节拍/LUFS 响度/波形分析、**非侵入合成视觉检查**（默认 `composite: true`，直接渲染画中画/圆角/字幕/调色联排拼图与特效对比）、受限 `node:vm` 沙箱脚本口、原子落盘与 `cutroom.lock` 文件锁、`automation.json` 双模式发现、代理生成；
  - **零 VIP 本地 AI 引擎（全缓存锁定 `E:\Cutroom\models\`，已就绪 5/6）**：`SenseVoiceSmall INT8`（`sherpa-onnx`，Apache-2.0，默认中/日高速 ASR）与 `faster-whisper-small`（`CT2_USE_MKL=0` 低内存稳跑）、`ISNet-Anime` ONNX（Apache-2.0，动漫角色/表情包透明 PNG 抠像，适配 10-bit HEVC）、`Kim_Vocal_2.onnx`（MIT，UVR MDX-Net 纯 `onnxruntime + numpy` 人声/BGM 两轨分离）、`DeepFilterNet3` ONNX（MIT/Apache-2.0，通过 `deepfilter-stream` 纯 CPU 7× 实时神经降噪，13.1 MB 无 PyTorch，零延迟对齐）、`Practical-RIFE v4.6`（MIT，`rife-ncnn-vulkan` 17.8 MB Vulkan GPU 2×/4× 慢动作光流补帧）；
  - **可插拔 BYOK 外部模型适配器**（`byok.ts`，配置仅存 `E:\Cutroom\data\byok.json` 且脱敏展示）：零 SDK 兼容任意 OpenAI 协议接口（OpenAI / Gemini 兼容 / DeepSeek / SiliconFlow / 本地 Ollama），支持文案润色、VLM 分镜打标与 TTS 配音；
  - **多草稿管理**（`data/projects/` 文件夹、导入/导出防重名 `.cutroom.json`、缓存缩略图）；
  - **全局个人预设（方案 B）**：FFmpeg 帧精确物理切片、`data/presets/media/` SHA-256 去重与引用计数 GC（删掉整集原片也不丢链）；
  - **无水印全分辨率 MP4（H.264/HEVC/AV1）+ SRT + 音频导出**：同步 **11 种混合模式（RGB 平面 + 透明通道精确合成，含 `线性加深`）**、矩形蒙版圆角与旋转、四角独立圆角、独立调节层、全套入出场/组合动效（`fade`/`pop`/`slide`/`zoom`/`pulse`/`float`/`shake`）与 `wipe-left`/`slide-left` 转场、`deshake` 三档防抖、8 色相 HSL（导出自动烘焙 `33³` `.cube` 3D LUT 与画布共享数学内核）、曲线变速（分段 `trim`/`atrim` + `setpts` + `atempo` 音画等长拼接）、四向色轮/曲线/褪色/颗粒、`.cube` LUT 强度混合、零依赖 PGM 矢量蒙版（星形/爱心/钢笔）与 `drawtext` 文字蒙版、`afftdn` FFT 实时降噪、`loudnorm -16 LUFS` 及 7 种音频 DSP 效果。
- **`@cutroom/mcp`（24 个高内聚 MCP 工具 + CLI）**：自动识别 **Window 模式**（通过 `automation.json` + token 实时协同，Studio 页面 SSE 秒同步）与 **Headless 模式**（无窗口文件锁直改工程）。覆盖草稿切换（`manage_drafts`）、全局个人预设（`manage_personal_presets`）、离线字幕识别与去水词（`transcribe_media`）、动漫角色抠图（`cutout_media`）、人声/BGM 分离（`separate_audio`，单轨新草稿自动建轨）、神经语音降噪（`denoise_audio`）、光流补帧（`interpolate_video`）、BYOK 外部模型（`byok_ai`）与环境探测（`ai_status`），实现人类 GUI 与 AI Agent 100% 能力对齐。
- **`apps/server` + `apps/web`（Cutroom Studio 界面）**：
  - **剪映风暗色首页**：`+ 开始创作`、草稿搜索/排序/文件夹/网格与列表视图、导入与导出草稿、个人预设与 MCP 接入配置页；
  - **四栏可拖拽炭黑工作台**（持久化布局）：双层素材导航（导入 / 我的·个人预设黄文件夹）、转场与本地 `.cube` LUT 库（`data/luts/` 上传、画布三线性实时预览与一键套用）、实时 Canvas 预览（11 种混合模式含像素级 `线性加深`、HSL/曲线/色轮/自然饱和度/调节层实时调色、居中吸附拖动 + 四角缩放手柄 + 满屏自动内翻的旋转圆钮）；
  - **右侧属性面板**：未选中显示 `草稿参数`；选中支持 `画面/音频/变速/动画/调节/文本`、四角独立圆角弹窗、8 列对齐/分布（`Shift/Ctrl` 多选 ≥3 片段启用分布）、滑块 `‹ ◆ ›` 关键帧跳转与双击重置、单次松手提交 Undo；
  - **多轨时间线**：右键菜单（分割/复制/粘贴/副本/分离音频/替换素材/定格/复合/删除）、默认隐藏空白辅助轨（`空轨` 开关可展开）、按 `特效 → 文字 → 画面 → 音频` 排序并锁定跨轨拖拽类型、磁吸参考线、滚轮平移/`Ctrl+滚轮` 缩放、缩略图胶片条与波形、`[|`/`|]` 左右裁剪、`S` 独奏、完整常用快捷键（`Space` / `J/K/L` / `Ctrl+B` / `Ctrl+C/V/D` / `Q/W` / `M` / `Delete` / `Shift+Delete` / `Ctrl+Z` / `Ctrl+Shift+Z` / `Home/End` / `←` `→`）。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `packages/core` | 零 DOM 核心数据模型、命令总线、会话事务、质检、SRT |
| `packages/engine` | FFmpeg/ffprobe 引擎、分析、抽帧对比、导出、沙箱、锁与存储 |
| `packages/mcp` | stdio MCP 服务器（24 工具）与 `cutroom` CLI |
| `apps/server` | 本地 HTTP + Range 视频流 + SSE + 鉴权 Automation RPC 服务 |
| `apps/web` | React + Vite + Canvas Studio 前端界面 |
| `tools/ffmpeg/` | 本地 FFmpeg / ffprobe 9.1（已 `.gitignore`） |
| `data/` | 本地工程 JSON、上传素材、代理、导出、全局预设（已 `.gitignore`） |
| `docs/` | 立项说明、同类项目调研、剪映功能拆解（私有截图已 `.gitignore`） |
| `skills/cutroom/` | 可供 AI Agent 直接加载的 `SKILL.md` 技能文件 |
| `AI-SETUP.md` | 面向 AI Agent 的自助安装、调试、MCP 注册与剪映对比测试指南 |

## 启动与使用

> **零 C 盘默认位置**：Cutroom 服务端、FFmpeg/ffprobe 子进程及所有 Python AI worker 均通过 `buildCutroomChildEnv()` 强制把 `TEMP`/`TMP`/`PIP_CACHE_DIR`/`HF_HOME`/`TORCH_HOME`/`MODELSCOPE_CACHE`/`U2NET_HOME`/`XDG_CACHE_HOME` 重定向到 `E:\Cutroom\.cache\` 与 `E:\Cutroom\models\.cache\`；开发终端执行安装或下载前可先运行 `. E:\Cutroom\scripts\dev-env.ps1`。

```powershell
# 一键启动 Cutroom Studio（推荐，自动加载 E 盘环境变量）
# 双击 E:\Cutroom\启动 Cutroom.bat 或执行：
.\scripts\start-cutroom.ps1

# （可选）开发终端重定向所有缓存/临时目录至 E:\Cutroom
. E:\Cutroom\scripts\dev-env.ps1

# 构建全部包
npm run build

# 跑单元测试 + FFmpeg E2E + stdio MCP 协议测试
npm test

# 启动 Cutroom Studio（默认 http://127.0.0.1:4318，已自动写入 E:\Cutroom\data\automation.json）
npm start

# CLI 常用命令（自动识别 window / headless 双模式）
npm run cli -- mode
npm run cli -- summary
npm run cli -- schema mask
npm run cli -- audit
```

## 接入外部 AI Agent（MCP 配置示例）

```json
{
  "mcpServers": {
    "cutroom": {
      "command": "node",
      "args": ["E:/Cutroom/packages/mcp/dist/server.js"]
    }
  }
}
```

- 桌面 Studio 开着时自动走 `window` 模式实时协同；没开时自动走 `headless` 模式（加 `--headless` 可强制无头，`--project <path>` 可指定工程）。
- 设环境变量 `CUTROOM_SEND_FRAMES=0` 可关闭向外部模型回传预览帧（仅返回文本路径与测量结果）。

## 设计文档

- [`docs/00-立项与待定.md`](docs/00-立项与待定.md)
- [`docs/01-候选技能与插件.md`](docs/01-候选技能与插件.md)
- [`docs/02-AI操控架构与同类调研.md`](docs/02-AI操控架构与同类调研.md)
- [`docs/03-剪映功能拆解与复刻范围.md`](docs/03-剪映功能拆解与复刻范围.md)
- [`docs/参考-剪映专业版工程页功能清单.md`](docs/参考-剪映专业版工程页功能清单.md) — 12-20 实机只读盘点，附 36 张截图（`docs/refs/jianying/`）
- [`docs/参考-剪映右键参数细节补充.md`](docs/参考-剪映右键参数细节补充.md) — 17:54 第二轮：11种混合模式映射、四角圆角、曲线/卡点预设、HSL/RGB曲线/四区色轮、矩形蒙版完整参数，以及与 Cutroom 现状的差距；截图在 `docs/refs/jianying/details/`
- [`docs/refs/jianying/boards/拼图索引.md`](docs/refs/jianying/boards/拼图索引.md) — 给多模态模型的 7 张标注拼图（00 全景标注 + 01–03 左库 + 04–06 右栏），PNG 可直接当附件投喂
