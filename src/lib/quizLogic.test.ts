import test from 'node:test';
import assert from 'node:assert/strict';
import type { QuizFile, QuizProgressEntry, QuizResultFile } from '../types/studyhub';
import {
  applyFlashcardMark,
  buildQuizSubset,
  buildSessionOrders,
  computeNextQuizFitLevel,
  FLASHCARD_PROGRESS_STORAGE_KEY,
  formatClockDuration,
  formatReadableDuration,
  getLatestWrongQuestionIds,
  getOptionOrderForQuestion,
  getOrderedQuestions,
  getQuizAutoAdvancePlan,
  getQuizProgressMetrics,
  gradeQuiz,
  inferInitialElapsedSeconds,
  normalizeQuizLayoutMode,
  parseFlashcardProgressStore,
  QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS,
  QUIZ_AUTO_ADVANCE_WRONG_SECONDS,
  QUIZ_IDLE_AUTO_PAUSE_MS,
  resolveResumeIndex,
  sanitizeFlashcardDeckProgress,
  sanitizeQuizProgressEntry,
  shouldAutoPauseQuizTimer,
  summarizeQuizAttempts,
  toggleAllQuizAnnotations,
} from './quizLogic';

const sampleQuiz: QuizFile = {
  quiz_id: 'ict-partA-mock-01',
  title: 'ICT 4113 – Part A MCQ Mock',
  subject: 'ICT',
  pass_rate: 80,
  glossary: { 'hybrid cloud': '混合云' },
  questions: [
    {
      id: 'q1',
      type: 'multiple_choice',
      stem: 'Question 1',
      options: ['A', 'B', 'C', 'D'],
      correct_index: 2,
      explanation_zh: '解析 1',
    },
    {
      id: 'q2',
      type: 'true_false',
      stem: 'Question 2',
      options: ['True', 'False'],
      correct_index: 0,
      explanation_zh: '解析 2',
    },
  ],
};

test('gradeQuiz computes score, pass status, wrong questions, and deduplicated words_looked_up', () => {
  const now = new Date('2026-11-21T19:30:00+08:00');
  const graded = gradeQuiz(
    sampleQuiz,
    {
      q1: { chosen_index: 1, used_hint: true },
      q2: { chosen_index: 0, used_hint: false },
    },
    ['bargaining', 'substitute', 'Bargaining'],
    now,
  );

  assert.equal(graded.result.score, 1);
  assert.equal(graded.result.total, 2);
  assert.equal(graded.result.percent, 50);
  assert.equal(graded.passed, false);
  assert.equal(graded.wrongQuestions.length, 1);
  assert.equal(graded.wrongQuestions[0].question.id, 'q1');
  assert.deepEqual(graded.result.words_looked_up, ['bargaining', 'substitute']);
  assert.match(graded.filename, /^ict-partA-mock-01_\d{8}_\d{6}\.json$/);
});

const threeQuestionQuiz: QuizFile = {
  quiz_id: 'ict-3q',
  title: 'ICT 3Q',
  subject: 'ICT',
  pass_rate: 80,
  questions: [
    {
      id: 'q1',
      type: 'multiple_choice',
      stem: 'Q1',
      options: ['A', 'B', 'C', 'D'],
      correct_index: 0,
      explanation_zh: '1',
    },
    {
      id: 'q2',
      type: 'multiple_choice',
      stem: 'Q2',
      options: ['A', 'B', 'C', 'D'],
      correct_index: 1,
      explanation_zh: '2',
    },
    {
      id: 'q3',
      type: 'multiple_choice',
      stem: 'Q3',
      options: ['A', 'B', 'C', 'D'],
      correct_index: 2,
      explanation_zh: '3',
    },
  ],
};

test('sanitizeQuizProgressEntry filters invalid IDs and rejects empty Q1 drafts', () => {
  const emptyDraft: QuizProgressEntry = {
    quiz_id: 'ict-3q',
    current_index: 0,
    answers: {},
    revealed_hints: [],
    words_looked_up: [],
    started_at: '2026-12-06T01:00:00Z',
    updated_at: '2026-12-06T01:00:00Z',
  };
  assert.equal(sanitizeQuizProgressEntry(threeQuestionQuiz, emptyDraft), null);

  const dirtyDraft: QuizProgressEntry = {
    quiz_id: 'ict-3q',
    current_index: 99,
    answers: {
      q1: { chosen_index: 0, used_hint: false },
      stale_q: { chosen_index: 1, used_hint: false },
      q2: { chosen_index: 8, used_hint: false },
    },
    revealed_hints: ['q1', 'missing'],
    words_looked_up: ['cloud', 'cloud', '  '],
    started_at: '2026-12-06T01:00:00Z',
    updated_at: '2026-12-06T01:01:00Z',
  };
  const sanitized = sanitizeQuizProgressEntry(threeQuestionQuiz, dirtyDraft);
  assert.ok(sanitized);
  assert.equal(sanitized.current_index, 2);
  assert.deepEqual(Object.keys(sanitized.answers), ['q1']);
  assert.deepEqual(sanitized.revealed_hints, ['q1']);
  assert.deepEqual(sanitized.words_looked_up, ['cloud']);
});

test('resolveResumeIndex and getQuizProgressMetrics land on unanswered questions accurately', () => {
  const entryAnsweredQ1AtIndex0: QuizProgressEntry = {
    quiz_id: 'ict-3q',
    current_index: 0,
    answers: {
      q1: { chosen_index: 0, used_hint: false },
    },
    revealed_hints: [],
    words_looked_up: [],
    started_at: '2026-12-06T01:00:00Z',
    updated_at: '2026-12-06T01:01:00Z',
  };
  assert.equal(resolveResumeIndex(threeQuestionQuiz, entryAnsweredQ1AtIndex0), 1);

  const entryAtUnansweredQ2: QuizProgressEntry = {
    ...entryAnsweredQ1AtIndex0,
    current_index: 1,
  };
  const metrics = getQuizProgressMetrics(threeQuestionQuiz, entryAtUnansweredQ2);
  assert.ok(metrics);
  assert.equal(metrics.answeredCount, 1);
  assert.equal(metrics.correctCount, 1);
  assert.equal(metrics.resumeIndex, 1);
  assert.equal(metrics.resumeQuestionNumber, 2);
  assert.equal(metrics.percent, 33);

  const allAnswered: QuizProgressEntry = {
    ...entryAnsweredQ1AtIndex0,
    current_index: 0,
    answers: {
      q1: { chosen_index: 0, used_hint: false },
      q2: { chosen_index: 1, used_hint: false },
      q3: { chosen_index: 2, used_hint: false },
    },
  };
  assert.equal(resolveResumeIndex(threeQuestionQuiz, allAnswered), 2);
});

test('summarizeQuizAttempts orders chronologically, computes deltas, detects full score, and deduplicates pendingResult', () => {
  const mkResult = (
    score: number,
    finishedAt: string,
    filename: string,
  ): QuizResultFile => ({
    quiz_id: 'ict-final-core-mcq',
    title: 'ICT Part A',
    subject: 'ICT',
    finished_at: finishedAt,
    score,
    total: 20,
    percent: Math.round((score / 20) * 100),
    answers: [],
    words_looked_up: [],
    _filename: filename,
  });

  // 故意乱序传入，验证按 finished_at 升序排列
  const r2 = mkResult(18, '2026-12-06T02:00:00Z', 'ict-final-core-mcq_20261206_020000.json');
  const r1 = mkResult(15, '2026-12-06T01:00:00Z', 'ict-final-core-mcq_20261206_010000.json');
  const r3 = mkResult(20, '2026-12-06T03:00:00Z', 'ict-final-core-mcq_20261206_030000.json');

  const overview = summarizeQuizAttempts('ict-final-core-mcq', [r2, r1], r3);
  assert.equal(overview.attemptCount, 3);
  assert.equal(overview.attempts[0].score, 15);
  assert.equal(overview.attempts[0].deltaFromPrev, null);
  assert.equal(overview.attempts[1].score, 18);
  assert.equal(overview.attempts[1].deltaFromPrev, 3);
  assert.equal(overview.attempts[2].score, 20);
  assert.equal(overview.attempts[2].deltaFromPrev, 2);
  assert.equal(overview.attempts[2].isFullScore, true);
  assert.equal(overview.hasFullScore, true);
  assert.equal(overview.firstFullScoreAttemptNumber, 3);
  assert.equal(overview.bestAttempt?.score, 20);

  // 传入重复 pendingResult 不应重复计数
  const deduped = summarizeQuizAttempts('ict-final-core-mcq', [r2, r1, r3], r3);
  assert.equal(deduped.attemptCount, 3);
});

test('getQuizProgressMetrics tracks skippedCount separately and resolveResumeIndex revisits skipped questions', () => {
  const skippedDraft: QuizProgressEntry = {
    quiz_id: 'ict-3q',
    current_index: 2,
    answers: {
      q1: { chosen_index: 0, used_hint: false },
      q2: { chosen_index: -1, used_hint: false },
      q3: { chosen_index: 2, used_hint: false },
    },
    revealed_hints: [],
    words_looked_up: [],
    started_at: '2026-12-06T01:00:00Z',
    updated_at: '2026-12-06T01:02:00Z',
  };

  const metrics = getQuizProgressMetrics(threeQuestionQuiz, skippedDraft);
  assert.ok(metrics);
  assert.equal(metrics.answeredCount, 2);
  assert.equal(metrics.skippedCount, 1);
  assert.equal(metrics.correctCount, 2);
  assert.equal(metrics.percent, 67);
  assert.equal(metrics.resumeIndex, 1);
  assert.equal(metrics.resumeQuestionNumber, 2);
});

test('buildSessionOrders handles shuffling, preserves true_false options, and supports subsetIds', () => {
  const mixedQuiz: QuizFile = {
    quiz_id: 'mixed',
    title: 'Mixed',
    subject: 'ICT',
    pass_rate: 80,
    questions: [
      ...threeQuestionQuiz.questions,
      {
        id: 'q4',
        type: 'true_false',
        stem: 'TF',
        options: ['True', 'False'],
        correct_index: 0,
        explanation_zh: 'tf',
      },
    ],
  };

  let seed = 0.25;
  const fixedRng = () => {
    seed = (seed + 0.37) % 1;
    return seed;
  };

  const { questionOrder, optionOrders } = buildSessionOrders(mixedQuiz, {
    shuffleQuestions: true,
    shuffleOptions: true,
    rng: fixedRng,
  });

  assert.equal(questionOrder.length, 4);
  assert.deepEqual([...questionOrder].sort(), ['q1', 'q2', 'q3', 'q4']);
  assert.equal(optionOrders.q4, undefined);
  assert.equal(optionOrders.q1?.length, 4);
  assert.deepEqual([...(optionOrders.q1 ?? [])].sort(), [0, 1, 2, 3]);

  const ordered = getOrderedQuestions(mixedQuiz, questionOrder);
  assert.deepEqual(
    ordered.map((q) => q.id),
    questionOrder,
  );
  assert.deepEqual(getOptionOrderForQuestion(mixedQuiz.questions[3], optionOrders), [0, 1]);

  const subset = buildSessionOrders(mixedQuiz, {
    shuffleQuestions: false,
    shuffleOptions: false,
    subsetIds: ['q3', 'q1', 'missing', 'q3'],
  });
  assert.deepEqual(subset.questionOrder, ['q3', 'q1']);
});

test('sanitizeQuizProgressEntry retains valid shuffle permutations and drops invalid ones', () => {
  const validShuffle: QuizProgressEntry = {
    quiz_id: 'ict-3q',
    current_index: 1,
    answers: { q3: { chosen_index: 2, used_hint: false } },
    revealed_hints: [],
    words_looked_up: [],
    started_at: '2026-12-06T01:00:00Z',
    updated_at: '2026-12-06T01:02:00Z',
    question_order: ['q3', 'q1', 'q2'],
    option_orders: {
      q1: [3, 2, 1, 0],
      q2: [0, 1, 2, 99],
      missing: [0, 1, 2, 3],
    },
  };

  const sanitized = sanitizeQuizProgressEntry(threeQuestionQuiz, validShuffle);
  assert.ok(sanitized);
  assert.deepEqual(sanitized.question_order, ['q3', 'q1', 'q2']);
  assert.deepEqual(sanitized.option_orders, { q1: [3, 2, 1, 0] });
  assert.equal(resolveResumeIndex(threeQuestionQuiz, sanitized), 1);

  const invalidQuestionOrder = sanitizeQuizProgressEntry(threeQuestionQuiz, {
    ...validShuffle,
    question_order: ['q1', 'q1', 'q2'],
  });
  assert.ok(invalidQuestionOrder);
  assert.equal(invalidQuestionOrder.question_order, undefined);
});

test('buildQuizSubset and getLatestWrongQuestionIds extract latest wrong questions accurately', () => {
  const older: QuizResultFile = {
    quiz_id: 'ict-3q',
    title: 'ICT 3Q',
    subject: 'ICT',
    finished_at: '2026-12-06T01:00:00Z',
    score: 1,
    total: 3,
    percent: 33,
    answers: [
      { id: 'q1', chosen_index: 1, correct: false, used_hint: false },
      { id: 'q2', chosen_index: 1, correct: true, used_hint: false },
      { id: 'q3', chosen_index: 0, correct: false, used_hint: false },
    ],
    words_looked_up: [],
  };
  const latest: QuizResultFile = {
    quiz_id: 'ict-3q',
    title: 'ICT 3Q',
    subject: 'ICT',
    finished_at: '2026-12-06T02:00:00Z',
    score: 2,
    total: 3,
    percent: 67,
    answers: [
      { id: 'q1', chosen_index: 0, correct: true, used_hint: false },
      { id: 'q2', chosen_index: -1, correct: false, used_hint: false },
      { id: 'q3', chosen_index: 2, correct: true, used_hint: false },
    ],
    words_looked_up: [],
  };

  const wrongIds = getLatestWrongQuestionIds(threeQuestionQuiz, [latest, older]);
  assert.deepEqual(wrongIds, ['q2']);

  const subQuiz = buildQuizSubset(threeQuestionQuiz, wrongIds);
  assert.equal(subQuiz.questions.length, 1);
  assert.equal(subQuiz.questions[0].id, 'q2');
});

test('formatClockDuration and formatReadableDuration format edge and standard durations', () => {
  assert.equal(formatClockDuration(0), '00:00');
  assert.equal(formatClockDuration(5), '00:05');
  assert.equal(formatClockDuration(65), '01:05');
  assert.equal(formatClockDuration(434), '07:14');
  assert.equal(formatClockDuration(3600), '1:00:00');
  assert.equal(formatClockDuration(3665), '1:01:05');
  assert.equal(formatClockDuration(-3), '00:00');
  assert.equal(formatClockDuration(Number.NaN), '00:00');

  assert.equal(formatReadableDuration(0), '0秒');
  assert.equal(formatReadableDuration(45), '45秒');
  assert.equal(formatReadableDuration(60), '1分');
  assert.equal(formatReadableDuration(65), '1分5秒');
  assert.equal(formatReadableDuration(434), '7分14秒');
  assert.equal(formatReadableDuration(3600), '1小时');
  assert.equal(formatReadableDuration(3605), '1小时0分5秒');
  assert.equal(formatReadableDuration(3720), '1小时2分');
  assert.equal(formatReadableDuration(3665), '1小时1分5秒');
});

test('inferInitialElapsedSeconds, gradeQuiz duration_seconds, and checkpoint/attempt summaries handle elapsed time cleanly', () => {
  assert.equal(
    inferInitialElapsedSeconds({
      elapsed_seconds: 185.9,
      started_at: '2026-12-06T16:00:00Z',
      updated_at: '2026-12-06T16:10:00Z',
    }),
    185,
  );
  assert.equal(
    inferInitialElapsedSeconds({
      started_at: '2026-12-06T16:39:19.543Z',
      updated_at: '2026-12-06T16:46:33.512Z',
    }),
    433,
  );
  assert.equal(
    inferInitialElapsedSeconds({
      started_at: '2026-12-06T00:00:00Z',
      updated_at: '2026-12-06T10:00:00Z',
    }),
    0,
  );
  assert.equal(
    inferInitialElapsedSeconds({
      started_at: 'invalid',
      updated_at: 'invalid',
    }),
    0,
  );

  const now = new Date('2026-12-07T00:50:00+08:00');
  const withDuration = gradeQuiz(
    sampleQuiz,
    { q1: { chosen_index: 2, used_hint: false }, q2: { chosen_index: 0, used_hint: false } },
    [],
    now,
    { durationSeconds: 245.6 },
  );
  assert.equal(withDuration.result.duration_seconds, 246);

  const withoutDuration = gradeQuiz(
    sampleQuiz,
    { q1: { chosen_index: 2, used_hint: false }, q2: { chosen_index: 0, used_hint: false } },
    [],
    now,
  );
  assert.equal('duration_seconds' in withoutDuration.result, false);

  const sanitizedValid = sanitizeQuizProgressEntry(threeQuestionQuiz, {
    quiz_id: 'ict-3q',
    current_index: 1,
    answers: { q1: { chosen_index: 0, used_hint: false } },
    revealed_hints: [],
    words_looked_up: [],
    started_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:05:00Z',
    elapsed_seconds: 123.7,
  });
  assert.ok(sanitizedValid);
  assert.equal(sanitizedValid.elapsed_seconds, 123);
  assert.equal(getQuizProgressMetrics(threeQuestionQuiz, sanitizedValid)?.elapsedSeconds, 123);

  const sanitizedBad = sanitizeQuizProgressEntry(threeQuestionQuiz, {
    quiz_id: 'ict-3q',
    current_index: 1,
    answers: { q1: { chosen_index: 0, used_hint: false } },
    revealed_hints: [],
    words_looked_up: [],
    started_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:05:00Z',
    elapsed_seconds: -5,
  });
  assert.ok(sanitizedBad);
  assert.equal(sanitizedBad.elapsed_seconds, undefined);

  const overview = summarizeQuizAttempts('ict-partA-mock-01', [
    { ...withDuration.result, _filename: 'a.json' },
    { ...withoutDuration.result, finished_at: '2026-12-07T00:55:00+08:00', _filename: 'b.json' },
  ]);
  assert.equal(overview.attempts[0].durationSeconds, 246);
  assert.equal(overview.attempts[1].durationSeconds, null);
});

test('normalizeQuizLayoutMode and computeNextQuizFitLevel handle modes and overflow scaling', () => {
  assert.equal(normalizeQuizLayoutMode('narrow'), 'narrow');
  assert.equal(normalizeQuizLayoutMode('default'), 'default');
  assert.equal(normalizeQuizLayoutMode('wide'), 'wide');
  assert.equal(normalizeQuizLayoutMode('fill'), 'fill');
  assert.equal(normalizeQuizLayoutMode('unknown'), 'fill');
  assert.equal(normalizeQuizLayoutMode(undefined), 'fill');

  assert.equal(computeNextQuizFitLevel(0, 620, 600), 1);
  assert.equal(computeNextQuizFitLevel(1, 620, 600), 2);
  assert.equal(computeNextQuizFitLevel(2, 620, 600), 3);
  assert.equal(computeNextQuizFitLevel(3, 620, 600), 3);
  assert.equal(computeNextQuizFitLevel(1, 601, 600), 1);
  assert.equal(computeNextQuizFitLevel(0, 500, 0), 0);
});

test('toggleAllQuizAnnotations turns off all when any is on, and restores all when both are off', () => {
  assert.deepEqual(toggleAllQuizAnnotations(true, true), {
    quizShowPhraseUnderline: false,
    quizShowVocabHighlight: false,
  });
  assert.deepEqual(toggleAllQuizAnnotations(true, false), {
    quizShowPhraseUnderline: false,
    quizShowVocabHighlight: false,
  });
  assert.deepEqual(toggleAllQuizAnnotations(false, true), {
    quizShowPhraseUnderline: false,
    quizShowVocabHighlight: false,
  });
  assert.deepEqual(toggleAllQuizAnnotations(false, false), {
    quizShowPhraseUnderline: true,
    quizShowVocabHighlight: true,
  });
});

test('getQuizAutoAdvancePlan returns none when disabled, instant on correct, and 3s countdown on wrong', () => {
  assert.deepEqual(getQuizAutoAdvancePlan(false, true), { action: 'none' });
  assert.deepEqual(getQuizAutoAdvancePlan(false, false), { action: 'none' });
  assert.deepEqual(getQuizAutoAdvancePlan(true, true), {
    action: 'instant',
    delayMs: QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS,
  });
  assert.equal(QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS, 220);
  assert.deepEqual(getQuizAutoAdvancePlan(true, false), {
    action: 'countdown',
    seconds: QUIZ_AUTO_ADVANCE_WRONG_SECONDS,
  });
  assert.equal(QUIZ_AUTO_ADVANCE_WRONG_SECONDS, 3);
});

test('shouldAutoPauseQuizTimer pauses strictly after 180s idle threshold', () => {
  assert.equal(QUIZ_IDLE_AUTO_PAUSE_MS, 180_000);
  const t0 = 1_700_000_000_000;
  assert.equal(shouldAutoPauseQuizTimer(t0, t0), false);
  assert.equal(shouldAutoPauseQuizTimer(t0, t0 + 180_000), false);
  assert.equal(shouldAutoPauseQuizTimer(t0, t0 + 180_001), true);
  assert.equal(shouldAutoPauseQuizTimer(t0, t0 + 600_000), true);
  assert.equal(shouldAutoPauseQuizTimer(Number.NaN, t0), false);
  assert.equal(shouldAutoPauseQuizTimer(t0, t0 + 5_000, 0), false);
});

test('flashcard progress store parses, sanitizes overlaps/stale IDs, and applies marks cleanly', () => {
  assert.equal(FLASHCARD_PROGRESS_STORAGE_KEY, 'studyhub_flashcard_progress_v1');

  const raw = JSON.stringify({
    'deck-1': {
      masteredIds: ['c1', 'c1', 'c2', 'stale'],
      needsReviewIds: ['c2', 'c3', 'stale2', ''],
      updatedAt: '2026-12-18T10:00:00Z',
    },
    'deck-empty': {
      masteredIds: [],
      needsReviewIds: [],
    },
  });

  const parsed = parseFlashcardProgressStore(raw);
  assert.deepEqual(Object.keys(parsed), ['deck-1']);
  assert.deepEqual(parsed['deck-1'].masteredIds, ['c1', 'c2', 'stale']);
  assert.deepEqual(parsed['deck-1'].needsReviewIds, ['c3', 'stale2']);

  const filtered = sanitizeFlashcardDeckProgress(parsed['deck-1'], ['c1', 'c2', 'c3']);
  assert.deepEqual(filtered.masteredIds, ['c1', 'c2']);
  assert.deepEqual(filtered.needsReviewIds, ['c3']);

  const afterReview = applyFlashcardMark(filtered, 'c2', false, '2026-12-18T11:00:00Z');
  assert.deepEqual(afterReview.masteredIds, ['c1']);
  assert.deepEqual(afterReview.needsReviewIds, ['c3', 'c2']);
  assert.equal(afterReview.updatedAt, '2026-12-18T11:00:00Z');

  const afterMaster = applyFlashcardMark(afterReview, 'c3', true, '2026-12-18T11:05:00Z');
  assert.deepEqual(afterMaster.masteredIds, ['c1', 'c3']);
  assert.deepEqual(afterMaster.needsReviewIds, ['c2']);

  assert.deepEqual(parseFlashcardProgressStore('{invalid json'), {});
  assert.deepEqual(parseFlashcardProgressStore(null), {});
});
