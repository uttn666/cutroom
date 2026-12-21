import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/** Build a child-process env that forces all temp/AI/package caches onto REPO_ROOT (never C:). */
export function buildCutroomChildEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cacheRoot = process.env.CUTROOM_CACHE_DIR || path.join(REPO_ROOT, '.cache');
  const modelsCache = path.join(process.env.CUTROOM_MODELS_DIR || path.join(REPO_ROOT, 'models'), '.cache');
  const tmpDir = path.join(cacheRoot, 'tmp');
  const dirs = [
    tmpDir,
    path.join(cacheRoot, 'npm'),
    path.join(cacheRoot, 'pip'),
    path.join(cacheRoot, 'xdg'),
    path.join(modelsCache, 'hf'),
    path.join(modelsCache, 'torch'),
    path.join(modelsCache, 'modelscope'),
    path.join(modelsCache, 'u2net'),
  ];
  for (const d of dirs) {
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  }
  return {
    ...process.env,
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
    NPM_CONFIG_CACHE: path.join(cacheRoot, 'npm'),
    PIP_CACHE_DIR: path.join(cacheRoot, 'pip'),
    XDG_CACHE_HOME: path.join(cacheRoot, 'xdg'),
    HF_HOME: path.join(modelsCache, 'hf'),
    TORCH_HOME: path.join(modelsCache, 'torch'),
    MODELSCOPE_CACHE: path.join(modelsCache, 'modelscope'),
    U2NET_HOME: path.join(modelsCache, 'u2net'),
    PYTHONIOENCODING: 'utf-8',
    ...extra,
  };
}

function resolveBinary(name: 'ffmpeg' | 'ffprobe'): string {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [
    process.env.CUTROOM_FFMPEG_DIR ? path.join(process.env.CUTROOM_FFMPEG_DIR, exe) : '',
    path.join(REPO_ROOT, 'tools', 'ffmpeg', exe),
    path.join(process.cwd(), 'tools', 'ffmpeg', exe),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return exe;
}

export function getFfmpegPath(): string {
  return resolveBinary('ffmpeg');
}

export function getFfprobePath(): string {
  return resolveBinary('ffprobe');
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runBin(
  bin: string,
  args: string[],
  options?: { timeoutMs?: number; encoding?: 'utf8' | 'buffer' },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, env: buildCutroomChildEnv() });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer = options?.timeoutMs
      ? setTimeout(() => {
          if (!settled) {
            settled = true;
            child.kill('SIGKILL');
            reject(new Error(`Process "${path.basename(bin)}" timed out after ${options.timeoutMs}ms`));
          }
        }, options.timeoutMs)
      : undefined;

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error(`Failed to start "${bin}": ${err.message}. Place ffmpeg/ffprobe in ${path.join(REPO_ROOT, 'tools', 'ffmpeg')}.`));
      }
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          code: code ?? -1,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      }
    });
  });
}

export function runBinBuffer(bin: string, args: string[], timeoutMs: number = 60000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, env: buildCutroomChildEnv() });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Process timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(err); }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ code: code ?? -1, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks).toString('utf8') });
      }
    });
  });
}

/** Escape a file path for FFmpeg filter options on Windows (e.g. ass= / lut3d=). */
export function escapeFfmpegFilterPath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}
