import type { AppPreferences } from '../types/studyhub';

export function isMobileClient(platform?: string): boolean {
  const p = (platform || '').trim().toLowerCase();
  return p === 'android' || p === 'ios';
}

export function buildSyncUrlForIp(ip: string, port: number, token: string): string {
  const cleanIp = ip.trim();
  const cleanToken = token.trim();
  const host = cleanIp.includes(':') && !cleanIp.startsWith('[') ? `[${cleanIp}]` : cleanIp;
  return `http://${host}:${port}/sync?token=${encodeURIComponent(cleanToken)}`;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function buildCandidateSyncTargets(
  primaryUrl: string,
  savedCandidates: string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [primaryUrl, ...savedCandidates]) {
    const norm = normalizeBaseUrl(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function parseSyncInput(
  rawUrl: string,
  manualCode?: string,
): { url: string; token?: string; pairCode?: string } | { error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { error: '请输入电脑端局域网地址或扫描二维码' };
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  if (hasScheme && !trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return { error: '仅支持 http:// 或 https:// 局域网同步地址' };
  }
  const withScheme = hasScheme ? trimmed : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { error: '同步地址格式无效，例如 192.168.1.10:54321' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: '仅支持 http:// 或 https:// 局域网同步地址' };
  }
  if (!parsed.hostname) {
    return { error: '同步地址缺少 IP 或主机名' };
  }

  const queryToken = parsed.searchParams.get('token')?.trim() || '';
  const queryCode = parsed.searchParams.get('code')?.trim() || '';
  const trimmedCode = (manualCode || '').trim();

  if (!queryToken && !queryCode && !trimmedCode) {
    return { error: '请输入 6 位配对码（或直接扫描完整二维码）' };
  }

  const base = `${parsed.protocol}//${parsed.host}`;
  return {
    url: base,
    ...(queryToken ? { token: queryToken } : {}),
    ...(!queryToken && (queryCode || trimmedCode)
      ? { pairCode: queryCode || trimmedCode }
      : {}),
  };
}

export function mergeSyncedPreferences(
  local: AppPreferences,
  incoming: Partial<AppPreferences> | null | undefined,
  isMobile: boolean,
): AppPreferences {
  if (!incoming || typeof incoming !== 'object') {
    return local;
  }

  const next: AppPreferences = {
    ...local,
    theme: incoming.theme === 'dark' || incoming.theme === 'light' ? incoming.theme : local.theme,
    fontScale:
      incoming.fontScale === 'normal' ||
      incoming.fontScale === 'large' ||
      incoming.fontScale === 'xlarge'
        ? incoming.fontScale
        : local.fontScale,
    translationMode:
      incoming.translationMode === 'auto_fallback' ||
      incoming.translationMode === 'always_api' ||
      incoming.translationMode === 'manual'
        ? incoming.translationMode
        : local.translationMode,
    autoAddTranslatedVocab:
      typeof incoming.autoAddTranslatedVocab === 'boolean'
        ? incoming.autoAddTranslatedVocab
        : local.autoAddTranslatedVocab,
    wordLookupTrigger: isMobile
      ? 'click'
      : incoming.wordLookupTrigger === 'hover' || incoming.wordLookupTrigger === 'click'
        ? incoming.wordLookupTrigger
        : local.wordLookupTrigger,
    speechAccent:
      incoming.speechAccent === 'en-GB' || incoming.speechAccent === 'en-US'
        ? incoming.speechAccent
        : local.speechAccent,
    speechRate:
      incoming.speechRate === 0.75 ||
      incoming.speechRate === 0.85 ||
      incoming.speechRate === 1 ||
      incoming.speechRate === 1.15
        ? incoming.speechRate
        : local.speechRate,
    speechEngine:
      incoming.speechEngine === 'edge_neural' ||
      incoming.speechEngine === 'youdao' ||
      incoming.speechEngine === 'offline_only'
        ? incoming.speechEngine
        : local.speechEngine,
    speechVoiceName:
      typeof incoming.speechVoiceName === 'string'
        ? incoming.speechVoiceName
        : local.speechVoiceName,
    speechNeuralVoice:
      typeof incoming.speechNeuralVoice === 'string'
        ? incoming.speechNeuralVoice
        : local.speechNeuralVoice,
    quizSafeAnswerMode:
      typeof incoming.quizSafeAnswerMode === 'boolean'
        ? incoming.quizSafeAnswerMode
        : local.quizSafeAnswerMode,
    quizAutoAdvance:
      typeof incoming.quizAutoAdvance === 'boolean'
        ? incoming.quizAutoAdvance
        : local.quizAutoAdvance,
    quizShuffleQuestions:
      typeof incoming.quizShuffleQuestions === 'boolean'
        ? incoming.quizShuffleQuestions
        : local.quizShuffleQuestions,
    quizShuffleOptions:
      typeof incoming.quizShuffleOptions === 'boolean'
        ? incoming.quizShuffleOptions
        : local.quizShuffleOptions,
    quizLayoutMode:
      incoming.quizLayoutMode === 'narrow' ||
      incoming.quizLayoutMode === 'default' ||
      incoming.quizLayoutMode === 'wide' ||
      incoming.quizLayoutMode === 'fill'
        ? incoming.quizLayoutMode
        : local.quizLayoutMode,
    autoPreAnalyzePage:
      typeof incoming.autoPreAnalyzePage === 'boolean'
        ? incoming.autoPreAnalyzePage
        : local.autoPreAnalyzePage,
    showInlineGloss:
      typeof incoming.showInlineGloss === 'boolean'
        ? incoming.showInlineGloss
        : local.showInlineGloss,
    quizShowPhraseUnderline:
      typeof incoming.quizShowPhraseUnderline === 'boolean'
        ? incoming.quizShowPhraseUnderline
        : local.quizShowPhraseUnderline,
    quizShowVocabHighlight:
      typeof incoming.quizShowVocabHighlight === 'boolean'
        ? incoming.quizShowVocabHighlight
        : local.quizShowVocabHighlight,
  };

  return next;
}
