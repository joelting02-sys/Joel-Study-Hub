import test from 'node:test';
import assert from 'node:assert/strict';
import type { QuizFile, QuizProgressEntry, QuizResultFile } from '../types/studyhub';
import {
  getQuizProgressMetrics,
  gradeQuiz,
  resolveResumeIndex,
  sanitizeQuizProgressEntry,
  summarizeQuizAttempts,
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
