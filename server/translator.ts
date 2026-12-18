/**
 * 外部翻译模型 API 服务端代理模块
 * - 支持用户仅配置 Base URL + API Key + Model（兼容豆包火山方舟 Ark、豆包翻译 doubao-seed-translation 及所有 OpenAI 兼容接口）
 * - 支持自动侦测可用模型列表（GET <baseUrl>/models）
 * - 配置持久化保存在服务端本地配置文件（不暴露原始 API Key 给前端），也兼容环境变量回退
 * - 严格校验目标地址，禁止私网、回环及云元数据地址，防止 SSRF
 */

import fs from 'fs';
import net from 'net';
import path from 'path';
import type {
  AnalyzePageInput,
  AnalyzePageResult,
  B2GrammarPillarId,
  CheckGrammarSentenceInput,
  CheckGrammarSentenceResult,
  ExtractedB2Pattern,
  FetchModelsInput,
  FetchModelsResult,
  GenerateGrammarDrillsInput,
  GenerateGrammarDrillsResult,
  GenerateSpeakingDrillsInput,
  GenerateSpeakingDrillsResult,
  GenerateSynonymCardInput,
  GrammarExercise,
  GrammarFixItem,
  GrammarSlotRole,
  LookupResult,
  PageAnalysisBlockInput,
  PageBlockAnalysis,
  PagePhraseAnnotation,
  PageWordAnnotation,
  ReasoningEffortSetting,
  SaveTranslationConfigInput,
  SentenceSkeleton,
  SentenceSkeletonChunk,
  SpeakingChunkDrill,
  SpeakingCoachEvaluation,
  SpeakingCoachInput,
  SpeakingDomain,
  SynonymCardSentenceItem,
  TranslateWordInput,
  TranslationApiStatus,
  TranslationProfileSummary,
  VocabSynonymCardCache,
} from '../src/types/studyhub.ts';
import { isConjunctionMergedPhrase } from '../src/lib/pageAnalysis.ts';
import { cleanToken } from '../src/lib/textTokenize.ts';

interface StoredTranslationProfile {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoningEffort?: ReasoningEffortSetting;
}

interface StoredTranslationConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  reasoningEffort?: ReasoningEffortSetting;
  activeProfileId?: string;
  profiles?: StoredTranslationProfile[];
}

interface ResolvedTranslatorConfig {
  baseUrl: string;
  endpointHost: string;
  apiKey: string;
  model: string;
  reasoningEffort: ReasoningEffortSetting;
}

function normalizeReasoningEffort(raw: unknown): ReasoningEffortSetting {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    val === 'omit' ||
    val === 'none' ||
    val === 'low' ||
    val === 'medium' ||
    val === 'high' ||
    val === 'auto'
  ) {
    return val;
  }
  return 'auto';
}

const REQUEST_TIMEOUT_MS = 20_000;
const CONFIG_FILE_PATH = path.resolve(process.cwd(), 'studyhub-config.json');

function isPrivateOrRestrictedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  // 允许 127.0.0.0/8 本地回环地址（用于 Magpie / Ollama 等本机大模型网关）
  if (a === 0 || a === 10) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateOrRestrictedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::') return true;
  if (normalized === '::1') return false;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (net.isIP(mapped) === 4) {
      return isPrivateOrRestrictedIpv4(mapped);
    }
  }
  return false;
}

/**
 * 校验翻译 API Base URL：允许公网 http/https 及本机回环网关（如 Magpie 127.0.0.1 / localhost），拒绝私网与云元数据地址
 */
export function validateTranslationEndpoint(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: '请填写 Base URL（例如 https://ark.cn-beijing.volces.com/api/v3 或 http://127.0.0.1:3425/v1）',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Base URL 格式无效，请以 https:// 或 http:// 开头' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Base URL 仅支持 https:// 或 http:// 协议' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Base URL 不允许内嵌凭据' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { ok: false, error: 'Base URL 缺少有效主机名' };
  }

  const blockedHostnames = new Set([
    'metadata.google.internal',
    'metadata',
    'instance-data',
  ]);
  if (
    blockedHostnames.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return { ok: false, error: '出于安全限制，接口地址不允许指向局域网广播主机或云元数据服务' };
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 && isPrivateOrRestrictedIpv4(hostname)) {
    return { ok: false, error: '出于安全限制，接口地址不允许指向内网私网或云元数据 IPv4 地址' };
  }
  if (ipVersion === 6 && isPrivateOrRestrictedIpv6(hostname)) {
    return { ok: false, error: '出于安全限制，接口地址不允许指向内网私网或云元数据 IPv6 地址' };
  }

  return { ok: true, url: parsed };
}

function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

function normalizeBaseUrlString(url: URL): string {
  const cleanPath = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/responses$/i, '')
    .replace(/\/models$/i, '');
  const cloned = new URL(url.toString());
  cloned.pathname = cleanPath || '';
  cloned.search = '';
  cloned.hash = '';
  return cloned.toString().replace(/\/+$/, '');
}

function buildApiPathUrl(baseUrl: string, suffix: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`;
}

function deriveProfileName(baseUrl: string, model: string): string {
  const trimmedModel = model.trim();
  if (trimmedModel) return trimmedModel;
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.host) return parsed.host;
  } catch {
    // 忽略无效 URL
  }
  return '默认配置';
}

function normalizeStoredConfig(cfg: StoredTranslationConfig): StoredTranslationConfig {
  const baseUrl = (cfg.baseUrl || '').trim();
  const apiKey = (cfg.apiKey || '').trim();
  const model = (cfg.model || '').trim();
  let profiles: StoredTranslationProfile[] = Array.isArray(cfg.profiles)
    ? cfg.profiles.map((p, idx) => {
        const pBase = typeof p?.baseUrl === 'string' ? p.baseUrl.trim() : '';
        const pKey = typeof p?.apiKey === 'string' ? p.apiKey.trim() : '';
        const pModel = typeof p?.model === 'string' ? p.model.trim() : '';
        const pId = typeof p?.id === 'string' && p.id.trim() ? p.id.trim() : `profile_${idx + 1}`;
        const pName =
          typeof p?.name === 'string' && p.name.trim()
            ? p.name.trim()
            : deriveProfileName(pBase, pModel);
        const pEffort = normalizeReasoningEffort(p?.reasoningEffort);
        return {
          id: pId,
          name: pName,
          baseUrl: pBase,
          apiKey: pKey,
          model: pModel,
          reasoningEffort: pEffort,
        };
      })
    : [];

  if (profiles.length === 0 && (baseUrl || apiKey || model)) {
    profiles = [
      {
        id: 'default',
        name: deriveProfileName(baseUrl, model),
        baseUrl,
        apiKey,
        model,
        reasoningEffort: normalizeReasoningEffort(cfg.reasoningEffort),
      },
    ];
  }

  if (profiles.length === 0) {
    return {
      baseUrl: '',
      apiKey: '',
      model: '',
      reasoningEffort: 'auto',
      activeProfileId: undefined,
      profiles: [],
    };
  }

  const active =
    profiles.find((p) => p.id === cfg.activeProfileId) || profiles[0];
  return {
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    model: active.model,
    reasoningEffort: normalizeReasoningEffort(active.reasoningEffort),
    activeProfileId: active.id,
    profiles,
  };
}

function readStoredConfig(configPath: string = CONFIG_FILE_PATH): StoredTranslationConfig {
  try {
    if (!fs.existsSync(configPath)) return normalizeStoredConfig({});
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    if (parsed && typeof parsed.translation === 'object' && parsed.translation !== null) {
      return normalizeStoredConfig(parsed.translation as StoredTranslationConfig);
    }
  } catch {
    // 忽略损坏的配置文件
  }
  return normalizeStoredConfig({});
}

function writeStoredConfig(stored: StoredTranslationConfig, configPath: string): void {
  let rootConfig: Record<string, unknown> = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rootConfig = parsed as Record<string, unknown>;
      }
    }
  } catch {
    rootConfig = {};
  }

  rootConfig.translation = stored;

  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(rootConfig, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
}

function summarizeProfile(p: StoredTranslationProfile): TranslationProfileSummary {
  const rawBase = p.baseUrl.trim();
  const model = p.model.trim();
  let baseUrl = '';
  let endpointHost = '';
  let configured = false;
  if (rawBase) {
    const validation = validateTranslationEndpoint(rawBase);
    if (validation.ok) {
      baseUrl = normalizeBaseUrlString(validation.url);
      endpointHost = validation.url.host;
      configured = Boolean(baseUrl && model);
    } else {
      baseUrl = rawBase;
    }
  }
  return {
    id: p.id,
    name: p.name.trim() || deriveProfileName(baseUrl, model),
    baseUrl,
    endpointHost,
    model,
    hasApiKey: Boolean(p.apiKey.trim()),
    apiKeyPreview: maskApiKey(p.apiKey),
    configured,
    reasoningEffort: normalizeReasoningEffort(p.reasoningEffort),
  };
}

export function saveTranslationConfig(
  input: SaveTranslationConfigInput,
  configPath: string = CONFIG_FILE_PATH,
): TranslationApiStatus {
  const rawBaseUrl = (input.baseUrl || '').trim();
  const model = (input.model || '').trim();
  const stored = readStoredConfig(configPath);
  const profiles = [...(stored.profiles || [])];

  let normalizedBaseUrl = '';
  if (rawBaseUrl) {
    const validation = validateTranslationEndpoint(rawBaseUrl);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    normalizedBaseUrl = normalizeBaseUrlString(validation.url);
  }

  const customName = (input.profileName || '').trim();
  let nextActiveId = stored.activeProfileId;

  if (input.createNew) {
    let newId = `p_${Date.now()}`;
    while (profiles.some((p) => p.id === newId)) {
      newId += 'x';
    }
    const nextKey = input.clearApiKey
      ? ''
      : typeof input.apiKey === 'string'
        ? input.apiKey.trim()
        : '';
    profiles.push({
      id: newId,
      name: customName || deriveProfileName(normalizedBaseUrl, model),
      baseUrl: normalizedBaseUrl,
      apiKey: nextKey,
      model,
      reasoningEffort: normalizeReasoningEffort(input.reasoningEffort),
    });
    nextActiveId = newId;
  } else {
    const targetId = (input.profileId || '').trim() || stored.activeProfileId || 'default';
    const idx = profiles.findIndex((p) => p.id === targetId);
    if (idx !== -1) {
      const existing = profiles[idx];
      let nextKey = existing.apiKey || '';
      if (input.clearApiKey) {
        nextKey = '';
      } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
        nextKey = input.apiKey.trim();
      }
      profiles[idx] = {
        ...existing,
        name: customName || existing.name || deriveProfileName(normalizedBaseUrl, model),
        baseUrl: normalizedBaseUrl,
        apiKey: nextKey,
        model,
        reasoningEffort:
          input.reasoningEffort !== undefined
            ? normalizeReasoningEffort(input.reasoningEffort)
            : normalizeReasoningEffort(existing.reasoningEffort),
      };
    } else {
      const nextKey = input.clearApiKey
        ? ''
        : typeof input.apiKey === 'string'
          ? input.apiKey.trim()
          : '';
      profiles.push({
        id: targetId,
        name: customName || deriveProfileName(normalizedBaseUrl, model),
        baseUrl: normalizedBaseUrl,
        apiKey: nextKey,
        model,
        reasoningEffort: normalizeReasoningEffort(input.reasoningEffort),
      });
    }
    nextActiveId = targetId;
  }

  const normalized = normalizeStoredConfig({
    ...stored,
    activeProfileId: nextActiveId,
    profiles,
  });
  writeStoredConfig(normalized, configPath);

  return getTranslationApiStatus(process.env, configPath);
}

export function selectTranslationProfile(
  profileId: string,
  configPath: string = CONFIG_FILE_PATH,
): TranslationApiStatus {
  const targetId = profileId.trim();
  const stored = readStoredConfig(configPath);
  const profiles = stored.profiles || [];
  if (!profiles.some((p) => p.id === targetId)) {
    throw new Error('未找到指定的模型配置');
  }
  const normalized = normalizeStoredConfig({
    ...stored,
    activeProfileId: targetId,
  });
  writeStoredConfig(normalized, configPath);
  return getTranslationApiStatus(process.env, configPath);
}

export function deleteTranslationProfile(
  profileId: string,
  configPath: string = CONFIG_FILE_PATH,
): TranslationApiStatus {
  const targetId = profileId.trim();
  const stored = readStoredConfig(configPath);
  const profiles = (stored.profiles || []).filter((p) => p.id !== targetId);
  if (profiles.length === (stored.profiles || []).length) {
    throw new Error('未找到指定的模型配置');
  }
  const nextActiveId =
    stored.activeProfileId === targetId ? profiles[0]?.id : stored.activeProfileId;
  const normalized = normalizeStoredConfig({
    ...stored,
    activeProfileId: nextActiveId,
    profiles,
  });
  writeStoredConfig(normalized, configPath);
  return getTranslationApiStatus(process.env, configPath);
}

function readEffectiveConfig(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = CONFIG_FILE_PATH,
): {
  config?: ResolvedTranslatorConfig;
  status: TranslationApiStatus;
} {
  const stored = readStoredConfig(configPath);
  const profiles = (stored.profiles || []).map(summarizeProfile);
  const activeProfileId = stored.activeProfileId;
  const reasoningEffort = normalizeReasoningEffort(stored.reasoningEffort);
  const envBaseUrl = (env.TRANSLATE_API_BASE_URL || '').trim();
  const hasUsableEnvBaseUrl = /^https?:\/\//i.test(envBaseUrl);

  const rawBaseUrl = (stored.baseUrl || (hasUsableEnvBaseUrl ? envBaseUrl : '')).trim();
  const apiKey = (
    stored.apiKey || (hasUsableEnvBaseUrl ? env.TRANSLATE_API_KEY || '' : '')
  ).trim();
  const model = (
    stored.model || (hasUsableEnvBaseUrl ? env.TRANSLATE_API_MODEL || '' : '')
  ).trim();

  if (!rawBaseUrl) {
    return {
      status: {
        configured: false,
        baseUrl: '',
        model,
        endpointHost: '',
        hasApiKey: Boolean(apiKey),
        apiKeyPreview: maskApiKey(apiKey),
        activeProfileId,
        profiles,
        reasoningEffort,
      },
    };
  }

  const validation = validateTranslationEndpoint(rawBaseUrl);
  if (!validation.ok) {
    return {
      status: {
        configured: false,
        baseUrl: rawBaseUrl,
        model,
        endpointHost: '',
        hasApiKey: Boolean(apiKey),
        apiKeyPreview: maskApiKey(apiKey),
        error: validation.error,
        activeProfileId,
        profiles,
        reasoningEffort,
      },
    };
  }

  const normalizedBaseUrl = normalizeBaseUrlString(validation.url);

  return {
    config: {
      baseUrl: normalizedBaseUrl,
      endpointHost: validation.url.host,
      apiKey,
      model,
      reasoningEffort,
    },
    status: {
      configured: Boolean(normalizedBaseUrl && model),
      baseUrl: normalizedBaseUrl,
      model,
      endpointHost: validation.url.host,
      hasApiKey: Boolean(apiKey),
      apiKeyPreview: maskApiKey(apiKey),
      activeProfileId,
      profiles,
      reasoningEffort,
    },
  };
}

export function getTranslationApiStatus(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = CONFIG_FILE_PATH,
): TranslationApiStatus {
  return readEffectiveConfig(env, configPath).status;
}

/**
 * 从 GET <baseUrl>/models 响应体中提取所有模型 ID
 */
export function parseModelsListPayload(payload: unknown): string[] {
  const ids = new Set<string>();

  const collectFromArray = (arr: unknown[]) => {
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        ids.add(item.trim());
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const id =
          (typeof rec.id === 'string' && rec.id.trim()) ||
          (typeof rec.name === 'string' && rec.name.trim()) ||
          (typeof rec.model === 'string' && rec.model.trim()) ||
          '';
        if (id) ids.add(id);
      }
    }
  };

  if (Array.isArray(payload)) {
    collectFromArray(payload);
  } else if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.data)) collectFromArray(rec.data);
    if (Array.isArray(rec.models)) collectFromArray(rec.models);
  }

  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

/**
 * 自动侦测指定 API（Base URL + API Key）下有哪些可用模型
 */
export async function fetchAvailableModels(
  input: FetchModelsInput = {},
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = CONFIG_FILE_PATH,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchModelsResult> {
  const { config } = readEffectiveConfig(env, configPath);
  const stored = readStoredConfig(configPath);
  const targetProfile = input.profileId
    ? (stored.profiles || []).find((p) => p.id === input.profileId)
    : undefined;
  const rawBaseUrl = (input.baseUrl || targetProfile?.baseUrl || config?.baseUrl || '').trim();
  const apiKey = (input.apiKey || targetProfile?.apiKey || config?.apiKey || '').trim();

  const validation = validateTranslationEndpoint(rawBaseUrl);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const normalizedBaseUrl = normalizeBaseUrlString(validation.url);
  const modelsUrl = buildApiPathUrl(normalizedBaseUrl, 'models');
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(modelsUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 180);
      } catch {
        // ignore
      }
      // 火山方舟 Ark 等部分平台可能未开放 /models 列表接口，提示用户可直接填写豆包模型 ID 或接入点 ep-...
      if (validation.url.host.includes('volces.com')) {
        return {
          models: ['doubao-seed-translation-250915'],
          count: 1,
          note: `火山方舟 /models 返回 HTTP ${response.status}，已提供豆包翻译默认模型 ID，也可直接输入你在控制台创建的模型/接入点 ID（如 ep-xxxx）。`,
        };
      }
      throw new Error(`侦测模型列表失败（HTTP ${response.status}）${detail ? `: ${detail}` : ''}`);
    }

    const payload = await response.json();
    const models = parseModelsListPayload(payload);
    if (models.length === 0) {
      return {
        models: validation.url.host.includes('volces.com')
          ? ['doubao-seed-translation-250915']
          : [],
        count: validation.url.host.includes('volces.com') ? 1 : 0,
        note: '该接口未返回模型列表，可直接手动输入模型 ID。',
      };
    }

    return { models, count: models.length };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('侦测模型列表超时（15 秒），请检查 Base URL 或网络状态');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripMarkdownFences(raw);
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function readJsonStringLiteral(s: string, start: number): [string, number] | null {
  if (s[start] !== '"') return null;
  let i = start + 1;
  let escaped = false;
  while (i < s.length) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      try {
        const parsed = JSON.parse(s.slice(start, i + 1));
        if (typeof parsed === 'string') {
          return [parsed, i + 1];
        }
      } catch {
        return null;
      }
      return null;
    }
    i += 1;
  }
  return null;
}

function readJsonStringArray(s: string, start: number): [string[], number] | null {
  if (s[start] !== '[') return null;
  let i = start + 1;
  let inStr = false;
  let escaped = false;
  while (i < s.length) {
    const ch = s[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === ']') {
      try {
        const parsed = JSON.parse(s.slice(start, i + 1));
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
          return [parsed as string[], i + 1];
        }
      } catch {
        return null;
      }
      return null;
    }
    i += 1;
  }
  return null;
}

function extractPartialJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripMarkdownFences(raw);
  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  const out: Record<string, unknown> = {};
  let i = start + 1;

  while (i < cleaned.length) {
    while (i < cleaned.length && /[\s,}]/.test(cleaned[i])) {
      i += 1;
    }
    if (i >= cleaned.length) break;
    if (cleaned[i] !== '"') {
      i += 1;
      continue;
    }
    const keyRes = readJsonStringLiteral(cleaned, i);
    if (!keyRes) break;
    const [key, afterKey] = keyRes;
    i = afterKey;
    while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
    if (i >= cleaned.length || cleaned[i] !== ':') break;
    i += 1;
    while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
    if (i >= cleaned.length) break;

    if (cleaned[i] === '"') {
      const valRes = readJsonStringLiteral(cleaned, i);
      if (!valRes) break;
      out[key] = valRes[0];
      i = valRes[1];
    } else if (cleaned[i] === '[') {
      const arrRes = readJsonStringArray(cleaned, i);
      if (!arrRes) break;
      out[key] = arrRes[0];
      i = arrRes[1];
    } else {
      break;
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

function looksLikeJsonFragment(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    trimmed.includes('"word"') ||
    trimmed.includes('"meaning_zh"') ||
    trimmed.includes('"phonetic"') ||
    trimmed.includes('"context_zh"') ||
    trimmed.includes('"plain_zh"')
  );
}

export function isChatResponseIncomplete(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const choices = (payload as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return false;
  }
  const first = choices[0] as Record<string, unknown>;
  if (typeof first.finish_reason === 'string' && first.finish_reason.toLowerCase() === 'length') {
    return true;
  }
  const msg = first.message as Record<string, unknown> | undefined;
  const content =
    typeof msg?.content === 'string'
      ? msg.content
      : typeof first.text === 'string'
        ? first.text
        : '';
  if (!content.trim()) {
    return true;
  }
  return extractFirstJsonObject(content) === null;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function pickStringList(
  obj: Record<string, unknown>,
  keys: string[],
  excludeValues: string[] = [],
  limit = 6,
): string[] {
  const excluded = new Set(excludeValues.map((v) => v.trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  const pushItem = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (excluded.has(lower)) return;
    if (!out.some((x) => x.toLowerCase() === lower) && out.length < limit) {
      out.push(trimmed);
    }
  };

  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') pushItem(item);
      }
      if (out.length > 0) return out;
    } else if (typeof val === 'string' && val.trim()) {
      for (const part of val.split(/[；;，,]/)) {
        pushItem(part);
      }
      if (out.length > 0) return out;
    }
  }
  return out;
}

function extractTextFromResponsesApi(record: Record<string, unknown>): string {
  if (typeof record.output_text === 'string' && record.output_text.trim()) {
    return record.output_text.trim();
  }
  if (Array.isArray(record.output)) {
    const parts: string[] = [];
    for (const item of record.output) {
      if (!item || typeof item !== 'object') continue;
      const itemRec = item as Record<string, unknown>;
      if (typeof itemRec.text === 'string' && itemRec.text.trim()) {
        parts.push(itemRec.text.trim());
      }
      if (Array.isArray(itemRec.content)) {
        for (const block of itemRec.content) {
          if (!block || typeof block !== 'object') continue;
          const blockRec = block as Record<string, unknown>;
          if (typeof blockRec.text === 'string' && blockRec.text.trim()) {
            parts.push(blockRec.text.trim());
          }
        }
      }
    }
    if (parts.length > 0) {
      return parts.join(' ').trim();
    }
  }
  return '';
}

/**
 * 解析翻译模型返回内容（兼容 OpenAI /chat/completions、豆包翻译 /responses 与纯文本）
 */
function isMorphologicalInflection(surface: string, lemma: string): boolean {
  const s = (surface || '')
    .trim()
    .replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, '')
    .toLowerCase();
  const w = (lemma || '')
    .trim()
    .replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, '')
    .toLowerCase();
  if (!s || !w || s === w || s.includes(' ') || w.includes(' ')) {
    return false;
  }

  if (
    s === `${w}s` ||
    s === `${w}es` ||
    s === `${w}'s` ||
    s === `${w}s'` ||
    s === `${w}d` ||
    s === `${w}ed` ||
    s === `${w}ing` ||
    s === `${w}r` ||
    s === `${w}er` ||
    s === `${w}st` ||
    s === `${w}est`
  ) {
    return true;
  }

  if (w.endsWith('e') && w.length >= 3) {
    const stem = w.slice(0, -1);
    if (
      s === `${stem}ing` ||
      s === `${stem}ed` ||
      s === `${stem}er` ||
      s === `${stem}est`
    ) {
      return true;
    }
  }

  if (w.endsWith('y') && w.length >= 2) {
    const stem = w.slice(0, -1);
    if (
      s === `${stem}ies` ||
      s === `${stem}ied` ||
      s === `${stem}ier` ||
      s === `${stem}iest`
    ) {
      return true;
    }
  }

  if (w.endsWith('ie') && w.length >= 3 && s === `${w.slice(0, -2)}ying`) {
    return true;
  }

  if (
    (w.endsWith('f') && w.length >= 2 && s === `${w.slice(0, -1)}ves`) ||
    (w.endsWith('fe') && w.length >= 3 && s === `${w.slice(0, -2)}ves`)
  ) {
    return true;
  }

  if (w.endsWith('ic') && (s === `${w}ked` || s === `${w}king`)) {
    return true;
  }

  if (w.length >= 3 && /[bcdfghjklmnpqrstvwxz]$/.test(w)) {
    const last = w[w.length - 1];
    if (
      s === `${w}${last}ed` ||
      s === `${w}${last}ing` ||
      s === `${w}${last}er` ||
      s === `${w}${last}est`
    ) {
      return true;
    }
  }

  return false;
}

export function parseModelTranslationPayload(
  rawPayload: unknown,
  fallbackSurface: string,
): LookupResult {
  const cleanedSurface = cleanToken(fallbackSurface) || fallbackSurface.trim();
  let obj: Record<string, unknown> | null = null;
  let plainTextFallback = '';

  if (typeof rawPayload === 'string') {
    obj = extractFirstJsonObject(rawPayload) ?? extractPartialJsonObject(rawPayload);
    plainTextFallback = stripMarkdownFences(rawPayload);
  } else if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const record = rawPayload as Record<string, unknown>;
    if (Array.isArray(record.choices) && record.choices.length > 0) {
      const first = record.choices[0] as Record<string, unknown>;
      const msg = first?.message as Record<string, unknown> | undefined;
      const content =
        typeof msg?.content === 'string'
          ? msg.content
          : typeof first?.text === 'string'
            ? first.text
            : '';
      if (content) {
        obj = extractFirstJsonObject(content) ?? extractPartialJsonObject(content);
        plainTextFallback = stripMarkdownFences(content);
      }
    } else if (record.output || record.output_text) {
      const respText = extractTextFromResponsesApi(record);
      if (respText) {
        obj = extractFirstJsonObject(respText) ?? extractPartialJsonObject(respText);
        plainTextFallback = stripMarkdownFences(respText);
      }
    } else if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
      obj = record.data as Record<string, unknown>;
    } else {
      obj = record;
    }
  }

  let word = cleanedSurface;
  let correctedFrom = '';
  let phonetic = '';
  let pos = '';
  let contextZh = '';
  let exampleEn = '';
  let meaningZh = '';
  let plainZh = '';
  let alternatives: string[] = [];
  let synonyms: string[] = [];

  if (obj) {
    word = pickString(obj, ['word', 'lemma', 'base_form']) || cleanedSurface;
    correctedFrom = pickString(obj, [
      'corrected_from',
      'correctedFrom',
      'typo_from',
      'typoFrom',
      'original_typo',
    ]);
    if (
      correctedFrom.toLowerCase() === word.toLowerCase() ||
      isMorphologicalInflection(correctedFrom, word)
    ) {
      correctedFrom = '';
    }
    phonetic = pickString(obj, ['phonetic', 'ipa']).replace(/^\/+|\/+$/g, '');
    pos = pickString(obj, ['pos', 'part_of_speech', 'partOfSpeech']);
    contextZh = pickString(obj, [
      'context_zh',
      'contextZh',
      'contextual_meaning',
      'context_meaning',
    ]);
    exampleEn = pickString(obj, [
      'example_en',
      'exampleEn',
      'example_sentence',
      'exampleSentence',
      'example',
    ]);
    meaningZh = pickString(obj, [
      'meaning_zh',
      'translation',
      'translated_text',
      'translatedText',
      'meaning',
      'result',
      'text',
    ]);
    plainZh = pickString(obj, [
      'plain_zh',
      'plainZh',
      'simple_zh',
      'colloquial_zh',
      'explanation_zh',
      'explanation',
    ]);
    alternatives = pickStringList(
      obj,
      ['alternatives', 'chinese_synonyms', 'other_meanings', 'cn_synonyms', 'translations'],
      [meaningZh, contextZh],
    );
    synonyms = pickStringList(
      obj,
      ['synonyms', 'english_synonyms', 'similar_words', 'related_words'],
      [word, cleanedSurface],
    );
  }

  if (!meaningZh && plainTextFallback && !looksLikeJsonFragment(plainTextFallback)) {
    meaningZh = plainTextFallback.replace(/\s+/g, ' ').slice(0, 200).trim();
  }

  if (!meaningZh) {
    if (looksLikeJsonFragment(plainTextFallback)) {
      throw new Error('翻译接口返回的内容被截断或不完整，请重试');
    }
    throw new Error('翻译接口返回内容为空，无法解析中文释义');
  }

  const lemmaNote =
    word.toLowerCase() !== cleanedSurface.toLowerCase()
      ? `${cleanedSurface} → ${word}`
      : undefined;

  return {
    word,
    surface: cleanedSurface,
    phonetic,
    pos,
    meaning_zh: meaningZh,
    ...(contextZh ? { context_zh: contextZh } : {}),
    ...(exampleEn ? { example_en: exampleEn } : {}),
    ...(plainZh ? { plain_zh: plainZh } : {}),
    ...(alternatives.length > 0 ? { alternatives } : {}),
    ...(synonyms.length > 0 ? { synonyms } : {}),
    source: 'api',
    lemmaNote,
    ...(correctedFrom ? { correctedFrom } : {}),
    found: true,
  };
}

function isDedicatedTranslationModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return (
    lower.includes('doubao-seed-translation') ||
    lower.includes('seed-translation') ||
    lower.includes('doubao-translate') ||
    lower.includes('volcengine-translate') ||
    lower.includes('microsoft-translator') ||
    lower.endsWith('-translate') ||
    lower.endsWith('-translator') ||
    lower.endsWith('/translate')
  );
}

export function supportsCustomTemperature(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (!lower) return true;
  if (lower.includes('subq') || lower.includes('gpt-5')) {
    return false;
  }
  const lastSegment = lower.split('/').pop() || lower;
  if (
    lastSegment.startsWith('o1') ||
    lastSegment.startsWith('o3') ||
    lastSegment.startsWith('o4')
  ) {
    return false;
  }
  return true;
}

export function pickFastReasoningEffort(model: string): 'none' | 'low' | undefined {
  const lower = model.trim().toLowerCase();
  if (
    !lower ||
    isDedicatedTranslationModel(lower) ||
    lower.includes('hy4flash') ||
    lower.includes('subq')
  ) {
    return undefined;
  }
  if (lower.includes('deepseek') && !lower.includes('-max')) {
    return 'none';
  }
  if (lower.includes('gpt-5')) {
    return 'none';
  }
  if (
    lower.includes('minimax') ||
    lower.includes('gemini') ||
    lower.includes('deepseek-v4.1-flash-max') ||
    lower.includes('claude') ||
    lower.includes('gpt-6') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return 'low';
  }
  return undefined;
}

export function resolveReasoningEffort(
  model: string,
  setting?: ReasoningEffortSetting,
): 'none' | 'low' | 'medium' | 'high' | undefined {
  switch (setting) {
    case 'omit':
      return undefined;
    case 'none':
    case 'low':
    case 'medium':
    case 'high':
      return setting;
    case 'auto':
    default:
      return pickFastReasoningEffort(model);
  }
}

async function postJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<{ status: number; ok: boolean; payload: unknown; rawText: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await response.text();
    let payload: unknown = rawText;
    try {
      payload = JSON.parse(rawText);
    } catch {
      // 保留纯文本
    }
    return { status: response.status, ok: response.ok, payload, rawText };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('翻译接口请求超时（15 秒），请检查 Base URL 或网络状态');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用已配置的翻译模型（自动适配豆包专用翻译 /responses 与标准 /chat/completions）
 */
export async function translateWordWithApi(
  input: TranslateWordInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<LookupResult> {
  const surface = (input.surface || '').trim().slice(0, 240);
  if (!surface) {
    throw new Error('缺少待翻译的英文单词或短语');
  }

  const sentence = (input.sentence || '').trim().slice(0, 1000);
  const subject = (input.subject || '').trim().slice(0, 80);

  const { config, status } = readEffectiveConfig(env, configPath);
  if (!config || !config.model) {
    throw new Error(
      status.error ||
        '尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型',
    );
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const cleanedWord = cleanToken(surface) || surface;

  const dedicatedTranslator = isDedicatedTranslationModel(config.model);

  // 1. 专用翻译模型（doubao-seed-translation-* / Magpie doubao-translate/* 等）优先走 /responses + translation_options，若代理不支持则自动回退 /chat/completions
  if (dedicatedTranslator) {
    const responsesUrl = buildApiPathUrl(config.baseUrl, 'responses');
    const responsesBody = {
      model: config.model,
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: cleanedWord,
              translation_options: {
                source_language: 'en',
                target_language: 'zh',
              },
            },
          ],
        },
      ],
    };

    try {
      const resp = await postJsonWithTimeout(responsesUrl, headers, responsesBody, fetchImpl);
      if (resp.ok) {
        return parseModelTranslationPayload(resp.payload, surface);
      }
      // 只有 404/405/501 等端点不兼容时才回退 /chat/completions，鉴权错误直接返回
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`翻译接口鉴权失败（HTTP ${resp.status}），请检查 API Key 是否正确`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('鉴权失败')) {
        throw err;
      }
    }
  }

  // 2. 标准 OpenAI 兼容 /chat/completions（专用翻译通道回退时仅发纯单词，通用大模型则附带精简词典提示并自动适配 temperature 与思考强度）
  const chatUrl = buildApiPathUrl(config.baseUrl, 'chat/completions');
  const reasoningEffort = dedicatedTranslator
    ? undefined
    : resolveReasoningEffort(config.model, config.reasoningEffort);
  const shortSentence = sentence.slice(0, 240);

  const buildChatPayload = (
    withTemperature: boolean,
    withReasoningControl: boolean,
    maxTokensOverride?: number,
  ): Record<string, unknown> => {
    if (dedicatedTranslator) {
      return {
        model: config.model,
        messages: [{ role: 'user', content: cleanedWord }],
      };
    }
    const userPrompt = [
      shortSentence
        ? `${cleanedWord} | 句: ${shortSentence}`
        : `${cleanedWord} | 无原句，请生成1句简洁英文例句`,
      subject ? `课: ${subject}` : '',
    ]
      .filter(Boolean)
      .join(' | ');
    const payload: Record<string, unknown> = {
      model: config.model,
      ...(withTemperature ? { temperature: 0.1 } : {}),
      messages: [
        {
          role: 'system',
          content:
            '英汉学习词典。先检查拼写：仅在明显拼写错误时在word纠错并在corrected_from填原错词；正常的复数/三单/时态/分词/比较级等词形变化（如uses/used/using/companies/went）不是拼写错误，corrected_from必须留空。若用户提供原句(句:)，example_en留空，context_zh必须给出该原句的完整自然中文翻译。若未提供原句，在example_en生成1句简洁英文例句(<=15词)并在context_zh给出该例句的完整中文翻译。只返回完整合法单行JSON：{"word":"正确词原形或短语","corrected_from":"","phonetic":"音标(无斜杠)","pos":"词性","example_en":"","context_zh":"原句或例句的完整中文翻译","meaning_zh":"2-3个最常用核心中文义项，；分隔","plain_zh":"<=15字超直白口语大白话，像朋友聊天一样秒懂，禁止写\'指……的过程/一种……的行为\'等词典腔","alternatives":["2个直观中文说法(必填)"],"synonyms":["2个常用英文同义词或近义短语(必填，短语给近义短语如 warehouse staff)"]}',
        },
        {
          role: 'user',
          content: userPrompt,
        },
      ],
    };
    if (withReasoningControl && reasoningEffort) {
      payload.reasoning_effort = reasoningEffort;
      if (reasoningEffort === 'none') {
        payload.max_tokens = maxTokensOverride ?? 800;
      } else if (reasoningEffort === 'low') {
        payload.max_tokens = maxTokensOverride ?? 1600;
      } else {
        payload.max_tokens = maxTokensOverride ?? 2400;
      }
    } else if (maxTokensOverride !== undefined) {
      payload.max_tokens = maxTokensOverride;
    }
    return payload;
  };

  let useTemperature = !dedicatedTranslator && supportsCustomTemperature(config.model);
  let useReasoningControl = Boolean(reasoningEffort);
  let chatResp = await postJsonWithTimeout(
    chatUrl,
    headers,
    buildChatPayload(useTemperature, useReasoningControl),
    fetchImpl,
  );
  if (
    !chatResp.ok &&
    (useTemperature || useReasoningControl) &&
    (chatResp.status === 400 || chatResp.status === 422)
  ) {
    const errLower = chatResp.rawText.toLowerCase();
    const mentionsTemp = errLower.includes('temperature');
    const mentionsEffort = errLower.includes('reasoning') || errLower.includes('effort');
    if (mentionsTemp) useTemperature = false;
    if (mentionsEffort) useReasoningControl = false;
    if (!mentionsTemp && !mentionsEffort) {
      useTemperature = false;
      useReasoningControl = false;
    }
    chatResp = await postJsonWithTimeout(
      chatUrl,
      headers,
      buildChatPayload(useTemperature, useReasoningControl),
      fetchImpl,
    );
  }
  if (!chatResp.ok) {
    const snippet = chatResp.rawText.slice(0, 240);
    throw new Error(`翻译接口返回 HTTP ${chatResp.status}${snippet ? `: ${snippet}` : ''}`);
  }

  if (!dedicatedTranslator && isChatResponseIncomplete(chatResp.payload)) {
    try {
      let retryResp = await postJsonWithTimeout(
        chatUrl,
        headers,
        buildChatPayload(useTemperature, useReasoningControl, 2400),
        fetchImpl,
      );
      if (
        !retryResp.ok &&
        (useTemperature || useReasoningControl) &&
        (retryResp.status === 400 || retryResp.status === 422)
      ) {
        retryResp = await postJsonWithTimeout(
          chatUrl,
          headers,
          buildChatPayload(false, false, 2400),
          fetchImpl,
        );
      }
      if (retryResp.ok) {
        return parseModelTranslationPayload(retryResp.payload, surface);
      }
    } catch {
      // 重试失败时回退解析首轮响应（若 meaning_zh 完整可挽救，否则抛截断错误）
    }
  }

  return parseModelTranslationPayload(chatResp.payload, surface);
}

function normalizeAnalysisCmp(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[’‘]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function normalizePhraseCmp(raw: string): string {
  return normalizeAnalysisCmp(raw)
    .replace(/['’]s$/i, '')
    .replace(/['’]+$/g, '')
    .trim();
}

function phraseMatchesSource(phrase: string, sourceText: string): boolean {
  const normPhrase = normalizePhraseCmp(phrase);
  if (!normPhrase || !/\s/.test(normPhrase)) return false;
  const wordCount = normPhrase.split(/\s+/).length;
  if (wordCount < 2 || wordCount > 6) return false;
  const normSource = normalizeAnalysisCmp(sourceText);
  const escaped = normPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?:'s|'|es|s)?(?![a-z0-9])`, 'i');
  return re.test(normSource);
}

const ULTRA_TRIVIAL_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'as', 'is', 'am',
  'are', 'was', 'were', 'be', 'it', 'its', 'he', 'him', 'his', 'she', 'her', 'we', 'us', 'our',
  'you', 'your', 'they', 'them', 'their', 'my', 'me', 'this', 'that', 'these', 'those',
]);

export function extractBlockTargetWords(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const matches = (text || '').match(/[A-Za-z][A-Za-z0-9'’-]*/g) || [];
  for (const raw of matches) {
    const cleaned = cleanToken(raw);
    const asciiLetters = (cleaned.match(/[A-Za-z]/g) || []).length;
    if (asciiLetters < 2) continue;
    const lower = cleaned.toLowerCase();
    if (ULTRA_TRIVIAL_STOP_WORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= 48) break;
  }
  return out;
}

function hasAnalyzableEnglish(text: string): boolean {
  return /[A-Za-z]{2,}/.test(text || '');
}

function extractPageAnalysisJsonObject(rawPayload: unknown): Record<string, unknown> | null {
  if (typeof rawPayload === 'string') {
    return extractFirstJsonObject(rawPayload);
  }
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return null;
  }
  const record = rawPayload as Record<string, unknown>;
  if (Array.isArray(record.choices) && record.choices.length > 0) {
    const first = record.choices[0] as Record<string, unknown>;
    const msg = first?.message as Record<string, unknown> | undefined;
    const content =
      typeof msg?.content === 'string'
        ? msg.content
        : typeof first?.text === 'string'
          ? first.text
          : '';
    return content ? extractFirstJsonObject(content) : null;
  }
  if (record.output || record.output_text) {
    const respText = extractTextFromResponsesApi(record);
    return respText ? extractFirstJsonObject(respText) : null;
  }
  if (Array.isArray(record.blocks)) {
    return record;
  }
  return null;
}

const VALID_SKELETON_ROLES = new Set<GrammarSlotRole>([
  'subject',
  'verb',
  'object',
  'modifier',
  'connector',
  'aux',
]);

function parseSentenceSkeleton(raw: unknown): SentenceSkeleton | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawChunks = Array.isArray(rec.chunks)
    ? rec.chunks
    : Array.isArray(rec.c)
      ? rec.c
      : null;
  if (!rawChunks) return undefined;

  const chunks: SentenceSkeletonChunk[] = [];
  for (const item of rawChunks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const crec = item as Record<string, unknown>;
    const text = pickString(crec, ['text', 't']).replace(/\s+/g, ' ');
    if (!text || looksLikeJsonFragment(text)) continue;
    const rawRole = pickString(crec, ['role', 'r']).toLowerCase() as GrammarSlotRole;
    const role: GrammarSlotRole = VALID_SKELETON_ROLES.has(rawRole) ? rawRole : 'modifier';
    chunks.push({ text, role });
  }
  if (chunks.length === 0) return undefined;

  const coreRaw = pickString(rec, ['core_en', 'coreEn', 'core']).replace(/\s+/g, ' ');
  const coreEn =
    coreRaw && !looksLikeJsonFragment(coreRaw)
      ? coreRaw
      : chunks
          .filter((c) => c.role !== 'modifier')
          .map((c) => c.text)
          .join(' ')
          .trim() || chunks.map((c) => c.text).join(' ').trim();

  const patternRaw = pickString(rec, ['pattern_zh', 'patternZh', 'pattern']);
  const patternZh =
    patternRaw && !looksLikeJsonFragment(patternRaw)
      ? patternRaw
      : '主谓宾核心骨架（S + V + O）';

  const nodeIdRaw = pickString(rec, ['grammar_node_id', 'grammarNodeId', 'node_id', 'nodeId']);
  const grammarNodeId = nodeIdRaw && /^[a-z0-9_]+$/i.test(nodeIdRaw) ? nodeIdRaw : undefined;

  return {
    chunks,
    core_en: coreEn,
    pattern_zh: patternZh,
    ...(grammarNodeId ? { grammar_node_id: grammarNodeId } : {}),
  };
}

export function parsePageAnalysisPayload(
  rawPayload: unknown,
  inputBlocks: PageAnalysisBlockInput[],
  model?: string,
): AnalyzePageResult {
  const obj = extractPageAnalysisJsonObject(rawPayload);
  if (!obj || !Array.isArray(obj.blocks)) {
    throw new Error('页面预译返回格式无效，无法解析 JSON');
  }

  const inputById = new Map(inputBlocks.map((b) => [b.id, b.text]));
  const parsedBlocks: PageBlockAnalysis[] = [];

  obj.blocks.forEach((rawBlock, idx) => {
    if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) return;
    const rec = rawBlock as Record<string, unknown>;
    const id = pickString(rec, ['id']) || inputBlocks[idx]?.id || '';
    const sourceText = inputById.get(id);
    if (sourceText === undefined) return;

    const rawZh = pickString(rec, ['zh', 'translation_zh', 'translation', 'context_zh']);
    const translationZh = looksLikeJsonFragment(rawZh) ? '' : rawZh;

    const seenPhrases = new Set<string>();
    const phrases: PagePhraseAnnotation[] = [];
    if (Array.isArray(rec.phrases)) {
      for (const pItem of rec.phrases) {
        if (!pItem || typeof pItem !== 'object' || Array.isArray(pItem)) continue;
        const prec = pItem as Record<string, unknown>;
        const text = pickString(prec, ['t', 'text', 'phrase', 'surface']).replace(/\s+/g, ' ');
        const meaning = pickString(prec, ['m', 'meaning_zh', 'meaning', 'zh']);
        if (!text || !meaning || looksLikeJsonFragment(meaning)) continue;
        if (isConjunctionMergedPhrase(text)) continue;
        if (!phraseMatchesSource(text, sourceText)) continue;
        const cmpKey = normalizePhraseCmp(text);
        if (seenPhrases.has(cmpKey)) continue;
        seenPhrases.add(cmpKey);
        const phonetic = pickString(prec, ['ph', 'phonetic', 'ipa']).replace(/^\/+|\/+$/g, '').trim();
        const pos = pickString(prec, ['pos']);
        const plain = pickString(prec, ['p', 'plain_zh', 'plain']);
        const alternatives = pickStringList(
          prec,
          ['a', 'alternatives', 'chinese_synonyms', 'other_meanings'],
          [meaning, translationZh],
          4,
        ).filter((s) => !looksLikeJsonFragment(s));
        const synonyms = pickStringList(
          prec,
          ['syn', 'synonyms', 'english_synonyms', 'similar_words'],
          [text],
          4,
        ).filter((s) => !looksLikeJsonFragment(s));
        phrases.push({
          text,
          meaning_zh: meaning,
          ...(phonetic && !looksLikeJsonFragment(phonetic) ? { phonetic } : {}),
          ...(pos ? { pos } : {}),
          ...(plain && !looksLikeJsonFragment(plain) ? { plain_zh: plain } : {}),
          ...(alternatives.length > 0 ? { alternatives } : {}),
          ...(synonyms.length > 0 ? { synonyms } : {}),
        });
      }
    }

    const seenWords = new Set<string>();
    const words: PageWordAnnotation[] = [];
    if (Array.isArray(rec.words)) {
      for (const wItem of rec.words) {
        if (!wItem || typeof wItem !== 'object' || Array.isArray(wItem)) continue;
        const wrec = wItem as Record<string, unknown>;
        const surface = pickString(wrec, ['s', 'surface', 'word', 't', 'text']);
        const meaning = pickString(wrec, ['m', 'meaning_zh', 'meaning', 'zh']);
        if (!surface || !meaning || looksLikeJsonFragment(meaning)) continue;
        const cleanedKey = (cleanToken(surface) || surface).toLowerCase();
        if (!cleanedKey || seenWords.has(cleanedKey)) continue;
        seenWords.add(cleanedKey);
        const lemma = pickString(wrec, ['w', 'lemma', 'base_form']);
        const phonetic = pickString(wrec, ['ph', 'phonetic', 'ipa']).replace(/^\/+|\/+$/g, '').trim();
        const pos = pickString(wrec, ['pos']);
        const plain = pickString(wrec, ['p', 'plain_zh', 'plain']);
        const alternatives = pickStringList(
          wrec,
          ['a', 'alternatives', 'chinese_synonyms', 'other_meanings'],
          [meaning, translationZh],
          4,
        ).filter((s) => !looksLikeJsonFragment(s));
        const synonyms = pickStringList(
          wrec,
          ['syn', 'synonyms', 'english_synonyms', 'similar_words'],
          [surface, lemma],
          4,
        ).filter((s) => !looksLikeJsonFragment(s));
        words.push({
          surface,
          ...(lemma ? { lemma } : {}),
          meaning_zh: meaning,
          ...(phonetic && !looksLikeJsonFragment(phonetic) ? { phonetic } : {}),
          ...(pos ? { pos } : {}),
          ...(plain && !looksLikeJsonFragment(plain) ? { plain_zh: plain } : {}),
          ...(alternatives.length > 0 ? { alternatives } : {}),
          ...(synonyms.length > 0 ? { synonyms } : {}),
        });
      }
    }

    const skeleton = parseSentenceSkeleton(rec.skeleton ?? rec.sk);

    parsedBlocks.push({
      id,
      translation_zh: translationZh,
      phrases,
      words,
      ...(skeleton ? { skeleton } : {}),
    });
  });

  return {
    blocks: parsedBlocks,
    ...(model ? { model } : {}),
  };
}

async function postJsonWithCustomTimeout(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; payload: unknown; rawText: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await response.text();
    let payload: unknown = rawText;
    try {
      payload = JSON.parse(rawText);
    } catch {
      // keep plain text
    }
    return { status: response.status, ok: response.ok, payload, rawText };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('页面预译请求超时（55 秒），请检查 Base URL 或网络状态');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function analyzePageTextWithApi(
  input: AnalyzePageInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<AnalyzePageResult> {
  const { config, status } = readEffectiveConfig(env, configPath);
  if (!config || !config.model) {
    throw new Error(
      status.error ||
        '尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型',
    );
  }

  if (isDedicatedTranslationModel(config.model)) {
    throw new Error(
      '当前为纯直译模型，不支持整页词组识别与逐词预译；请在设置改选通用对话模型（如 deepseek-v4.1-flash）',
    );
  }

  const blocks = (input.blocks || [])
    .slice(0, 16)
    .map((b) => ({
      id: (b.id || '').trim(),
      text: (b.text || '').trim().slice(0, 1200),
    }))
    .filter((b) => b.id && hasAnalyzableEnglish(b.text));

  if (blocks.length === 0) {
    return { blocks: [], model: config.model };
  }

  const subject = (input.subject || '').trim().slice(0, 80);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const chatUrl = buildApiPathUrl(config.baseUrl, 'chat/completions');
  const reasoningEffort = resolveReasoningEffort(config.model, config.reasoningEffort);
  const systemPrompt =
    '英语学习深度语境分析器。对每个输入英文 block 返回：1) 整句自然中文译文(zh)；2) 应合并划线一起查义的多词名词短语/专有名词/术语(phrases)；3) 该 block 的 target_words 列表中每一个词的完整词典级释义(words，一个都不能漏，包括短语内部的每个单词)；4) 若该 block 含>=8个英文词的完整句子，可选返回句子主干拆骨(skeleton)。严格规则：1) phrases.t 必须逐字取自原文(2-6词)，如 "Porter\'s Five Forces"、"warehouse employees"、"order shipping"；不要把普通动词短语整句划在一起；不要把用 and/or 并列连接的两个独立概念合并成同一短语（如 "Leasing and Hire Purchase" 应拆开，只保留 "Hire Purchase"，仅 "Research and Development" 等固定成对术语除外）。2) words 必须 100% 覆盖 target_words 中的每一个词（s 填原文词形，w 填词原形）。3) phrases 和 words 的每一条都必须完整填写全部字段，严禁留空：ph 填音标(无斜杠)，pos 填词性，m 填2-3个最常用核心中文义项(；分隔，第1个最贴合本句)，p 填<=15字超直白口语大白话(禁止词典腔)，a 填2个不同中文说法数组(必填非空)，syn 填2个常用英文同义词或近义表达数组(必填非空，多词短语给近义短语如 warehouse staff、fulfillment workers)。4) 可选 skeleton.chunks 每块标注 role(subject|aux|verb|object|modifier|connector)，core_en 为主干核心句，pattern_zh <=14字，grammar_node_id 填匹配语法节点(如 g4_postmod/g4_participle_adv/g4_academic_contrast/g4_relative_clauses/g4_adverbial_clauses/g1_svo_core)。5) 只返回严格合法单行JSON：{"blocks":[{"id":"...","zh":"整句纯中文自然译文","phrases":[{"t":"原短语","ph":"音标","pos":"n./短语","m":"义项1；义项2","p":"超直白大白话","a":["中文说法1","中文说法2"],"syn":["english synonym 1","english synonym 2"]}],"words":[{"s":"原文词","w":"原形","ph":"音标","pos":"n./v./adj.","m":"义项1；义项2","p":"超直白大白话","a":["中文说法1","中文说法2"],"syn":["synonym1","synonym2"]}],"skeleton":{"chunks":[{"text":"...","role":"subject"}],"core_en":"...","pattern_zh":"...","grammar_node_id":"g4_postmod"}}]}';
  const enrichedBlocks = blocks.map((b) => ({
    id: b.id,
    text: b.text,
    target_words: extractBlockTargetWords(b.text),
  }));
  const userContent = JSON.stringify({ subject, blocks: enrichedBlocks });

  const buildChatPayload = (
    withTemperature: boolean,
    withReasoningControl: boolean,
    maxTokensOverride?: number,
  ): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      model: config.model,
      ...(withTemperature ? { temperature: 0.1 } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    };
    if (withReasoningControl && reasoningEffort) {
      payload.reasoning_effort = reasoningEffort;
      if (reasoningEffort === 'none') {
        payload.max_tokens = maxTokensOverride ?? 6000;
      } else if (reasoningEffort === 'low') {
        payload.max_tokens = maxTokensOverride ?? 6500;
      } else {
        payload.max_tokens = maxTokensOverride ?? 8192;
      }
    } else {
      payload.max_tokens = maxTokensOverride ?? 6500;
    }
    return payload;
  };

  let useTemperature = supportsCustomTemperature(config.model);
  let useReasoningControl = Boolean(reasoningEffort);
  let chatResp = await postJsonWithCustomTimeout(
    chatUrl,
    headers,
    buildChatPayload(useTemperature, useReasoningControl),
    fetchImpl,
    55_000,
  );
  if (
    !chatResp.ok &&
    (useTemperature || useReasoningControl) &&
    (chatResp.status === 400 || chatResp.status === 422)
  ) {
    const errLower = chatResp.rawText.toLowerCase();
    const mentionsTemp = errLower.includes('temperature');
    const mentionsEffort = errLower.includes('reasoning') || errLower.includes('effort');
    if (mentionsTemp) useTemperature = false;
    if (mentionsEffort) useReasoningControl = false;
    if (!mentionsTemp && !mentionsEffort) {
      useTemperature = false;
      useReasoningControl = false;
    }
    chatResp = await postJsonWithCustomTimeout(
      chatUrl,
      headers,
      buildChatPayload(useTemperature, useReasoningControl),
      fetchImpl,
      55_000,
    );
  }
  if (!chatResp.ok) {
    const snippet = chatResp.rawText.slice(0, 240);
    throw new Error(`页面预译接口返回 HTTP ${chatResp.status}${snippet ? `: ${snippet}` : ''}`);
  }

  if (isChatResponseIncomplete(chatResp.payload)) {
    try {
      let retryResp = await postJsonWithCustomTimeout(
        chatUrl,
        headers,
        buildChatPayload(useTemperature, useReasoningControl, 8192),
        fetchImpl,
        55_000,
      );
      if (
        !retryResp.ok &&
        (useTemperature || useReasoningControl) &&
        (retryResp.status === 400 || retryResp.status === 422)
      ) {
        retryResp = await postJsonWithCustomTimeout(
          chatUrl,
          headers,
          buildChatPayload(false, false, 8192),
          fetchImpl,
          55_000,
        );
      }
      if (retryResp.ok) {
        return parsePageAnalysisPayload(retryResp.payload, blocks, config.model);
      }
    } catch {
      // fallback to first response
    }
  }

  return parsePageAnalysisPayload(chatResp.payload, blocks, config.model);
}

const SYNONYM_CARD_SYSTEM_PROMPT =
  '英语同义词同句对比卡片生成器。给定目标英文词/短语(word)、释义(meaning_zh)、词性(pos)、可选原句(context)、科目(subject)与参考同义词(existing_synonyms)，挑选 2 个在该语境下最地道、可直接替换的英文同义词或近义表达，连同主词共组成严格 3 行对比卡片。严格要求：1) 三行 sentence_en 必须使用【完全相同的英文句子框架】，只在同一个语法位置替换这 3 个词（允许因元音变化微调 a/an 或匹配时态/单复数，把句中实际词形填入 form_in_sentence）。2) 优先参考或精简用户提供的 context（若过长则精简到 10-18 个英文词），确保每行句长简短精炼（8-18 个英文词），适合单屏对比阅读。3) 第 1 项必须是目标主词本身（is_target=true），第 2、3 项为 2 个不同且真正可互换的同义词（is_target=false）。4) shared_meaning_zh 填三词共同核心中文释义（<=14字）；shared_sentence_zh 填共享句子的自然中文译文（<=28字）；每项 nuance_zh 填该词中文义及细微语体/搭配差别（<=18字），phonetic 填音标（无斜杠）。5) 只返回严格合法单行JSON：{"shared_meaning_zh":"...","shared_sentence_zh":"...","items":[{"word":"...","form_in_sentence":"...","phonetic":"...","sentence_en":"...","nuance_zh":"...","is_target":true},{"word":"...","form_in_sentence":"...","phonetic":"...","sentence_en":"...","nuance_zh":"...","is_target":false},{"word":"...","form_in_sentence":"...","phonetic":"...","sentence_en":"...","nuance_zh":"...","is_target":false}]}';

export function parseSynonymCardPayload(
  rawPayload: unknown,
  targetWord: string,
  model?: string,
): VocabSynonymCardCache {
  let obj = extractPageAnalysisJsonObject(rawPayload);
  if (!obj && rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const rec = rawPayload as Record<string, unknown>;
    if (Array.isArray(rec.items)) {
      obj = rec;
    }
  }
  if (!obj) {
    throw new Error('同义词对比卡返回格式无效，无法解析 JSON');
  }
  const rawItems = Array.isArray(obj.items) ? obj.items : null;
  if (!rawItems) {
    throw new Error('同义词对比卡缺少 items 字段');
  }

  const targetLower = targetWord.trim().toLowerCase();
  const seen = new Set<string>();
  const parsed: SynonymCardSentenceItem[] = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const word = pickString(item, ['word', 'term', 'synonym']);
    const sentenceEn = pickString(item, ['sentence_en', 'sentenceEn', 'sentence']);
    if (!word || !sentenceEn || looksLikeJsonFragment(word) || looksLikeJsonFragment(sentenceEn)) {
      continue;
    }
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const formInSentence = pickString(item, ['form_in_sentence', 'formInSentence', 'surface']);
    const phonetic = pickString(item, ['phonetic', 'ipa']).replace(/^\/+|\/+$/g, '');
    const nuanceRaw = pickString(item, ['nuance_zh', 'nuanceZh', 'meaning_zh', 'meaning']);
    const nuanceZh = looksLikeJsonFragment(nuanceRaw) ? '' : nuanceRaw;
    const flaggedTarget =
      key === targetLower ||
      item.is_target === true ||
      item.isTarget === true;

    parsed.push({
      word,
      ...(formInSentence ? { form_in_sentence: formInSentence } : {}),
      ...(phonetic && !looksLikeJsonFragment(phonetic) ? { phonetic } : {}),
      sentence_en: sentenceEn,
      nuance_zh: nuanceZh,
      is_target: flaggedTarget,
    });
  }

  if (parsed.length < 2) {
    throw new Error('同义词对比卡有效词条不足，请重试');
  }

  let targetIdx = parsed.findIndex((item) => item.word.toLowerCase() === targetLower);
  if (targetIdx === -1) {
    targetIdx = parsed.findIndex((item) => Boolean(item.is_target));
  }
  if (targetIdx === -1) {
    targetIdx = 0;
  }

  const ordered = [
    { ...parsed[targetIdx], is_target: true },
    ...parsed
      .filter((_, idx) => idx !== targetIdx)
      .slice(0, 2)
      .map((item) => ({ ...item, is_target: false })),
  ];

  const sharedMeaningRaw = pickString(obj, ['shared_meaning_zh', 'sharedMeaningZh', 'meaning_zh']);
  const sharedSentenceRaw = pickString(obj, [
    'shared_sentence_zh',
    'sharedSentenceZh',
    'sentence_zh',
    'translation_zh',
  ]);
  const sharedMeaningZh =
    sharedMeaningRaw && !looksLikeJsonFragment(sharedMeaningRaw)
      ? sharedMeaningRaw
      : ordered[0].nuance_zh || '';
  const sharedSentenceZh =
    sharedSentenceRaw && !looksLikeJsonFragment(sharedSentenceRaw) ? sharedSentenceRaw : '';

  return {
    shared_meaning_zh: sharedMeaningZh,
    shared_sentence_zh: sharedSentenceZh,
    items: ordered,
    ...(model ? { model } : {}),
    generated_at: new Date().toISOString(),
  };
}

export async function generateSynonymCardWithApi(
  input: GenerateSynonymCardInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<VocabSynonymCardCache> {
  const { config, status } = readEffectiveConfig(env, configPath);
  if (!config || !config.model) {
    throw new Error(
      status.error ||
        '尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型',
    );
  }
  if (isDedicatedTranslationModel(config.model)) {
    throw new Error(
      '当前为纯直译模型，不支持生成三行同句同义词对比卡；请在设置改选通用对话模型（如 deepseek-v4.1-flash）',
    );
  }
  const cleanWord = (input.word || '').trim();
  if (!cleanWord) {
    throw new Error('缺少待生成同义词卡的目标单词');
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const chatUrl = buildApiPathUrl(config.baseUrl, 'chat/completions');
  const reasoningEffort = resolveReasoningEffort(config.model, config.reasoningEffort);
  const userContent = JSON.stringify({
    word: cleanWord,
    meaning_zh: (input.meaning_zh || '').trim().slice(0, 120),
    pos: (input.pos || '').trim().slice(0, 32),
    context: (input.context || '').trim().slice(0, 400),
    subject: (input.subject || '').trim().slice(0, 80),
    existing_synonyms: Array.isArray(input.existing_synonyms)
      ? input.existing_synonyms.slice(0, 4)
      : [],
  });

  const buildChatPayload = (
    withTemperature: boolean,
    withReasoningControl: boolean,
    maxTokensOverride?: number,
  ): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      model: config.model,
      ...(withTemperature ? { temperature: 0.2 } : {}),
      messages: [
        { role: 'system', content: SYNONYM_CARD_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
      max_tokens: maxTokensOverride ?? 1600,
    };
    if (withReasoningControl && reasoningEffort) {
      payload.reasoning_effort = reasoningEffort;
      if (reasoningEffort !== 'none' && !maxTokensOverride) {
        payload.max_tokens = 2400;
      }
    }
    return payload;
  };

  let useTemperature = supportsCustomTemperature(config.model);
  let useReasoningControl = Boolean(reasoningEffort);
  let chatResp = await postJsonWithCustomTimeout(
    chatUrl,
    headers,
    buildChatPayload(useTemperature, useReasoningControl),
    fetchImpl,
    45_000,
  );
  if (
    !chatResp.ok &&
    (useTemperature || useReasoningControl) &&
    (chatResp.status === 400 || chatResp.status === 422)
  ) {
    const errLower = chatResp.rawText.toLowerCase();
    const mentionsTemp = errLower.includes('temperature');
    const mentionsEffort = errLower.includes('reasoning') || errLower.includes('effort');
    if (mentionsTemp) useTemperature = false;
    if (mentionsEffort) useReasoningControl = false;
    if (!mentionsTemp && !mentionsEffort) {
      useTemperature = false;
      useReasoningControl = false;
    }
    chatResp = await postJsonWithCustomTimeout(
      chatUrl,
      headers,
      buildChatPayload(useTemperature, useReasoningControl),
      fetchImpl,
      45_000,
    );
  }
  if (!chatResp.ok) {
    const snippet = chatResp.rawText.slice(0, 240);
    throw new Error(`同义词卡生成接口返回 HTTP ${chatResp.status}${snippet ? `: ${snippet}` : ''}`);
  }

  if (isChatResponseIncomplete(chatResp.payload)) {
    try {
      let retryResp = await postJsonWithCustomTimeout(
        chatUrl,
        headers,
        buildChatPayload(useTemperature, useReasoningControl, 2600),
        fetchImpl,
        45_000,
      );
      if (
        !retryResp.ok &&
        (useTemperature || useReasoningControl) &&
        (retryResp.status === 400 || retryResp.status === 422)
      ) {
        retryResp = await postJsonWithCustomTimeout(
          chatUrl,
          headers,
          buildChatPayload(false, false, 2600),
          fetchImpl,
          45_000,
        );
      }
      if (retryResp.ok) {
        return parseSynonymCardPayload(retryResp.payload, cleanWord, config.model);
      }
    } catch {
      // fallback to first response
    }
  }

  return parseSynonymCardPayload(chatResp.payload, cleanWord, config.model);
}

const SPEAKING_COACH_SYSTEM_PROMPT =
  'CEFR B1→B2 英语口语与语法结构教练（专注解决马来西亚/华语背景学习者常见断层）。给定沟通场景(domain: daily/college/business)、中文情境(situation_zh)、学习者英文原话(user_text)、可选逻辑框架(framework)和目标词(target_words)，完成诊断并给出结构化升级。重点排查：1) 中文无主语直译漏掉形式主语 it 或动名词主语 V-ing；2) 单数可数名词裸奔缺 a/the 及 do/got 万能动词误用；3) "then we..." 流水账未压缩成 before/by/instead of + V-ing；4) "Although/While... but..." 重复连词；5) 语气过硬缺少 could/would/I\'d suggest 缓冲。只返回严格合法单行JSON：{"overall_level":"B1|B1+|B2|B2+","score":0-100,"summary_zh":"<=45字中文总评(先肯定思路再点最关键结构卡点)","grammar_fixes":[{"original":"出错片段","fixed":"正确改法","reason_zh":"<=28字简明原因","category":"主语骨架|冠词搭配|动词压缩|从句连接|语域缓冲"}],"minimal_fix_en":"保留原意仅修语法漏洞的正确英文","b2_casual_en":"地道B2日常口语版(1-3句)","b2_business_en":"得体B2商务/课堂汇报版(1-3句)","extracted_pattern":{"template_en":"可复用B2句型骨架如 While [A], [B]","meaning_zh":"<=22字中文意图","category":"句架分类(4-8字)","casual_en":"日常例句","business_en":"商务例句","grammar_note_zh":"<=28字语法避坑点"}}';

const SPEAKING_DRILLS_SYSTEM_PROMPT =
  'CEFR B2 句骨拼装闯关题生成器。根据指定语法靶点(pillar)、场景(domain: daily/college/business)与可选目标生词(target_words)，生成严格 count 道中译英句骨拼装题，专门训练 B1→B2 句子结构化能力。严格要求：1) target_chunks 拆成 4 到 5 个自然语块，按顺序用空格拼接即是一句语法完全正确的地道 B2 英文；2) trap_chunks 提供 2 个典型马来西亚/中式 B1 错法干扰语块（必须与 target_chunks 无任何文本重复）；3) casual_en 和 business_en 分别给出同原意日常版与商务版。只返回严格合法单行JSON：{"drills":[{"pillar":"it_gerund_subject|collocation_articles|compact_participle|concession_framing|polite_hedging|clause_causality","domain":"daily|college|business","intent_zh":"<=26字中文意图","b1_pitfall_en":"典型B1错句","target_chunks":["...","...","...","..."],"trap_chunks":["...","..."],"casual_en":"...","business_en":"...","pattern_template":"...","grammar_tip_zh":"<=30字语法点拨"}]}';

export function parseSpeakingCoachPayload(
  rawPayload: unknown,
  fallbackUserText: string,
  model?: string,
): SpeakingCoachEvaluation {
  let obj = extractPageAnalysisJsonObject(rawPayload);
  if (!obj && rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const rec = rawPayload as Record<string, unknown>;
    if (typeof rec.minimal_fix_en === 'string' || typeof rec.b2_business_en === 'string') {
      obj = rec;
    }
  }
  if (!obj) {
    throw new Error('AI 口语语法批改返回格式无效，无法解析 JSON');
  }

  const overallLevel = pickString(obj, ['overall_level', 'overallLevel', 'cefr_level']) || 'B1+';
  const rawScore = Number(obj.score);
  const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 72;
  const summaryZh =
    pickString(obj, ['summary_zh', 'summaryZh', 'summary']) || '已完成语法与句法结构诊断。';
  const minimalFixEn =
    pickString(obj, ['minimal_fix_en', 'minimalFixEn']) || fallbackUserText.trim();
  const b2CasualEn = pickString(obj, ['b2_casual_en', 'b2CasualEn']) || minimalFixEn;
  const b2BusinessEn = pickString(obj, ['b2_business_en', 'b2BusinessEn']) || b2CasualEn;

  const grammarFixes: GrammarFixItem[] = [];
  if (Array.isArray(obj.grammar_fixes)) {
    for (const rawFix of obj.grammar_fixes) {
      if (!rawFix || typeof rawFix !== 'object') continue;
      const fixRec = rawFix as Record<string, unknown>;
      const original = pickString(fixRec, ['original', 'wrong', 'before']);
      const fixed = pickString(fixRec, ['fixed', 'corrected', 'after']);
      const reasonZh = pickString(fixRec, ['reason_zh', 'reasonZh', 'reason']);
      const category = pickString(fixRec, ['category', 'type']) || '句法结构';
      if (!fixed && !reasonZh) continue;
      grammarFixes.push({
        original: original || '(缺失成分)',
        fixed: fixed || minimalFixEn,
        reason_zh: reasonZh || '建议按 B2 结构补齐语法成分。',
        category,
      });
    }
  }

  const patRaw =
    obj.extracted_pattern && typeof obj.extracted_pattern === 'object' && !Array.isArray(obj.extracted_pattern)
      ? (obj.extracted_pattern as Record<string, unknown>)
      : {};
  const extractedPattern: ExtractedB2Pattern = {
    template_en:
      pickString(patRaw, ['template_en', 'templateEn', 'template']) || b2BusinessEn,
    meaning_zh: pickString(patRaw, ['meaning_zh', 'meaningZh']) || 'B2 核心表达句架',
    category: pickString(patRaw, ['category', 'type']) || 'B2 句法骨架',
    casual_en: pickString(patRaw, ['casual_en', 'casualEn']) || b2CasualEn,
    business_en: pickString(patRaw, ['business_en', 'businessEn']) || b2BusinessEn,
    grammar_note_zh:
      pickString(patRaw, ['grammar_note_zh', 'grammarNoteZh']) ||
      grammarFixes[0]?.reason_zh ||
      '注意补齐主语、冠词与介词搭配。',
  };

  return {
    overall_level: overallLevel,
    score,
    summary_zh: summaryZh,
    grammar_fixes: grammarFixes.slice(0, 6),
    minimal_fix_en: minimalFixEn,
    b2_casual_en: b2CasualEn,
    b2_business_en: b2BusinessEn,
    extracted_pattern: extractedPattern,
    ...(model ? { model } : {}),
    evaluated_at: new Date().toISOString(),
  };
}

function normalizeSpeakingDomain(raw: string): SpeakingDomain {
  if (raw === 'daily' || raw === 'college' || raw === 'business') return raw;
  return 'business';
}

function normalizePillarId(raw: string, fallback: B2GrammarPillarId): B2GrammarPillarId {
  const valid: B2GrammarPillarId[] = [
    'it_gerund_subject',
    'collocation_articles',
    'compact_participle',
    'concession_framing',
    'polite_hedging',
    'clause_causality',
  ];
  return valid.includes(raw as B2GrammarPillarId) ? (raw as B2GrammarPillarId) : fallback;
}

export function parseSpeakingDrillsPayload(
  rawPayload: unknown,
  defaultPillar: B2GrammarPillarId = 'it_gerund_subject',
  defaultDomain: SpeakingDomain = 'business',
  model?: string,
): GenerateSpeakingDrillsResult {
  let obj = extractPageAnalysisJsonObject(rawPayload);
  if (!obj && rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const rec = rawPayload as Record<string, unknown>;
    if (Array.isArray(rec.drills)) obj = rec;
  }
  if (!obj || !Array.isArray(obj.drills)) {
    throw new Error('AI 句骨闯关题返回格式无效，无法解析 drills 数组');
  }

  const drills: SpeakingChunkDrill[] = [];
  const nowStamp = Date.now();
  for (let i = 0; i < obj.drills.length; i += 1) {
    const raw = obj.drills[i];
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const intentZh = pickString(item, ['intent_zh', 'intentZh', 'intent']);
    const rawTargets = Array.isArray(item.target_chunks)
      ? item.target_chunks
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    if (!intentZh || rawTargets.length < 3) continue;

    const targetKeys = new Set(rawTargets.map((t) => t.toLowerCase()));
    const rawTraps = Array.isArray(item.trap_chunks)
      ? item.trap_chunks
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && !targetKeys.has(s.toLowerCase()))
      : [];

    const joined = rawTargets.join(' ');
    drills.push({
      id: `ai-drill-${nowStamp}-${i + 1}`,
      pillar: normalizePillarId(pickString(item, ['pillar']), defaultPillar),
      domain: normalizeSpeakingDomain(pickString(item, ['domain']) || defaultDomain),
      intent_zh: intentZh,
      b1_pitfall_en: pickString(item, ['b1_pitfall_en', 'b1PitfallEn']) || '',
      target_chunks: rawTargets,
      trap_chunks: rawTraps.slice(0, 3),
      casual_en: pickString(item, ['casual_en', 'casualEn']) || joined,
      business_en: pickString(item, ['business_en', 'businessEn']) || joined,
      pattern_template: pickString(item, ['pattern_template', 'patternTemplate']) || joined,
      grammar_tip_zh: pickString(item, ['grammar_tip_zh', 'grammarTipZh']) || '注意 B2 主干与语块连接。',
      custom: true,
    });
  }

  if (drills.length === 0) {
    throw new Error('AI 未生成有效的句骨闯关题，请重试');
  }

  return {
    drills,
    ...(model ? { model } : {}),
  };
}

async function callConfiguredChatJson(
  systemPrompt: string,
  userContent: string,
  errorLabel: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<{ payload: unknown; model: string }> {
  const { config, status } = readEffectiveConfig(env, configPath);
  if (!config || !config.model) {
    throw new Error(
      status.error ||
        '尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型',
    );
  }
  if (isDedicatedTranslationModel(config.model)) {
    throw new Error(
      `当前为纯直译模型，不支持${errorLabel}；请在设置改选通用对话模型（如 deepseek-v4.1-flash）`,
    );
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const chatUrl = buildApiPathUrl(config.baseUrl, 'chat/completions');
  const reasoningEffort = resolveReasoningEffort(config.model, config.reasoningEffort);

  const buildChatPayload = (
    withTemperature: boolean,
    withReasoningControl: boolean,
    maxTokensOverride?: number,
  ): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      model: config.model,
      ...(withTemperature ? { temperature: 0.25 } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      max_tokens: maxTokensOverride ?? 2000,
    };
    if (withReasoningControl && reasoningEffort) {
      payload.reasoning_effort = reasoningEffort;
      if (reasoningEffort !== 'none' && !maxTokensOverride) {
        payload.max_tokens = 2800;
      }
    }
    return payload;
  };

  let useTemperature = supportsCustomTemperature(config.model);
  let useReasoningControl = Boolean(reasoningEffort);
  let chatResp = await postJsonWithCustomTimeout(
    chatUrl,
    headers,
    buildChatPayload(useTemperature, useReasoningControl),
    fetchImpl,
    55_000,
  );
  if (
    !chatResp.ok &&
    (useTemperature || useReasoningControl) &&
    (chatResp.status === 400 || chatResp.status === 422)
  ) {
    const errLower = chatResp.rawText.toLowerCase();
    const mentionsTemp = errLower.includes('temperature');
    const mentionsEffort = errLower.includes('reasoning') || errLower.includes('effort');
    if (mentionsTemp) useTemperature = false;
    if (mentionsEffort) useReasoningControl = false;
    if (!mentionsTemp && !mentionsEffort) {
      useTemperature = false;
      useReasoningControl = false;
    }
    chatResp = await postJsonWithCustomTimeout(
      chatUrl,
      headers,
      buildChatPayload(useTemperature, useReasoningControl),
      fetchImpl,
      55_000,
    );
  }
  if (!chatResp.ok) {
    const snippet = chatResp.rawText.slice(0, 240);
    throw new Error(`${errorLabel}接口返回 HTTP ${chatResp.status}${snippet ? `: ${snippet}` : ''}`);
  }

  if (isChatResponseIncomplete(chatResp.payload)) {
    try {
      let retryResp = await postJsonWithCustomTimeout(
        chatUrl,
        headers,
        buildChatPayload(useTemperature, useReasoningControl, 3400),
        fetchImpl,
        55_000,
      );
      if (
        !retryResp.ok &&
        (useTemperature || useReasoningControl) &&
        (retryResp.status === 400 || retryResp.status === 422)
      ) {
        retryResp = await postJsonWithCustomTimeout(
          chatUrl,
          headers,
          buildChatPayload(false, false, 3400),
          fetchImpl,
          55_000,
        );
      }
      if (retryResp.ok) {
        return { payload: retryResp.payload, model: config.model };
      }
    } catch {
      // fallback to first response
    }
  }

  return { payload: chatResp.payload, model: config.model };
}

export async function coachSpeakingWithApi(
  input: SpeakingCoachInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<SpeakingCoachEvaluation> {
  const cleanUserText = (input.user_text || '').trim().slice(0, 1500);
  if (!cleanUserText) {
    throw new Error('请先输入或说出你的英文句子');
  }
  const userContent = JSON.stringify({
    domain: input.domain || 'business',
    situation_zh: (input.situation_zh || '').trim().slice(0, 300),
    user_text: cleanUserText,
    framework: input.framework || undefined,
    target_words: Array.isArray(input.target_words) ? input.target_words.slice(0, 5) : undefined,
  });
  const { payload, model } = await callConfiguredChatJson(
    SPEAKING_COACH_SYSTEM_PROMPT,
    userContent,
    'AI 口语语法批改',
    env,
    fetchImpl,
    configPath,
  );
  return parseSpeakingCoachPayload(payload, cleanUserText, model);
}

export async function generateSpeakingDrillsWithApi(
  input: GenerateSpeakingDrillsInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<GenerateSpeakingDrillsResult> {
  const defaultPillar = input.pillar || 'it_gerund_subject';
  const defaultDomain = input.domain || 'business';
  const count = Math.max(1, Math.min(5, Number(input.count) || 3));
  const userContent = JSON.stringify({
    pillar: defaultPillar,
    domain: defaultDomain,
    target_words: Array.isArray(input.target_words) ? input.target_words.slice(0, 5) : [],
    count,
  });
  const { payload, model } = await callConfiguredChatJson(
    SPEAKING_DRILLS_SYSTEM_PROMPT,
    userContent,
    'AI 句骨闯关生成',
    env,
    fetchImpl,
    configPath,
  );
  return parseSpeakingDrillsPayload(payload, defaultPillar, defaultDomain, model);
}

const GRAMMAR_CHECK_SYSTEM_PROMPT =
  '英语语法结构短句批改教练。给定目标语法点(node_title)、语法公式(rule_formula)、中文意图(target_zh)、参考例句(reference_en)与学习者英文造句(user_sentence)。重点核查学习者是否用对了目标语法结构以及核心主谓/冠词/时态错误（语义等价的合理用词应算正确）。只返回严格合法单行JSON：{"is_correct":true/false,"verdict_zh":"<=38字精炼中文结论(先点明是否过关及关键语法点)","corrected_en":"最自然的正确英文句","highlight_fix":"只填最核心改动片段，无改动留空"}';

const GRAMMAR_DRILLS_SYSTEM_PROMPT =
  '英语语法微练习生成器。根据指定语法节点(node_title)、语法公式(rule_formula)、可选生词(target_words)与可选真实课程例句(context_examples)，生成严格 count 道高频语法微练习（混合 choice、fill、spot_fix 三种题型）。若提供了 context_examples，请优先围绕这些真实语境句式与词汇改编出题，强化实战迁移。严格要求：1) choice 题的 sentence_en 必须含 ___，options 为 4 个不重复选项且必须包含 answer；2) fill 题的 sentence_en 必须含 ___，answers 为可接受答案数组（>=1项），base_hint 给简短提示；3) spot_fix 题将整句拆成 3-4 个 segments，error_index 为出错段索引（0开始），fix_options 包含 3 个修改选项且必须包含 answer 且 answer 不能等于 segments[error_index]。只返回严格合法单行JSON：{"exercises":[{"type":"choice","prompt_zh":"...","sentence_en":"... ___ ...","options":["...","...","...","..."],"answer":"...","explanation_zh":"<=30字"},{"type":"fill","prompt_zh":"...","sentence_en":"... ___ ...","base_hint":"...","answers":["..."],"explanation_zh":"<=30字"},{"type":"spot_fix","prompt_zh":"...","segments":["...","...","..."],"error_index":1,"fix_options":["...","...","..."],"answer":"...","explanation_zh":"<=30字"}]}';

export function parseGrammarCheckPayload(
  rawPayload: unknown,
  fallbackRef: string,
  model?: string,
): CheckGrammarSentenceResult {
  let obj = extractPageAnalysisJsonObject(rawPayload);
  if (!obj && rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const rec = rawPayload as Record<string, unknown>;
    if (typeof rec.verdict_zh === 'string' || typeof rec.corrected_en === 'string') {
      obj = rec;
    }
  }
  if (!obj) {
    throw new Error('AI 语法造句批改返回格式无效，无法解析 JSON');
  }

  const isCorrect = Boolean(obj.is_correct ?? obj.isCorrect);
  const verdictZh =
    pickString(obj, ['verdict_zh', 'verdictZh', 'verdict']) ||
    (isCorrect ? '语法结构正确！' : '语法结构有小偏差，可对照修改版看看。');
  const correctedEn =
    pickString(obj, ['corrected_en', 'correctedEn', 'corrected']) || fallbackRef.trim();
  const highlightFix = pickString(obj, ['highlight_fix', 'highlightFix']);

  return {
    is_correct: isCorrect,
    verdict_zh: verdictZh,
    corrected_en: correctedEn,
    ...(highlightFix ? { highlight_fix: highlightFix } : {}),
    ...(model ? { model } : {}),
  };
}

export function parseGrammarDrillsPayload(
  rawPayload: unknown,
  nodeId: string,
  model?: string,
): GenerateGrammarDrillsResult {
  let obj = extractPageAnalysisJsonObject(rawPayload);
  if (!obj && rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const rec = rawPayload as Record<string, unknown>;
    if (Array.isArray(rec.exercises)) obj = rec;
  }
  if (!obj || !Array.isArray(obj.exercises)) {
    throw new Error('AI 语法加练题返回格式无效，无法解析 exercises 数组');
  }

  const exercises: GrammarExercise[] = [];
  const nowStamp = Date.now();

  for (let i = 0; i < obj.exercises.length; i += 1) {
    const raw = obj.exercises[i];
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const kind = pickString(item, ['type', 'kind']);
    const promptZh = pickString(item, ['prompt_zh', 'promptZh', 'prompt']);
    const explanationZh =
      pickString(item, ['explanation_zh', 'explanationZh', 'explanation']) || '注意目标语法结构。';
    if (!promptZh) continue;

    const id = `ai-g-${nodeId}-${nowStamp}-${i + 1}`;
    if (kind === 'choice') {
      const sentenceEn = pickString(item, ['sentence_en', 'sentenceEn']);
      const answer = pickString(item, ['answer']);
      const options = Array.isArray(item.options)
        ? Array.from(
            new Set(
              item.options
                .filter((x): x is string => typeof x === 'string')
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          )
        : [];
      if (!sentenceEn.includes('___') || !answer || !options.includes(answer) || options.length < 2) {
        continue;
      }
      exercises.push({
        id,
        type: 'choice',
        prompt_zh: promptZh,
        sentence_en: sentenceEn,
        options,
        answer,
        explanation_zh: explanationZh,
        custom: true,
      });
    } else if (kind === 'fill') {
      const sentenceEn = pickString(item, ['sentence_en', 'sentenceEn']);
      const baseHint = pickString(item, ['base_hint', 'baseHint']);
      const answers = Array.isArray(item.answers)
        ? item.answers
            .filter((x): x is string => typeof x === 'string')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      if (!sentenceEn.includes('___') || answers.length === 0) {
        continue;
      }
      exercises.push({
        id,
        type: 'fill',
        prompt_zh: promptZh,
        sentence_en: sentenceEn,
        ...(baseHint ? { base_hint: baseHint } : {}),
        answers,
        explanation_zh: explanationZh,
        custom: true,
      });
    } else if (kind === 'spot_fix') {
      const segments = Array.isArray(item.segments)
        ? item.segments
            .filter((x): x is string => typeof x === 'string')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const errIdx = Number(item.error_index ?? item.errorIndex);
      const answer = pickString(item, ['answer']);
      const fixOptions = Array.isArray(item.fix_options ?? item.fixOptions)
        ? Array.from(
            new Set(
              ((item.fix_options ?? item.fixOptions) as unknown[])
                .filter((x): x is string => typeof x === 'string')
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          )
        : [];
      if (
        segments.length < 2 ||
        !Number.isInteger(errIdx) ||
        errIdx < 0 ||
        errIdx >= segments.length ||
        !answer ||
        segments[errIdx] === answer ||
        !fixOptions.includes(answer)
      ) {
        continue;
      }
      exercises.push({
        id,
        type: 'spot_fix',
        prompt_zh: promptZh,
        segments,
        error_index: errIdx,
        fix_options: fixOptions,
        answer,
        explanation_zh: explanationZh,
        custom: true,
      });
    }
  }

  if (exercises.length === 0) {
    throw new Error('AI 未生成有效的语法微练习，请重试');
  }

  return {
    exercises,
    ...(model ? { model } : {}),
  };
}

export async function checkGrammarSentenceWithApi(
  input: CheckGrammarSentenceInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<CheckGrammarSentenceResult> {
  const cleanUser = (input.user_sentence || '').trim().slice(0, 600);
  if (!cleanUser) {
    throw new Error('请先输入你的英文造句');
  }
  const userContent = JSON.stringify({
    node_title: (input.node_title || '').trim().slice(0, 100),
    rule_formula: (input.rule_formula || '').trim().slice(0, 200),
    target_zh: (input.target_zh || '').trim().slice(0, 200),
    reference_en: (input.reference_en || '').trim().slice(0, 300),
    user_sentence: cleanUser,
  });
  const { payload, model } = await callConfiguredChatJson(
    GRAMMAR_CHECK_SYSTEM_PROMPT,
    userContent,
    'AI 语法造句批改',
    env,
    fetchImpl,
    configPath,
  );
  return parseGrammarCheckPayload(payload, input.reference_en || cleanUser, model);
}

export async function generateGrammarDrillsWithApi(
  input: GenerateGrammarDrillsInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  configPath: string = CONFIG_FILE_PATH,
): Promise<GenerateGrammarDrillsResult> {
  const nodeId = (input.node_id || 'g1_svo_core').trim();
  const count = Math.max(1, Math.min(5, Number(input.count) || 3));
  const contextExamples = Array.isArray(input.context_examples)
    ? input.context_examples
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim().slice(0, 240))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const userContent = JSON.stringify({
    node_id: nodeId,
    node_title: (input.node_title || '').trim().slice(0, 100),
    rule_formula: (input.rule_formula || '').trim().slice(0, 200),
    target_words: Array.isArray(input.target_words) ? input.target_words.slice(0, 5) : [],
    ...(contextExamples.length > 0 ? { context_examples: contextExamples } : {}),
    count,
  });
  const { payload, model } = await callConfiguredChatJson(
    GRAMMAR_DRILLS_SYSTEM_PROMPT,
    userContent,
    'AI 语法加练生成',
    env,
    fetchImpl,
    configPath,
  );
  return parseGrammarDrillsPayload(payload, nodeId, model);
}
