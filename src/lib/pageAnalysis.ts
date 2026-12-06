/**
 * 页面级 AI 预译、多词名词短语识别与永久本地缓存逻辑（纯 TS，可被前端与 node:test 共用）
 */

import type {
  LookupResult,
  PageBlockAnalysis,
  PagePhraseAnnotation,
  PageWordAnnotation,
} from '../types/studyhub';
import { cleanToken } from './textTokenize';
import {
  hashSentence,
  isCorruptedTranslationText,
  type StorageLike,
} from './translationCache';

const SENTENCE_STARTER_STOP_WORDS = new Set([
  'the', 'a', 'an', 'which', 'what', 'when', 'where', 'why', 'how', 'within', 'in', 'on', 'at',
  'by', 'for', 'with', 'from', 'to', 'if', 'while', 'after', 'before', 'although', 'because',
  'however', 'therefore', 'this', 'that', 'these', 'those', 'it', 'they', 'we', 'he', 'she',
  'you', 'i', 'all', 'some', 'many', 'most', 'each', 'every', 'both', 'no', 'not', 'only',
  'also', 'such', 'during', 'under', 'over', 'between', 'among', 'through', 'into', 'as', 'is',
  'are', 'was', 'were', 'does', 'do', 'did', 'can', 'could', 'will', 'would', 'should', 'may',
  'might', 'must', 'consider', 'identify', 'recall', 'distinguish', 'think', 'focus', 'true',
  'false',
]);

export function normalizeAnalysisText(text: string): string {
  return (text || '')
    .trim()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ');
}

export function stripBasicMarkdown(text: string): string {
  return (text || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasAnalyzableEnglish(text: string): boolean {
  return /[A-Za-z]{2,}/.test(text || '');
}

export function pageAnalysisCacheKey(model: string, text: string): string {
  return `${(model || '').trim()}|${hashSentence(normalizeAnalysisText(text))}`;
}

function normalizePhraseCompareKey(raw: string): string {
  return normalizeAnalysisText(raw)
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/['’]s$/i, '')
    .replace(/['’]+$/g, '')
    .trim();
}

function phraseMatchesSourceText(phrase: string, sourceText: string): boolean {
  const normPhrase = normalizePhraseCompareKey(phrase);
  if (!normPhrase || !/\s/.test(normPhrase)) return false;
  const wordCount = normPhrase.split(/\s+/).length;
  if (wordCount < 2 || wordCount > 6) return false;

  const normSource = normalizeAnalysisText(sourceText).toLowerCase().replace(/[–—]/g, '-');
  const escaped = normPhrase
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const regex = new RegExp(`(?<![a-z0-9])${escaped}(?:'s|'|es|s)?(?![a-z0-9])`, 'i');
  return regex.test(normSource);
}

/**
 * 保守的本地专有名词短语识别（用于 AI 返回前 / 离线时 0ms 即时把 Porter's Five Forces 等并组）
 */
export function extractLocalProperNounPhrases(text: string): string[] {
  const cleaned = stripBasicMarkdown(text);
  if (!cleaned) return [];

  const allWords = cleaned.match(/[A-Za-z]+(?:['’][A-Za-z]+)?/g) || [];
  if (allWords.length >= 4) {
    const upperStartCount = allWords.filter((w) => /^[A-Z]/.test(w)).length;
    if (upperStartCount / allWords.length > 0.65) {
      return [];
    }
  }

  const results: string[] = [];
  const seen = new Set<string>();

  const sentenceChunks = cleaned.split(/(?<!\b(?:Dr|Mr|Ms|Mrs|Prof|Sdn|Bhd|e\.g|i\.e)\.)(?<=[.?!\n])\s+/);
  for (const chunk of sentenceChunks) {
    const tokens = chunk.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length) {
      const run: string[] = [];
      let j = i;
      while (j < tokens.length && run.length < 5) {
        const rawTok = tokens[j];
        const rawNoLead = rawTok.replace(/^[(["“'‘]+|[)"”'’,!?;:]+$/g, '');
        const isAbbrevTitle = /^(Dr|Mr|Ms|Mrs|Prof|Sdn|Bhd)\.$/i.test(rawNoLead);
        const trimmedTok = isAbbrevTitle
          ? rawNoLead
          : rawTok.replace(/^[(["“'‘]+|[)"”'’.,!?;:]+$/g, '');
        if (!trimmedTok) break;
        const isProperTok =
          /^(?:[A-Z][A-Za-z0-9-]*\.?(?:['’]s|['’])?|[A-Z]{2,})$/.test(trimmedTok) &&
          !/^[IVX]+$/.test(trimmedTok);
        if (!isProperTok) break;
        run.push(trimmedTok);
        // 如果原 token 末尾带句末或逗号分隔符，在这里断开短语
        if (/[,;:.!?]$/.test(rawTok) && !isAbbrevTitle) {
          j++;
          break;
        }
        j++;
      }

      if (i === 0 && run.length > 0) {
        while (run.length > 0) {
          const firstKey = cleanToken(run[0]).toLowerCase();
          if (SENTENCE_STARTER_STOP_WORDS.has(firstKey)) {
            run.shift();
          } else {
            break;
          }
        }
      }

      if (run.length >= 2) {
        const phrase = run.join(' ');
        const norm = normalizePhraseCompareKey(phrase);
        if (!seen.has(norm)) {
          seen.add(norm);
          results.push(phrase);
        }
      }

      i = Math.max(i + 1, j);
    }
  }

  return results;
}

export function sanitizePageBlockAnalysis(
  block: PageBlockAnalysis,
  sourceText: string,
): PageBlockAnalysis {
  const seenPhrases = new Set<string>();
  const validPhrases: PagePhraseAnnotation[] = [];

  for (const p of block.phrases || []) {
    const rawText = (p?.text || '').trim().replace(/\s+/g, ' ');
    const meaning = (p?.meaning_zh || '').trim();
    if (!rawText || !meaning || isCorruptedTranslationText(meaning)) continue;
    if (!phraseMatchesSourceText(rawText, sourceText)) continue;
    const key = normalizePhraseCompareKey(rawText);
    if (seenPhrases.has(key)) continue;
    seenPhrases.add(key);
    validPhrases.push({
      text: rawText,
      meaning_zh: meaning,
      ...(p.pos?.trim() ? { pos: p.pos.trim() } : {}),
      ...(p.plain_zh?.trim() && !isCorruptedTranslationText(p.plain_zh)
        ? { plain_zh: p.plain_zh.trim() }
        : {}),
    });
  }

  const seenWords = new Set<string>();
  const validWords: PageWordAnnotation[] = [];
  for (const w of block.words || []) {
    const rawSurface = (w?.surface || '').trim();
    const meaning = (w?.meaning_zh || '').trim();
    if (!rawSurface || !meaning || isCorruptedTranslationText(meaning)) continue;
    const cleanedKey = (cleanToken(rawSurface) || rawSurface).toLowerCase();
    if (!cleanedKey || seenWords.has(cleanedKey)) continue;
    seenWords.add(cleanedKey);
    validWords.push({
      surface: rawSurface,
      ...(w.lemma?.trim() ? { lemma: w.lemma.trim() } : {}),
      meaning_zh: meaning,
      ...(w.pos?.trim() ? { pos: w.pos.trim() } : {}),
      ...(w.plain_zh?.trim() && !isCorruptedTranslationText(w.plain_zh)
        ? { plain_zh: w.plain_zh.trim() }
        : {}),
    });
  }

  const translationZh =
    block.translation_zh && !isCorruptedTranslationText(block.translation_zh)
      ? block.translation_zh.trim()
      : '';

  return {
    id: block.id || '',
    translation_zh: translationZh,
    phrases: validPhrases,
    words: validWords,
  };
}

export function buildLookupFromPageAnalysis(
  analysis: PageBlockAnalysis | undefined | null,
  surface: string,
  matchedPhraseKey?: string,
): LookupResult | null {
  if (!analysis) return null;
  const trimmedSurface = (surface || '').trim();
  if (!trimmedSurface) return null;

  const phraseTarget = normalizePhraseCompareKey(matchedPhraseKey || trimmedSurface);
  if (phraseTarget && /\s/.test(phraseTarget)) {
    const phraseHit = analysis.phrases.find(
      (p) => normalizePhraseCompareKey(p.text) === phraseTarget,
    );
    if (phraseHit) {
      return {
        word: phraseHit.text,
        surface: trimmedSurface,
        phonetic: '',
        pos: phraseHit.pos || '短语',
        meaning_zh: phraseHit.meaning_zh,
        ...(analysis.translation_zh ? { context_zh: analysis.translation_zh } : {}),
        ...(phraseHit.plain_zh ? { plain_zh: phraseHit.plain_zh } : {}),
        source: 'api',
        found: true,
      };
    }
  }

  const cleanedSurface = cleanToken(trimmedSurface) || trimmedSurface;
  const surfaceLower = cleanedSurface.toLowerCase();
  const wordHit = analysis.words.find((w) => {
    const wSurface = (cleanToken(w.surface) || w.surface).trim().toLowerCase();
    const wLemma = (w.lemma || '').trim().toLowerCase();
    return wSurface === surfaceLower || (wLemma && wLemma === surfaceLower);
  });

  if (!wordHit) return null;

  const resolvedWord = (wordHit.lemma || cleanToken(wordHit.surface) || wordHit.surface).trim();
  const lemmaNote =
    resolvedWord.toLowerCase() !== surfaceLower ? `${cleanedSurface} → ${resolvedWord}` : undefined;

  return {
    word: resolvedWord,
    surface: cleanedSurface,
    phonetic: '',
    pos: wordHit.pos || '',
    meaning_zh: wordHit.meaning_zh,
    ...(analysis.translation_zh ? { context_zh: analysis.translation_zh } : {}),
    ...(wordHit.plain_zh ? { plain_zh: wordHit.plain_zh } : {}),
    ...(lemmaNote ? { lemmaNote } : {}),
    source: 'api',
    found: true,
  };
}

export function getShortInlineGloss(meaningZh?: string): string {
  const raw = (meaningZh || '').trim();
  if (!raw) return '';
  let first = raw.split(/[；;，,]/)[0]?.trim() || raw;
  if (first.length > 8) {
    first = first.replace(/\s*[（(][^）)]*[）)]\s*/g, '').trim() || first;
  }
  if (first.length > 10) {
    return `${first.slice(0, 9)}…`;
  }
  return first;
}

const DEFAULT_PAGE_CACHE_KEY = 'studyhub_page_analysis_cache_v1';
const DEFAULT_MAX_PAGE_ENTRIES = 2000;

export class PersistentPageAnalysisCache {
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private map: Map<string, PageBlockAnalysis>;
  private onPersistCallback: ((entries: Record<string, PageBlockAnalysis>) => void) | null = null;

  constructor(
    storage?: StorageLike | null,
    storageKey = DEFAULT_PAGE_CACHE_KEY,
    maxEntries = DEFAULT_MAX_PAGE_ENTRIES,
  ) {
    if (storage !== undefined) {
      this.storage = storage;
    } else if (typeof window !== 'undefined' && window.localStorage) {
      this.storage = window.localStorage;
    } else {
      this.storage = null;
    }
    this.storageKey = storageKey;
    this.maxEntries = maxEntries;
    this.map = this.load();
  }

  private load(): Map<string, PageBlockAnalysis> {
    const map = new Map<string, PageBlockAnalysis>();
    if (!this.storage) return map;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return map;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && typeof item[0] === 'string' && item[1] && typeof item[1] === 'object') {
            const val = item[1] as PageBlockAnalysis;
            if (!isCorruptedTranslationText(val.translation_zh)) {
              map.set(item[0], val);
            }
          }
        }
      }
    } catch {
      // 忽略损坏缓存
    }
    return map;
  }

  private touch(key: string, value: PageBlockAnalysis): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get(model: string, text: string): PageBlockAnalysis | undefined {
    const norm = normalizeAnalysisText(text);
    if (!norm) return undefined;
    const key = pageAnalysisCacheKey(model, norm);
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.touch(key, hit);
    return hit;
  }

  set(model: string, text: string, analysis: PageBlockAnalysis): void {
    const norm = normalizeAnalysisText(text);
    if (!norm) return;
    const sanitized = sanitizePageBlockAnalysis(analysis, text);
    const key = pageAnalysisCacheKey(model, norm);
    this.touch(key, sanitized);
    this.persist();
  }

  delete(model: string, text: string): void {
    const norm = normalizeAnalysisText(text);
    if (!norm) return;
    const key = pageAnalysisCacheKey(model, norm);
    if (this.map.delete(key)) {
      this.persist();
    }
  }

  setOnPersist(cb: ((entries: Record<string, PageBlockAnalysis>) => void) | null): void {
    this.onPersistCallback = cb;
  }

  importEntries(entries: Record<string, PageBlockAnalysis>): void {
    if (!entries || typeof entries !== 'object') return;
    let changed = false;
    for (const [k, val] of Object.entries(entries)) {
      if (!k || !val || typeof val !== 'object') continue;
      if (isCorruptedTranslationText(val.translation_zh)) continue;
      if (!this.map.has(k)) {
        this.map.set(k, val);
        changed = true;
      }
    }
    if (changed) {
      this.persist(false);
    }
  }

  exportEntries(): Record<string, PageBlockAnalysis> {
    const out: Record<string, PageBlockAnalysis> = {};
    for (const [k, v] of this.map.entries()) {
      out[k] = v;
    }
    return out;
  }

  private persist(notifyExternal = true): void {
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(Array.from(this.map.entries())));
    } catch {
      // 忽略存储配额异常
    }
    if (notifyExternal && this.onPersistCallback) {
      this.onPersistCallback(this.exportEntries());
    }
  }
}
