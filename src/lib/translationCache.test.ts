import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLookupFromVocabAiCache,
  isBasicStopWord,
  isCorruptedLookupResult,
  isCorruptedTranslationText,
  LEGACY_TRANSLATION_CACHE_KEY,
  mergeVocabIntoLocalLookup,
  PersistentTranslationCache,
  shouldSkipAutoApiLookup,
  translationExactCacheKey,
  translationWordFallbackCacheKey,
  vocabAiCacheFromLookup,
  type StorageLike,
} from './translationCache';
import { formatPhoneticDisplay, inferTypoCorrection, mergeLookupEnrichment } from './lookupHelpers';
import type { LookupResult, VocabEntry } from '../types/studyhub';

function createMemoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v);
    },
  };
}

test('isBasicStopWord and shouldSkipAutoApiLookup fast-path function words', () => {
  assert.equal(isBasicStopWord('the'), true);
  assert.equal(isBasicStopWord('With,'), true);
  assert.equal(isBasicStopWord('amortization'), false);
  assert.equal(isBasicStopWord('supply chain'), false);

  const ecdictThe: LookupResult = {
    word: 'the',
    surface: 'the',
    phonetic: 'ðə',
    pos: 'art.',
    meaning_zh: '这；那',
    source: 'ecdict',
    found: true,
  };
  const ecdictAmortize: LookupResult = {
    word: 'amortize',
    surface: 'amortizing',
    phonetic: 'ˈæmərtaɪz',
    pos: 'v.',
    meaning_zh: '摊销',
    source: 'ecdict',
    found: true,
  };
  const notFoundRes: LookupResult = {
    word: 'xyz',
    surface: 'xyz',
    phonetic: '',
    pos: '',
    meaning_zh: '',
    source: 'not_found',
    found: false,
  };

  assert.equal(shouldSkipAutoApiLookup('the', ecdictThe, 'always_api'), true);
  assert.equal(shouldSkipAutoApiLookup('amortizing', ecdictAmortize, 'always_api'), false);
  assert.equal(shouldSkipAutoApiLookup('amortizing', ecdictAmortize, 'auto_fallback'), true);
  assert.equal(shouldSkipAutoApiLookup('xyz', notFoundRes, 'auto_fallback'), false);
  assert.equal(shouldSkipAutoApiLookup('xyz', notFoundRes, 'manual'), true);
});

test('mergeVocabIntoLocalLookup enriches missing phonetics and prioritizes vocab meaning', () => {
  const vocabEntry: VocabEntry = {
    id: '1',
    word: 'protest',
    meaning_zh: '抗议活动；公开反对',
    phonetic: 'n. /ˈprəʊtest/ · v. /prəˈtest/',
    pos: 'n. / v.',
    context: 'Street protests stopped businesses.',
    source: 'Lesson 10',
    subject: 'ES',
    status: 'learning',
    added_at: '2026-11-26T00:00:00Z',
    learned_at: null,
    lookup_count: 2,
    review: { next_review: '2026-11-27', interval_days: 1 },
  };

  const ecdictNoPhonetic: LookupResult = {
    word: 'protest',
    surface: 'protests',
    phonetic: '',
    pos: 'n.',
    meaning_zh: '抗议；断言',
    alternatives: ['反对'],
    source: 'ecdict',
    found: true,
  };

  const merged = mergeVocabIntoLocalLookup(ecdictNoPhonetic, vocabEntry);
  assert.equal(merged.phonetic, 'n. /ˈprəʊtest/ · v. /prəˈtest/');
  assert.equal(merged.meaning_zh, '抗议活动；公开反对');
  assert.ok(merged.alternatives?.includes('抗议'));
  assert.ok(merged.alternatives?.includes('反对'));

  const glossaryHit: LookupResult = {
    word: 'protest',
    surface: 'protest',
    phonetic: '',
    pos: '术语',
    meaning_zh: '示威抗议',
    source: 'glossary',
    found: true,
  };
  const mergedGlossary = mergeVocabIntoLocalLookup(glossaryHit, vocabEntry);
  assert.equal(mergedGlossary.meaning_zh, '示威抗议');
  assert.equal(mergedGlossary.phonetic, 'n. /ˈprəʊtest/ · v. /prəˈtest/');
});

test('formatPhoneticDisplay prevents double slashes', () => {
  assert.equal(formatPhoneticDisplay('ˈsteɪkhəʊldə(r)'), '/ˈsteɪkhəʊldə(r)/');
  assert.equal(formatPhoneticDisplay('/ˌeɪviˈeɪʃn/'), '/ˌeɪviˈeɪʃn/');
  assert.equal(formatPhoneticDisplay('n. /ˈprəʊtest/ · v. /prəˈtest/'), 'n. /ˈprəʊtest/ · v. /prəˈtest/');
  assert.equal(formatPhoneticDisplay(''), '');
});

test('PersistentTranslationCache persists across instances, isolates models, and strips stale context_zh on word fallback', () => {
  const storage = createMemoryStorage();
  const cache1 = new PersistentTranslationCache(storage, 'test_cache', 10);

  const sample: LookupResult = {
    word: 'margin',
    surface: 'margin',
    phonetic: 'ˈmɑːdʒɪn',
    pos: 'n.',
    context_zh: '利润率',
    meaning_zh: '利润率；边缘；保证金',
    source: 'api',
    found: true,
  };

  cache1.set('model-a', 'margin', 'Profit margin improved this quarter.', sample);

  // Simulate app restart
  const cache2 = new PersistentTranslationCache(storage, 'test_cache', 10);
  const exact = cache2.getExact('model-a', 'margin', 'Profit margin improved this quarter.');
  assert.equal(exact?.context_zh, '利润率');

  const fallback = cache2.getWordFallback('model-a', 'margin');
  assert.equal(fallback?.meaning_zh, '利润率；边缘；保证金');
  assert.equal(fallback?.context_zh, undefined);

  assert.equal(cache2.getExact('model-b', 'margin', 'Profit margin improved this quarter.'), undefined);

  cache2.deleteExact('model-a', 'margin', 'Profit margin improved this quarter.');
  assert.equal(cache2.getExact('model-a', 'margin', 'Profit margin improved this quarter.'), undefined);
});

test('inferTypoCorrection detects misspelled inputs while skipping valid inflections', () => {
  assert.equal(inferTypoCorrection('stakholder', 'stakeholder', false), 'stakholder');
  assert.equal(inferTypoCorrection('stakeholders', 'stakeholder', false), undefined);
  assert.equal(inferTypoCorrection('stakeholder', 'stakeholder', true), undefined);
  assert.equal(inferTypoCorrection('uses', 'use', false), undefined);
  assert.equal(inferTypoCorrection('used', 'use', false), undefined);
  assert.equal(inferTypoCorrection('using', 'use', false), undefined);
  assert.equal(inferTypoCorrection('companies', 'company', false), undefined);
  assert.equal(inferTypoCorrection('running', 'run', false), undefined);
  assert.equal(inferTypoCorrection('stopped', 'stop', false), undefined);
  assert.equal(inferTypoCorrection('bigger', 'big', false), undefined);
  assert.equal(inferTypoCorrection('leaves', 'leaf', false), undefined);
  assert.equal(inferTypoCorrection('lying', 'lie', false), undefined);

  const baseNotFound: LookupResult = {
    word: 'stakholder',
    surface: 'stakholder',
    phonetic: '',
    pos: '',
    meaning_zh: '',
    source: 'not_found',
    suggestions: ['stakeholder'],
    found: false,
  };
  const apiCorrected: LookupResult = {
    word: 'stakeholder',
    surface: 'stakholder',
    phonetic: 'ˈsteɪkhəʊldə(r)',
    pos: 'n.',
    meaning_zh: '利益相关者',
    correctedFrom: 'stakholder',
    source: 'api',
    found: true,
  };
  const merged = mergeLookupEnrichment(baseNotFound, apiCorrected);
  assert.equal(merged.correctedFrom, 'stakholder');
  assert.equal(merged.suggestions, undefined);

  const baseFoundInflection: LookupResult = {
    word: 'use',
    surface: 'uses',
    phonetic: 'juːz',
    pos: 'v.',
    meaning_zh: '使用',
    lemmaNote: 'uses → use',
    source: 'ecdict',
    found: true,
  };
  const apiFalseCorrection: LookupResult = {
    word: 'use',
    surface: 'uses',
    phonetic: 'juːz',
    pos: 'v.',
    meaning_zh: '使用；利用',
    correctedFrom: 'uses',
    source: 'api',
    found: true,
  };
  const mergedInflection = mergeLookupEnrichment(baseFoundInflection, apiFalseCorrection);
  assert.equal(mergedInflection.correctedFrom, undefined);
  assert.equal(mergedInflection.lemmaNote, 'uses → use');

  const baseMissingInflection: LookupResult = {
    word: 'uses',
    surface: 'uses',
    phonetic: '',
    pos: '',
    meaning_zh: '',
    source: 'not_found',
    found: false,
  };
  const mergedMissingInflection = mergeLookupEnrichment(baseMissingInflection, apiFalseCorrection);
  assert.equal(mergedMissingInflection.correctedFrom, undefined);
  assert.equal(mergedMissingInflection.lemmaNote, 'uses → use');
});

test('deleteByWord purges all entries for a deleted word and vocab ai_cache helpers preserve permanent cache', () => {
  const storage = createMemoryStorage();
  const cache = new PersistentTranslationCache(storage, 'test_purge', 20);
  const sample: LookupResult = {
    word: 'liquidity',
    surface: 'liquidity',
    phonetic: 'lɪˈkwɪdəti',
    pos: 'n.',
    context_zh: '资产流动性',
    example_en: 'Banks must maintain sufficient liquidity.',
    meaning_zh: '流动性；变现能力',
    plain_zh: '资产快速换成现金的能力',
    alternatives: ['变现能力'],
    synonyms: ['cash flow'],
    source: 'api',
    found: true,
  };
  cache.set('model-a', 'liquidity', 'High liquidity reduces risk.', sample);
  assert.ok(cache.getExact('model-a', 'liquidity', 'High liquidity reduces risk.'));

  cache.deleteByWord('liquidity');
  assert.equal(cache.getExact('model-a', 'liquidity', 'High liquidity reduces risk.'), undefined);
  assert.equal(cache.getWordFallback('model-a', 'liquidity'), undefined);

  const aiCache = vocabAiCacheFromLookup(sample, 'model-a');
  const entry: VocabEntry = {
    id: 'v-1',
    word: 'liquidity',
    meaning_zh: '流动性；变现能力',
    phonetic: 'lɪˈkwɪdəti',
    pos: 'n.',
    context: 'High liquidity reduces risk.',
    source: 'Quiz',
    subject: 'BO',
    status: 'learning',
    added_at: '2026-11-27T00:00:00Z',
    learned_at: null,
    lookup_count: 1,
    review: { next_review: '2026-11-28', interval_days: 1 },
    ai_cache: aiCache,
  };

  const baseLocal: LookupResult = {
    word: 'liquidity',
    surface: 'liquidity',
    phonetic: '',
    pos: '',
    meaning_zh: '流动性；变现能力',
    source: 'ecdict',
    found: true,
  };

  const sameCtx = buildLookupFromVocabAiCache(baseLocal, entry, 'High liquidity reduces risk.');
  assert.equal(sameCtx?.context_zh, '资产流动性');
  assert.equal(sameCtx?.plain_zh, '资产快速换成现金的能力');

  const diffCtx = buildLookupFromVocabAiCache(baseLocal, entry, 'Another sentence entirely.');
  assert.equal(diffCtx?.context_zh, undefined);
  assert.equal(diffCtx?.plain_zh, '资产快速换成现金的能力');
});

test('PersistentTranslationCache and buildLookupFromVocabAiCache reject and purge corrupted JSON fragments', () => {
  const brokenRaw = '{"word":"subsidiary","phonetic":"səbˈsɪdiəri","p';
  assert.equal(isCorruptedTranslationText(brokenRaw), true);
  assert.equal(isCorruptedTranslationText('子公司；附属公司'), false);

  const storage = createMemoryStorage();
  storage.setItem(
    'test_corrupt',
    JSON.stringify([
      [
        'e|m|subsidiary|',
        { word: 'subsidiary', surface: 'subsidiary', phonetic: '', pos: '', meaning_zh: brokenRaw, source: 'api', found: true },
      ],
      [
        'e|m|margin|',
        { word: 'margin', surface: 'margin', phonetic: '', pos: '', meaning_zh: '利润率', source: 'api', found: true },
      ],
    ]),
  );

  const cache = new PersistentTranslationCache(storage, 'test_corrupt', 10);
  assert.equal(cache.getExact('m', 'subsidiary', ''), undefined);
  assert.equal(cache.getExact('m', 'margin', '')?.meaning_zh, '利润率');

  const brokenLookup: LookupResult = {
    word: 'subsidiary',
    surface: 'subsidiary',
    phonetic: '',
    pos: '',
    meaning_zh: brokenRaw,
    source: 'api',
    found: true,
  };
  assert.equal(isCorruptedLookupResult(brokenLookup), true);
  cache.set('m', 'subsidiary', '', brokenLookup);
  assert.equal(cache.getExact('m', 'subsidiary', ''), undefined);

  const poisonedEntry: VocabEntry = {
    id: 'v-bad',
    word: 'subsidiary',
    meaning_zh: '子公司',
    phonetic: '',
    pos: '',
    context: '',
    source: 'Quiz',
    subject: 'BE',
    status: 'learning',
    added_at: '2026-11-28T00:00:00Z',
    learned_at: null,
    lookup_count: 1,
    review: { next_review: '2026-11-28', interval_days: 1 },
    ai_cache: {
      meaning_zh: brokenRaw,
      cached_at: '2026-11-28T00:00:00Z',
    },
  };
  assert.equal(
    buildLookupFromVocabAiCache(
      { word: 'subsidiary', surface: 'subsidiary', phonetic: '', pos: '', meaning_zh: '子公司', source: 'ecdict', found: true },
      poisonedEntry,
    ),
    null,
  );
});

test('PersistentTranslationCache importEntries and exportEntries filter corrupted entries for permanent file sync', () => {
  const storage = createMemoryStorage();
  const cache = new PersistentTranslationCache(storage, 'test_file_sync', 10000);
  cache.importEntries({
    'e|m|good|': {
      word: 'good',
      surface: 'good',
      phonetic: 'ɡʊd',
      pos: 'adj.',
      meaning_zh: '好的',
      source: 'api',
      found: true,
    },
    'e|m|bad|': {
      word: 'bad',
      surface: 'bad',
      phonetic: '',
      pos: '',
      meaning_zh: '{"word":"bad","p',
      source: 'api',
      found: true,
    },
  });
  const exported = cache.exportEntries();
  assert.equal(exported['e|m|good|']?.meaning_zh, '好的');
  assert.equal(exported['e|m|bad|'], undefined);
});

test('PersistentTranslationCache setBatch persists once and respects overwrite flag and getExactByKeys', () => {
  const storage = createMemoryStorage();
  const cache = new PersistentTranslationCache(storage, 'test_batch', 50);
  let persistCalls = 0;
  cache.setOnPersist(() => {
    persistCalls += 1;
  });

  const firstRes: LookupResult = {
    word: 'retain',
    surface: 'retaining',
    phonetic: 'rɪˈteɪn',
    pos: 'v.',
    meaning_zh: '保留；留住',
    synonyms: ['keep', 'preserve'],
    source: 'api',
    found: true,
  };
  const secondRes: LookupResult = {
    ...firstRes,
    meaning_zh: '留存；维持（手动重译）',
  };

  const written1 = cache.setBatch([
    { model: 'm1', wordKey: 'retaining', sentence: 'Retaining talent matters.', result: firstRes },
    { model: 'm1', wordKey: 'retain', sentence: 'Retaining talent matters.', result: firstRes },
  ]);
  assert.equal(written1, 2);
  assert.equal(persistCalls, 1);

  const writtenSkip = cache.setBatch([
    {
      model: 'm1',
      wordKey: 'retain',
      sentence: 'Retaining talent matters.',
      result: secondRes,
      overwrite: false,
    },
  ]);
  assert.equal(writtenSkip, 0);
  assert.equal(persistCalls, 1);
  assert.equal(
    cache.getExactByKeys('m1', ['missing', 'retain'], 'Retaining talent matters.')?.meaning_zh,
    '保留；留住',
  );

  const writtenOverwrite = cache.setBatch([
    {
      model: 'm1',
      wordKey: 'retain',
      sentence: 'Retaining talent matters.',
      result: secondRes,
      overwrite: true,
    },
  ]);
  assert.equal(writtenOverwrite, 1);
  assert.equal(persistCalls, 2);
  assert.equal(
    cache.getExactByKeys('m1', ['retain'], 'Retaining talent matters.')?.meaning_zh,
    '留存；维持（手动重译）',
  );
});

test('PersistentTranslationCache L1 null-storage mode emits delta-only upserts, caps LRU on importEntries, and clears cleanly', () => {
  assert.equal(LEGACY_TRANSLATION_CACHE_KEY, 'studyhub_ai_translate_cache_v4');
  const cache = new PersistentTranslationCache(null, LEGACY_TRANSLATION_CACHE_KEY, 3);

  let persistCalls = 0;
  const deltas: Array<Record<string, LookupResult>> = [];
  cache.setOnPersist(() => {
    persistCalls += 1;
  });
  cache.setOnDelta((upserts) => {
    deltas.push(upserts);
  });

  // importEntries must NOT trigger onPersist or onDelta, and must cap at maxEntries=3
  cache.importEntries({
    [translationExactCacheKey('m1', 'alpha', 's1')]: {
      word: 'alpha',
      surface: 'alpha',
      phonetic: '',
      pos: 'n.',
      meaning_zh: '阿尔法',
      source: 'api',
      found: true,
    },
    [translationExactCacheKey('m1', 'beta', 's2')]: {
      word: 'beta',
      surface: 'beta',
      phonetic: '',
      pos: 'n.',
      meaning_zh: '贝塔',
      source: 'api',
      found: true,
    },
    [translationExactCacheKey('m1', 'gamma', 's3')]: {
      word: 'gamma',
      surface: 'gamma',
      phonetic: '',
      pos: 'n.',
      meaning_zh: '伽马',
      source: 'api',
      found: true,
    },
    [translationWordFallbackCacheKey('m1', 'delta')]: {
      word: 'delta',
      surface: 'delta',
      phonetic: '',
      pos: 'n.',
      meaning_zh: '德尔塔',
      source: 'api',
      found: true,
    },
  });
  assert.equal(persistCalls, 0);
  assert.equal(deltas.length, 0);
  assert.equal(Object.keys(cache.exportEntries()).length, 3);
  assert.equal(cache.getExact('m1', 'alpha', 's1'), undefined);
  assert.equal(cache.getWordFallback('m1', 'delta')?.meaning_zh, '德尔塔');

  // setBatch emits only the newly written delta keys
  cache.setBatch([
    {
      model: 'm1',
      wordKey: 'epsilon',
      sentence: 'Epsilon test.',
      result: {
        word: 'epsilon',
        surface: 'epsilon',
        phonetic: '',
        pos: 'n.',
        meaning_zh: '艾普西隆',
        source: 'api',
        found: true,
      },
    },
  ]);
  assert.equal(persistCalls, 1);
  assert.equal(deltas.length, 1);
  assert.deepEqual(Object.keys(deltas[0]).sort(), [
    translationExactCacheKey('m1', 'epsilon', 'Epsilon test.'),
    translationWordFallbackCacheKey('m1', 'epsilon'),
  ].sort());

  cache.clear();
  assert.deepEqual(cache.exportEntries(), {});
});
