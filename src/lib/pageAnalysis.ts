/**
 * 页面级 AI 预译、多词名词短语识别与永久本地缓存逻辑（纯 TS，可被前端与 node:test 共用）
 */

import type {
  LookupResult,
  PageBlockAnalysis,
  PagePhraseAnnotation,
  PageWordAnnotation,
} from '../types/studyhub';
import { cleanToken, extractSentenceAt } from './textTokenize';
import {
  hashSentence,
  isCorruptedTranslationText,
  type StorageLike,
} from './translationCache';
import { normalizeWordKey } from './vocabLogic';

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

const ULTRA_TRIVIAL_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'as', 'is', 'am',
  'are', 'was', 'were', 'be', 'it', 'its', 'he', 'him', 'his', 'she', 'her', 'we', 'us', 'our',
  'you', 'your', 'they', 'them', 'their', 'my', 'me', 'this', 'that', 'these', 'those',
]);

export function isUltraTrivialStopWord(raw: string): boolean {
  const cleaned = (cleanToken(raw) || raw || '').trim().toLowerCase();
  return !cleaned || ULTRA_TRIVIAL_STOP_WORDS.has(cleaned);
}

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

export function chunkBlocksForPageAnalysis<T extends { raw: string }>(
  items: T[],
  maxCharsPerBatch = 260,
  maxBlocksPerBatch = 2,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  for (const item of items) {
    const len = item.raw.length;
    if (
      current.length > 0 &&
      (current.length >= maxBlocksPerBatch || currentChars + len > maxCharsPerBatch)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += len;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function pageAnalysisCacheKey(model: string, text: string): string {
  return `v2|${(model || '').trim()}|${hashSentence(normalizeAnalysisText(text))}`;
}

const ALLOWED_CONJUNCTION_PHRASES = new Set([
  'research and development',
  'mergers and acquisitions',
  'profit and loss',
  'supply and demand',
  'terms and conditions',
  'trial and error',
  'goods and services',
  'pros and cons',
  'cause and effect',
  'assets and liabilities',
  'income and expenditure',
  'health and safety',
  'rules and regulations',
  'hardware and software',
  'research and innovation',
  'sales and marketing',
  'risk and return',
]);

/**
 * Reject AI-extracted phrases that accidentally merge two separate concepts with "and" or "or"
 * (e.g., "Leasing and Hire Purchase"), except well-known fixed pairs in ALLOWED_CONJUNCTION_PHRASES.
 */
export function isConjunctionMergedPhrase(phrase: string): boolean {
  const norm = normalizeAnalysisText(phrase).toLowerCase();
  if (!norm) return false;
  if (!/\b(?:and|or)\b/i.test(norm)) return false;
  return !ALLOWED_CONJUNCTION_PHRASES.has(norm);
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

function sanitizeAnnotationList(
  items: string[] | undefined,
  excluded: string[],
  limit = 4,
): string[] {
  const blocked = new Set(excluded.map((x) => x.trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  for (const item of items || []) {
    const trimmed = (item || '').trim();
    if (!trimmed || isCorruptedTranslationText(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (blocked.has(lower)) continue;
    if (!out.some((x) => x.toLowerCase() === lower)) {
      out.push(trimmed);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function sanitizePageBlockAnalysis(
  block: PageBlockAnalysis,
  sourceText: string,
): PageBlockAnalysis {
  const translationZh =
    block.translation_zh && !isCorruptedTranslationText(block.translation_zh)
      ? block.translation_zh.trim()
      : '';

  const seenPhrases = new Set<string>();
  const validPhrases: PagePhraseAnnotation[] = [];

  for (const p of block.phrases || []) {
    const rawText = (p?.text || '').trim().replace(/\s+/g, ' ');
    const meaning = (p?.meaning_zh || '').trim();
    if (!rawText || !meaning || isCorruptedTranslationText(meaning)) continue;
    if (isConjunctionMergedPhrase(rawText)) continue;
    if (!phraseMatchesSourceText(rawText, sourceText)) continue;
    const key = normalizePhraseCompareKey(rawText);
    if (seenPhrases.has(key)) continue;
    seenPhrases.add(key);
    const phonetic = (p.phonetic || '').trim().replace(/^\/+|\/+$/g, '').trim();
    const alternatives = sanitizeAnnotationList(p.alternatives, [meaning, translationZh], 4);
    const synonyms = sanitizeAnnotationList(p.synonyms, [rawText], 4);
    validPhrases.push({
      text: rawText,
      meaning_zh: meaning,
      ...(phonetic && !isCorruptedTranslationText(phonetic) ? { phonetic } : {}),
      ...(p.pos?.trim() ? { pos: p.pos.trim() } : {}),
      ...(p.plain_zh?.trim() && !isCorruptedTranslationText(p.plain_zh)
        ? { plain_zh: p.plain_zh.trim() }
        : {}),
      ...(alternatives.length > 0 ? { alternatives } : {}),
      ...(synonyms.length > 0 ? { synonyms } : {}),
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
    const phonetic = (w.phonetic || '').trim().replace(/^\/+|\/+$/g, '').trim();
    const lemma = (w.lemma || '').trim();
    const alternatives = sanitizeAnnotationList(w.alternatives, [meaning, translationZh], 4);
    const synonyms = sanitizeAnnotationList(w.synonyms, [rawSurface, lemma], 4);
    validWords.push({
      surface: rawSurface,
      ...(lemma ? { lemma } : {}),
      meaning_zh: meaning,
      ...(phonetic && !isCorruptedTranslationText(phonetic) ? { phonetic } : {}),
      ...(w.pos?.trim() ? { pos: w.pos.trim() } : {}),
      ...(w.plain_zh?.trim() && !isCorruptedTranslationText(w.plain_zh)
        ? { plain_zh: w.plain_zh.trim() }
        : {}),
      ...(alternatives.length > 0 ? { alternatives } : {}),
      ...(synonyms.length > 0 ? { synonyms } : {}),
    });
  }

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
        phonetic: phraseHit.phonetic || '',
        pos: phraseHit.pos || '短语',
        meaning_zh: phraseHit.meaning_zh,
        ...(analysis.translation_zh ? { context_zh: analysis.translation_zh } : {}),
        ...(phraseHit.plain_zh ? { plain_zh: phraseHit.plain_zh } : {}),
        ...(phraseHit.alternatives && phraseHit.alternatives.length > 0
          ? { alternatives: phraseHit.alternatives }
          : {}),
        ...(phraseHit.synonyms && phraseHit.synonyms.length > 0
          ? { synonyms: phraseHit.synonyms }
          : {}),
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
    phonetic: wordHit.phonetic || '',
    pos: wordHit.pos || '',
    meaning_zh: wordHit.meaning_zh,
    ...(analysis.translation_zh ? { context_zh: analysis.translation_zh } : {}),
    ...(wordHit.plain_zh ? { plain_zh: wordHit.plain_zh } : {}),
    ...(wordHit.alternatives && wordHit.alternatives.length > 0
      ? { alternatives: wordHit.alternatives }
      : {}),
    ...(wordHit.synonyms && wordHit.synonyms.length > 0
      ? { synonyms: wordHit.synonyms }
      : {}),
    ...(lemmaNote ? { lemmaNote } : {}),
    source: 'api',
    found: true,
  };
}

export function isCompleteRichLookup(result?: LookupResult | null): boolean {
  return Boolean(
    result?.found &&
      result.source === 'api' &&
      result.meaning_zh.trim() &&
      result.synonyms &&
      result.synonyms.length > 0 &&
      result.alternatives &&
      result.alternatives.length > 0,
  );
}

export function findSentenceForTerm(blockText: string, term: string): string {
  const trimmedBlock = (blockText || '').trim();
  const trimmedTerm = (term || '').trim();
  if (!trimmedBlock) return '';
  if (!trimmedTerm) return trimmedBlock;
  const normBlock = trimmedBlock.replace(/[’‘]/g, "'").toLowerCase();
  const normTerm = trimmedTerm.replace(/[’‘]/g, "'").toLowerCase();
  const idx = normBlock.indexOf(normTerm);
  if (idx >= 0) {
    return extractSentenceAt(trimmedBlock, idx);
  }
  return trimmedBlock;
}

export function buildCacheSeedsFromPageAnalysis(
  blockText: string,
  analysis: PageBlockAnalysis,
): Array<{ wordKey: string; sentence: string; result: LookupResult }> {
  const seeds: Array<{ wordKey: string; sentence: string; result: LookupResult }> = [];
  const trimmedBlock = (blockText || '').trim();

  const pushSeeds = (wordKey: string, term: string, result: LookupResult | null) => {
    if (!wordKey || !result || !result.meaning_zh.trim() || (result.synonyms?.length ?? 0) === 0) {
      return;
    }
    const sentence = findSentenceForTerm(trimmedBlock, term);
    if (sentence) {
      seeds.push({ wordKey, sentence, result });
    }
    if (trimmedBlock && trimmedBlock !== sentence) {
      seeds.push({ wordKey, sentence: trimmedBlock, result });
    }
  };

  for (const p of analysis.phrases || []) {
    const res = buildLookupFromPageAnalysis(analysis, p.text, p.text);
    pushSeeds(normalizeWordKey(p.text), p.text, res);
  }

  for (const w of analysis.words || []) {
    const res = buildLookupFromPageAnalysis(analysis, w.surface);
    const surfaceKey = normalizeWordKey(cleanToken(w.surface) || w.surface);
    pushSeeds(surfaceKey, w.surface, res);
    if (w.lemma) {
      const lemmaKey = normalizeWordKey(w.lemma);
      if (lemmaKey && lemmaKey !== surfaceKey) {
        pushSeeds(lemmaKey, w.surface, res);
      }
    }
  }

  return seeds;
}

export function patchPageBlockAnalysis(
  analysis: PageBlockAnalysis,
  updated: LookupResult,
  surface: string,
): PageBlockAnalysis {
  const targetSurface = (surface || updated.surface || updated.word || '').trim();
  if (!targetSurface || !updated.meaning_zh.trim()) return analysis;

  const isPhrase = /\s/.test(targetSurface) || /\s/.test(updated.word);
  if (isPhrase) {
    const targetCmp = normalizePhraseCompareKey(targetSurface);
    const wordCmp = normalizePhraseCompareKey(updated.word);
    let matched = false;
    const nextPhrases = (analysis.phrases || []).map((p) => {
      const pCmp = normalizePhraseCompareKey(p.text);
      if (pCmp === targetCmp || pCmp === wordCmp) {
        matched = true;
        return {
          ...p,
          meaning_zh: updated.meaning_zh.trim(),
          ...(updated.phonetic ? { phonetic: updated.phonetic } : {}),
          ...(updated.pos ? { pos: updated.pos } : {}),
          ...(updated.plain_zh ? { plain_zh: updated.plain_zh } : {}),
          ...(updated.alternatives && updated.alternatives.length > 0
            ? { alternatives: updated.alternatives }
            : {}),
          ...(updated.synonyms && updated.synonyms.length > 0
            ? { synonyms: updated.synonyms }
            : {}),
        };
      }
      return p;
    });
    if (!matched) {
      return analysis;
    }
    return {
      ...analysis,
      phrases: nextPhrases,
    };
  }

  const cleanedSurface = cleanToken(targetSurface) || targetSurface;
  const surfaceLower = cleanedSurface.toLowerCase();
  const lemmaLower = (updated.word || '').trim().toLowerCase();
  let matched = false;
  const nextWords = (analysis.words || []).map((w) => {
    const wSurface = (cleanToken(w.surface) || w.surface).trim().toLowerCase();
    const wLemma = (w.lemma || '').trim().toLowerCase();
    if (
      wSurface === surfaceLower ||
      wSurface === lemmaLower ||
      (wLemma && (wLemma === surfaceLower || wLemma === lemmaLower))
    ) {
      matched = true;
      return {
        ...w,
        ...(updated.word ? { lemma: updated.word } : {}),
        meaning_zh: updated.meaning_zh.trim(),
        ...(updated.phonetic ? { phonetic: updated.phonetic } : {}),
        ...(updated.pos ? { pos: updated.pos } : {}),
        ...(updated.plain_zh ? { plain_zh: updated.plain_zh } : {}),
        ...(updated.alternatives && updated.alternatives.length > 0
          ? { alternatives: updated.alternatives }
          : {}),
        ...(updated.synonyms && updated.synonyms.length > 0
          ? { synonyms: updated.synonyms }
          : {}),
      };
    }
    return w;
  });

  if (!matched) {
    nextWords.push({
      surface: cleanedSurface,
      ...(updated.word ? { lemma: updated.word } : {}),
      meaning_zh: updated.meaning_zh.trim(),
      ...(updated.phonetic ? { phonetic: updated.phonetic } : {}),
      ...(updated.pos ? { pos: updated.pos } : {}),
      ...(updated.plain_zh ? { plain_zh: updated.plain_zh } : {}),
      ...(updated.alternatives && updated.alternatives.length > 0
        ? { alternatives: updated.alternatives }
        : {}),
      ...(updated.synonyms && updated.synonyms.length > 0
        ? { synonyms: updated.synonyms }
        : {}),
    });
  }

  return {
    ...analysis,
    words: nextWords,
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

export const LEGACY_PAGE_ANALYSIS_CACHE_KEY = 'studyhub_page_analysis_cache_v1';
const DEFAULT_PAGE_CACHE_KEY = LEGACY_PAGE_ANALYSIS_CACHE_KEY;
const DEFAULT_MAX_PAGE_ENTRIES = 5000;

export class PersistentPageAnalysisCache {
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private map: Map<string, PageBlockAnalysis>;
  private onPersistCallback: ((entries: Record<string, PageBlockAnalysis>) => void) | null = null;
  private onDeltaCallback: ((upserts: Record<string, PageBlockAnalysis>) => void) | null = null;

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
    if (this.onDeltaCallback) {
      this.onDeltaCallback({ [key]: sanitized });
    }
  }

  delete(model: string, text: string): void {
    const norm = normalizeAnalysisText(text);
    if (!norm) return;
    const key = pageAnalysisCacheKey(model, norm);
    if (this.map.delete(key)) {
      this.persist();
    }
  }

  clear(): void {
    this.map.clear();
  }

  setOnPersist(cb: ((entries: Record<string, PageBlockAnalysis>) => void) | null): void {
    this.onPersistCallback = cb;
  }

  setOnDelta(cb: ((upserts: Record<string, PageBlockAnalysis>) => void) | null): void {
    this.onDeltaCallback = cb;
  }

  importEntries(entries: Record<string, PageBlockAnalysis>): void {
    if (!entries || typeof entries !== 'object') return;
    let changed = false;
    for (const [k, val] of Object.entries(entries)) {
      if (!k || !val || typeof val !== 'object') continue;
      if (isCorruptedTranslationText(val.translation_zh)) continue;
      if (!this.map.has(k)) {
        this.touch(k, val);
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
