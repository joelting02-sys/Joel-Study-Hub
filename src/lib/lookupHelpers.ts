/**
 * Shared frontend/model translation helpers for multi-sense enrichment.
 */

import type { LookupResult } from '../types/studyhub';
import { damerauLevenshtein } from './dictionary';
import { cleanToken } from './textTokenize';

export function isDedicatedTranslationModel(model: string): boolean {
  const lower = (model || '').trim().toLowerCase();
  if (!lower) return false;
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

/**
 * Pick the best general-purpose chat model from a detected /models list
 * when switching away from a single-translation endpoint.
 */
export function pickPreferredChatModel(models: string[]): string | undefined {
  const chatModels = models.filter((m) => !isDedicatedTranslationModel(m));
  if (chatModels.length === 0) return undefined;
  // 按实测延迟排序：优先选择支持关闭思维链的低延迟 Flash 对话模型，避免默认 high 推理模型（如 hy4flash-free）耗时过长
  const preferredOrder = [
    'auto/deepseek-v4.1-flash',
    'workbuddy-ai/deepseek-v4.1-flash-sg',
    'workbuddy/deepseek-v4.1-flash',
    'auto/minimax-m3.1-flash',
    'raccoon/sn-sensenova-6-8-flash-lite',
    'raccoon/sn-sensenova-6-8-flash',
  ];
  for (const cand of preferredOrder) {
    const hit = chatModels.find((m) => m.toLowerCase() === cand);
    if (hit) return hit;
  }
  const nonSlowFallback = chatModels.find((m) => !m.toLowerCase().includes('hy4flash'));
  return nonSlowFallback || chatModels[0];
}

/**
 * Format phonetic string cleanly without producing double slashes (`//...//`).
 */
export function formatPhoneticDisplay(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('/')) {
    return trimmed.replace(/\/{2,}/g, '/');
  }
  return `/${trimmed}/`;
}

/**
 * Return true when `surface` is a standard English morphological inflection of `lemma`
 * (plurals, 3rd-person singular, past/participle forms, comparatives/superlatives, possessives).
 */
export function isMorphologicalInflection(surface: string, lemma: string): boolean {
  const s = (cleanToken(surface) || (surface || '').trim()).toLowerCase();
  const w = (cleanToken(lemma) || (lemma || '').trim()).toLowerCase();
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

/**
 * Infer whether an unknown input token was silently spell-corrected by an LLM.
 */
export function inferTypoCorrection(
  surface: string,
  resolvedWord: string,
  localFound: boolean,
): string | undefined {
  if (localFound) return undefined;
  const cleanedSurface = cleanToken(surface) || (surface || '').trim();
  const cleanedResolved = cleanToken(resolvedWord) || (resolvedWord || '').trim();
  const sLower = cleanedSurface.toLowerCase();
  const wLower = cleanedResolved.toLowerCase();
  if (!sLower || !wLower || sLower === wLower) return undefined;
  if (sLower.includes(' ') || wLower.includes(' ')) return undefined;

  if (isMorphologicalInflection(cleanedSurface, cleanedResolved)) {
    return undefined;
  }

  const maxDist = sLower.length <= 5 ? 1 : 2;
  if (damerauLevenshtein(sLower, wLower) <= maxDist) {
    return cleanedSurface;
  }
  return undefined;
}

/**
 * Merge local glossary/ECDICT details into an AI model result so syllabus
 * glossary terminology and phonetic info are preserved alongside rich senses.
 */
export function mergeLookupEnrichment(base: LookupResult, api: LookupResult): LookupResult {
  const meaningParts = new Set(
    api.meaning_zh
      .split(/[；;，,]/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const contextZh = api.context_zh?.trim() || undefined;
  if (contextZh) {
    meaningParts.add(contextZh);
  }

  const mergedAlternatives: string[] = [];
  const pushAlt = (item: string) => {
    const trimmed = item.trim();
    if (!trimmed) return;
    if (meaningParts.has(trimmed) || trimmed === api.meaning_zh.trim() || trimmed === contextZh) {
      return;
    }
    if (!mergedAlternatives.includes(trimmed)) {
      mergedAlternatives.push(trimmed);
    }
  };

  for (const alt of api.alternatives ?? []) pushAlt(alt);
  if (base.source === 'glossary' && base.meaning_zh.trim()) {
    pushAlt(base.meaning_zh);
  }
  for (const alt of base.alternatives ?? []) pushAlt(alt);

  const glossaryNote =
    base.source === 'glossary' &&
    base.meaning_zh.trim() &&
    !meaningParts.has(base.meaning_zh.trim())
      ? base.meaning_zh.trim()
      : api.glossaryNote;

  const { correctedFrom: rawApiCorrectedFrom, lemmaNote: rawApiLemmaNote, ...apiRest } = api;

  let correctedFrom: string | undefined;
  if (!base.found) {
    const trimmedApi = rawApiCorrectedFrom?.trim() || '';
    if (
      trimmedApi &&
      trimmedApi.toLowerCase() !== api.word.trim().toLowerCase() &&
      !isMorphologicalInflection(trimmedApi, api.word)
    ) {
      correctedFrom = trimmedApi;
    } else {
      correctedFrom = inferTypoCorrection(base.surface || api.surface, api.word, base.found);
    }
  }

  const cleanSurface = (base.surface || api.surface || '').trim();
  const resolvedWord = api.word.trim();
  const lemmaNote =
    rawApiLemmaNote?.trim() ||
    base.lemmaNote?.trim() ||
    (cleanSurface &&
    resolvedWord &&
    cleanSurface.toLowerCase() !== resolvedWord.toLowerCase()
      ? `${cleanSurface} → ${resolvedWord}`
      : undefined);

  const rawSuggestions = api.suggestions ?? base.suggestions ?? [];
  const filteredSuggestions = correctedFrom
    ? []
    : rawSuggestions.filter((s) => s.trim().toLowerCase() !== api.word.trim().toLowerCase());

  return {
    ...apiRest,
    context_zh: contextZh,
    example_en: api.example_en?.trim() || base.example_en?.trim() || undefined,
    phonetic: api.phonetic || base.phonetic,
    pos: api.pos || base.pos,
    alternatives: mergedAlternatives.slice(0, 6),
    glossaryNote,
    ...(lemmaNote ? { lemmaNote } : {}),
    ...(correctedFrom ? { correctedFrom } : {}),
    ...(filteredSuggestions.length > 0 ? { suggestions: filteredSuggestions } : {}),
  };
}

/**
 * Guard against hover lookups overwriting or unpinning a click/drag-opened popover.
 */
export function shouldIgnoreHoverLookup(
  activeLookup: { openedBy?: 'hover' | 'click'; triggerKey?: string } | null | undefined,
  trigger: 'hover' | 'click',
  triggerKey: string,
): boolean {
  if (trigger !== 'hover' || !activeLookup) return false;
  if (activeLookup.openedBy === 'click') return true;
  return activeLookup.triggerKey === triggerKey;
}
