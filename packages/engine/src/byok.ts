import fs from 'node:fs';
import path from 'node:path';
import { getCutroomDataDir } from './store.js';

export interface ByokConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  chatModel: string;
  visionModel: string;
  ttsModel: string;
  ttsVoice: string;
}

export interface ByokPublicConfig {
  enabled: boolean;
  baseUrl: string;
  apiKeySet: boolean;
  apiKeyMask: string;
  chatModel: string;
  visionModel: string;
  ttsModel: string;
  ttsVoice: string;
  configPath: string;
}

const DEFAULT_CONFIG: ByokConfig = {
  enabled: false,
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  chatModel: 'gpt-4o-mini',
  visionModel: '',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
};

export function getByokConfigPath(): string {
  return path.join(getCutroomDataDir(), 'byok.json');
}

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 3)}****${key.slice(-4)}`;
}

export function loadByokConfig(): ByokConfig {
  const file = getByokConfigPath();
  if (!fs.existsSync(file)) return { ...DEFAULT_CONFIG };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ByokConfig>;
    return {
      enabled: Boolean(raw.enabled),
      baseUrl: String(raw.baseUrl || DEFAULT_CONFIG.baseUrl).replace(/\/+$/, ''),
      apiKey: String(raw.apiKey || ''),
      chatModel: String(raw.chatModel || DEFAULT_CONFIG.chatModel),
      visionModel: String(raw.visionModel || ''),
      ttsModel: String(raw.ttsModel || DEFAULT_CONFIG.ttsModel),
      ttsVoice: String(raw.ttsVoice || DEFAULT_CONFIG.ttsVoice),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function getByokPublicConfig(): ByokPublicConfig {
  const cfg = loadByokConfig();
  return {
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    apiKeySet: Boolean(cfg.apiKey),
    apiKeyMask: maskKey(cfg.apiKey),
    chatModel: cfg.chatModel,
    visionModel: cfg.visionModel,
    ttsModel: cfg.ttsModel,
    ttsVoice: cfg.ttsVoice,
    configPath: getByokConfigPath(),
  };
}

export function saveByokConfig(patch: Partial<ByokConfig> & { clearApiKey?: boolean }): ByokPublicConfig {
  const cur = loadByokConfig();
  const next: ByokConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    baseUrl: patch.baseUrl !== undefined ? String(patch.baseUrl).trim().replace(/\/+$/, '') : cur.baseUrl,
    apiKey: patch.clearApiKey ? '' : (patch.apiKey !== undefined && patch.apiKey.trim() !== '' ? patch.apiKey.trim() : cur.apiKey),
    chatModel: patch.chatModel !== undefined ? String(patch.chatModel).trim() || cur.chatModel : cur.chatModel,
    visionModel: patch.visionModel !== undefined ? String(patch.visionModel).trim() : cur.visionModel,
    ttsModel: patch.ttsModel !== undefined ? String(patch.ttsModel).trim() || cur.ttsModel : cur.ttsModel,
    ttsVoice: patch.ttsVoice !== undefined ? String(patch.ttsVoice).trim() || cur.ttsVoice : cur.ttsVoice,
  };
  const file = getByokConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
  return getByokPublicConfig();
}

function assertReady(): ByokConfig {
  const cfg = loadByokConfig();
  if (!cfg.enabled) throw new Error('BYOK 外部模型未启用（请在首页「AI 与 MCP」中开启并保存配置）');
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(cfg.baseUrl);
  if (!cfg.apiKey && !isLocal) throw new Error('缺少 BYOK API Key（本地 Ollama/vLLM 地址可留空）');
  return cfg;
}

function authHeaders(cfg: ByokConfig): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) h.Authorization = `Bearer ${cfg.apiKey}`;
  return h;
}

export async function byokRewriteText(text: string, instruction: string): Promise<{ ok: boolean; output: string; model: string }> {
  const cfg = assertReady();
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(cfg),
    body: JSON.stringify({
      model: cfg.chatModel,
      messages: [
        { role: 'system', content: '你是专业短视频与动漫杂谈剪辑文案助手。直接给出结果，不要寒暄或多余解释。' },
        { role: 'user', content: `${instruction}\n\n原文：\n${text}` },
      ],
      temperature: 0.6,
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`BYOK chat API HTTP ${res.status}: ${(await res.text()).slice(0, 240)}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const output = String(data.choices?.[0]?.message?.content ?? '').trim();
  return { ok: true, output, model: cfg.chatModel };
}

export async function byokDescribeFrame(imagePath: string, prompt?: string): Promise<{ ok: boolean; output: string; model: string }> {
  const cfg = assertReady();
  if (!fs.existsSync(imagePath)) throw new Error(`找不到图片文件: ${imagePath}`);
  const ext = path.extname(imagePath).toLowerCase() === '.png' ? 'png' : 'jpeg';
  const b64 = fs.readFileSync(imagePath).toString('base64');
  const model = cfg.visionModel || cfg.chatModel;
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(cfg),
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt || '用简洁中文描述这帧动漫/视频画面的构图、人物动作、情绪与适合剪辑的标签（不超过80字）。' },
            { type: 'image_url', image_url: { url: `data:image/${ext};base64,${b64}` } },
          ],
        },
      ],
      max_tokens: 240,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`BYOK vision API HTTP ${res.status}: ${(await res.text()).slice(0, 240)}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const output = String(data.choices?.[0]?.message?.content ?? '').trim();
  return { ok: true, output, model };
}

export async function byokGenerateTts(
  text: string,
  outputPath: string,
  options: { voice?: string; speed?: number } = {},
): Promise<{ ok: boolean; outputPath: string; bytes: number; model: string; voice: string }> {
  const cfg = assertReady();
  const voice = options.voice || cfg.ttsVoice || 'alloy';
  const res = await fetch(`${cfg.baseUrl}/audio/speech`, {
    method: 'POST',
    headers: authHeaders(cfg),
    body: JSON.stringify({
      model: cfg.ttsModel,
      voice,
      input: text,
      response_format: outputPath.toLowerCase().endsWith('.wav') ? 'wav' : 'mp3',
      speed: options.speed ? Math.max(0.25, Math.min(4, options.speed)) : 1.0,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`BYOK TTS API HTTP ${res.status}: ${(await res.text()).slice(0, 240)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buf);
  return { ok: true, outputPath, bytes: buf.length, model: cfg.ttsModel, voice };
}
