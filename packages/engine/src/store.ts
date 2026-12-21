import fs from 'node:fs';
import path from 'node:path';
import { type CutroomProject, type Preset, createEmptyProject } from '@cutroom/core';
import { REPO_ROOT } from './ffmpeg.js';

export function getCutroomDataDir(): string {
  const dir = process.env.CUTROOM_HOME || path.join(REPO_ROOT, 'data');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getPresetsDir(): string {
  const dir = path.join(getCutroomDataDir(), 'presets');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDefaultProjectPath(): string {
  return path.join(getCutroomDataDir(), 'default.cutroom.json');
}

export function loadProject(filePath: string): CutroomProject {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    const p = createEmptyProject(path.basename(abs).replace(/\.cutroom\.json$/i, ''));
    saveProjectAtomic(abs, p);
    return p;
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = JSON.parse(raw) as CutroomProject;
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported Cutroom project schemaVersion: ${String((parsed as { schemaVersion?: unknown }).schemaVersion)}`);
  }
  return parsed;
}

export function saveProjectAtomic(filePath: string, project: CutroomProject): void {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(project, null, 2), 'utf8');
  fs.renameSync(tmp, abs);
}

/**
 * Advisory lockfile (Concat-style `cutroom.lock`) preventing two headless
 * processes from corrupting the same project JSON concurrently.
 */
export function withProjectLock<T>(projectPath: string, fn: () => Promise<T> | T): Promise<T> {
  const lockPath = `${path.resolve(projectPath)}.lock`;
  return (async () => {
    let fd: number | undefined;
    try {
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8');
      } catch {
        // Recover stale lock if owner pid is gone
        const existing = (() => {
          try { return JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number }; } catch { return null; }
        })();
        let alive = false;
        if (existing?.pid) {
          try { process.kill(existing.pid, 0); alive = true; } catch { alive = false; }
        }
        if (alive) {
          throw new Error(`Project "${projectPath}" is locked by running process PID ${existing!.pid} (${lockPath}).`);
        }
        fs.unlinkSync(lockPath);
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8');
      }
      return await fn();
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  })();
}

export function loadGlobalPresets(): Preset[] {
  const dir = getPresetsDir();
  const out: Preset[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Preset;
      if (p.id && p.name && p.kind) out.push(p);
    } catch { /* skip broken preset file */ }
  }
  return out;
}

export function saveGlobalPreset(preset: Preset): string {
  const safe = preset.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const file = path.join(getPresetsDir(), `${safe}.json`);
  fs.writeFileSync(file, JSON.stringify(preset, null, 2), 'utf8');
  return file;
}
