import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type MediaAsset, type TranscriptWord, makeId, rtFromSeconds } from '@cutroom/core';
import { buildCutroomChildEnv, getFfmpegPath, runBin } from './ffmpeg.js';
import { getCutroomDataDir } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASR_WORKER_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'asr_worker.py');
const SENSEVOICE_WORKER_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'asr_sensevoice.py');
const MATTING_WORKER_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'matting_worker.py');
const SEPARATE_WORKER_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'separate_worker.py');
const DENOISE_WORKER_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'denoise_worker.py');
const ISNET_ANIME_URL = 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-anime.onnx';

export interface CachedWhisperModel {
  size: string;
  path: string;
  source: 'cutroom-models' | 'hf-cache';
}

export interface ModelPackStatus {
  id: string;
  name: string;
  category: 'asr' | 'matting' | 'mask-track' | 'denoise' | 'separate' | 'interpolate';
  license: string;
  targetDir: string;
  status: 'ready' | 'missing_model' | 'missing_pkg';
  detail: string;
}

export interface AiStatus {
  modelsDir: string;
  pythonAvailable: boolean;
  pythonVersion?: string;
  gpuName?: string;
  gpuVramMb?: number;
  cudaAvailable: boolean;
  diskFreeGb: { e?: number; c?: number };
  packages: Record<string, boolean>;
  whisperModels: CachedWhisperModel[];
  packs: ModelPackStatus[];
}

export interface TranscribeOptions {
  model?: string;       // e.g. 'small', 'base', 'medium'
  language?: string;    // '', 'zh', 'ja', 'en'
  hotwords?: string;    // comma-separated anime/character names
  allowDownload?: boolean; // default false: never touch C: or silently pull GBs
}

export interface TranscribeResult {
  ok: boolean;
  words: TranscriptWord[];
  segmentCount: number;
  language: string;
  modelUsed: string;
  elapsedMs: number;
  error?: string;
}

export function getModelsDir(): string {
  const root = process.env.CUTROOM_MODELS_DIR || path.resolve(getCutroomDataDir(), '..', 'models');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

export function getVenvPython(): string {
  const exe = path.join(getModelsDir(), 'venv', 'Scripts', 'python.exe');
  return fs.existsSync(exe) ? exe : 'python';
}

export function findSenseVoiceDir(): string | null {
  const dir = path.join(getModelsDir(), 'asr', 'sensevoice');
  if (fs.existsSync(path.join(dir, 'model.int8.onnx')) && fs.existsSync(path.join(dir, 'tokens.txt'))) {
    return dir;
  }
  return null;
}

function getFreeGb(driveRoot: string): number | undefined {
  try {
    const st = fs.statfsSync(driveRoot);
    return Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(2));
  } catch {
    return undefined;
  }
}

function runQuickCmd(bin: string, args: string[], timeoutMs: number = 8000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(bin, args, { windowsHide: true });
    const timer = setTimeout(() => {
      if (!done) { done = true; child.kill(); resolve({ code: -1, stdout, stderr: 'timeout' }); }
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!done) { done = true; resolve({ code: -1, stdout, stderr: err.message }); }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!done) { done = true; resolve({ code: code ?? -1, stdout, stderr }); }
    });
  });
}

function findWhisperSnapshots(hubDir: string, source: CachedWhisperModel['source']): CachedWhisperModel[] {
  const out: CachedWhisperModel[] = [];
  if (!fs.existsSync(hubDir)) return out;
  for (const entry of fs.readdirSync(hubDir)) {
    const m = entry.match(/^models--Systran--faster-whisper-(.+)$/i);
    if (!m) continue;
    const snapsDir = path.join(hubDir, entry, 'snapshots');
    if (!fs.existsSync(snapsDir)) continue;
    const snaps = fs.readdirSync(snapsDir).filter((s) => fs.existsSync(path.join(snapsDir, s, 'model.bin')));
    if (snaps.length > 0) {
      out.push({ size: m[1]!, path: path.join(snapsDir, snaps[0]!), source });
    }
  }
  return out;
}

export function scanCachedWhisperModels(): CachedWhisperModel[] {
  const modelsDir = getModelsDir();
  const seen = new Map<string, CachedWhisperModel>();
  // Prefer Cutroom E:\Cutroom\models first, then read-only existing HF cache
  for (const m of findWhisperSnapshots(path.join(modelsDir, '.cache', 'hf', 'hub'), 'cutroom-models')) {
    seen.set(m.size, m);
  }
  const hfHub = path.join(os.homedir(), '.cache', 'huggingface', 'hub');
  for (const m of findWhisperSnapshots(hfHub, 'hf-cache')) {
    if (!seen.has(m.size)) seen.set(m.size, m);
  }
  return [...seen.values()];
}

export async function getAiStatus(): Promise<AiStatus> {
  const modelsDir = getModelsDir();
  const diskFreeGb = {
    e: getFreeGb('E:\\'),
    c: getFreeGb('C:\\'),
  };

  const pyVerRes = await runQuickCmd('python', ['--version'], 4000);
  const pythonAvailable = pyVerRes.code === 0;
  const pythonVersion = pythonAvailable ? (pyVerRes.stdout || pyVerRes.stderr).trim() : undefined;

  let packages: Record<string, boolean> = {};
  let cudaAvailable = false;
  if (pythonAvailable) {
    const probeCode = [
      'import importlib.util, json',
      'mods=["torch","faster_whisper","funasr","onnxruntime","cv2","rembg","demucs","sherpa_onnx"]',
      'res={m: bool(importlib.util.find_spec(m)) for m in mods}',
      'cuda=False',
      'print(json.dumps({"packages":res,"cuda":cuda}))',
    ].join(';');
    const pkgRes = await runQuickCmd('python', ['-c', probeCode], 8000);
    if (pkgRes.code === 0) {
      try {
        const parsed = JSON.parse(pkgRes.stdout.trim()) as { packages: Record<string, boolean>; cuda: boolean };
        packages = parsed.packages;
        cudaAvailable = Boolean(parsed.cuda);
      } catch { /* ignore */ }
    }
  }

  let gpuName: string | undefined;
  let gpuVramMb: number | undefined;
  const gpuRes = await runQuickCmd('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], 4000);
  if (gpuRes.code === 0 && gpuRes.stdout.trim()) {
    const [name, mem] = gpuRes.stdout.trim().split('\n')[0]!.split(',').map((s) => s.trim());
    gpuName = name || undefined;
    gpuVramMb = mem ? Number(mem) : undefined;
  }

  const whisperModels = scanCachedWhisperModels();
  const svDir = findSenseVoiceDir();
  const svVenvPy = path.join(getModelsDir(), 'venv', 'Scripts', 'python.exe');
  const svReady = Boolean(svDir && fs.existsSync(svVenvPy));
  const asrModelsList: CachedWhisperModel[] = svReady
    ? [{ size: 'sensevoice-int8', path: svDir!, source: 'cutroom-models' }, ...whisperModels]
    : whisperModels;
  const asrReady = svReady || Boolean(packages.faster_whisper && whisperModels.length > 0);
  const mattingModel = findMattingModel();
  const mattingReady = Boolean(packages.onnxruntime && packages.cv2 && mattingModel);
  const sepModel = findSeparateModel();
  const sepReady = Boolean(packages.onnxruntime && sepModel);
  const dfDir = findDeepFilterDir();
  const dfReady = Boolean(dfDir && fs.existsSync(svVenvPy));
  const rife = findRifeBin();
  const readyNames = asrModelsList.map((m) => m.size).join(', ');
  const packs: ModelPackStatus[] = [
    {
      id: 'faster-whisper',
      name: '离线字幕 ASR（SenseVoice / Whisper）',
      category: 'asr',
      license: 'Apache-2.0 / MIT',
      targetDir: path.join(modelsDir, 'asr'),
      status: asrReady ? 'ready' : packages.faster_whisper ? 'missing_model' : 'missing_pkg',
      detail: asrReady
        ? `已就绪：${readyNames}（本地离线 CPU）`
        : packages.faster_whisper
          ? '已装 faster-whisper，缺少模型权重'
          : '需安装 sherpa-onnx 或 faster-whisper（见 AI-SETUP.md）',
    },
    {
      id: 'isnet-anime',
      name: '动漫角色/表情包抠像（ISNet-Anime / BiRefNet）',
      category: 'matting',
      license: 'Apache-2.0',
      targetDir: path.join(modelsDir, 'matting'),
      status: mattingReady ? 'ready' : packages.onnxruntime && packages.cv2 ? 'missing_model' : 'missing_pkg',
      detail: mattingReady
        ? `已就绪：${path.basename(mattingModel!)}（onnxruntime CPU）`
        : `一键下载 ~176 MB 至 ${path.join(modelsDir, 'matting')}（零写系统盘）`,
    },
    {
      id: 'sam2',
      name: '蒙版跟踪 / 指定物体（SAM 2）',
      category: 'mask-track',
      license: 'Apache-2.0',
      targetDir: path.join(modelsDir, 'sam2'),
      status: fs.existsSync(path.join(modelsDir, 'sam2')) ? 'ready' : packages.torch ? 'missing_model' : 'missing_pkg',
      detail: fs.existsSync(path.join(modelsDir, 'sam2')) ? '模型包已就绪' : 'P2 可选下载包（双向追踪与自定义抠像）',
    },
    {
      id: 'deepfilternet',
      name: 'AI 音频降噪（DeepFilterNet3）',
      category: 'denoise',
      license: 'Apache-2.0 / MIT',
      targetDir: path.join(modelsDir, 'deepfilternet'),
      status: dfReady ? 'ready' : fs.existsSync(svVenvPy) ? 'missing_model' : 'missing_pkg',
      detail: dfReady
        ? '已就绪：deepfilter-stream ONNX（本地离线 CPU）'
        : `放置 DeepFilterNet3 ONNX 至 ${path.join(modelsDir, 'deepfilternet')}`,
    },
    {
      id: 'demucs',
      name: '人声 / BGM 分离（Kim_Vocal_2）',
      category: 'separate',
      license: 'MIT',
      targetDir: path.join(modelsDir, 'separate'),
      status: sepReady ? 'ready' : packages.onnxruntime ? 'missing_model' : 'missing_pkg',
      detail: sepReady
        ? `已就绪：${path.basename(sepModel!)}（onnxruntime CPU）`
        : `放置 Kim_Vocal_2.onnx 至 ${path.join(modelsDir, 'separate')}`,
    },
    {
      id: 'practical-rife',
      name: '慢动作光流补帧（Practical-RIFE NCNN）',
      category: 'interpolate',
      license: 'MIT',
      targetDir: path.join(modelsDir, 'rife'),
      status: rife ? 'ready' : 'missing_model',
      detail: rife
        ? `已就绪：rife-ncnn-vulkan (${path.basename(rife.modelDir)}，Vulkan GPU)`
        : `放置 rife-ncnn-vulkan.exe 与 rife-v4.6 至 ${path.join(modelsDir, 'rife')}`,
    },
  ];

  return { modelsDir, pythonAvailable, pythonVersion, gpuName, gpuVramMb, cudaAvailable, diskFreeGb, packages, whisperModels: asrModelsList, packs };
}

export async function transcribeAssetWithSidecar(asset: MediaAsset, options: TranscribeOptions = {}): Promise<TranscribeResult> {
  const t0 = Date.now();
  if (!asset.hasAudio && asset.kind !== 'audio') {
    return { ok: false, words: [], segmentCount: 0, language: '', modelUsed: '', elapsedMs: 0, error: '该素材不含音轨' };
  }
  if (!fs.existsSync(asset.path)) {
    return { ok: false, words: [], segmentCount: 0, language: '', modelUsed: '', elapsedMs: 0, error: `找不到素材文件: ${asset.path}` };
  }

  const svDir = findSenseVoiceDir();
  const svVenvPy = path.join(getModelsDir(), 'venv', 'Scripts', 'python.exe');
  const svReady = Boolean(svDir && fs.existsSync(svVenvPy));
  const cached = scanCachedWhisperModels();
  const requestedSize = (options.model || (svReady ? 'sensevoice-int8' : 'small')).trim();
  const useSenseVoice = requestedSize === 'sensevoice-int8' && svReady;

  if (!useSenseVoice) {
    const match = cached.find((m) => m.size === requestedSize) ?? cached[0];
    if (!match && !options.allowDownload) {
      return {
        ok: false,
        words: [],
        segmentCount: 0,
        language: '',
        modelUsed: requestedSize,
        elapsedMs: Date.now() - t0,
        error: `未在本地缓存中找到 faster-whisper-${requestedSize} 模型（为避免占用 C 盘，已阻止静默下载）。`,
      };
    }
  }

  const tmpDir = path.resolve(getCutroomDataDir(), '..', '.cache', 'asr');
  fs.mkdirSync(tmpDir, { recursive: true });
  const wavPath = path.join(tmpDir, `asr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.wav`);

  try {
    // 1. Extract 16kHz mono PCM WAV via local FFmpeg
    const ext = await runBin(getFfmpegPath(), [
      '-y', '-hide_banner', '-i', asset.path,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
      wavPath,
    ], { timeoutMs: 120000 });
    if (ext.code !== 0 || !fs.existsSync(wavPath)) {
      return { ok: false, words: [], segmentCount: 0, language: '', modelUsed: requestedSize, elapsedMs: Date.now() - t0, error: `提取音轨失败: ${ext.stderr.slice(-400)}` };
    }

    // 2. Dispatch SenseVoiceSmall INT8 (preferred, E: venv) or faster-whisper worker
    const match = cached.find((m) => m.size === requestedSize) ?? cached[0];
    const pyBin = useSenseVoice ? svVenvPy : 'python';
    const pyArgs = useSenseVoice
      ? [
          SENSEVOICE_WORKER_SCRIPT,
          '--audio', wavPath,
          '--model-dir', svDir!,
          '--language', options.language || 'auto',
        ]
      : (() => {
          const modelArg = match ? match.path : requestedSize;
          const localOnly = !options.allowDownload || Boolean(match);
          const args = [
            ASR_WORKER_SCRIPT,
            '--audio', wavPath,
            '--model', modelArg,
            '--device', 'cpu',
            '--compute-type', 'int8',
          ];
          if (options.language) args.push('--language', options.language);
          if (options.hotwords) args.push('--hotwords', options.hotwords);
          if (localOnly) args.push('--local-only');
          return args;
        })();

    const pyEnv = buildCutroomChildEnv({
      OMP_NUM_THREADS: '2',
      MKL_NUM_THREADS: '2',
      CT2_USE_MKL: '0',
      KMP_DUPLICATE_LIB_OK: 'TRUE',
    });

    const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      const child = spawn(pyBin, pyArgs, { env: pyEnv, windowsHide: true });
      const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stdout, stderr: 'ASR timeout (300s)' }); }, 300000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: err.message }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    });

    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    const jsonLine = lines[lines.length - 1] ?? '';
    const usedLabel = useSenseVoice ? 'sensevoice-int8' : (match?.size ?? requestedSize);
    if (res.code !== 0 || !jsonLine) {
      return { ok: false, words: [], segmentCount: 0, language: '', modelUsed: usedLabel, elapsedMs: Date.now() - t0, error: (jsonLine || res.stderr).slice(-500) };
    }
    const parsed = JSON.parse(jsonLine) as {
      ok: boolean;
      error?: string;
      language?: string;
      segments?: Array<{ start: number; end: number; text: string }>;
      words?: Array<{ word: string; start: number; end: number }>;
    };
    if (!parsed.ok) {
      return { ok: false, words: [], segmentCount: 0, language: '', modelUsed: usedLabel, elapsedMs: Date.now() - t0, error: parsed.error || 'ASR worker failed' };
    }

    const rate = asset.duration.rate || 90000;
    const words: TranscriptWord[] = (parsed.words ?? []).map((w) => ({
      id: makeId('w'),
      word: w.word,
      start: rtFromSeconds(w.start, rate),
      end: rtFromSeconds(Math.max(w.start + 0.04, w.end), rate),
    }));
    asset.transcript = words;

    return {
      ok: true,
      words,
      segmentCount: parsed.segments?.length ?? 0,
      language: parsed.language ?? '',
      modelUsed: usedLabel,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    if (fs.existsSync(wavPath)) {
      try { fs.unlinkSync(wavPath); } catch { /* ignore */ }
    }
  }
}

export function findMattingModel(): string | null {
  const dir = path.join(getModelsDir(), 'matting');
  if (!fs.existsSync(dir)) return null;
  const preferred = ['isnet-anime.onnx', 'birefnet-lite.onnx', 'birefnet.onnx'];
  for (const name of preferred) {
    const p = path.join(dir, name);
    if (fs.existsSync(p) && fs.statSync(p).size > 1_000_000) return p;
  }
  const any = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.onnx'));
  return any ? path.join(dir, any) : null;
}

export async function downloadMattingModel(): Promise<{ ok: boolean; modelPath: string; bytes: number }> {
  const dir = path.join(getModelsDir(), 'matting');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'isnet-anime.onnx');
  if (fs.existsSync(dest) && fs.statSync(dest).size > 100_000_000) {
    return { ok: true, modelPath: dest, bytes: fs.statSync(dest).size };
  }
  const tmp = `${dest}.tmp`;
  const res = await fetch(ISNET_ANIME_URL, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const fileStream = fs.createWriteStream(tmp);
  const reader = res.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fileStream.write(value);
      bytes += value.byteLength;
    }
    await new Promise<void>((resolve, reject) => {
      fileStream.end(() => resolve());
      fileStream.on('error', reject);
    });
    fs.renameSync(tmp, dest);
    return { ok: true, modelPath: dest, bytes };
  } catch (err) {
    try { fileStream.destroy(); if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export interface CutoutResult {
  ok: boolean;
  outputPath: string;
  modelUsed: string;
  elapsedMs: number;
  width?: number;
  height?: number;
  error?: string;
}

export async function cutoutMediaWithSidecar(
  inputPath: string,
  outputPngPath: string,
  options: { isVideo?: boolean; frameTimeSeconds?: number; feather?: number; edge?: number } = {},
): Promise<CutoutResult> {
  const t0 = Date.now();
  const modelPath = findMattingModel();
  if (!modelPath) {
    return { ok: false, outputPath: '', modelUsed: '', elapsedMs: 0, error: `尚未下载抠像模型（isnet-anime.onnx）至 ${path.join(getModelsDir(), 'matting')}` };
  }
  if (!fs.existsSync(inputPath)) {
    return { ok: false, outputPath: '', modelUsed: '', elapsedMs: 0, error: `找不到源文件: ${inputPath}` };
  }
  fs.mkdirSync(path.dirname(outputPngPath), { recursive: true });
  const cacheTmp = path.resolve(getCutroomDataDir(), '..', '.cache', 'matting');
  fs.mkdirSync(cacheTmp, { recursive: true });
  let imgInput = inputPath;
  let tempFrame: string | undefined;

  try {
    if (options.isVideo) {
      tempFrame = path.join(cacheTmp, `frame_${Date.now()}.png`);
      const ext = await runBin(getFfmpegPath(), [
        '-y', '-hide_banner', '-ss', String(Math.max(0, options.frameTimeSeconds ?? 0)),
        '-i', inputPath, '-frames:v', '1', '-pix_fmt', 'rgb24', tempFrame,
      ], { timeoutMs: 20000 });
      if (ext.code !== 0 || !fs.existsSync(tempFrame)) {
        return { ok: false, outputPath: '', modelUsed: path.basename(modelPath), elapsedMs: Date.now() - t0, error: `抽帧失败: ${ext.stderr.slice(-300)}` };
      }
      imgInput = tempFrame;
    }

    const pyArgs = [
      MATTING_WORKER_SCRIPT,
      '--input', imgInput,
      '--output', outputPngPath,
      '--model', modelPath,
      '--feather', String(Math.max(0, Math.min(1, options.feather ?? 0))),
      '--edge', String(Math.max(-10, Math.min(10, Math.round(options.edge ?? 0)))),
    ];
    const pyEnv = buildCutroomChildEnv({
      OMP_NUM_THREADS: '2',
      MKL_NUM_THREADS: '2',
    });
    const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      const child = spawn('python', pyArgs, { env: pyEnv, windowsHide: true });
      const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stdout, stderr: 'Matting timeout (180s)' }); }, 180000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: err.message }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    if (res.code !== 0 || !line) {
      return { ok: false, outputPath: '', modelUsed: path.basename(modelPath), elapsedMs: Date.now() - t0, error: (line || res.stderr).slice(-400) };
    }
    const parsed = JSON.parse(line) as { ok: boolean; error?: string; width?: number; height?: number };
    if (!parsed.ok) {
      return { ok: false, outputPath: '', modelUsed: path.basename(modelPath), elapsedMs: Date.now() - t0, error: parsed.error || 'Matting failed' };
    }
    return {
      ok: true,
      outputPath: outputPngPath,
      modelUsed: path.basename(modelPath),
      elapsedMs: Date.now() - t0,
      width: parsed.width,
      height: parsed.height,
    };
  } finally {
    if (tempFrame && fs.existsSync(tempFrame)) {
      try { fs.unlinkSync(tempFrame); } catch { /* ignore */ }
    }
  }
}

export function findSeparateModel(): string | null {
  const dir = path.join(getModelsDir(), 'separate');
  if (!fs.existsSync(dir)) return null;
  const preferred = ['Kim_Vocal_2.onnx', 'UVR-MDX-NET-Inst_HQ_3.onnx'];
  for (const name of preferred) {
    const p = path.join(dir, name);
    if (fs.existsSync(p) && fs.statSync(p).size > 1_000_000) return p;
  }
  const any = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.onnx'));
  return any ? path.join(dir, any) : null;
}

export interface SeparateResult {
  ok: boolean;
  vocalsPath: string;
  bgmPath: string;
  modelUsed: string;
  elapsedMs: number;
  rmsMix?: number;
  rmsVocals?: number;
  rmsBgm?: number;
  error?: string;
}

export async function separateAudioWithSidecar(
  inputPath: string,
  vocalsOutPath: string,
  bgmOutPath: string,
  options: { startSeconds?: number; durationSeconds?: number } = {},
): Promise<SeparateResult> {
  const t0 = Date.now();
  const modelPath = findSeparateModel();
  if (!modelPath) {
    return { ok: false, vocalsPath: '', bgmPath: '', modelUsed: '', elapsedMs: 0, error: `未找到 Kim_Vocal_2.onnx（请放至 ${path.join(getModelsDir(), 'separate')}）` };
  }
  if (!fs.existsSync(inputPath)) {
    return { ok: false, vocalsPath: '', bgmPath: '', modelUsed: path.basename(modelPath), elapsedMs: 0, error: `找不到源文件: ${inputPath}` };
  }
  fs.mkdirSync(path.dirname(vocalsOutPath), { recursive: true });
  fs.mkdirSync(path.dirname(bgmOutPath), { recursive: true });
  const cacheTmp = path.resolve(getCutroomDataDir(), '..', '.cache', 'separate');
  fs.mkdirSync(cacheTmp, { recursive: true });
  const tmpWav = path.join(cacheTmp, `sep_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);

  try {
    const ffArgs = ['-y', '-hide_banner'];
    if (options.startSeconds && options.startSeconds > 0) ffArgs.push('-ss', String(options.startSeconds));
    ffArgs.push('-i', inputPath);
    if (options.durationSeconds && options.durationSeconds > 0) ffArgs.push('-t', String(options.durationSeconds));
    ffArgs.push('-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', tmpWav);
    const ext = await runBin(getFfmpegPath(), ffArgs, { timeoutMs: 120000 });
    if (ext.code !== 0 || !fs.existsSync(tmpWav)) {
      return { ok: false, vocalsPath: '', bgmPath: '', modelUsed: path.basename(modelPath), elapsedMs: Date.now() - t0, error: `提取立体声音轨失败: ${ext.stderr.slice(-300)}` };
    }

    const pyEnv = buildCutroomChildEnv({ OMP_NUM_THREADS: '2', MKL_NUM_THREADS: '2' });
    const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      const child = spawn('python', [
        SEPARATE_WORKER_SCRIPT,
        '--input', tmpWav,
        '--vocals', vocalsOutPath,
        '--bgm', bgmOutPath,
        '--model', modelPath,
      ], { env: pyEnv, windowsHide: true });
      const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stdout, stderr: 'Separation timeout (300s)' }); }, 300000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: err.message }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    });

    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    if (res.code !== 0 || !line) {
      return { ok: false, vocalsPath: '', bgmPath: '', modelUsed: path.basename(modelPath), elapsedMs: Date.now() - t0, error: (line || res.stderr).slice(-400) };
    }
    const parsed = JSON.parse(line) as { ok: boolean; error?: string; rmsMix?: number; rmsVocals?: number; rmsBgm?: number };
    if (!parsed.ok) {
      return { ok: false, vocalsPath: '', bgmPath: '', modelUsed: path.basename(modelPath), elapsedMs: Date.now() - t0, error: parsed.error || 'Separation failed' };
    }
    return {
      ok: true,
      vocalsPath: vocalsOutPath,
      bgmPath: bgmOutPath,
      modelUsed: path.basename(modelPath),
      elapsedMs: Date.now() - t0,
      rmsMix: parsed.rmsMix,
      rmsVocals: parsed.rmsVocals,
      rmsBgm: parsed.rmsBgm,
    };
  } finally {
    if (fs.existsSync(tmpWav)) {
      try { fs.unlinkSync(tmpWav); } catch { /* ignore */ }
    }
  }
}

export function findDeepFilterDir(): string | null {
  const dir = path.join(getModelsDir(), 'deepfilternet');
  const req = ['denoiser_model.onnx', 'initial_states.npz', 'meta.json'];
  if (req.every((f) => fs.existsSync(path.join(dir, f)))) return dir;
  return null;
}

export interface DenoiseResult {
  ok: boolean;
  outputPath: string;
  modelUsed: string;
  elapsedMs: number;
  rmsIn?: number;
  rmsOut?: number;
  rmsDeltaDb?: number;
  attenLimDb?: number | null;
  error?: string;
}

export async function denoiseAudioWithSidecar(
  inputPath: string,
  outputPath: string,
  options: { startSeconds?: number; durationSeconds?: number; strength?: number } = {},
): Promise<DenoiseResult> {
  const t0 = Date.now();
  const modelDir = findDeepFilterDir();
  if (!modelDir) {
    return { ok: false, outputPath: '', modelUsed: '', elapsedMs: 0, error: `未找到 DeepFilterNet3 模型（请放至 ${path.join(getModelsDir(), 'deepfilternet')}）` };
  }
  const venvPy = getVenvPython();
  if (!fs.existsSync(inputPath)) {
    return { ok: false, outputPath: '', modelUsed: 'DeepFilterNet3', elapsedMs: 0, error: `找不到源文件: ${inputPath}` };
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const cacheTmp = path.resolve(getCutroomDataDir(), '..', '.cache', 'denoise');
  fs.mkdirSync(cacheTmp, { recursive: true });
  const tmpWav = path.join(cacheTmp, `df_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);

  try {
    const ffArgs = ['-y', '-hide_banner'];
    if (options.startSeconds && options.startSeconds > 0) ffArgs.push('-ss', String(options.startSeconds));
    ffArgs.push('-i', inputPath);
    if (options.durationSeconds && options.durationSeconds > 0) ffArgs.push('-t', String(options.durationSeconds));
    ffArgs.push('-vn', '-ar', '48000', '-c:a', 'pcm_s16le', tmpWav);
    const ext = await runBin(getFfmpegPath(), ffArgs, { timeoutMs: 120000 });
    if (ext.code !== 0 || !fs.existsSync(tmpWav)) {
      return { ok: false, outputPath: '', modelUsed: 'DeepFilterNet3', elapsedMs: Date.now() - t0, error: `提取 48kHz 音轨失败: ${ext.stderr.slice(-300)}` };
    }

    const pyEnv = buildCutroomChildEnv({
      DEEPFILTER_STREAM_MODEL_DIR: modelDir,
      OMP_NUM_THREADS: '2',
      MKL_NUM_THREADS: '2',
    });
    const strength = Math.max(0, Math.min(1, options.strength ?? 0.85));
    const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      const child = spawn(venvPy, [
        DENOISE_WORKER_SCRIPT,
        '--input', tmpWav,
        '--output', outputPath,
        '--model-dir', modelDir,
        '--strength', String(strength),
      ], { env: pyEnv, windowsHide: true });
      const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stdout, stderr: 'Denoise timeout (300s)' }); }, 300000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: err.message }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    });

    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    if (res.code !== 0 || !line) {
      return { ok: false, outputPath: '', modelUsed: 'DeepFilterNet3', elapsedMs: Date.now() - t0, error: (line || res.stderr).slice(-400) };
    }
    const parsed = JSON.parse(line) as { ok: boolean; error?: string; rmsIn?: number; rmsOut?: number; rmsDeltaDb?: number; attenLimDb?: number | null };
    if (!parsed.ok) {
      return { ok: false, outputPath: '', modelUsed: 'DeepFilterNet3', elapsedMs: Date.now() - t0, error: parsed.error || 'Denoise failed' };
    }
    return {
      ok: true,
      outputPath,
      modelUsed: 'DeepFilterNet3 (ONNX)',
      elapsedMs: Date.now() - t0,
      rmsIn: parsed.rmsIn,
      rmsOut: parsed.rmsOut,
      rmsDeltaDb: parsed.rmsDeltaDb,
      attenLimDb: parsed.attenLimDb,
    };
  } finally {
    if (fs.existsSync(tmpWav)) {
      try { fs.unlinkSync(tmpWav); } catch { /* ignore */ }
    }
  }
}

export function findRifeBin(): { exe: string; modelDir: string } | null {
  const dir = path.join(getModelsDir(), 'rife');
  const exe = path.join(dir, 'rife-ncnn-vulkan.exe');
  if (!fs.existsSync(exe)) return null;
  for (const name of ['rife-v4.6', 'rife-v4', 'rife-HD', 'rife']) {
    const m = path.join(dir, name);
    if (fs.existsSync(m) && fs.statSync(m).isDirectory()) return { exe, modelDir: m };
  }
  return null;
}

export interface InterpolateResult {
  ok: boolean;
  outputPath: string;
  modelUsed: string;
  factor: number;
  sourceFrames: number;
  outputFrames: number;
  outFps: number;
  elapsedMs: number;
  error?: string;
}

export async function interpolateVideoWithRife(
  inputPath: string,
  outputPath: string,
  options: { startSeconds?: number; durationSeconds?: number; factor?: 2 | 4; slowMo?: boolean; srcFps?: number } = {},
): Promise<InterpolateResult> {
  const t0 = Date.now();
  const rife = findRifeBin();
  if (!rife) {
    return { ok: false, outputPath: '', modelUsed: '', factor: options.factor ?? 2, sourceFrames: 0, outputFrames: 0, outFps: 0, elapsedMs: 0, error: `未找到 rife-ncnn-vulkan.exe（请放至 ${path.join(getModelsDir(), 'rife')}）` };
  }
  if (!fs.existsSync(inputPath)) {
    return { ok: false, outputPath: '', modelUsed: path.basename(rife.modelDir), factor: options.factor ?? 2, sourceFrames: 0, outputFrames: 0, outFps: 0, elapsedMs: 0, error: `找不到源文件: ${inputPath}` };
  }
  const factor = options.factor === 4 ? 4 : 2;
  const srcFps = options.srcFps && options.srcFps > 1 ? options.srcFps : 24;
  const jobDir = path.resolve(getCutroomDataDir(), '..', '.cache', 'rife', `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  const inDir = path.join(jobDir, 'in');
  const outDir = path.join(jobDir, 'out');
  fs.mkdirSync(inDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  try {
    // 1. Extract frames via FFmpeg (capped safely to keep disk/time bounded)
    const exArgs = ['-y', '-hide_banner'];
    if (options.startSeconds && options.startSeconds > 0) exArgs.push('-ss', String(options.startSeconds));
    exArgs.push('-i', inputPath);
    if (options.durationSeconds && options.durationSeconds > 0) exArgs.push('-t', String(Math.min(12, options.durationSeconds)));
    exArgs.push('-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', path.join(inDir, '%08d.png'));
    const ex = await runBin(getFfmpegPath(), exArgs, { timeoutMs: 120000 });
    if (ex.code !== 0) {
      return { ok: false, outputPath: '', modelUsed: path.basename(rife.modelDir), factor, sourceFrames: 0, outputFrames: 0, outFps: 0, elapsedMs: Date.now() - t0, error: `抽帧失败: ${ex.stderr.slice(-300)}` };
    }
    const srcCount = fs.readdirSync(inDir).filter((f) => f.endsWith('.png')).length;
    if (srcCount < 2) {
      return { ok: false, outputPath: '', modelUsed: path.basename(rife.modelDir), factor, sourceFrames: srcCount, outputFrames: 0, outFps: 0, elapsedMs: Date.now() - t0, error: '帧数不足（至少需 2 帧）' };
    }
    const targetCount = srcCount * factor;

    // 2. Run RIFE NCNN Vulkan (uses MX550 Vulkan GPU directly, zero PyTorch)
    const rifeRes = await runBin(rife.exe, [
      '-i', inDir,
      '-o', outDir,
      '-m', rife.modelDir,
      '-n', String(targetCount),
      '-f', '%08d.png',
    ], { timeoutMs: 300000 });
    if (rifeRes.code !== 0) {
      return { ok: false, outputPath: '', modelUsed: path.basename(rife.modelDir), factor, sourceFrames: srcCount, outputFrames: 0, outFps: 0, elapsedMs: Date.now() - t0, error: `RIFE 补帧失败: ${rifeRes.stderr.slice(-400)}` };
    }
    const outCount = fs.readdirSync(outDir).filter((f) => f.endsWith('.png')).length;
    if (outCount < srcCount) {
      return { ok: false, outputPath: '', modelUsed: path.basename(rife.modelDir), factor, sourceFrames: srcCount, outputFrames: outCount, outFps: 0, elapsedMs: Date.now() - t0, error: 'RIFE 输出帧数异常' };
    }

    // 3. Re-encode: slowMo keeps original fps (factor× slower fluid playback); otherwise doubles/quadruples fps
    const outFps = options.slowMo ? srcFps : srcFps * factor;
    const encArgs = [
      '-y', '-hide_banner',
      '-framerate', String(Number(outFps.toFixed(3))),
      '-i', path.join(outDir, '%08d.png'),
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      outputPath,
    ];
    const enc = await runBin(getFfmpegPath(), encArgs, { timeoutMs: 180000 });
    if (enc.code !== 0 || !fs.existsSync(outputPath)) {
      return { ok: false, outputPath: '', modelUsed: path.basename(rife.modelDir), factor, sourceFrames: srcCount, outputFrames: outCount, outFps, elapsedMs: Date.now() - t0, error: `封装 MP4 失败: ${enc.stderr.slice(-300)}` };
    }
    return {
      ok: true,
      outputPath,
      modelUsed: `rife-ncnn-vulkan (${path.basename(rife.modelDir)})`,
      factor,
      sourceFrames: srcCount,
      outputFrames: outCount,
      outFps: Number(outFps.toFixed(3)),
      elapsedMs: Date.now() - t0,
    };
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
}
