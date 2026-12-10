import test from 'node:test';
import assert from 'node:assert/strict';
import {
  B2_GRAMMAR_PILLARS,
  BUILTIN_B2_CHUNK_DRILLS,
  BUILTIN_B2_SPEAKING_PROMPTS,
  SPEAKING_FRAMEWORKS,
  STARTER_B2_PATTERNS,
} from './b2SpeakingSeed.ts';
import {
  appendCustomSpeakingDrills,
  appendSpeakingAttempt,
  buildShuffledDrillTokens,
  createEmptySpeakingBank,
  evaluateChunkAssembly,
  getDueSpeakingPatterns,
  importStarterPatterns,
  mergeSpeakingBanks,
  normalizePatternKey,
  recordPatternReview,
  togglePatternStatus,
  upsertSpeakingPattern,
} from './speakingLogic.ts';

test('Built-in B2 seed drills, speaking prompts, and starter patterns are complete and conflict-free', () => {
  assert.equal(B2_GRAMMAR_PILLARS.length, 6);
  assert.equal(SPEAKING_FRAMEWORKS.length, 3);
  assert.equal(BUILTIN_B2_CHUNK_DRILLS.length, 18);
  assert.equal(BUILTIN_B2_SPEAKING_PROMPTS.length, 15);
  assert.equal(STARTER_B2_PATTERNS.length, 12);

  const drillIds = new Set<string>();
  for (const drill of BUILTIN_B2_CHUNK_DRILLS) {
    assert.ok(!drillIds.has(drill.id), `Duplicate drill id: ${drill.id}`);
    drillIds.add(drill.id);
    assert.ok(drill.intent_zh.trim().length > 0);
    assert.ok(drill.target_chunks.length >= 3);
    assert.ok(drill.trap_chunks.length >= 2);
    assert.ok(drill.casual_en.trim().length > 0);
    assert.ok(drill.business_en.trim().length > 0);
    assert.ok(drill.pattern_template.trim().length > 0);
    assert.ok(drill.grammar_tip_zh.trim().length > 0);

    const targetKeys = new Set(drill.target_chunks.map((c) => normalizePatternKey(c)));
    for (const trap of drill.trap_chunks) {
      assert.equal(
        targetKeys.has(normalizePatternKey(trap)),
        false,
        `Trap chunk "${trap}" overlaps target_chunks in ${drill.id}`,
      );
    }
  }
});

test('Chunk drill token shuffle and assembly evaluation detect correct and trap choices', () => {
  const drill = BUILTIN_B2_CHUNK_DRILLS[0];
  const tokens = buildShuffledDrillTokens(drill, 42);
  assert.equal(tokens.length, drill.target_chunks.length + drill.trap_chunks.length);

  const okEval = evaluateChunkAssembly(drill, [...drill.target_chunks]);
  assert.equal(okEval.isCorrect, true);
  assert.equal(okEval.pickedTraps.length, 0);
  assert.equal(okEval.firstMismatchIndex, -1);

  const trapEval = evaluateChunkAssembly(drill, [
    drill.target_chunks[0],
    drill.trap_chunks[0],
    drill.target_chunks[2],
    drill.target_chunks[3],
  ]);
  assert.equal(trapEval.isCorrect, false);
  assert.deepEqual(trapEval.pickedTraps, [drill.trap_chunks[0]]);
  assert.equal(trapEval.firstMismatchIndex, 1);
});

test('Pattern bank supports deduplicated upsert, starter import, Ebbinghaus SRS progression, and merge', () => {
  let bank = createEmptySpeakingBank();
  const imported = importStarterPatterns(bank, '2026-12-11');
  assert.equal(imported.addedCount, 12);
  bank = imported.bank;

  // Duplicate starter import adds 0
  const importedAgain = importStarterPatterns(bank, '2026-12-11');
  assert.equal(importedAgain.addedCount, 0);

  // Upsert existing updates practice_count without duplicating
  const upsertDup = upsertSpeakingPattern(bank, STARTER_B2_PATTERNS[0], '2026-12-11');
  assert.equal(upsertDup.isNew, false);
  assert.equal(upsertDup.entry.practice_count, 2);
  bank = upsertDup.bank;

  const dueToday = getDueSpeakingPatterns(bank.patterns, '2026-12-11');
  assert.equal(dueToday.length, 12);

  // Advance SRS 1 -> 3 -> 7 -> 15 -> mastered
  const targetId = bank.patterns[0].id;
  bank = recordPatternReview(bank, targetId, true, '2026-12-11');
  assert.equal(bank.patterns[0].review.interval_days, 3);
  bank = recordPatternReview(bank, targetId, true, '2026-12-14');
  assert.equal(bank.patterns[0].review.interval_days, 7);
  bank = recordPatternReview(bank, targetId, true, '2026-12-21');
  assert.equal(bank.patterns[0].review.interval_days, 15);
  bank = recordPatternReview(bank, targetId, true, '2027-01-05');
  assert.equal(bank.patterns[0].status, 'mastered');
  assert.ok(bank.patterns[0].mastered_at);

  // Revert back to learning
  bank = togglePatternStatus(bank, targetId, 'learning', '2027-01-06');
  assert.equal(bank.patterns[0].status, 'learning');
  assert.equal(bank.patterns[0].review.interval_days, 1);

  // Forgotten resets interval to 1
  bank = recordPatternReview(bank, targetId, false, '2027-01-06');
  assert.equal(bank.patterns[0].review.interval_days, 1);

  // Custom drills + attempt history + merge
  const customRes = appendCustomSpeakingDrills(bank, [
    { ...BUILTIN_B2_CHUNK_DRILLS[0], id: 'custom-1', intent_zh: '自定义句子意图' },
  ]);
  assert.equal(customRes.addedCount, 1);
  bank = customRes.bank;

  bank = appendSpeakingAttempt(bank, {
    id: 'att-1',
    domain: 'business',
    situation_zh: '测试场景',
    user_text: 'Right now data not enough',
    evaluation: {
      overall_level: 'B1',
      score: 68,
      summary_zh: '缺少形式主语',
      grammar_fixes: [],
      minimal_fix_en: 'Right now, the data is not enough.',
      b2_casual_en: "We don't have enough data yet.",
      b2_business_en: "Right now, the data isn't sufficient.",
      extracted_pattern: STARTER_B2_PATTERNS[0],
      evaluated_at: '2026-12-11T00:00:00Z',
    },
    created_at: '2026-12-11T00:00:00Z',
  });

  const remoteBank = createEmptySpeakingBank();
  const merged = mergeSpeakingBanks(bank, remoteBank);
  assert.equal(merged.patterns.length, 12);
  assert.equal(merged.custom_drills.length, 1);
  assert.equal(merged.history.length, 1);
});
