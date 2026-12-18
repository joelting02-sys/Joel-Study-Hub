/**
 * 测验评分与 results/<quiz_id>_<时间>.json 生成逻辑（纯函数）
 */

import type {
  QuizAnswerRecord,
  QuizFile,
  QuizLayoutMode,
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
  durationSeconds: number | null;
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
  skippedCount: number;
  correctCount: number;
  total: number;
  resumeIndex: number;
  resumeQuestionNumber: number;
  percent: number;
  elapsedSeconds: number;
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
 * 格式化时钟样式计时（MM:SS 或 H:MM:SS）
 */
export function formatClockDuration(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 格式化可读中文用时（如「7分14秒」「1小时5分」「45秒」）
 */
export function formatReadableDuration(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    if (s > 0) return `${h}小时${m}分${s}秒`;
    if (m > 0) return `${h}小时${m}分`;
    return `${h}小时`;
  }
  if (m > 0) {
    return s > 0 ? `${m}分${s}秒` : `${m}分`;
  }
  return `${s}秒`;
}

const MAX_LEGACY_CHECKPOINT_SPAN_MS = 6 * 3600 * 1000;

/**
 * 从测验断点记录中恢复已用时（优先使用显式 elapsed_seconds，旧记录回退到 6 小时内时间戳差值）
 */
export function inferInitialElapsedSeconds(
  entry: Pick<QuizProgressEntry, 'elapsed_seconds' | 'started_at' | 'updated_at'>,
): number {
  if (
    typeof entry.elapsed_seconds === 'number' &&
    Number.isFinite(entry.elapsed_seconds) &&
    entry.elapsed_seconds >= 0
  ) {
    return Math.floor(entry.elapsed_seconds);
  }
  const startMs = Date.parse(entry.started_at || '');
  const updatedMs = Date.parse(entry.updated_at || '');
  if (Number.isFinite(startMs) && Number.isFinite(updatedMs)) {
    const diffMs = updatedMs - startMs;
    if (diffMs >= 0 && diffMs <= MAX_LEGACY_CHECKPOINT_SPAN_MS) {
      return Math.floor(diffMs / 1000);
    }
  }
  return 0;
}

/**
 * 根据答题记录生成严格符合协议的 QuizResultFile 与错题列表
 */
export function gradeQuiz(
  quiz: QuizFile,
  answersByQuestionId: Record<string, { chosen_index: number; used_hint: boolean }>,
  wordsLookedUp: string[],
  now: Date = new Date(),
  options?: { durationSeconds?: number },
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
  const durationSeconds =
    typeof options?.durationSeconds === 'number' &&
    Number.isFinite(options.durationSeconds) &&
    options.durationSeconds >= 0
      ? Math.round(options.durationSeconds)
      : undefined;

  const result: QuizResultFile = {
    quiz_id: quiz.quiz_id,
    title: quiz.title,
    subject: quiz.subject,
    finished_at: now.toISOString(),
    ...(durationSeconds !== undefined ? { duration_seconds: durationSeconds } : {}),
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
 * Fisher-Yates 洗牌，返回新数组（支持注入 rng 便于单测）
 */
export function shuffleArray<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * 校验 question_order 是否为当前测验全部题目的完整排列
 */
export function isValidQuestionPermutation(quiz: QuizFile, order: unknown): order is string[] {
  if (!Array.isArray(order) || order.length !== quiz.questions.length) {
    return false;
  }
  const expected = new Set(quiz.questions.map((q) => q.id));
  if (expected.size !== quiz.questions.length) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of order) {
    if (typeof item !== 'string' || !expected.has(item) || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return seen.size === expected.size;
}

/**
 * 校验 option_orders[qid] 是否为 0..optionCount-1 的完整排列
 */
export function isValidOptionPermutation(optionCount: number, perm: unknown): perm is number[] {
  if (!Array.isArray(perm) || perm.length !== optionCount || optionCount <= 0) {
    return false;
  }
  const seen = new Set<number>();
  for (const item of perm) {
    if (!Number.isInteger(item) || item < 0 || item >= optionCount || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return seen.size === optionCount;
}

/**
 * 按指定题序返回测验题目列表；若题序不合法则回退原始顺序
 */
export function getOrderedQuestions(quiz: QuizFile, questionOrder?: string[]): QuizQuestion[] {
  if (!questionOrder || !isValidQuestionPermutation(quiz, questionOrder)) {
    return quiz.questions;
  }
  const byId = new Map<string, QuizQuestion>();
  for (const q of quiz.questions) {
    byId.set(q.id, q);
  }
  return questionOrder.map((id) => byId.get(id)!);
}

/**
 * 返回某道题的选项展示顺序（数组元素为原始 options 下标）
 */
export function getOptionOrderForQuestion(
  question: QuizQuestion,
  optionOrders?: Record<string, number[]>,
): number[] {
  const count = question.options.length;
  const candidate = optionOrders?.[question.id];
  if (isValidOptionPermutation(count, candidate)) {
    return candidate;
  }
  return Array.from({ length: count }, (_, idx) => idx);
}

/**
 * 为一次测验会话生成题目顺序与选项映射（判断题与 <=2 选项不打乱选项）
 */
export function buildSessionOrders(
  quiz: QuizFile,
  options?: {
    shuffleQuestions?: boolean;
    shuffleOptions?: boolean;
    subsetIds?: string[];
    rng?: () => number;
  },
): { questionOrder: string[]; optionOrders: Record<string, number[]> } {
  const rng = options?.rng ?? Math.random;
  const questionById = new Map<string, QuizQuestion>();
  for (const q of quiz.questions) {
    questionById.set(q.id, q);
  }

  let questionOrder: string[];
  if (options?.subsetIds && options.subsetIds.length > 0) {
    const seen = new Set<string>();
    questionOrder = [];
    for (const id of options.subsetIds) {
      if (questionById.has(id) && !seen.has(id)) {
        seen.add(id);
        questionOrder.push(id);
      }
    }
  } else {
    questionOrder = quiz.questions.map((q) => q.id);
  }

  if (options?.shuffleQuestions && questionOrder.length > 1) {
    questionOrder = shuffleArray(questionOrder, rng);
  }

  const optionOrders: Record<string, number[]> = {};
  if (options?.shuffleOptions) {
    for (const qid of questionOrder) {
      const q = questionById.get(qid);
      if (!q || q.type === 'true_false' || q.options.length <= 2) {
        continue;
      }
      const indices = Array.from({ length: q.options.length }, (_, i) => i);
      optionOrders[qid] = shuffleArray(indices, rng);
    }
  }

  return { questionOrder, optionOrders };
}

/**
 * 按指定题目 ID 列表构建子集测验（用于错题专项练习判分）
 */
export function buildQuizSubset(quiz: QuizFile, questionIds: string[]): QuizFile {
  const questionById = new Map<string, QuizQuestion>();
  for (const q of quiz.questions) {
    questionById.set(q.id, q);
  }
  const seen = new Set<string>();
  const questions: QuizQuestion[] = [];
  for (const id of questionIds) {
    const q = questionById.get(id);
    if (q && !seen.has(id)) {
      seen.add(id);
      questions.push(q);
    }
  }
  return {
    ...quiz,
    questions,
  };
}

/**
 * 获取某套测验最近一次作答中的错题 / 未答 / 跳过题目 ID 列表
 */
export function getLatestWrongQuestionIds(quiz: QuizFile, results: QuizResultFile[]): string[] {
  const matching = results.filter((r) => r.quiz_id === quiz.quiz_id);
  if (matching.length === 0) {
    return [];
  }

  const sorted = [...matching].sort((a, b) => {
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

  const latest = sorted[sorted.length - 1];
  if (!latest || !Array.isArray(latest.answers)) {
    return [];
  }

  const validIds = new Set(quiz.questions.map((q) => q.id));
  const seen = new Set<string>();
  const wrongIds: string[] = [];
  for (const ans of latest.answers) {
    if (!ans.correct && validIds.has(ans.id) && !seen.has(ans.id)) {
      seen.add(ans.id);
      wrongIds.push(ans.id);
    }
  }
  return wrongIds;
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

  const validQuestionOrder = isValidQuestionPermutation(quiz, entry.question_order)
    ? [...entry.question_order]
    : undefined;

  let validOptionOrders: Record<string, number[]> | undefined;
  if (entry.option_orders && typeof entry.option_orders === 'object' && !Array.isArray(entry.option_orders)) {
    const cleaned: Record<string, number[]> = {};
    for (const [qid, perm] of Object.entries(entry.option_orders)) {
      const q = questionById.get(qid);
      if (!q) continue;
      if (isValidOptionPermutation(q.options.length, perm)) {
        cleaned[qid] = [...perm];
      }
    }
    if (Object.keys(cleaned).length > 0) {
      validOptionOrders = cleaned;
    }
  }

  const rawIndex = Number.isInteger(entry.current_index) ? entry.current_index : 0;
  const clampedIndex = Math.max(0, Math.min(quiz.questions.length - 1, rawIndex));

  if (Object.keys(validAnswers).length === 0 && clampedIndex === 0) {
    return null;
  }

  const rawElapsed = entry.elapsed_seconds;
  const validElapsedSeconds =
    typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed >= 0
      ? Math.floor(rawElapsed)
      : undefined;

  return {
    quiz_id: quiz.quiz_id,
    current_index: clampedIndex,
    answers: validAnswers,
    revealed_hints: revealedHints,
    words_looked_up: wordsLookedUp,
    started_at: typeof entry.started_at === 'string' ? entry.started_at : '',
    updated_at: typeof entry.updated_at === 'string' ? entry.updated_at : '',
    ...(validElapsedSeconds !== undefined ? { elapsed_seconds: validElapsedSeconds } : {}),
    ...(validQuestionOrder ? { question_order: validQuestionOrder } : {}),
    ...(validOptionOrders ? { option_orders: validOptionOrders } : {}),
  };
}

/**
 * 计算断点续答时应当落到的题目下标：
 * 1) 优先停在当前未作答题
 * 2) 其次从当前向后/从头找第一道未作答题
 * 3) 若全部已访问过，则优先找第一道已跳过（chosen_index === -1）的题方便补答
 * 4) 否则停在最后一题
 */
export function resolveResumeIndex(quiz: QuizFile, entry: QuizProgressEntry): number {
  const ordered = getOrderedQuestions(quiz, entry.question_order);
  const total = ordered.length;
  if (total === 0) return 0;

  const clamped = Math.max(0, Math.min(total - 1, Number(entry.current_index) || 0));
  const currentQ = ordered[clamped];
  if (currentQ && entry.answers[currentQ.id] === undefined) {
    return clamped;
  }

  for (let i = clamped + 1; i < total; i++) {
    if (entry.answers[ordered[i].id] === undefined) {
      return i;
    }
  }

  for (let i = 0; i < clamped; i++) {
    if (entry.answers[ordered[i].id] === undefined) {
      return i;
    }
  }

  for (let i = clamped; i < total; i++) {
    if (entry.answers[ordered[i].id]?.chosen_index === -1) {
      return i;
    }
  }

  for (let i = 0; i < clamped; i++) {
    if (entry.answers[ordered[i].id]?.chosen_index === -1) {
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
  let skippedCount = 0;
  let correctCount = 0;

  for (const q of quiz.questions) {
    const ans = sanitized.answers[q.id];
    if (ans !== undefined) {
      if (ans.chosen_index === -1) {
        skippedCount++;
      } else if (ans.chosen_index >= 0) {
        answeredCount++;
        if (ans.chosen_index === q.correct_index) {
          correctCount++;
        }
      }
    }
  }

  const resumeIndex = resolveResumeIndex(quiz, sanitized);
  const percent = total > 0 ? Math.round((answeredCount / total) * 100) : 0;

  return {
    answeredCount,
    skippedCount,
    correctCount,
    total,
    resumeIndex,
    resumeQuestionNumber: resumeIndex + 1,
    percent,
    elapsedSeconds: inferInitialElapsedSeconds(sanitized),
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
    const durationSeconds =
      typeof r.duration_seconds === 'number' &&
      Number.isFinite(r.duration_seconds) &&
      r.duration_seconds >= 0
        ? Math.round(r.duration_seconds)
        : null;
    return {
      attemptNumber: idx + 1,
      score: r.score,
      total: r.total,
      percent: r.percent,
      isFullScore,
      finished_at: r.finished_at,
      durationSeconds,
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

export const MAX_QUIZ_FIT_LEVEL = 3 as const;

export function normalizeQuizLayoutMode(raw: unknown): QuizLayoutMode {
  if (raw === 'narrow' || raw === 'default' || raw === 'wide' || raw === 'fill') {
    return raw;
  }
  return 'fill';
}

export function computeNextQuizFitLevel(
  currentLevel: number,
  scrollHeight: number,
  clientHeight: number,
): 0 | 1 | 2 | 3 {
  const clamped = Math.max(0, Math.min(MAX_QUIZ_FIT_LEVEL, Math.floor(currentLevel || 0)));
  if (
    Number.isFinite(clientHeight) &&
    Number.isFinite(scrollHeight) &&
    clientHeight > 0 &&
    scrollHeight > clientHeight + 2 &&
    clamped < MAX_QUIZ_FIT_LEVEL
  ) {
    return (clamped + 1) as 0 | 1 | 2 | 3;
  }
  return clamped as 0 | 1 | 2 | 3;
}

export function toggleAllQuizAnnotations(
  showUnderline: boolean,
  showHighlight: boolean,
): { quizShowPhraseUnderline: boolean; quizShowVocabHighlight: boolean } {
  const anyOn = showUnderline || showHighlight;
  return {
    quizShowPhraseUnderline: !anyOn,
    quizShowVocabHighlight: !anyOn,
  };
}

export const QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS = 220;
export const QUIZ_AUTO_ADVANCE_WRONG_SECONDS = 3;

export type QuizAutoAdvancePlan =
  | { action: 'none' }
  | { action: 'instant'; delayMs: number }
  | { action: 'countdown'; seconds: number };

export function getQuizAutoAdvancePlan(
  enabled: boolean,
  isCorrect: boolean,
): QuizAutoAdvancePlan {
  if (!enabled) return { action: 'none' };
  if (isCorrect) {
    return { action: 'instant', delayMs: QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS };
  }
  return { action: 'countdown', seconds: QUIZ_AUTO_ADVANCE_WRONG_SECONDS };
}

/** 答题无操作超过 3 分钟（180,000ms）后自动暂停计时器，防止忘记关页造成超长异常用时 */
export const QUIZ_IDLE_AUTO_PAUSE_MS = 180_000;

export function shouldAutoPauseQuizTimer(
  lastActivityAtMs: number,
  nowMs: number,
  idleLimitMs: number = QUIZ_IDLE_AUTO_PAUSE_MS,
): boolean {
  if (
    !Number.isFinite(lastActivityAtMs) ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(idleLimitMs) ||
    idleLimitMs <= 0
  ) {
    return false;
  }
  return nowMs - lastActivityAtMs > idleLimitMs;
}

export const FLASHCARD_PROGRESS_STORAGE_KEY = 'studyhub_flashcard_progress_v1';

export interface FlashcardDeckProgress {
  masteredIds: string[];
  needsReviewIds: string[];
  updatedAt: string;
}

export type FlashcardProgressStore = Record<string, FlashcardDeckProgress>;

export function sanitizeFlashcardDeckProgress(
  raw: unknown,
  validCardIds?: Iterable<string>,
): FlashcardDeckProgress {
  const validSet = validCardIds ? new Set(validCardIds) : null;
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { masteredIds?: unknown; needsReviewIds?: unknown; updatedAt?: unknown })
    : null;

  const masteredIds: string[] = [];
  const masteredSeen = new Set<string>();
  if (Array.isArray(obj?.masteredIds)) {
    for (const item of obj.masteredIds) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!id || masteredSeen.has(id)) continue;
      if (validSet && !validSet.has(id)) continue;
      masteredSeen.add(id);
      masteredIds.push(id);
    }
  }

  const needsReviewIds: string[] = [];
  const reviewSeen = new Set<string>();
  if (Array.isArray(obj?.needsReviewIds)) {
    for (const item of obj.needsReviewIds) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!id || reviewSeen.has(id) || masteredSeen.has(id)) continue;
      if (validSet && !validSet.has(id)) continue;
      reviewSeen.add(id);
      needsReviewIds.push(id);
    }
  }

  return {
    masteredIds,
    needsReviewIds,
    updatedAt: typeof obj?.updatedAt === 'string' ? obj.updatedAt : '',
  };
}

export function parseFlashcardProgressStore(
  rawJson: string | null | undefined,
): FlashcardProgressStore {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const store: FlashcardProgressStore = {};
    for (const [deckId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanDeckId = deckId.trim();
      if (!cleanDeckId) continue;
      const sanitized = sanitizeFlashcardDeckProgress(entry);
      if (sanitized.masteredIds.length > 0 || sanitized.needsReviewIds.length > 0) {
        store[cleanDeckId] = sanitized;
      }
    }
    return store;
  } catch {
    return {};
  }
}

export function applyFlashcardMark(
  current: Pick<FlashcardDeckProgress, 'masteredIds' | 'needsReviewIds'>,
  cardId: string,
  mastered: boolean,
  nowIso: string = new Date().toISOString(),
): FlashcardDeckProgress {
  const id = cardId.trim();
  if (!id) {
    return {
      masteredIds: [...current.masteredIds],
      needsReviewIds: [...current.needsReviewIds],
      updatedAt: nowIso,
    };
  }
  if (mastered) {
    return {
      masteredIds: current.masteredIds.includes(id)
        ? [...current.masteredIds]
        : [...current.masteredIds, id],
      needsReviewIds: current.needsReviewIds.filter((item) => item !== id),
      updatedAt: nowIso,
    };
  }
  return {
    masteredIds: current.masteredIds.filter((item) => item !== id),
    needsReviewIds: current.needsReviewIds.includes(id)
      ? [...current.needsReviewIds]
      : [...current.needsReviewIds, id],
    updatedAt: nowIso,
  };
}
