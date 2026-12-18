import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addOrIncrementVocab,
  buildClozeOptions,
  buildVocabLookupMap,
  calculateNextReview,
  collectSortedSubjects,
  exportVocabToMarkdown,
  filterAndSortVocab,
  findVocabEntryForWord,
  getDueReviewWords,
  getReviewStageInfo,
  markWordStatus,
  mergeInboxWords,
  normalizeWordKey,
  resolveBestClozeSentence,
  splitSentenceForCloze,
} from './vocabLogic';

test('addOrIncrementVocab avoids duplicates and increments lookup_count', () => {
  const now = new Date('2026-11-21T10:00:00Z');
  const first = addOrIncrementVocab(
    [],
    {
      word: 'bargaining power',
      meaning_zh: '议价能力',
      context: 'Suppliers have strong bargaining power.',
      source: 'ICT 4113 · Q1',
      subject: 'ICT',
    },
    { now, idFactory: () => 'id-1' },
  );

  assert.equal(first.isNew, true);
  assert.equal(first.words.length, 1);
  assert.equal(first.entry.lookup_count, 1);
  assert.equal(first.entry.status, 'learning');
  assert.equal(first.entry.review.interval_days, 1);

  const second = addOrIncrementVocab(
    first.words,
    {
      word: 'Bargaining Power',
      meaning_zh: '议价能力',
      context: 'Another sentence.',
      source: 'ICT 4113 · Q2',
      subject: 'ICT',
    },
    { now, idFactory: () => 'id-2' },
  );

  assert.equal(second.isNew, false);
  assert.equal(second.words.length, 1);
  assert.equal(second.entry.id, 'id-1');
  assert.equal(second.entry.lookup_count, 2);
});

test('calculateNextReview follows 1 -> 3 -> 7 -> 15 and resets to 1 when forgotten', () => {
  assert.deepEqual(calculateNextReview(1, true, '2026-11-21'), {
    interval_days: 3,
    next_review: '2026-11-24',
  });
  assert.deepEqual(calculateNextReview(3, true, '2026-11-24'), {
    interval_days: 7,
    next_review: '2026-12-01',
  });
  assert.deepEqual(calculateNextReview(7, true, '2026-12-01'), {
    interval_days: 15,
    next_review: '2026-12-16',
  });
  assert.deepEqual(calculateNextReview(15, true, '2026-12-16'), {
    interval_days: 15,
    next_review: '2026-12-31',
  });
  assert.deepEqual(calculateNextReview(7, false, '2026-12-01'), {
    interval_days: 1,
    next_review: '2026-12-02',
  });

  assert.deepEqual(getReviewStageInfo(1), { stage: 1, totalStages: 4, isFinalStage: false });
  assert.deepEqual(getReviewStageInfo(3), { stage: 2, totalStages: 4, isFinalStage: false });
  assert.deepEqual(getReviewStageInfo(7), { stage: 3, totalStages: 4, isFinalStage: false });
  assert.deepEqual(getReviewStageInfo(15), { stage: 4, totalStages: 4, isFinalStage: true });
});

test('learned words never appear in due review list', () => {
  const now = new Date('2026-11-20T08:00:00Z');
  const { words: w1 } = addOrIncrementVocab(
    [],
    { word: 'scalability', meaning_zh: '可扩展性', subject: 'ICT' },
    { now, idFactory: () => 'id-1' },
  );
  const { words: w2 } = addOrIncrementVocab(
    w1,
    { word: 'elasticity', meaning_zh: '弹性', subject: 'BE' },
    { now, idFactory: () => 'id-2' },
  );

  // Both have next_review = 2026-11-21, so both due on 2026-11-21
  assert.equal(getDueReviewWords(w2, '2026-11-21').length, 2);

  // Mark id-1 as learned -> only id-2 should remain in review
  const updated = markWordStatus(w2, 'id-1', 'learned', now);
  const due = getDueReviewWords(updated, '2026-11-21');
  assert.equal(due.length, 1);
  assert.equal(due[0].id, 'id-2');
});

test('mergeInboxWords deduplicates existing words and adds new ones as learning', () => {
  const now = new Date('2026-11-21T08:00:00Z');
  const { words: initial } = addOrIncrementVocab(
    [],
    { word: 'hybrid cloud', meaning_zh: '混合云', subject: 'ICT' },
    { now, idFactory: () => 'id-1' },
  );

  const merged = mergeInboxWords(
    initial,
    [
      { word: 'Hybrid Cloud', meaning_zh: '重复词', subject: 'ICT' },
      { word: 'switching costs', meaning_zh: '转换成本', subject: 'ICT', context: 'High switching costs lock in customers.' },
    ],
    { now, idFactory: () => 'id-2' },
  );

  assert.equal(merged.addedCount, 1);
  assert.equal(merged.words.length, 2);
  assert.equal(merged.words.find((w) => w.word === 'switching costs')?.status, 'learning');
});

test('filterAndSortVocab supports subject filter and sorting by lookup_count', () => {
  const t1 = new Date('2026-11-20T10:00:00Z');
  const t2 = new Date('2026-11-21T10:00:00Z');
  let list = addOrIncrementVocab([], { word: 'alpha', meaning_zh: '甲', subject: 'ICT' }, { now: t1, idFactory: () => '1' }).words;
  list = addOrIncrementVocab(list, { word: 'alpha', meaning_zh: '甲', subject: 'ICT' }, { now: t1 }).words;
  list = addOrIncrementVocab(list, { word: 'beta', meaning_zh: '乙', subject: 'ICT' }, { now: t2, idFactory: () => '2' }).words;
  list = addOrIncrementVocab(list, { word: 'gamma', meaning_zh: '丙', subject: 'BE' }, { now: t2, idFactory: () => '3' }).words;

  const sorted = filterAndSortVocab(list, {
    status: 'learning',
    subject: 'ICT',
    search: '',
    sortBy: 'lookup_desc',
  });

  assert.equal(sorted.length, 2);
  assert.equal(sorted[0].word, 'alpha');
  assert.equal(sorted[0].lookup_count, 2);
});

test('exportVocabToMarkdown produces clean Markdown table', () => {
  const { words } = addOrIncrementVocab(
    [],
    {
      word: 'hybrid cloud',
      meaning_zh: '混合云',
      context: 'A hybrid cloud links private & public clouds.',
      subject: 'ICT',
    },
    { now: new Date('2026-11-21T10:00:00Z'), idFactory: () => '1' },
  );
  const md = exportVocabToMarkdown(words);
  assert.match(md, /\| 单词 \| 中文 \| 原句 \| 科目 \| 状态 \|/);
  assert.match(md, /\| hybrid cloud \| 混合云 \| A hybrid cloud links private & public clouds\. \| ICT \| 学习中 \|/);
});

test('findVocabEntryForWord matches exact keys and common English inflections', () => {
  const now = new Date('2026-12-05T10:00:00Z');
  let words: ReturnType<typeof addOrIncrementVocab>['words'] = [];
  for (const w of ['prevent', 'concentrate', 'disparity', 'study', 'stop', 'run', 'focus']) {
    words = addOrIncrementVocab(words, { word: w, meaning_zh: w }, { now, idFactory: () => w }).words;
  }
  const map = new Map(words.map((w) => [normalizeWordKey(w.word), w]));

  assert.equal(findVocabEntryForWord('Preventing', map)?.word, 'prevent');
  assert.equal(findVocabEntryForWord('Concentrating', map)?.word, 'concentrate');
  assert.equal(findVocabEntryForWord('disparities', map)?.word, 'disparity');
  assert.equal(findVocabEntryForWord('studied', map)?.word, 'study');
  assert.equal(findVocabEntryForWord('stopped', map)?.word, 'stop');
  assert.equal(findVocabEntryForWord('running', map)?.word, 'run');
  assert.equal(findVocabEntryForWord('focuses', map)?.word, 'focus');
  assert.equal(findVocabEntryForWord('prevent', map)?.word, 'prevent');
  assert.equal(findVocabEntryForWord('unknownword', map), undefined);
});

test('collectSortedSubjects deduplicates, sorts courses alphabetically, and places fallbacks last', () => {
  assert.deepEqual(
    collectSortedSubjects([
      '其他',
      'Information Systems & Organisations',
      '未分类',
      'Business English',
      '  Business English  ',
      'Entrepreneurship Skills',
      '',
      null,
      undefined,
      'Business Organisations',
    ]),
    [
      'Business English',
      'Business Organisations',
      'Entrepreneurship Skills',
      'Information Systems & Organisations',
      '其他',
      '未分类',
    ],
  );

  assert.deepEqual(collectSortedSubjects(['ICT'], { includeOther: true }), ['ICT', '其他']);
});

test('findVocabEntryForWord handles phrases, hyphens, irregulars, and surface aliases without overriding exact entries', () => {
  const now = new Date('2026-12-07T10:00:00Z');
  let words: ReturnType<typeof addOrIncrementVocab>['words'] = [];
  for (const w of ['oblige', 'pay', 'criterion', 'undertake', 'fixed asset', 'switching cost', 'co-founder']) {
    words = addOrIncrementVocab(words, { word: w, meaning_zh: w }, { now, idFactory: () => w }).words;
  }

  const map = buildVocabLookupMap(words, [
    { surface: 'obligates', word: 'oblige' },
    { surface: 'pay', word: 'undertake' }, // must NOT override exact 'pay'
  ]);

  assert.equal(findVocabEntryForWord('obligates', map)?.word, 'oblige');
  assert.equal(findVocabEntryForWord('pay', map)?.word, 'pay');
  assert.equal(findVocabEntryForWord('paid', map)?.word, 'pay');
  assert.equal(findVocabEntryForWord('criteria', map)?.word, 'criterion');
  assert.equal(findVocabEntryForWord('undertook', map)?.word, 'undertake');
  assert.equal(findVocabEntryForWord('fixed assets', map)?.word, 'fixed asset');
  assert.equal(findVocabEntryForWord('switching costs', map)?.word, 'switching cost');
  assert.equal(findVocabEntryForWord('co-founders', map)?.word, 'co-founder');
});

test('getDueReviewWords prioritizes higher lookup_count first, tie-broken by next_review ascending', () => {
  const mk = (
    id: string,
    word: string,
    lookupCount: number,
    nextReview: string,
    status: 'learning' | 'learned' = 'learning',
  ) => ({
    id,
    word,
    meaning_zh: word,
    phonetic: '',
    pos: 'n.',
    context: '',
    source: 'Quiz',
    subject: 'ICT',
    status,
    added_at: '2026-11-01T00:00:00Z',
    learned_at: status === 'learned' ? '2026-11-05T00:00:00Z' : null,
    lookup_count: lookupCount,
    review: { next_review: nextReview, interval_days: 1 },
  });

  const list = [
    mk('a', 'alpha', 1, '2026-11-18'),
    mk('b', 'beta', 4, '2026-11-21'),
    mk('c', 'gamma', 4, '2026-11-19'),
    mk('d', 'delta', 2, '2026-11-20'),
    mk('e', 'future', 9, '2026-11-25'),
    mk('f', 'mastered', 10, '2026-11-10', 'learned'),
  ];

  const due = getDueReviewWords(list, '2026-11-21');
  assert.deepEqual(
    due.map((w) => w.id),
    ['c', 'b', 'd', 'a'],
  );
});

test('splitSentenceForCloze matches exact words, inflections, dropped-e, y->ies/ied, oblige/obligates, and phrases', () => {
  const cases: Array<[string, string, string]> = [
    ['Leasing equipment reduces upfront capital expenditure.', 'lease', 'Leasing'],
    ['Concentrating resources on core markets improves efficiency.', 'concentrate', 'Concentrating'],
    ['The contract obligates both parties to maintain confidentiality.', 'oblige', 'obligates'],
    ['Regional disparities widened during the downturn.', 'disparity', 'disparities'],
    ['Researchers studied consumer retention across three regions.', 'study', 'studied'],
    ['This initiative is primarily aimed at enterprise clients.', 'primary', 'primarily'],
    ['The vendor paid the penalty on schedule.', 'pay', 'paid'],
    ['High switching costs deter customers from leaving.', 'switching cost', 'switching costs'],
    ['The co-founders signed the shareholder agreement.', 'co-founder', 'co-founders'],
    ['Outsourcing refers to delegating internal tasks externally.', 'refer to', 'refers to'],
  ];

  for (const [sentence, target, expectedMatched] of cases) {
    const res = splitSentenceForCloze(sentence, target);
    assert.ok(res, `Expected match for "${target}" in "${sentence}"`);
    assert.equal(res.matched, expectedMatched);
    assert.equal(`${res.before}${res.matched}${res.after}`, sentence);
  }

  assert.equal(splitSentenceForCloze('Supply chain agility matters.', 'monopoly'), null);
});

test('resolveBestClozeSentence prefers full context, skips short/colon truncations, and falls back to synonym_card then example_en', () => {
  const baseCard = {
    id: 'w1',
    word: 'mitigate',
    meaning_zh: '缓解；减轻',
    phonetic: '',
    pos: 'v.',
    context: 'Short context:',
    source: 'Quiz',
    subject: 'Business Organisations',
    status: 'learning' as const,
    added_at: '2026-12-01T00:00:00Z',
    learned_at: null,
    lookup_count: 3,
    review: { next_review: '2026-12-02', interval_days: 1 },
    ai_cache: {
      meaning_zh: '缓解；减轻',
      cached_at: '2026-12-01T00:00:00Z',
      example_en: 'Diversification helps firms mitigate financial risk during downturns.',
      synonym_card: {
        shared_meaning_zh: '缓解',
        shared_sentence_zh: '新措施将缓解供应链风险。',
        generated_at: '2026-12-01T00:00:00Z',
        items: [
          {
            word: 'alleviate',
            sentence_en: 'The new measure will alleviate supply chain risk.',
            nuance_zh: '减轻痛苦',
            is_target: false,
          },
          {
            word: 'mitigate',
            sentence_en: 'The new measure will mitigate supply chain risk.',
            nuance_zh: '正式缓解风险',
            is_target: true,
          },
        ],
      },
    },
  };

  // Context ends with ":" and has < 6 words -> falls back to synonym_card target item
  const fromSyn = resolveBestClozeSentence(baseCard);
  assert.ok(fromSyn);
  assert.equal(fromSyn.sentence, 'The new measure will mitigate supply chain risk.');
  assert.equal(fromSyn.matched, 'mitigate');

  // Remove synonym_card -> falls back to ai_cache.example_en
  const fromExample = resolveBestClozeSentence({
    ...baseCard,
    ai_cache: { ...baseCard.ai_cache, synonym_card: undefined },
  });
  assert.ok(fromExample);
  assert.equal(fromExample.sentence, baseCard.ai_cache.example_en);
  assert.equal(fromExample.matched, 'mitigate');

  // Good >=6-word context takes top priority over synonym_card
  const fullContext = 'Firms diversify suppliers to mitigate unexpected operational disruptions.';
  const fromContext = resolveBestClozeSentence({
    ...baseCard,
    context: fullContext,
  });
  assert.ok(fromContext);
  assert.equal(fromContext.sentence, fullContext);
  assert.equal(fromContext.matched, 'mitigate');

  // No usable sentence anywhere -> null
  assert.equal(
    resolveBestClozeSentence({
      ...baseCard,
      context: 'mitigate',
      ai_cache: undefined,
    }),
    null,
  );
});

test('buildClozeOptions returns deterministic options, excludes synonyms, prefers same subject/POS, and handles tiny pools', () => {
  const mk = (id: string, word: string, pos: string, subject: string, synonyms?: string[]) => ({
    id,
    word,
    meaning_zh: word,
    phonetic: '',
    pos,
    context: '',
    source: 'Quiz',
    subject,
    status: 'learning' as const,
    added_at: '2026-12-01T00:00:00Z',
    learned_at: null,
    lookup_count: 1,
    review: { next_review: '2026-12-02', interval_days: 1 },
    ...(synonyms ? { ai_cache: { meaning_zh: word, synonyms, cached_at: '2026-12-01T00:00:00Z' } } : {}),
  });

  const target = mk('t1', 'mitigate', 'v.', 'Business', ['alleviate', 'ease']);
  const pool = [
    target,
    mk('s1', 'alleviate', 'v.', 'Business'),
    mk('s2', 'ease', 'v.', 'Business'),
    mk('d1', 'allocate', 'v.', 'Business'),
    mk('d2', 'regulate', 'v.', 'Business'),
    mk('d3', 'diversify', 'v.', 'Business'),
    mk('o1', 'warehouse', 'n.', 'ICT'),
  ];

  const opts1 = buildClozeOptions(target, pool, 4);
  const opts2 = buildClozeOptions(target, pool, 4);
  assert.deepEqual(opts1, opts2);
  assert.equal(opts1.length, 4);
  assert.ok(opts1.includes('mitigate'));
  assert.ok(!opts1.includes('alleviate'));
  assert.ok(!opts1.includes('ease'));
  assert.ok(opts1.includes('allocate'));
  assert.ok(opts1.includes('regulate'));
  assert.ok(opts1.includes('diversify'));

  // Tiny pool falls back cleanly to academic pool
  const tinyOpts = buildClozeOptions(target, [target], 4);
  assert.equal(tinyOpts.length, 4);
  assert.equal(new Set(tinyOpts.map((x) => x.toLowerCase())).size, 4);
  assert.ok(tinyOpts.includes('mitigate'));
  assert.ok(!tinyOpts.includes('alleviate'));
});

test('addOrIncrementVocab backfills weak context/source/subject, pulls due date on relookup, and demotes learned words', () => {
  const day1 = new Date('2026-12-01T10:00:00Z');
  const day5 = new Date('2026-12-05T10:00:00Z');

  // 1. Existing learning word with future next_review (interval 7), bare-word context, empty source, 未分类 subject
  const initial = [
    {
      id: 'w-init',
      word: 'initiative',
      meaning_zh: '举措',
      phonetic: '',
      pos: 'n.',
      context: 'initiative',
      source: '',
      subject: '未分类',
      status: 'learning' as const,
      added_at: '2026-12-01T10:00:00Z',
      learned_at: null,
      lookup_count: 1,
      review: { next_review: '2026-12-12', interval_days: 7 },
    },
  ];

  const relooked = addOrIncrementVocab(
    initial,
    {
      word: 'Initiative',
      meaning_zh: '举措',
      context: 'Which force is this initiative primarily designed to address in the market?',
      source: 'ICT Quiz Q3',
      subject: 'Information Systems',
    },
    { now: day5 },
  );

  assert.equal(relooked.isNew, false);
  assert.equal(relooked.entry.lookup_count, 2);
  assert.equal(
    relooked.entry.context,
    'Which force is this initiative primarily designed to address in the market?',
  );
  assert.equal(relooked.entry.source, 'ICT Quiz Q3');
  assert.equal(relooked.entry.subject, 'Information Systems');
  assert.equal(relooked.entry.review.next_review, '2026-12-05');
  assert.equal(relooked.entry.review.interval_days, 3);

  // 2. Existing good >=6-word context must NOT be overwritten on subsequent lookup
  const relookedAgain = addOrIncrementVocab(
    relooked.words,
    {
      word: 'initiative',
      meaning_zh: '举措',
      context: 'Another completely different sentence with more than six words here.',
    },
    { now: day5 },
  );
  assert.equal(
    relookedAgain.entry.context,
    'Which force is this initiative primarily designed to address in the market?',
  );

  // 3. Learned word re-looked-up gets demoted back to learning with interval 1 & due today
  const learnedWords = markWordStatus(relooked.words, 'w-init', 'learned', day1);
  const demoted = addOrIncrementVocab(
    learnedWords,
    { word: 'initiative', meaning_zh: '举措' },
    { now: day5 },
  );
  assert.equal(demoted.entry.status, 'learning');
  assert.equal(demoted.entry.learned_at, null);
  assert.equal(demoted.entry.review.interval_days, 1);
  assert.equal(demoted.entry.review.next_review, '2026-12-05');

  // 4. Opting out via pullDueOnRelookup: false leaves learned status & review untouched
  const keptLearned = addOrIncrementVocab(
    learnedWords,
    { word: 'initiative', meaning_zh: '举措' },
    { now: day5, pullDueOnRelookup: false },
  );
  assert.equal(keptLearned.entry.status, 'learned');
  assert.equal(keptLearned.entry.lookup_count, 3);
});
