import type { LookupResult, TranslationMode, VocabAiCache, VocabEntry } from '../types/studyhub';
import { splitMeaningSenses } from './dictionary';
import { mergeLookupEnrichment } from './lookupHelpers';
import { cleanToken } from './textTokenize';

export const BASIC_STOP_WORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'in', 'on', 'at', 'to', 'for', 'of', 'by', 'with',
  'from', 'into', 'onto', 'upon', 'about', 'as', 'is', 'am', 'are', 'was', 'were', 'be', 'been',
  'being', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'shall', 'should', 'can',
  'could', 'may', 'might', 'must', 'this', 'that', 'these', 'those', 'it', 'its', 'he', 'him',
  'his', 'she', 'her', 'hers', 'they', 'them', 'their', 'we', 'us', 'our', 'you', 'your', 'i',
  'me', 'my', 'who', 'whom', 'whose', 'which', 'what', 'where', 'when', 'why', 'how', 'not', 'no',
  'nor', 'so', 'too', 'very', 'than', 'then', 'there', 'here', 'all', 'any', 'both', 'each',
  'few', 'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same', 'also', 'just', 'up',
  'down', 'out', 'off', 'over', 'under', 'again', 'further', 'once', 'because', 'while',
  'during', 'before', 'after', 'above', 'below', 'between', 'through', 'against', 'without',
  'within', 'per', 'via',
]);

export function isBasicStopWord(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.includes(' ')) return false;
  const cleaned = cleanToken(trimmed).toLowerCase();
  if (!cleaned) return false;
  return BASIC_STOP_WORDS.has(cleaned);
}

export function shouldSkipAutoApiLookup(
  surface: string,
  localResult: LookupResult,
  mode: TranslationMode,
): boolean {
  if (mode === 'manual') return true;
  if (mode === 'auto_fallback') return localResult.found;
  // always_api: skip basic stop words if already found in local dictionary
  return (
    localResult.found &&
    !surface.trim().includes(' ') &&
    (isBasicStopWord(surface) || isBasicStopWord(localResult.word))
  );
}

export function hashSentence(sentence: string): string {
  const normalized = (sentence || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return '';
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function mergeVocabIntoLocalLookup(
  localResult: LookupResult,
  vocabEntry?: VocabEntry | null,
): LookupResult {
  if (!vocabEntry) return localResult;

  const vocabMeaning = vocabEntry.meaning_zh.trim();
  const vocabPhonetic = vocabEntry.phonetic.trim();
  const vocabPos = vocabEntry.pos.trim();

  if (!localResult.found) {
    if (!vocabMeaning) return localResult;
    return {
      ...localResult,
      word: vocabEntry.word,
      phonetic: vocabPhonetic || localResult.phonetic,
      pos: vocabPos || localResult.pos,
      meaning_zh: vocabMeaning,
      found: true,
    };
  }

  if (localResult.source === 'ecdict') {
    const mergedPhonetic = localResult.phonetic || vocabPhonetic;
    const mergedPos = localResult.pos || vocabPos;
    if (vocabMeaning && vocabMeaning !== localResult.meaning_zh.trim()) {
      const vocabParts = new Set(splitMeaningSenses(vocabMeaning));
      const ecdictSenses = [
        ...splitMeaningSenses(localResult.meaning_zh),
        ...(localResult.alternatives ?? []),
      ];
      const mergedAlts: string[] = [];
      for (const s of ecdictSenses) {
        const trimmed = s.trim();
        if (!trimmed || trimmed === vocabMeaning || vocabParts.has(trimmed)) continue;
        if (!mergedAlts.includes(trimmed)) {
          mergedAlts.push(trimmed);
          if (mergedAlts.length >= 6) break;
        }
      }
      return {
        ...localResult,
        phonetic: mergedPhonetic,
        pos: mergedPos,
        meaning_zh: vocabMeaning,
        alternatives: mergedAlts,
      };
    }
    return {
      ...localResult,
      phonetic: mergedPhonetic,
      pos: mergedPos,
    };
  }

  if (localResult.source === 'glossary') {
    return {
      ...localResult,
      phonetic: localResult.phonetic || vocabPhonetic,
    };
  }

  return localResult;
}

export function isCorruptedTranslationText(raw?: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    trimmed.includes('"word":') ||
    trimmed.includes('"meaning_zh":') ||
    trimmed.includes('"phonetic":') ||
    trimmed.includes('"context_zh":') ||
    trimmed.includes('"plain_zh":')
  );
}

export function isCorruptedLookupResult(result?: LookupResult | null): boolean {
  if (!result) return false;
  return (
    isCorruptedTranslationText(result.meaning_zh) ||
    isCorruptedTranslationText(result.context_zh)
  );
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const LEGACY_TRANSLATION_CACHE_KEY = 'studyhub_ai_translate_cache_v4';
const DEFAULT_CACHE_KEY = LEGACY_TRANSLATION_CACHE_KEY;
const DEFAULT_MAX_ENTRIES = 25000;

export function translationExactCacheKey(model: string, wordKey: string, sentence: string): string {
  return `e|${model.trim()}|${wordKey.trim().toLowerCase()}|${hashSentence(sentence)}`;
}

export function translationWordFallbackCacheKey(model: string, wordKey: string): string {
  return `w|${model.trim()}|${wordKey.trim().toLowerCase()}`;
}

export class PersistentTranslationCache {
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private map: Map<string, LookupResult>;
  private onPersistCallback: ((entries: Record<string, LookupResult>) => void) | null = null;
  private onDeltaCallback: ((upserts: Record<string, LookupResult>) => void) | null = null;

  constructor(
    storage?: StorageLike | null,
    storageKey = DEFAULT_CACHE_KEY,
    maxEntries = DEFAULT_MAX_ENTRIES,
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

  private exactKey(model: string, wordKey: string, sentence: string): string {
    return translationExactCacheKey(model, wordKey, sentence);
  }

  private wordFallbackKey(model: string, wordKey: string): string {
    return translationWordFallbackCacheKey(model, wordKey);
  }

  private load(): Map<string, LookupResult> {
    const map = new Map<string, LookupResult>();
    if (!this.storage) return map;
    let droppedCorrupted = false;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return map;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && typeof item[0] === 'string' && item[1] && typeof item[1] === 'object') {
            const val = item[1] as LookupResult;
            if (isCorruptedLookupResult(val)) {
              droppedCorrupted = true;
              continue;
            }
            map.set(item[0], val);
          }
        }
      }
    } catch {
      // ignore corrupted cache
    }
    if (droppedCorrupted) {
      try {
        this.storage.setItem(this.storageKey, JSON.stringify(Array.from(map.entries())));
      } catch {
        // ignore storage quota errors
      }
    }
    return map;
  }

  private touch(key: string, value: LookupResult): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  getExact(model: string, wordKey: string, sentence: string): LookupResult | undefined {
    const key = this.exactKey(model, wordKey, sentence);
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.touch(key, hit);
    return { ...hit };
  }

  getExactByKeys(model: string, wordKeys: string[], sentence: string): LookupResult | undefined {
    const seen = new Set<string>();
    for (const rawKey of wordKeys) {
      const normalized = rawKey.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      const hit = this.getExact(model, normalized, sentence);
      if (hit) return hit;
    }
    return undefined;
  }

  getWordFallback(model: string, wordKey: string): LookupResult | undefined {
    const key = this.wordFallbackKey(model, wordKey);
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.touch(key, hit);
    return { ...hit, context_zh: undefined };
  }

  set(model: string, wordKey: string, sentence: string, result: LookupResult): void {
    if (isCorruptedLookupResult(result)) return;
    const eKey = this.exactKey(model, wordKey, sentence);
    const wKey = this.wordFallbackKey(model, wordKey);
    const exactVal = { ...result };
    const fallbackVal = { ...result, context_zh: undefined };
    this.touch(eKey, exactVal);
    this.touch(wKey, fallbackVal);
    this.persist();
    if (this.onDeltaCallback) {
      this.onDeltaCallback({ [eKey]: exactVal, [wKey]: fallbackVal });
    }
  }

  setBatch(
    entries: Array<{
      model: string;
      wordKey: string;
      sentence: string;
      result: LookupResult;
      overwrite?: boolean;
    }>,
  ): number {
    let written = 0;
    const delta: Record<string, LookupResult> = {};
    for (const entry of entries) {
      if (isCorruptedLookupResult(entry.result)) continue;
      const wordKey = entry.wordKey.trim().toLowerCase();
      if (!wordKey) continue;
      const eKey = this.exactKey(entry.model, wordKey, entry.sentence);
      if (!entry.overwrite && this.map.has(eKey)) {
        continue;
      }
      const exactVal = { ...entry.result };
      this.touch(eKey, exactVal);
      delta[eKey] = exactVal;
      const wKey = this.wordFallbackKey(entry.model, wordKey);
      if (entry.overwrite || !this.map.has(wKey)) {
        const fallbackVal = { ...entry.result, context_zh: undefined };
        this.touch(wKey, fallbackVal);
        delta[wKey] = fallbackVal;
      }
      written += 1;
    }
    if (written > 0) {
      this.persist();
      if (this.onDeltaCallback) {
        this.onDeltaCallback(delta);
      }
    }
    return written;
  }

  deleteExact(model: string, wordKey: string, sentence: string): void {
    const eKey = this.exactKey(model, wordKey, sentence);
    if (this.map.delete(eKey)) {
      this.persist();
    }
  }

  clear(): void {
    this.map.clear();
  }

  setOnPersist(cb: ((entries: Record<string, LookupResult>) => void) | null): void {
    this.onPersistCallback = cb;
  }

  setOnDelta(cb: ((upserts: Record<string, LookupResult>) => void) | null): void {
    this.onDeltaCallback = cb;
  }

  importEntries(entries: Record<string, LookupResult>): void {
    if (!entries || typeof entries !== 'object') return;
    let changed = false;
    for (const [k, val] of Object.entries(entries)) {
      if (!k || !val || typeof val !== 'object') continue;
      if (isCorruptedLookupResult(val)) continue;
      if (!this.map.has(k)) {
        this.touch(k, val);
        changed = true;
      }
    }
    if (changed) {
      this.persist(false);
    }
  }

  exportEntries(): Record<string, LookupResult> {
    const out: Record<string, LookupResult> = {};
    for (const [k, v] of this.map.entries()) {
      out[k] = v;
    }
    return out;
  }

  private persist(notifyExternal = true): void {
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(Array.from(this.map.entries())));
    } catch {
      // ignore storage quota errors
    }
    if (notifyExternal && this.onPersistCallback) {
      this.onPersistCallback(this.exportEntries());
    }
  }

  deleteByWord(wordKey: string): void {
    const normalized = wordKey.trim().toLowerCase();
    if (!normalized) return;
    let changed = false;
    for (const key of Array.from(this.map.keys())) {
      const parts = key.split('|');
      if (parts.length >= 3 && parts[2] === normalized) {
        this.map.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.persist();
    }
  }
}

export function vocabAiCacheFromLookup(
  result: LookupResult,
  model?: string,
  existing?: VocabAiCache,
): VocabAiCache {
  return {
    meaning_zh: result.meaning_zh.trim(),
    ...(result.context_zh?.trim() ? { context_zh: result.context_zh.trim() } : {}),
    ...(result.plain_zh?.trim() ? { plain_zh: result.plain_zh.trim() } : {}),
    ...(result.alternatives && result.alternatives.length > 0
      ? { alternatives: result.alternatives }
      : {}),
    ...(result.synonyms && result.synonyms.length > 0 ? { synonyms: result.synonyms } : {}),
    ...(result.example_en?.trim() ? { example_en: result.example_en.trim() } : {}),
    ...(result.phonetic?.trim() ? { phonetic: result.phonetic.trim() } : {}),
    ...(result.pos?.trim() ? { pos: result.pos.trim() } : {}),
    ...(model?.trim() ? { model: model.trim() } : {}),
    cached_at: new Date().toISOString(),
    ...(existing?.synonym_card ? { synonym_card: existing.synonym_card } : {}),
  };
}

export function buildLookupFromVocabAiCache(
  base: LookupResult,
  entry: VocabEntry,
  sentence = '',
): LookupResult | null {
  const cache = entry.ai_cache;
  if (!cache || !cache.meaning_zh.trim()) return null;
  if (isCorruptedTranslationText(cache.meaning_zh) || isCorruptedTranslationText(cache.context_zh)) {
    return null;
  }
  const cleanEntryMeaning = isCorruptedTranslationText(entry.meaning_zh)
    ? ''
    : entry.meaning_zh.trim();

  const normSentence = sentence.trim().replace(/\s+/g, ' ').toLowerCase();
  const normEntryContext = (entry.context || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const sameContext = !normSentence || (Boolean(normEntryContext) && normSentence === normEntryContext);

  const cachedAsLookup: LookupResult = {
    word: entry.word,
    surface: base.surface || entry.word,
    phonetic: cache.phonetic || entry.phonetic || base.phonetic,
    pos: cache.pos || entry.pos || base.pos,
    meaning_zh: cleanEntryMeaning || cache.meaning_zh.trim(),
    ...(sameContext && cache.context_zh ? { context_zh: cache.context_zh } : {}),
    ...(cache.plain_zh ? { plain_zh: cache.plain_zh } : {}),
    ...(cache.alternatives ? { alternatives: cache.alternatives } : {}),
    ...(cache.synonyms ? { synonyms: cache.synonyms } : {}),
    ...(cache.example_en ? { example_en: cache.example_en } : {}),
    source: 'api',
    found: true,
  };

  return mergeLookupEnrichment(base, cachedAsLookup);
}
