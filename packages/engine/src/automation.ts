import fs from 'node:fs';
import path from 'node:path';
import { getCutroomDataDir } from './store.js';

export interface AutomationInfo {
  port: number;
  host: string;
  token: string;
  pid: number;
  projectPath: string;
  startedAt: string;
}

export function getAutomationFilePath(): string {
  return path.join(getCutroomDataDir(), 'automation.json');
}

export function writeAutomationInfo(info: AutomationInfo): string {
  const file = getAutomationFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(info, null, 2), 'utf8');
  return file;
}

export function readAutomationInfo(): AutomationInfo | null {
  const file = getAutomationFilePath();
  if (!fs.existsSync(file)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8')) as AutomationInfo;
    if (!info.port || !info.token) return null;
    try { process.kill(info.pid, 0); } catch { return null; }
    return info;
  } catch {
    return null;
  }
}

export function clearAutomationInfo(): void {
  const file = getAutomationFilePath();
  try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
}

export async function callAutomationRpc<T = unknown>(
  info: AutomationInfo,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const url = `http://${info.host || '127.0.0.1'}:${info.port}/api/automation`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${info.token}`,
    },
    body: JSON.stringify({ method, params: params ?? {} }),
  });
  const data = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Automation RPC "${method}" failed with HTTP ${res.status}`);
  }
  return data.result as T;
}
