import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lookupWord } from './dictionary.ts';
import { mergeLookupEnrichment, shouldIgnoreHoverLookup } from './lookupHelpers.ts';
import {
  buildCacheSeedsFromPageAnalysis,
  buildLookupFromPageAnalysis,
  buildOfflineSentenceSkeleton,
  chunkBlocksForPageAnalysis,
  extractBlockTargetWords,
  extractLocalProperNounPhrases,
  getShortInlineGloss,
  isCompleteRichLookup,
  isConjunctionMergedPhrase,
  LEGACY_PAGE_ANALYSIS_CACHE_KEY,
  pageAnalysisCacheKey,
  patchPageBlockAnalysis,
  PersistentPageAnalysisCache,
  resolveSentenceSkeleton,
  sanitizePageBlockAnalysis,
  SKELETON_ROLE_META,
} from './pageAnalysis.ts';
import { PersistentTranslationCache } from './translationCache.ts';
import {
  extractCustomSelectionRange,
  extractPhraseWords,
  segmentEnglishText,
  splitPhraseHighlightParts,
  splitPhraseSelectableRuns,
} from './textTokenize.ts';
import { findVocabEntryForWord, normalizeWordKey } from './vocabLogic.ts';
import { analyzePageTextWithApi, parsePageAnalysisPayload, saveTranslationConfig } from '../../server/translator.ts';
import type { PageBlockAnalysis, VocabEntry } from '../types/studyhub.ts';

test('extractLocalProperNounPhrases detects Porter\'s Five Forces and avoids false positives', () => {
  const stem =
    "A coffee shop chain introduces a digital rewards program where customers collect points to earn free beverages and customized discounts. Which of Porter's Five Forces is this initiative primarily designed to address by reducing customer brand switching?";
  const phrases = extractLocalProperNounPhrases(stem);
  assert.deepEqual(phrases, ["Porter's Five Forces"]);

  const multi =
    'Within the Value Chain Model, Customer Relationship Management integrates with Dr. Navaratnam guidelines and Sdn. Bhd. rules.';
  const multiPhrases = extractLocalProperNounPhrases(multi);
  assert.ok(multiPhrases.includes('Value Chain Model'));
  assert.ok(multiPhrases.includes('Customer Relationship Management'));
  assert.ok(multiPhrases.includes('Dr. Navaratnam'));
  assert.ok(multiPhrases.includes('Sdn. Bhd.'));

  const titleCaseHeading = 'Understanding Competitive Advantage Through Strategic Information Systems';
  assert.deepEqual(extractLocalProperNounPhrases(titleCaseHeading), []);
});

test('segmentEnglishText groups AI phrases, respects glossary priority, and handles curly apostrophes', () => {
  const stem =
    "A coffee shop chain introduces a digital rewards program. Which of Porter’s Five Forces is this initiative primarily designed to address by reducing customer brand switching?";
  const segments = segmentEnglishText(
    stem,
    { 'digital rewards program': '数字积分奖励计划' },
    ["Porter's Five Forces", 'coffee shop chain', 'digital rewards program', 'customer brand switching'],
  );

  const glossarySegs = segments.filter((s) => s.type === 'glossary');
  const phraseSegs = segments.filter((s) => s.type === 'phrase');

  assert.equal(glossarySegs.length, 1);
  assert.equal(glossarySegs[0].text, 'digital rewards program');

  assert.deepEqual(
    phraseSegs.map((s) => s.text),
    ['coffee shop chain', 'Porter’s Five Forces', 'customer brand switching'],
  );
  assert.equal(phraseSegs[1].phraseKey, "Porter's Five Forces");
});

test('buildLookupFromPageAnalysis resolves phrases and words with ECDICT phonetic enrichment', () => {
  const analysis: PageBlockAnalysis = sanitizePageBlockAnalysis(
    {
      id: 'b0',
      translation_zh: '这项举措主要针对波特五力中的哪一项，通过降低客户品牌转换率来实现？',
      phrases: [
        {
          text: "Porter's Five Forces",
          meaning_zh: '波特五力模型',
          pos: '术语',
          plain_zh: '行业竞争的五种力量',
        },
      ],
      words: [
        {
          surface: 'reducing',
          lemma: 'reduce',
          meaning_zh: '降低；减少',
          pos: 'v.',
          plain_zh: '让……变少',
        },
      ],
    },
    "Which of Porter's Five Forces is this initiative primarily designed to address by reducing customer brand switching?",
  );

  const phraseHit = buildLookupFromPageAnalysis(
    analysis,
    "Porter's Five Forces",
    "Porter's Five Forces",
  );
  assert.ok(phraseHit);
  assert.equal(phraseHit.word, "Porter's Five Forces");
  assert.equal(phraseHit.meaning_zh, '波特五力模型');
  assert.equal(phraseHit.plain_zh, '行业竞争的五种力量');
  assert.match(phraseHit.context_zh || '', /波特五力/);

  const wordHit = buildLookupFromPageAnalysis(analysis, 'reducing');
  assert.ok(wordHit);
  assert.equal(wordHit.word, 'reduce');
  assert.equal(wordHit.lemmaNote, 'reducing → reduce');

  const localBase = lookupWord('reducing');
  const merged = mergeLookupEnrichment(localBase, wordHit);
  assert.equal(merged.meaning_zh, '降低；减少');
  assert.ok(merged.phonetic.length > 0);
});

test('getShortInlineGloss trims multi-sense meanings concisely for ruby annotations', () => {
  assert.equal(getShortInlineGloss('降低；减少；缩减'), '降低');
  assert.equal(getShortInlineGloss('波特五力模型（行业竞争分析框架）'), '波特五力模型');
  assert.equal(getShortInlineGloss('非常长的一个专业商业术语解释内容'), '非常长的一个专业商…');
});

test('PersistentPageAnalysisCache normalizes whitespace/apostrophes, isolates models, and evicts LRU', () => {
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  const cache = new PersistentPageAnalysisCache(storage, 'test_page_cache', 2);
  cache.set('model-a', "Which of Porter's Five Forces?", {
    id: 'b0',
    translation_zh: '波特五力中的哪一项？',
    phrases: [{ text: "Porter's Five Forces", meaning_zh: '波特五力模型' }],
    words: [],
  });

  const hit = cache.get('model-a', '  Which of   Porter’s Five Forces? ');
  assert.ok(hit);
  assert.equal(hit.phrases.length, 1);
  assert.equal(cache.get('model-b', "Which of Porter's Five Forces?"), undefined);

  cache.set('model-a', 'Second sentence', {
    id: 'b1',
    translation_zh: '第二句',
    phrases: [],
    words: [],
  });
  cache.set('model-a', 'Third sentence', {
    id: 'b2',
    translation_zh: '第三句',
    phrases: [],
    words: [],
  });

  // LRU max=2 should have evicted first entry
  assert.equal(cache.get('model-a', "Which of Porter's Five Forces?"), undefined);
  assert.ok(cache.get('model-a', 'Second sentence'));
  assert.ok(cache.get('model-a', 'Third sentence'));
});

test('parsePageAnalysisPayload validates phrases against source and analyzePageTextWithApi rejects dedicated models', async () => {
  const parsed = parsePageAnalysisPayload(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              blocks: [
                {
                  id: 'b0',
                  zh: '一家连锁咖啡店推出了数字积分奖励计划。',
                  phrases: [
                    { t: 'coffee shop chain', m: '连锁咖啡店', pos: 'n.' },
                    { t: 'digital rewards program', m: '数字积分奖励计划', pos: 'n.' },
                    { t: 'hallucinated phrase', m: '幻觉词组' },
                    { t: 'A coffee shop chain introduces a digital', m: '超长七词' },
                  ],
                  words: [{ s: 'introduces', w: 'introduce', m: '推出；引入', pos: 'v.' }],
                },
              ],
            }),
          },
        },
      ],
    },
    [{ id: 'b0', text: 'A coffee shop chain introduces a digital rewards program.' }],
    'auto/deepseek-v4.1-flash',
  );

  assert.equal(parsed.blocks.length, 1);
  assert.deepEqual(
    parsed.blocks[0].phrases.map((p) => p.text),
    ['coffee shop chain', 'digital rewards program'],
  );
  assert.equal(parsed.blocks[0].words.length, 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studyhub-page-dedicated-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  try {
    saveTranslationConfig(
      {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiKey: 'test-key',
        model: 'doubao-seed-translation-250915',
      },
      cfgPath,
    );

    await assert.rejects(
      () =>
        analyzePageTextWithApi(
          { blocks: [{ id: 'b0', text: "Porter's Five Forces" }] },
          {},
          fetch,
          cfgPath,
        ),
      /纯直译模型/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractPhraseWords splits phrases into unique constituent words and resolves sub-words from block analysis', () => {
  assert.deepEqual(extractPhraseWords('warehouse employees'), ['warehouse', 'employees']);
  assert.deepEqual(extractPhraseWords("Porter's Five Forces"), ["Porter's", 'Five', 'Forces']);
  assert.deepEqual(extractPhraseWords('peer to peer'), ['peer', 'to']);
  assert.deepEqual(extractPhraseWords('e-commerce'), ['e-commerce']);
  assert.deepEqual(extractPhraseWords('initiative'), ['initiative']);
  assert.deepEqual(extractPhraseWords(''), []);

  const analysis: PageBlockAnalysis = sanitizePageBlockAnalysis(
    {
      id: 'b0',
      translation_zh: '招募并培训仓库员工。',
      phrases: [
        {
          text: 'warehouse employees',
          meaning_zh: '仓库员工',
          pos: 'n.',
          plain_zh: '仓库人员',
        },
      ],
      words: [
        {
          surface: 'warehouse',
          lemma: 'warehouse',
          meaning_zh: '仓库；货栈',
          pos: 'n.',
          plain_zh: '存货的地方',
        },
        {
          surface: 'employees',
          lemma: 'employee',
          meaning_zh: '员工；雇员',
          pos: 'n.',
          plain_zh: '打工的人',
        },
      ],
    },
    'Recruit and train warehouse employees.',
  );

  const phraseHit = buildLookupFromPageAnalysis(analysis, 'warehouse employees', 'warehouse employees');
  assert.ok(phraseHit);
  assert.equal(phraseHit.meaning_zh, '仓库员工');

  const firstSub = buildLookupFromPageAnalysis(analysis, 'warehouse');
  assert.ok(firstSub);
  assert.equal(firstSub.word, 'warehouse');
  assert.equal(firstSub.meaning_zh, '仓库；货栈');

  const secondSub = buildLookupFromPageAnalysis(analysis, 'employees');
  assert.ok(secondSub);
  assert.equal(secondSub.word, 'employee');
  assert.equal(secondSub.meaning_zh, '员工；雇员');
});

test('extractBlockTargetWords, chunkBlocksForPageAnalysis, rich fields, cache seeding & patching work end-to-end', () => {
  const stem =
    "Within the Value Chain Model, warehouse employees handle order shipping and Porter's Five Forces.";
  const targets = extractBlockTargetWords(stem);
  assert.ok(targets.includes('Within'));
  assert.ok(targets.includes('warehouse'));
  assert.ok(targets.includes('employees'));
  assert.ok(!targets.some((w) => w.toLowerCase() === 'the' || w.toLowerCase() === 'and'));

  const chunks = chunkBlocksForPageAnalysis(
    [
      { raw: 'A'.repeat(120) },
      { raw: 'B'.repeat(120) },
      { raw: 'C'.repeat(300) },
      { raw: 'D'.repeat(50) },
    ],
    260,
    2,
  );
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, 2);
  assert.equal(chunks[1].length, 1);
  assert.equal(chunks[2].length, 1);

  const parsed = parsePageAnalysisPayload(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              blocks: [
                {
                  id: 'b0',
                  zh: '在价值链模型中，仓库员工负责订单发货和波特五力分析。',
                  phrases: [
                    {
                      t: 'warehouse employees',
                      ph: '/ˈwerhaʊs ɪmˈplɔɪiːz/',
                      pos: 'n.',
                      m: '仓库员工；仓储人员',
                      p: '仓库里干活的员工',
                      a: ['仓储员工', '库房工作人员'],
                      syn: ['warehouse staff', 'fulfillment workers'],
                    },
                  ],
                  words: [
                    {
                      s: 'employees',
                      w: 'employee',
                      ph: 'ɪmˈplɔɪiː',
                      pos: 'n.',
                      m: '员工；雇员',
                      p: '上班打工的人',
                      a: ['职员', '雇员'],
                      syn: ['worker', 'staff member'],
                    },
                    {
                      s: 'warehouse',
                      w: 'warehouse',
                      pos: 'n.',
                      m: '仓库',
                      p: '放货的地方',
                      a: ['货栈'],
                      syn: [],
                    },
                  ],
                },
              ],
            }),
          },
        },
      ],
    },
    [{ id: 'b0', text: stem }],
    'auto/deepseek-v4.1-flash',
  );

  const block = parsed.blocks[0];
  assert.equal(block.phrases[0].phonetic, 'ˈwerhaʊs ɪmˈplɔɪiːz');
  assert.deepEqual(block.phrases[0].synonyms, ['warehouse staff', 'fulfillment workers']);
  assert.deepEqual(block.words[0].synonyms, ['worker', 'staff member']);

  const phraseLookup = buildLookupFromPageAnalysis(block, 'warehouse employees', 'warehouse employees');
  assert.equal(isCompleteRichLookup(phraseLookup), true);

  const incompleteWordLookup = buildLookupFromPageAnalysis(block, 'warehouse');
  assert.equal(isCompleteRichLookup(incompleteWordLookup), false);

  const seeds = buildCacheSeedsFromPageAnalysis(stem, block);
  assert.ok(seeds.some((s) => s.wordKey === 'warehouse employees'));
  assert.ok(seeds.some((s) => s.wordKey === 'employees'));
  assert.ok(seeds.some((s) => s.wordKey === 'employee'));
  assert.equal(seeds.some((s) => s.wordKey === 'warehouse'), false);

  const mem = new Map<string, string>();
  const tCache = new PersistentTranslationCache(
    {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v);
      },
    },
    'test_seed_cache',
    100,
  );
  // Pre-existing manual regeneration should NOT be overwritten by overwrite: false
  tCache.set('auto/deepseek-v4.1-flash', 'employee', stem, {
    word: 'employee',
    surface: 'employees',
    phonetic: 'ɪmˈplɔɪiː',
    pos: 'n.',
    meaning_zh: '手动重译保留义项',
    synonyms: ['personnel'],
    source: 'api',
    found: true,
  });
  tCache.setBatch(
    seeds.map((s) => ({
      model: 'auto/deepseek-v4.1-flash',
      wordKey: s.wordKey,
      sentence: s.sentence,
      result: s.result,
      overwrite: false,
    })),
  );
  assert.equal(
    tCache.getExactByKeys('auto/deepseek-v4.1-flash', ['employee'], stem)?.meaning_zh,
    '手动重译保留义项',
  );
  assert.deepEqual(
    tCache.getExactByKeys('auto/deepseek-v4.1-flash', ['warehouse employees'], stem)?.synonyms,
    ['warehouse staff', 'fulfillment workers'],
  );

  const patched = patchPageBlockAnalysis(
    block,
    {
      word: 'warehouse',
      surface: 'warehouse',
      phonetic: 'ˈwerhaʊs',
      pos: 'n.',
      meaning_zh: '仓库；货栈',
      plain_zh: '存货的大库房',
      alternatives: ['货仓', '库房'],
      synonyms: ['depot', 'storage facility'],
      source: 'api',
      found: true,
    },
    'warehouse',
  );
  assert.deepEqual(patched.words.find((w) => w.surface === 'warehouse')?.synonyms, [
    'depot',
    'storage facility',
  ]);
});

test('splitPhraseHighlightParts highlights saved learning sub-words inside phrases without dropping phrase text', () => {
  const makeEntry = (word: string, status: 'learning' | 'learned'): VocabEntry => ({
    id: `id-${word}`,
    word,
    meaning_zh: '释义',
    phonetic: '',
    pos: '',
    context: '',
    source: 'test',
    subject: 'Business English',
    status,
    added_at: '2026-12-07T00:00:00Z',
    learned_at: status === 'learned' ? '2026-12-07T00:00:00Z' : null,
    lookup_count: 1,
    review: { next_review: '2026-12-08', interval_days: 1 },
  });

  const map = new Map<string, VocabEntry>([
    ['reward', makeEntry('reward', 'learning')],
    ['customer', makeEntry('customer', 'learning')],
    ['switch', makeEntry('switch', 'learning')],
    ['porter', makeEntry('porter', 'learning')],
    ['force', makeEntry('force', 'learning')],
    ['e-commerce', makeEntry('e-commerce', 'learning')],
    ['program', makeEntry('program', 'learned')],
  ]);

  const checkHighlight = (cleaned: string) =>
    findVocabEntryForWord(normalizeWordKey(cleaned), map)?.status === 'learning';

  // Single saved word ("reward") highlights "rewards", while "program" (learned) stays unhighlighted
  assert.deepEqual(splitPhraseHighlightParts('digital rewards program', checkHighlight), [
    { text: 'digital ', highlighted: false },
    { text: 'rewards', highlighted: true },
    { text: ' program', highlighted: false },
  ]);

  // Multiple saved words ("customer", "switch" -> "switching") inside one phrase
  assert.deepEqual(splitPhraseHighlightParts('customer brand switching', checkHighlight), [
    { text: 'customer', highlighted: true },
    { text: ' brand ', highlighted: false },
    { text: 'switching', highlighted: true },
  ]);

  // Possessive and plural forms inside proper noun phrase
  assert.deepEqual(splitPhraseHighlightParts("Porter's Five Forces", checkHighlight), [
    { text: "Porter's", highlighted: true },
    { text: ' Five ', highlighted: false },
    { text: 'Forces', highlighted: true },
  ]);

  // Hyphenated word inside phrase
  assert.deepEqual(splitPhraseHighlightParts('e-commerce platform', checkHighlight), [
    { text: 'e-commerce', highlighted: true },
    { text: ' platform', highlighted: false },
  ]);

  // No matching saved words yields single unhighlighted run
  assert.deepEqual(splitPhraseHighlightParts('supply chain agility', checkHighlight), [
    { text: 'supply chain agility', highlighted: false },
  ]);
});

test('isConjunctionMergedPhrase rejects and/or merged concepts while preserving fixed pairs', () => {
  assert.equal(isConjunctionMergedPhrase('Leasing and Hire Purchase'), true);
  assert.equal(isConjunctionMergedPhrase('Debt or Equity Financing'), true);
  assert.equal(isConjunctionMergedPhrase('Research and Development'), false);
  assert.equal(isConjunctionMergedPhrase('Supply and Demand'), false);
  assert.equal(isConjunctionMergedPhrase('Hire Purchase'), false);

  const sanitized = sanitizePageBlockAnalysis(
    {
      id: 'b0',
      translation_zh: '融资租赁与租购之间有什么区别？',
      phrases: [
        { text: 'Leasing and Hire Purchase', meaning_zh: '租赁与租购' },
        { text: 'Hire Purchase', meaning_zh: '租购；分期付款购买' },
        { text: 'Research and Development', meaning_zh: '研发' },
      ],
      words: [],
    },
    'What is the difference between Leasing and Hire Purchase in Research and Development?',
  );
  assert.deepEqual(
    sanitized.phrases.map((p) => p.text),
    ['Hire Purchase', 'Research and Development'],
  );
});

test('extractCustomSelectionRange and splitPhraseSelectableRuns support drag selection & saved sub-phrases', () => {
  const sentence = 'Compare (Leasing) and Hire Purchase!';
  // Forward drag across "Hire" (22..26) -> "Purchase" (27..35)
  const forward = extractCustomSelectionRange(sentence, 22, 26, 27, 35);
  assert.deepEqual(forward, { start: 22, end: 35, phrase: 'Hire Purchase' });

  // Reverse drag across "Purchase!" (27..36) -> "(Leasing)" (8..17)
  const reverse = extractCustomSelectionRange(sentence, 27, 36, 8, 17);
  assert.deepEqual(reverse, { start: 8, end: 36, phrase: 'Leasing) and Hire Purchase' });

  // Single-word selection strips surrounding punctuation
  const single = extractCustomSelectionRange(sentence, 8, 17, 8, 17);
  assert.deepEqual(single, { start: 8, end: 17, phrase: 'Leasing' });

  // Overlong or punctuation-only returns null
  assert.equal(extractCustomSelectionRange(sentence, 35, 36, 35, 36), null);
  assert.equal(extractCustomSelectionRange('a '.repeat(80), 0, 10, 140, 150), null);

  // Multi-word saved sub-phrase ("hire purchase") inside a phrase highlights both words while keeping atomic offsets
  const runs = splitPhraseSelectableRuns(
    'Leasing and Hire Purchase',
    10,
    (w) => w.toLowerCase() === 'leasing',
    ['hire purchase'],
  );
  assert.deepEqual(runs, [
    { text: 'Leasing', start: 10, end: 17, selectable: true, highlighted: true },
    { text: ' ', start: 17, end: 18, selectable: false, highlighted: false },
    { text: 'and', start: 18, end: 21, selectable: true, highlighted: false },
    { text: ' ', start: 21, end: 22, selectable: false, highlighted: false },
    { text: 'Hire', start: 22, end: 26, selectable: true, highlighted: true },
    { text: ' ', start: 26, end: 27, selectable: false, highlighted: true },
    { text: 'Purchase', start: 27, end: 35, selectable: true, highlighted: true },
  ]);
});

test('shouldIgnoreHoverLookup protects click/drag pinned popovers from hover hijack while deduplicating identical hovers', () => {
  const pinnedDrag = { openedBy: 'click' as const, triggerKey: 'Hire Purchase|Quiz|10|20' };
  // Hovering over any word (same or different) must NOT overwrite a click/drag pinned popover
  assert.equal(shouldIgnoreHoverLookup(pinnedDrag, 'hover', 'Leasing|Quiz|30|20'), true);
  assert.equal(shouldIgnoreHoverLookup(pinnedDrag, 'hover', 'Hire Purchase|Quiz|10|20'), true);
  // Explicit click always takes over
  assert.equal(shouldIgnoreHoverLookup(pinnedDrag, 'click', 'Leasing|Quiz|30|20'), false);

  const hoverLookup = { openedBy: 'hover' as const, triggerKey: 'Leasing|Quiz|30|20' };
  // Same hover target is ignored; moving to another word switches hover card; null allows hover
  assert.equal(shouldIgnoreHoverLookup(hoverLookup, 'hover', 'Leasing|Quiz|30|20'), true);
  assert.equal(shouldIgnoreHoverLookup(hoverLookup, 'hover', 'Purchase|Quiz|50|20'), false);
  assert.equal(shouldIgnoreHoverLookup(null, 'hover', 'Purchase|Quiz|50|20'), false);
});

test('PersistentPageAnalysisCache null-storage mode emits delta-only upserts, caps LRU on importEntries, and clears cleanly', () => {
  assert.equal(LEGACY_PAGE_ANALYSIS_CACHE_KEY, 'studyhub_page_analysis_cache_v1');
  const cache = new PersistentPageAnalysisCache(null, LEGACY_PAGE_ANALYSIS_CACHE_KEY, 2);

  let persistCalls = 0;
  const deltas: Array<Record<string, PageBlockAnalysis>> = [];
  cache.setOnPersist(() => {
    persistCalls += 1;
  });
  cache.setOnDelta((upserts) => {
    deltas.push(upserts);
  });

  const k1 = pageAnalysisCacheKey('m1', 'First block sentence.');
  const k2 = pageAnalysisCacheKey('m1', 'Second block sentence.');
  const k3 = pageAnalysisCacheKey('m1', 'Third block sentence.');
  cache.importEntries({
    [k1]: { id: 'b1', translation_zh: '第一句', phrases: [], words: [] },
    [k2]: { id: 'b2', translation_zh: '第二句', phrases: [], words: [] },
    [k3]: { id: 'b3', translation_zh: '第三句', phrases: [], words: [] },
  });
  assert.equal(persistCalls, 0);
  assert.equal(deltas.length, 0);
  assert.equal(Object.keys(cache.exportEntries()).length, 2);
  assert.equal(cache.get('m1', 'First block sentence.'), undefined);
  assert.equal(cache.get('m1', 'Third block sentence.')?.translation_zh, '第三句');

  cache.set('m1', 'Fourth block sentence.', {
    id: 'b4',
    translation_zh: '第四句',
    phrases: [],
    words: [],
  });
  assert.equal(persistCalls, 1);
  assert.equal(deltas.length, 1);
  assert.deepEqual(Object.keys(deltas[0]), [pageAnalysisCacheKey('m1', 'Fourth block sentence.')]);

  cache.clear();
  assert.deepEqual(cache.exportEntries(), {});
});

test('SKELETON_ROLE_META and buildOfflineSentenceSkeleton slice academic clauses and map valid grammar nodes', () => {
  for (const role of ['subject', 'verb', 'object', 'modifier', 'connector', 'aux'] as const) {
    assert.ok(SKELETON_ROLE_META[role].shortLabel.length > 0);
    assert.ok(SKELETON_ROLE_META[role].chipClass.length > 0);
  }
  assert.equal(SKELETON_ROLE_META.modifier.dim, true);

  // 1. Academic contrast & definition (whereas + refers to)
  const contrastSk = buildOfflineSentenceSkeleton(
    'Leasing refers to renting an asset for a fixed period, whereas hire purchase transfers ownership after the final payment.',
  );
  assert.equal(contrastSk.grammar_node_id, 'g4_academic_contrast');
  assert.ok(contrastSk.chunks.some((c) => c.role === 'connector' && c.text.toLowerCase() === 'whereas'));
  assert.match(contrastSk.core_en, /Leasing refers to renting an asset/i);

  // 2. Contrast with rather than
  const ratherSk = buildOfflineSentenceSkeleton(
    'Managers focus on long-term value creation rather than short-term quarterly profit.',
  );
  assert.equal(ratherSk.grammar_node_id, 'g4_academic_contrast');
  assert.ok(ratherSk.chunks.some((c) => c.role === 'connector' && /rather than/i.test(c.text)));

  // 3. Participle adverbial (by + V-ing and , resulting in)
  const byIngSk = buildOfflineSentenceSkeleton(
    "Which of Porter's Five Forces is this initiative primarily designed to address by reducing customer brand switching?",
  );
  assert.equal(byIngSk.grammar_node_id, 'g4_participle_adv');
  assert.ok(byIngSk.chunks.some((c) => c.role === 'modifier' && /by reducing/i.test(c.text)));

  const resultIngSk = buildOfflineSentenceSkeleton(
    'The firm expands into unrelated markets, resulting in higher diversification risk.',
  );
  assert.equal(resultIngSk.grammar_node_id, 'g4_participle_adv');
  assert.ok(resultIngSk.chunks.some((c) => c.role === 'modifier' && /resulting in/i.test(c.text)));

  // 4. Embedded participial post-modifier on subject
  const postmodSk = buildOfflineSentenceSkeleton(
    'A strategy designed to prevent competitors from entering the market requires substantial capital.',
  );
  assert.equal(postmodSk.grammar_node_id, 'g4_postmod');
  assert.ok(postmodSk.chunks.some((c) => c.role === 'modifier' && /designed to prevent/i.test(c.text)));
  assert.match(postmodSk.core_en, /A strategy requires substantial capital/i);

  // 5. Relative clause
  const relSk = buildOfflineSentenceSkeleton(
    'Enterprise systems integrate data across departments, which improves decision-making speed.',
  );
  assert.equal(relSk.grammar_node_id, 'g4_relative_clauses');
  assert.ok(relSk.chunks.some((c) => c.role === 'connector' && c.text.toLowerCase() === 'which'));

  // 6. Adverbial logic clause
  const advSk = buildOfflineSentenceSkeleton(
    'Although outsourcing lowers operating costs, it may reduce quality control.',
  );
  assert.equal(advSk.grammar_node_id, 'g4_adverbial_clauses');
  assert.ok(advSk.chunks.some((c) => c.role === 'connector' && c.text === 'Although'));
  assert.ok(advSk.chunks.some((c) => c.role === 'aux' && c.text === 'may'));

  // 7. Introductory prepositional opener
  const openerSk = buildOfflineSentenceSkeleton(
    'Within the Value Chain Model, warehouse employees handle order shipping.',
  );
  assert.equal(openerSk.grammar_node_id, 'g3_word_order');
  assert.ok(openerSk.chunks.some((c) => c.role === 'modifier' && /Within the Value Chain Model/i.test(c.text)));

  // 8. Basic SVO sentence
  const svoSk = buildOfflineSentenceSkeleton('Our team reviews the budget.');
  assert.equal(svoSk.grammar_node_id, 'g1_svo_core');
  assert.ok(svoSk.chunks.some((c) => c.role === 'subject'));
  assert.ok(svoSk.chunks.some((c) => c.role === 'verb'));

  // 9. Regression: pre-nominal -ed adjective ("limited") must NOT steal [verb] from "restricts"
  const plcSk = buildOfflineSentenceSkeleton(
    'A private limited company restricts shareholder liability to invested capital, whereas a sole proprietorship exposes personal assets to unpaid business debts.',
  );
  assert.equal(plcSk.grammar_node_id, 'g4_academic_contrast');
  assert.equal(plcSk.chunks[0].role, 'subject');
  assert.equal(plcSk.chunks[0].text, 'A private limited company');
  assert.equal(plcSk.chunks[1].role, 'verb');
  assert.equal(plcSk.chunks[1].text, 'restricts');
  assert.match(plcSk.core_en, /^A private limited company restricts/i);

  // 10. Regression: post-modifier participle ("addressed to ...") must NOT steal [verb] from "must end"
  const letterSk = buildOfflineSentenceSkeleton(
    'A formal letter addressed to Dear Sir/Madam must end with [ ___ ], whereas a letter addressed to Dear Mr. Lim ends with Yours sincerely.',
  );
  assert.equal(letterSk.grammar_node_id, 'g4_academic_contrast');
  assert.equal(letterSk.chunks[0].role, 'subject');
  assert.equal(letterSk.chunks[0].text, 'A formal letter');
  assert.equal(letterSk.chunks[1].role, 'modifier');
  assert.equal(letterSk.chunks[1].text, 'addressed to Dear Sir/Madam');
  assert.equal(letterSk.chunks[2].role, 'aux');
  assert.equal(letterSk.chunks[2].text, 'must');
  assert.equal(letterSk.chunks[3].role, 'verb');
  assert.equal(letterSk.chunks[3].text, 'end');
  assert.equal(letterSk.core_en, 'A formal letter must end with [ ___ ]');

  // 11. Sanity: when "limited" IS the only main verb, it still tags as [verb]
  const pastLimitedSk = buildOfflineSentenceSkeleton('The firm limited its spending last year.');
  assert.equal(pastLimitedSk.chunks[0].text, 'The firm');
  assert.equal(pastLimitedSk.chunks[1].role, 'verb');
  assert.equal(pastLimitedSk.chunks[1].text, 'limited');
});

test('resolveSentenceSkeleton, PersistentPageAnalysisCache, and parsePageAnalysisPayload preserve optional skeleton', () => {
  const stem = 'The firm expands into unrelated markets, resulting in higher diversification risk.';
  const parsed = parsePageAnalysisPayload(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              blocks: [
                {
                  id: 'b0',
                  zh: '公司向不相关市场扩张，导致更高的多元化风险。',
                  phrases: [],
                  words: [{ s: 'expands', w: 'expand', m: '扩张' }],
                  skeleton: {
                    chunks: [
                      { text: 'The firm', role: 'subject' },
                      { text: 'expands', role: 'verb' },
                      { text: 'into unrelated markets', role: 'object' },
                      { text: 'resulting in higher diversification risk.', role: 'modifier' },
                    ],
                    core_en: 'The firm expands into unrelated markets.',
                    pattern_zh: '主干 + 分词结果状语',
                    grammar_node_id: 'g4_participle_adv',
                  },
                },
              ],
            }),
          },
        },
      ],
    },
    [{ id: 'b0', text: stem }],
    'auto/deepseek-v4.1-flash',
  );

  assert.ok(parsed.blocks[0].skeleton);
  assert.equal(parsed.blocks[0].skeleton?.grammar_node_id, 'g4_participle_adv');
  assert.equal(parsed.blocks[0].skeleton?.chunks.length, 4);

  const cache = new PersistentPageAnalysisCache(null, 'test_skel_cache', 10);
  cache.set('auto/deepseek-v4.1-flash', stem, parsed.blocks[0]);
  const cached = cache.get('auto/deepseek-v4.1-flash', stem);
  assert.deepEqual(cached?.skeleton, parsed.blocks[0].skeleton);

  // resolveSentenceSkeleton prefers validated block.skeleton, falls back offline when missing
  const fromBlock = resolveSentenceSkeleton(cached, stem);
  assert.equal(fromBlock.pattern_zh, '主干 + 分词结果状语');

  const fromFallback = resolveSentenceSkeleton({ ...parsed.blocks[0], skeleton: undefined }, stem);
  assert.equal(fromFallback.grammar_node_id, 'g4_participle_adv');
  assert.ok(fromFallback.chunks.length >= 2);
});
