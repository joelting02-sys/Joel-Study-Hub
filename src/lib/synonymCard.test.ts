import assert from 'node:assert/strict';
import test from 'node:test';
import type { VocabEntry, VocabSynonymCardCache } from '../types/studyhub.ts';
import {
  buildShuffledSynonymChoices,
  buildSynonymHighlightSegments,
  getMissingSynonymGenerationQueue,
  getSynonymReviewQueue,
  hasValidSynonymCard,
  mergeSynonymCardIntoAiCache,
} from './synonymCard.ts';

function makeEntry(overrides: Partial<VocabEntry> & { id: string; word: string }): VocabEntry {
  return {
    meaning_zh: '测试释义',
    phonetic: 'test',
    pos: 'v.',
    context: 'Sample context sentence.',
    source: 'BO',
    subject: 'BO',
    status: 'learning',
    added_at: '2026-12-01T00:00:00Z',
    learned_at: null,
    lookup_count: 1,
    review: {
      next_review: '2026-12-10',
      interval_days: 1,
    },
    ...overrides,
  };
}

test('buildSynonymHighlightSegments highlights inflected or exact target form without breaking surrounding words', () => {
  const segs = buildSynonymHighlightSegments(
    'The manager mitigated supply chain risks yesterday.',
    'mitigate',
    'mitigated',
  );
  assert.deepEqual(segs, [
    { text: 'The manager ', isTarget: false },
    { text: 'mitigated', isTarget: true },
    { text: ' supply chain risks yesterday.', isTarget: false },
  ]);

  const fallbackSegs = buildSynonymHighlightSegments(
    'Firms alleviate costs over time.',
    'alleviate',
  );
  assert.deepEqual(fallbackSegs, [
    { text: 'Firms ', isTarget: false },
    { text: 'alleviate', isTarget: true },
    { text: ' costs over time.', isTarget: false },
  ]);
});

test('hasValidSynonymCard validates items count and rejects corrupted JSON fragments', () => {
  const validCard: VocabSynonymCardCache = {
    shared_meaning_zh: '缓解、减轻',
    shared_sentence_zh: '新政策将缓解成本压力。',
    items: [
      {
        word: 'mitigate',
        sentence_en: 'The policy will mitigate cost pressure.',
        nuance_zh: '缓解负面影响',
        is_target: true,
      },
      {
        word: 'alleviate',
        sentence_en: 'The policy will alleviate cost pressure.',
        nuance_zh: '减轻痛苦或压力',
        is_target: false,
      },
    ],
    generated_at: '2026-12-10T01:00:00Z',
  };

  assert.equal(hasValidSynonymCard(makeEntry({ id: '1', word: 'mitigate', ai_cache: { meaning_zh: '缓解', cached_at: '2026-12-10T01:00:00Z', synonym_card: validCard } })), true);
  assert.equal(hasValidSynonymCard(makeEntry({ id: '2', word: 'mitigate', ai_cache: { meaning_zh: '缓解', cached_at: '2026-12-10T01:00:00Z', synonym_card: { ...validCard, shared_meaning_zh: '{"meaning_zh":' } } })), false);
  assert.equal(hasValidSynonymCard(makeEntry({ id: '3', word: 'mitigate' })), false);
});

test('mergeSynonymCardIntoAiCache preserves existing fields and merges non-target synonyms', () => {
  const entry = makeEntry({
    id: '1',
    word: 'mitigate',
    ai_cache: {
      meaning_zh: '缓解',
      plain_zh: '让坏事没那么严重',
      synonyms: ['lessen'],
      cached_at: '2026-12-09T00:00:00Z',
    },
  });
  const card: VocabSynonymCardCache = {
    shared_meaning_zh: '缓解、减轻',
    shared_sentence_zh: '新措施将缓解风险。',
    items: [
      { word: 'mitigate', sentence_en: 'Measures mitigate risk.', nuance_zh: '缓解风险', is_target: true },
      { word: 'alleviate', sentence_en: 'Measures alleviate risk.', nuance_zh: '减轻负担', is_target: false },
      { word: 'ease', sentence_en: 'Measures ease risk.', nuance_zh: '缓和压力', is_target: false },
    ],
    model: 'deepseek-chat',
    generated_at: '2026-12-10T01:00:00Z',
  };

  const merged = mergeSynonymCardIntoAiCache(entry, card);
  assert.equal(merged.plain_zh, '让坏事没那么严重');
  assert.deepEqual(merged.synonyms, ['alleviate', 'ease', 'lessen']);
  assert.equal(merged.synonym_card?.items.length, 3);
  assert.equal(merged.model, 'deepseek-chat');
});

test('getSynonymReviewQueue orders due words before remaining learning words', () => {
  const words = [
    makeEntry({
      id: 'due-1',
      word: 'mitigate',
      review: { next_review: '2026-12-09', interval_days: 1 },
      lookup_count: 1,
    }),
    makeEntry({
      id: 'future-high',
      word: 'leverage',
      review: { next_review: '2026-12-15', interval_days: 7 },
      lookup_count: 5,
    }),
    makeEntry({
      id: 'learned-1',
      word: 'revenue',
      status: 'learned',
      review: { next_review: '2026-12-01', interval_days: 15 },
    }),
  ];

  assert.deepEqual(
    getSynonymReviewQueue(words, 'due', '2026-12-10').map((w) => w.id),
    ['due-1'],
  );
  assert.deepEqual(
    getSynonymReviewQueue(words, 'all_learning', '2026-12-10').map((w) => w.id),
    ['due-1', 'future-high'],
  );
});

test('buildSynonymHighlightSegments falls back to cloze inflection matching when formInSentence is omitted', () => {
  const segs = buildSynonymHighlightSegments(
    'Leasing commercial equipment preserves cash flow.',
    'lease',
  );
  assert.deepEqual(segs, [
    { text: 'Leasing', isTarget: true },
    { text: ' commercial equipment preserves cash flow.', isTarget: false },
  ]);
});

test('buildShuffledSynonymChoices deterministically shuffles items without trivial 0-1-2 identity order', () => {
  const items = [
    { word: 'mitigate', sentence_en: 'Measures mitigate risk.', nuance_zh: '缓解风险', is_target: true },
    { word: 'alleviate', sentence_en: 'Measures alleviate risk.', nuance_zh: '减轻负担', is_target: false },
    { word: 'ease', sentence_en: 'Measures ease risk.', nuance_zh: '缓和压力', is_target: false },
  ];

  const first = buildShuffledSynonymChoices(items, 'card-1|mitigate');
  const second = buildShuffledSynonymChoices(items, 'card-1|mitigate');
  assert.deepEqual(first, second);
  assert.equal(first.length, 3);
  assert.deepEqual(
    [...first.map((c) => c.itemIndex)].sort((a, b) => a - b),
    [0, 1, 2],
  );
  assert.notDeepEqual(
    first.map((c) => c.itemIndex),
    [0, 1, 2],
  );
  for (const choice of first) {
    assert.equal(choice.word, items[choice.itemIndex].word);
  }
});

test('getMissingSynonymGenerationQueue prioritizes uncached learning words by lookup_count descending', () => {
  const validCard: VocabSynonymCardCache = {
    shared_meaning_zh: '多样性',
    shared_sentence_zh: '多元化可分散风险。',
    items: [
      { word: 'cached', sentence_en: 'Cached item one.', nuance_zh: '释义1', is_target: true },
      { word: 'stored', sentence_en: 'Stored item two.', nuance_zh: '释义2', is_target: false },
    ],
    generated_at: '2026-12-10T01:00:00Z',
  };

  const words = [
    makeEntry({
      id: 'low-due',
      word: 'routine',
      lookup_count: 1,
      review: { next_review: '2026-12-01', interval_days: 1 },
    }),
    makeEntry({
      id: 'venture',
      word: 'venture',
      lookup_count: 4,
      review: { next_review: '2026-12-12', interval_days: 3 },
    }),
    makeEntry({
      id: 'prescriptive',
      word: 'prescriptive analytics',
      lookup_count: 9,
      review: { next_review: '2026-12-15', interval_days: 7 },
    }),
    makeEntry({
      id: 'diversification',
      word: 'diversification',
      lookup_count: 6,
      review: { next_review: '2026-12-10', interval_days: 1 },
    }),
    makeEntry({
      id: 'already-cached',
      word: 'cached',
      lookup_count: 20,
      ai_cache: { meaning_zh: '已缓存', cached_at: '2026-12-10T01:00:00Z', synonym_card: validCard },
    }),
    makeEntry({
      id: 'learned-high',
      word: 'revenue',
      status: 'learned',
      lookup_count: 15,
    }),
  ];

  assert.deepEqual(
    getMissingSynonymGenerationQueue(words).map((w) => w.id),
    ['prescriptive', 'diversification', 'venture', 'low-due'],
  );

  assert.deepEqual(
    getMissingSynonymGenerationQueue(words, new Set(['prescriptive'])).map((w) => w.id),
    ['diversification', 'venture', 'low-due'],
  );
});
