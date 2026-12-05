/**
 * 测验评分与 results/<quiz_id>_<时间>.json 生成逻辑（纯函数）
 */

import type {
  QuizAnswerRecord,
  QuizFile,
  QuizProgressAnswer,
  QuizProgressEntry,
  QuizQuestion,
  QuizResultFile,
} from '../types/studyhub.ts';

export interface QuizAttemptSummary {
  attemptNumber: number;
  score: number;
  total: number;
  percent: number;
  isFullScore: boolean;
  finished_at: string;
  filename?: string;
  deltaFromPrev: number | null;
}

export interface QuizAttemptsOverview {
  quizId: string;
  attempts: QuizAttemptSummary[];
  attemptCount: number;
  latestAttempt: QuizAttemptSummary | null;
  bestAttempt: QuizAttemptSummary | null;
  hasFullScore: boolean;
  firstFullScoreAttemptNumber: number | null;
}

export interface QuizProgressMetrics {
  answeredCount: number;
  correctCount: number;
  total: number;
  resumeIndex: number;
  resumeQuestionNumber: number;
  percent: number;
  updatedAt: string;
  entry: QuizProgressEntry;
}

export interface QuizGradeSummary {
  result: QuizResultFile;
  passed: boolean;
  wrongQuestions: Array<{
    question: QuizQuestion;
    index: number;
    chosenIndex: number;
  }>;
  filename: string;
}

/**
 * 格式化文件名时间戳：YYYYMMDD_HHmmss
 */
export function formatResultTimestamp(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${y}${m}${d}_${hh}${mm}${ss}`;
}

/**
 * 根据答题记录生成严格符合协议的 QuizResultFile 与错题列表
 */
export function gradeQuiz(
  quiz: QuizFile,
  answersByQuestionId: Record<string, { chosen_index: number; used_hint: boolean }>,
  wordsLookedUp: string[],
  now: Date = new Date(),
): QuizGradeSummary {
  const answers: QuizAnswerRecord[] = [];
  const wrongQuestions: QuizGradeSummary['wrongQuestions'] = [];
  let score = 0;

  quiz.questions.forEach((q, idx) => {
    const rec = answersByQuestionId[q.id];
    const chosenIndex = rec ? rec.chosen_index : -1;
    const usedHint = rec ? rec.used_hint : false;
    const isCorrect = chosenIndex === q.correct_index;

    if (isCorrect) {
      score++;
    } else {
      wrongQuestions.push({
        question: q,
        index: idx,
        chosenIndex,
      });
    }

    answers.push({
      id: q.id,
      chosen_index: chosenIndex,
      correct: isCorrect,
      used_hint: usedHint,
    });
  });

  const total = quiz.questions.length;
  const percent = total > 0 ? Math.round((score / total) * 100) : 0;
  const passed = percent >= quiz.pass_rate;

  // 去重保留顺序
  const uniqueLookedUp: string[] = [];
  const seen = new Set<string>();
  for (const w of wordsLookedUp) {
    const norm = w.trim().toLowerCase();
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      uniqueLookedUp.push(w.trim());
    }
  }

  const safeQuizId = quiz.quiz_id.replace(/[^A-Za-z0-9_-]/g, '_');
  const filename = `${safeQuizId}_${formatResultTimestamp(now)}.json`;

  const result: QuizResultFile = {
    quiz_id: quiz.quiz_id,
    title: quiz.title,
    subject: quiz.subject,
    finished_at: now.toISOString(),
    score,
    total,
    percent,
    answers,
    words_looked_up: uniqueLookedUp,
  };

  return {
    result,
    passed,
    wrongQuestions,
    filename,
  };
}

/**
 * 校验并清洗本地保存的测验断点记录，过滤失效题号，避免空草稿干扰展示
 */
export function sanitizeQuizProgressEntry(
  quiz: QuizFile,
  entry: QuizProgressEntry | null | undefined,
): QuizProgressEntry | null {
  if (!entry || entry.quiz_id !== quiz.quiz_id || quiz.questions.length === 0) {
    return null;
  }

  const questionById = new Map<string, QuizQuestion>();
  for (const q of quiz.questions) {
    questionById.set(q.id, q);
  }

  const validAnswers: Record<string, QuizProgressAnswer> = {};
  if (entry.answers && typeof entry.answers === 'object') {
    for (const [qid, ans] of Object.entries(entry.answers)) {
      const q = questionById.get(qid);
      if (!q || !ans || typeof ans !== 'object') continue;
      const chosen = Number(ans.chosen_index);
      if (!Number.isInteger(chosen)) continue;
      if (chosen !== -1 && (chosen < 0 || chosen >= q.options.length)) continue;
      validAnswers[qid] = {
        chosen_index: chosen,
        used_hint: Boolean(ans.used_hint),
      };
    }
  }

  const revealedHints = Array.isArray(entry.revealed_hints)
    ? Array.from(
        new Set(
          entry.revealed_hints.filter(
            (id): id is string => typeof id === 'string' && questionById.has(id),
          ),
        ),
      )
    : [];

  const wordsLookedUp = Array.isArray(entry.words_looked_up)
    ? Array.from(
        new Set(
          entry.words_looked_up
            .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            .map((w) => w.trim()),
        ),
      )
    : [];

  const rawIndex = Number.isInteger(entry.current_index) ? entry.current_index : 0;
  const clampedIndex = Math.max(0, Math.min(quiz.questions.length - 1, rawIndex));

  if (Object.keys(validAnswers).length === 0 && clampedIndex === 0) {
    return null;
  }

  return {
    quiz_id: quiz.quiz_id,
    current_index: clampedIndex,
    answers: validAnswers,
    revealed_hints: revealedHints,
    words_looked_up: wordsLookedUp,
    started_at: typeof entry.started_at === 'string' ? entry.started_at : '',
    updated_at: typeof entry.updated_at === 'string' ? entry.updated_at : '',
  };
}

/**
 * 计算断点续答时应当落到的题目下标（优先停在当前未作答题，其次找下一道未作答题）
 */
export function resolveResumeIndex(quiz: QuizFile, entry: QuizProgressEntry): number {
  const total = quiz.questions.length;
  if (total === 0) return 0;

  const clamped = Math.max(0, Math.min(total - 1, Number(entry.current_index) || 0));
  const currentQ = quiz.questions[clamped];
  if (currentQ && entry.answers[currentQ.id] === undefined) {
    return clamped;
  }

  for (let i = clamped + 1; i < total; i++) {
    if (entry.answers[quiz.questions[i].id] === undefined) {
      return i;
    }
  }

  for (let i = 0; i < clamped; i++) {
    if (entry.answers[quiz.questions[i].id] === undefined) {
      return i;
    }
  }

  return total - 1;
}

/**
 * 计算单套测验的断点进度指标
 */
export function getQuizProgressMetrics(
  quiz: QuizFile,
  entry: QuizProgressEntry | null | undefined,
): QuizProgressMetrics | null {
  const sanitized = sanitizeQuizProgressEntry(quiz, entry);
  if (!sanitized) return null;

  const total = quiz.questions.length;
  let answeredCount = 0;
  let correctCount = 0;

  for (const q of quiz.questions) {
    const ans = sanitized.answers[q.id];
    if (ans !== undefined) {
      answeredCount++;
      if (ans.chosen_index === q.correct_index) {
        correctCount++;
      }
    }
  }

  const resumeIndex = resolveResumeIndex(quiz, sanitized);
  const percent = total > 0 ? Math.round((answeredCount / total) * 100) : 0;

  return {
    answeredCount,
    correctCount,
    total,
    resumeIndex,
    resumeQuestionNumber: resumeIndex + 1,
    percent,
    updatedAt: sanitized.updated_at,
    entry: sanitized,
  };
}

/**
 * 按时间顺序汇总某套测验的历次作答成绩、涨分幅度与满分通关状态
 */
export function summarizeQuizAttempts(
  quizId: string,
  results: QuizResultFile[],
  pendingResult?: QuizResultFile | null,
): QuizAttemptsOverview {
  const filtered = results.filter((r) => r.quiz_id === quizId);
  if (pendingResult && pendingResult.quiz_id === quizId) {
    const alreadyExists = filtered.some(
      (r) =>
        (pendingResult._filename && r._filename && r._filename === pendingResult._filename) ||
        (pendingResult.finished_at && r.finished_at === pendingResult.finished_at),
    );
    if (!alreadyExists) {
      filtered.push(pendingResult);
    }
  }

  const sorted = [...filtered].sort((a, b) => {
    const ta = Date.parse(a.finished_at || '');
    const tb = Date.parse(b.finished_at || '');
    const validA = Number.isFinite(ta);
    const validB = Number.isFinite(tb);
    if (validA && validB && ta !== tb) {
      return ta - tb;
    }
    const isoCmp = (a.finished_at || '').localeCompare(b.finished_at || '');
    if (isoCmp !== 0) return isoCmp;
    return (a._filename || '').localeCompare(b._filename || '');
  });

  const attempts: QuizAttemptSummary[] = sorted.map((r, idx) => {
    const prev = idx > 0 ? sorted[idx - 1] : null;
    const isFullScore = r.total > 0 && r.score === r.total;
    return {
      attemptNumber: idx + 1,
      score: r.score,
      total: r.total,
      percent: r.percent,
      isFullScore,
      finished_at: r.finished_at,
      filename: r._filename,
      deltaFromPrev: prev ? r.score - prev.score : null,
    };
  });

  let bestAttempt: QuizAttemptSummary | null = null;
  for (const att of attempts) {
    if (
      !bestAttempt ||
      att.percent > bestAttempt.percent ||
      (att.percent === bestAttempt.percent && att.score >= bestAttempt.score)
    ) {
      bestAttempt = att;
    }
  }

  const firstFull = attempts.find((a) => a.isFullScore) ?? null;

  return {
    quizId,
    attempts,
    attemptCount: attempts.length,
    latestAttempt: attempts.length > 0 ? attempts[attempts.length - 1] : null,
    bestAttempt,
    hasFullScore: firstFull !== null,
    firstFullScoreAttemptNumber: firstFull ? firstFull.attemptNumber : null,
  };
}

/**
 * 格式化测验记录时间（MM-DD HH:mm）
 */
export function formatAttemptTimestamp(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}
