import type {
  VocabAiCache,
  VocabEntry,
  VocabSynonymCardCache,
} from '../types/studyhub.ts';
import { getDueReviewWords, normalizeWordKey } from './vocabLogic.ts';
import { isCorruptedTranslationText } from './translationCache.ts';

export interface SynonymHighlightSegment {
  text: string;
  isTarget: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在共享英文句子中精确标出当前同义词（或其在句中的屈折/时态变形）所在位置，
 * 返回分片数组，便于只对目标词套用 <mark>，其余词保留 InteractiveText 点词查询能力。
 */
export function buildSynonymHighlightSegments(
  sentence: string,
  word: string,
  formInSentence?: string,
): SynonymHighlightSegment[] {
  const cleanSentence = sentence || '';
  if (!cleanSentence) return [];

  const candidateForm = (formInSentence || '').trim();
  const candidateWord = (word || '').trim();

  if (candidateForm) {
    const escapedForm = escapeRegExp(candidateForm);
    const formRegex = new RegExp(`(?<![A-Za-z0-9'])(${escapedForm})(?![A-Za-z0-9'])`, 'gi');
    const parts = cleanSentence.split(formRegex);
    if (parts.length > 1) {
      return parts
        .map((text, idx) => ({ text, isTarget: idx % 2 === 1 }))
        .filter((seg) => seg.text.length > 0);
    }
  }

  if (candidateWord) {
    const escapedWord = escapeRegExp(candidateWord);
    const wordRegex = new RegExp(
      `(?<![A-Za-z0-9'])(${escapedWord}(?:s|es|ed|ing|'s|’s|')?)(?![A-Za-z0-9'])`,
      'gi',
    );
    const parts = cleanSentence.split(wordRegex);
    if (parts.length > 1) {
      return parts
        .map((text, idx) => ({ text, isTarget: idx % 2 === 1 }))
        .filter((seg) => seg.text.length > 0);
    }
  }

  return [{ text: cleanSentence, isTarget: false }];
}

/**
 * 判断词条是否已缓存有效且未损坏的 3 行同义词对比卡片
 */
export function hasValidSynonymCard(entry?: VocabEntry | null): boolean {
  const card = entry?.ai_cache?.synonym_card;
  if (!card || !Array.isArray(card.items)) return false;
  if (
    isCorruptedTranslationText(card.shared_meaning_zh) ||
    isCorruptedTranslationText(card.shared_sentence_zh)
  ) {
    return false;
  }
  const validItems = card.items.filter(
    (item) =>
      Boolean(item?.word?.trim()) &&
      Boolean(item?.sentence_en?.trim()) &&
      !isCorruptedTranslationText(item.sentence_en) &&
      !isCorruptedTranslationText(item.nuance_zh),
  );
  return validItems.length >= 2;
}

/**
 * 将新生成的同义词复习卡写入词条的 ai_cache，同时自动把同义词合并进 ai_cache.synonyms，
 * 使标准艾宾浩斯复习卡与单词库也能同步受益。
 */
export function mergeSynonymCardIntoAiCache(
  entry: VocabEntry,
  card: VocabSynonymCardCache,
): VocabAiCache {
  const existingCache = entry.ai_cache;
  const targetKey = normalizeWordKey(entry.word);
  const mergedSynonyms: string[] = [];
  const seen = new Set<string>();

  const pushSyn = (raw?: string) => {
    const trimmed = (raw || '').trim();
    if (!trimmed) return;
    const key = normalizeWordKey(trimmed);
    if (!key || key === targetKey || seen.has(key)) return;
    seen.add(key);
    if (mergedSynonyms.length < 6) {
      mergedSynonyms.push(trimmed);
    }
  };

  for (const item of card.items) {
    if (!item.is_target) {
      pushSyn(item.word);
    }
  }
  for (const existingSyn of existingCache?.synonyms || []) {
    pushSyn(existingSyn);
  }

  return {
    meaning_zh: (existingCache?.meaning_zh || entry.meaning_zh || card.shared_meaning_zh || '').trim(),
    ...(existingCache?.context_zh ? { context_zh: existingCache.context_zh } : {}),
    ...(existingCache?.plain_zh ? { plain_zh: existingCache.plain_zh } : {}),
    ...(existingCache?.alternatives && existingCache.alternatives.length > 0
      ? { alternatives: existingCache.alternatives }
      : {}),
    ...(mergedSynonyms.length > 0 ? { synonyms: mergedSynonyms } : {}),
    ...(existingCache?.example_en ? { example_en: existingCache.example_en } : {}),
    ...(existingCache?.phonetic || entry.phonetic
      ? { phonetic: existingCache?.phonetic || entry.phonetic }
      : {}),
    ...(existingCache?.pos || entry.pos ? { pos: existingCache?.pos || entry.pos } : {}),
    ...(card.model || existingCache?.model ? { model: card.model || existingCache?.model } : {}),
    cached_at: new Date().toISOString(),
    synonym_card: card,
  };
}

/**
 * 获取同义词复习卡队列：
 * - 'due': 仅返回今天到期的「学习中」单词
 * - 'all_learning': 到期词排最前，随后按查询次数与添加时间倒序排列其余「学习中」单词
 */
export function getSynonymReviewQueue(
  words: VocabEntry[],
  scope: 'due' | 'all_learning',
  todayYmd: string,
): VocabEntry[] {
  const due = getDueReviewWords(words, todayYmd);
  if (scope === 'due') {
    return due;
  }
  const dueIds = new Set(due.map((w) => w.id));
  const remaining = words
    .filter((w) => w.status === 'learning' && !dueIds.has(w.id))
    .sort((a, b) => {
      if (b.lookup_count !== a.lookup_count) {
        return b.lookup_count - a.lookup_count;
      }
      return b.added_at.localeCompare(a.added_at);
    });
  return [...due, ...remaining];
}
