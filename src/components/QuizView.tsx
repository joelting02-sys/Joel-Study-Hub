/**
 * 测验模式页面
 * - 自动读取 StudyHub/quizzes/*.json（由 AI 私教生成并实时监听）
 * - 支持：
 *   1. 全部科目卡片 + 向下箭头展开查看各测验当前进度
 *   2. 进入具体科目后的左侧科目切换功能栏
 *   3. 断点续答（自动保存当前题号与已选答案至 quiz_progress.json + localStorage）
 *   4. 历次成绩记录与未满分重测引导（直到满分为止）
 * - 核心交互规则：
 *   - 点选项里的英文单词 = 只查词翻译，绝对不会误触发作答
 *   - 作答只能点左侧字母按钮 A/B/C/D、选项空白处，或按键盘 1–4
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Award,
  CheckCircle2,
  ChevronDown,
  FolderOpen,
  HelpCircle,
  History,
  Play,
  RotateCcw,
  SkipForward,
  Trophy,
  XCircle,
} from 'lucide-react';
import type {
  FontScale,
  QuizFile,
  QuizProgressAnswer,
  QuizProgressEntry,
  QuizResultFile,
  SubjectCode,
  VocabEntry,
} from '../types/studyhub';
import {
  formatAttemptTimestamp,
  getQuizProgressMetrics,
  gradeQuiz,
  summarizeQuizAttempts,
  type QuizAttemptsOverview,
  type QuizGradeSummary,
  type QuizProgressMetrics,
} from '../lib/quizLogic';
import { extractErrorMessage } from '../lib/errors';
import type { WordClickPayload } from './InteractiveText';
import { MarkdownContent } from './MarkdownContent';

interface QuizViewProps {
  quizzes: QuizFile[];
  results: QuizResultFile[];
  quizProgress: Record<string, QuizProgressEntry>;
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  isPopoverOpen: boolean;
  onWordClick: (payload: WordClickPayload) => void;
  onSaveResult: (filename: string, result: QuizResultFile) => Promise<void>;
  onUpdateQuizProgress: (quizId: string, entry: QuizProgressEntry | null) => void;
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D'];

const READING_SIZE_CLASS: Record<FontScale, string> = {
  normal: 'text-[17px] leading-[1.75]',
  large: 'text-[19px] leading-[1.8]',
  xlarge: 'text-[21px] leading-[1.85]',
};

export const QuizView: React.FC<QuizViewProps> = ({
  quizzes,
  results,
  quizProgress,
  vocabLookupMap,
  fontScale,
  isPopoverOpen,
  onWordClick,
  onSaveResult,
  onUpdateQuizProgress,
}) => {
  const [selectedSubject, setSelectedSubject] = useState<SubjectCode | null>(null);
  const [expandedSubjects, setExpandedSubjects] = useState<Record<SubjectCode, boolean>>({});
  const [expandedHistoryByQuiz, setExpandedHistoryByQuiz] = useState<Record<string, boolean>>({});

  const [activeQuiz, setActiveQuiz] = useState<QuizFile | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [answersMap, setAnswersMap] = useState<Record<string, QuizProgressAnswer>>({});
  const [hintRevealedMap, setHintRevealedMap] = useState<Record<string, boolean>>({});
  const [lookedUpWords, setLookedUpWords] = useState<string[]>([]);
  const [sessionStartedAt, setSessionStartedAt] = useState<string>('');
  const [gradeSummary, setGradeSummary] = useState<QuizGradeSummary | null>(null);
  const [saveNotice, setSaveNotice] = useState<string>('');

  const attemptsByQuizId = useMemo(() => {
    const map = new Map<string, QuizAttemptsOverview>();
    for (const q of quizzes) {
      map.set(q.quiz_id, summarizeQuizAttempts(q.quiz_id, results));
    }
    return map;
  }, [quizzes, results]);

  const progressByQuizId = useMemo(() => {
    const map = new Map<string, QuizProgressMetrics>();
    for (const q of quizzes) {
      const metrics = getQuizProgressMetrics(q, quizProgress[q.quiz_id]);
      if (metrics) {
        map.set(q.quiz_id, metrics);
      }
    }
    return map;
  }, [quizzes, quizProgress]);

  const subjectGroups = useMemo(() => {
    const map = new Map<
      SubjectCode,
      {
        subject: SubjectCode;
        quizzes: QuizFile[];
        totalQuestions: number;
        attemptedCount: number;
        masteredCount: number;
        inProgressCount: number;
      }
    >();
    for (const q of quizzes) {
      const subj = q.subject || '未分类';
      let group = map.get(subj);
      if (!group) {
        group = {
          subject: subj,
          quizzes: [],
          totalQuestions: 0,
          attemptedCount: 0,
          masteredCount: 0,
          inProgressCount: 0,
        };
        map.set(subj, group);
      }
      group.quizzes.push(q);
      group.totalQuestions += q.questions.length;
      const attempts = attemptsByQuizId.get(q.quiz_id);
      if (attempts && attempts.attemptCount > 0) {
        group.attemptedCount += 1;
      }
      if (attempts?.hasFullScore) {
        group.masteredCount += 1;
      }
      if (progressByQuizId.has(q.quiz_id)) {
        group.inProgressCount += 1;
      }
    }
    return Array.from(map.values());
  }, [quizzes, attemptsByQuizId, progressByQuizId]);

  const overviewStats = useMemo(() => {
    let totalQuestions = 0;
    let inProgressQuizzes = 0;
    let masteredQuizzes = 0;
    for (const g of subjectGroups) {
      totalQuestions += g.totalQuestions;
      inProgressQuizzes += g.inProgressCount;
      masteredQuizzes += g.masteredCount;
    }
    return {
      totalSubjects: subjectGroups.length,
      totalQuizzes: quizzes.length,
      totalQuestions,
      inProgressQuizzes,
      masteredQuizzes,
    };
  }, [subjectGroups, quizzes.length]);

  useEffect(() => {
    if (selectedSubject !== null && !subjectGroups.some((g) => g.subject === selectedSubject)) {
      setSelectedSubject(null);
    }
  }, [selectedSubject, subjectGroups]);

  const toggleSubjectExpand = useCallback((subject: SubjectCode) => {
    setExpandedSubjects((prev) => ({
      ...prev,
      [subject]: !prev[subject],
    }));
  }, []);

  const persistCheckpoint = useCallback(
    (
      quiz: QuizFile,
      nextIndex: number,
      nextAnswers: Record<string, QuizProgressAnswer>,
      nextHints: Record<string, boolean>,
      nextLookedUp: string[],
      startedAt: string,
    ) => {
      if (Object.keys(nextAnswers).length === 0 && nextIndex === 0) {
        return;
      }
      const nowIso = new Date().toISOString();
      const revealedHints = Object.entries(nextHints)
        .filter(([, revealed]) => revealed)
        .map(([qid]) => qid);

      onUpdateQuizProgress(quiz.quiz_id, {
        quiz_id: quiz.quiz_id,
        current_index: nextIndex,
        answers: nextAnswers,
        revealed_hints: revealedHints,
        words_looked_up: nextLookedUp,
        started_at: startedAt || nowIso,
        updated_at: nowIso,
      });
    },
    [onUpdateQuizProgress],
  );

  const startQuiz = useCallback(
    (quiz: QuizFile, options?: { resume?: boolean }) => {
      const targetSubject = quiz.subject || '未分类';
      setSelectedSubject(targetSubject);

      const resumeMetrics = options?.resume ? progressByQuizId.get(quiz.quiz_id) : undefined;
      if (resumeMetrics) {
        const restoredHints: Record<string, boolean> = {};
        for (const qid of resumeMetrics.entry.revealed_hints) {
          restoredHints[qid] = true;
        }
        setActiveQuiz(quiz);
        setCurrentIndex(resumeMetrics.resumeIndex);
        setAnswersMap({ ...resumeMetrics.entry.answers });
        setHintRevealedMap(restoredHints);
        setLookedUpWords([...resumeMetrics.entry.words_looked_up]);
        setSessionStartedAt(resumeMetrics.entry.started_at || new Date().toISOString());
        setGradeSummary(null);
        setSaveNotice('');
        return;
      }

      onUpdateQuizProgress(quiz.quiz_id, null);
      setActiveQuiz(quiz);
      setCurrentIndex(0);
      setAnswersMap({});
      setHintRevealedMap({});
      setLookedUpWords([]);
      setSessionStartedAt(new Date().toISOString());
      setGradeSummary(null);
      setSaveNotice('');
    },
    [progressByQuizId, onUpdateQuizProgress],
  );

  const handleQuizWordClick = useCallback(
    (payload: WordClickPayload) => {
      const token = payload.matchedGlossaryKey || payload.surface;
      setLookedUpWords((prev) => {
        if (prev.includes(token)) return prev;
        const nextLookedUp = [...prev, token];
        if (activeQuiz && !gradeSummary && (Object.keys(answersMap).length > 0 || currentIndex > 0)) {
          persistCheckpoint(
            activeQuiz,
            currentIndex,
            answersMap,
            hintRevealedMap,
            nextLookedUp,
            sessionStartedAt,
          );
        }
        return nextLookedUp;
      });
      onWordClick(payload);
    },
    [
      onWordClick,
      activeQuiz,
      gradeSummary,
      answersMap,
      currentIndex,
      hintRevealedMap,
      sessionStartedAt,
      persistCheckpoint,
    ],
  );

  const currentQuestion = activeQuiz ? activeQuiz.questions[currentIndex] : null;
  const currentAnswer = currentQuestion ? answersMap[currentQuestion.id] : undefined;
  const isAnswered = currentAnswer !== undefined;

  const selectAnswer = useCallback(
    (optionIndex: number) => {
      if (!activeQuiz || !currentQuestion || isAnswered) return;
      if (optionIndex < 0 || optionIndex >= currentQuestion.options.length) return;
      const nextAnswers: Record<string, QuizProgressAnswer> = {
        ...answersMap,
        [currentQuestion.id]: {
          chosen_index: optionIndex,
          used_hint: Boolean(hintRevealedMap[currentQuestion.id]),
        },
      };
      setAnswersMap(nextAnswers);
      persistCheckpoint(
        activeQuiz,
        currentIndex,
        nextAnswers,
        hintRevealedMap,
        lookedUpWords,
        sessionStartedAt,
      );
    },
    [
      activeQuiz,
      currentQuestion,
      isAnswered,
      answersMap,
      hintRevealedMap,
      currentIndex,
      lookedUpWords,
      sessionStartedAt,
      persistCheckpoint,
    ],
  );

  const finishQuiz = useCallback(
    async (finalAnswers: Record<string, QuizProgressAnswer>) => {
      if (!activeQuiz) return;
      const graded = gradeQuiz(activeQuiz, finalAnswers, lookedUpWords);
      setGradeSummary(graded);
      try {
        await onSaveResult(graded.filename, graded.result);
        setSaveNotice(`results/${graded.filename}`);
        onUpdateQuizProgress(activeQuiz.quiz_id, null);
      } catch (err) {
        setSaveNotice(`结果保存失败：${extractErrorMessage(err, '未知错误')}`);
      }
    },
    [activeQuiz, lookedUpWords, onSaveResult, onUpdateQuizProgress],
  );

  const handleNext = useCallback(() => {
    if (!activeQuiz) return;
    if (currentIndex + 1 < activeQuiz.questions.length) {
      const nextIndex = currentIndex + 1;
      setCurrentIndex(nextIndex);
      persistCheckpoint(
        activeQuiz,
        nextIndex,
        answersMap,
        hintRevealedMap,
        lookedUpWords,
        sessionStartedAt,
      );
    } else {
      void finishQuiz(answersMap);
    }
  }, [
    activeQuiz,
    currentIndex,
    answersMap,
    hintRevealedMap,
    lookedUpWords,
    sessionStartedAt,
    persistCheckpoint,
    finishQuiz,
  ]);

  const handleSkip = useCallback(() => {
    if (!activeQuiz || !currentQuestion) return;
    const nextAnswers: Record<string, QuizProgressAnswer> = {
      ...answersMap,
      [currentQuestion.id]: {
        chosen_index: -1,
        used_hint: Boolean(hintRevealedMap[currentQuestion.id]),
      },
    };
    setAnswersMap(nextAnswers);
    if (currentIndex + 1 < activeQuiz.questions.length) {
      const nextIndex = currentIndex + 1;
      setCurrentIndex(nextIndex);
      persistCheckpoint(
        activeQuiz,
        nextIndex,
        nextAnswers,
        hintRevealedMap,
        lookedUpWords,
        sessionStartedAt,
      );
    } else {
      void finishQuiz(nextAnswers);
    }
  }, [
    activeQuiz,
    currentQuestion,
    answersMap,
    hintRevealedMap,
    currentIndex,
    lookedUpWords,
    sessionStartedAt,
    persistCheckpoint,
    finishQuiz,
  ]);

  const handleRevealHint = () => {
    if (!activeQuiz || !currentQuestion) return;
    const nextHints = { ...hintRevealedMap, [currentQuestion.id]: true };
    setHintRevealedMap(nextHints);
    if (Object.keys(answersMap).length > 0 || currentIndex > 0) {
      persistCheckpoint(
        activeQuiz,
        currentIndex,
        answersMap,
        nextHints,
        lookedUpWords,
        sessionStartedAt,
      );
    }
  };

  // 键盘快捷键：1–4 作答（弹窗关闭且未聚焦输入框时）；Enter 进入下一题
  useEffect(() => {
    if (!activeQuiz || gradeSummary || !currentQuestion) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (isPopoverOpen) return;

      if (!isAnswered && ['1', '2', '3', '4'].includes(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < currentQuestion.options.length) {
          e.preventDefault();
          selectAnswer(idx);
        }
      } else if (isAnswered && e.key === 'Enter') {
        e.preventDefault();
        handleNext();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeQuiz, gradeSummary, currentQuestion, isAnswered, isPopoverOpen, selectAnswer, handleNext]);

  // ==================== 视图 1：测验成绩报告 ====================
  if (activeQuiz && gradeSummary) {
    const { result, passed, wrongQuestions } = gradeSummary;
    const isFullScore = result.total > 0 && result.score === result.total;
    const remainingWrong = Math.max(0, result.total - result.score);
    const attemptsOverview = summarizeQuizAttempts(activeQuiz.quiz_id, results, result);

    return (
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {activeQuiz.subject} · 测验结果报告
            </p>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
              {activeQuiz.title}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => startQuiz(activeQuiz, { resume: false })}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RotateCcw className="h-4 w-4" />
              <span>{isFullScore ? '再练一次' : '重新测验'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedSubject(activeQuiz.subject || '未分类');
                setActiveQuiz(null);
                setGradeSummary(null);
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>返回科目测验列表</span>
            </button>
          </div>
        </div>

        {/* 满分通关 / 重测冲刺引导横幅 */}
        {isFullScore ? (
          <section
            aria-label="满分通关提示"
            className="flex flex-col justify-between gap-4 rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 sm:flex-row sm:items-center dark:border-emerald-800/70 dark:bg-emerald-950/30"
          >
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-600 text-white dark:bg-emerald-500">
                <Trophy className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-emerald-900 dark:text-emerald-200">
                  恭喜满分通关！（{result.score} / {result.total}）
                </h2>
                <p className="mt-1 text-sm text-emerald-800 dark:text-emerald-300">
                  {attemptsOverview.attemptCount <= 1
                    ? '首次作答即取得满分，本套测验已完全掌握，无需继续重测。'
                    : `经过 ${attemptsOverview.attemptCount} 次挑战成功拿到满分，可以不再继续重测了！`}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setSelectedSubject(activeQuiz.subject || '未分类');
                  setActiveQuiz(null);
                  setGradeSummary(null);
                }}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <CheckCircle2 className="h-4 w-4" />
                <span>完成，返回列表</span>
              </button>
            </div>
          </section>
        ) : (
          <section
            aria-label="重测提示"
            className="flex flex-col justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50/80 p-5 sm:flex-row sm:items-center dark:border-amber-800/70 dark:bg-amber-950/30"
          >
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-500 text-white dark:bg-amber-600">
                <Award className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-amber-950 dark:text-amber-200">
                  本次得分 {result.score} / {result.total}，距离满分还差 {remainingWrong} 题
                </h2>
                <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-300">
                  当前已测 {attemptsOverview.attemptCount} 次
                  {attemptsOverview.bestAttempt
                    ? `（历史最高 ${attemptsOverview.bestAttempt.score}/${attemptsOverview.bestAttempt.total}）`
                    : ''}
                  。要不要先看下方错题解析，然后立即重测冲刺满分？
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => startQuiz(activeQuiz, { resume: false })}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
              >
                <RotateCcw className="h-4 w-4" />
                <span>立即重新测验（冲刺满分）</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedSubject(activeQuiz.subject || '未分类');
                  setActiveQuiz(null);
                  setGradeSummary(null);
                }}
                className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-white px-3.5 py-2 text-sm font-medium text-amber-900 transition-colors hover:bg-amber-100/60 whitespace-nowrap dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200 dark:hover:bg-slate-800"
              >
                <span>暂不重测</span>
              </button>
            </div>
          </section>
        )}

        {/* 核心成绩概览 */}
        <section
          aria-label="成绩统计"
          className="grid grid-cols-1 gap-6 rounded-xl border border-slate-200 bg-white p-6 sm:grid-cols-3 dark:border-slate-800 dark:bg-[#131C31]"
        >
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">本次得分</p>
            <p className="mt-2 font-mono text-4xl font-bold tabular-nums text-slate-900 dark:text-slate-50">
              {result.score}
              <span className="text-xl font-normal text-slate-400"> / {result.total}</span>
            </p>
          </div>

          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">正确率（及格线 {activeQuiz.pass_rate}%）</p>
            <div className="mt-2 flex items-baseline gap-3">
              <span className="font-mono text-4xl font-bold tabular-nums text-slate-900 dark:text-slate-50">
                {result.percent}%
              </span>
              <span
                className={
                  isFullScore
                    ? 'inline-flex items-center gap-1 text-base font-semibold text-emerald-700 dark:text-emerald-400'
                    : passed
                      ? 'inline-flex items-center gap-1 text-base font-semibold text-emerald-700 dark:text-emerald-400'
                      : 'inline-flex items-center gap-1 text-base font-semibold text-red-700 dark:text-red-400'
                }
              >
                {passed ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
                {isFullScore ? '满分' : passed ? '已及格' : '未及格'}
              </span>
            </div>
          </div>

          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">结果文件已自动写出</p>
            <p className="mt-2 break-all font-mono text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              {saveNotice || '保存中…'}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              已累计记录 {attemptsOverview.attemptCount} 次完整作答
            </p>
          </div>
        </section>

        {/* 历次作答成绩记录 */}
        {attemptsOverview.attemptCount > 0 && (
          <section
            aria-label="历次测验成绩记录"
            className="space-y-3 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#131C31]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  历次测验成绩记录（共 {attemptsOverview.attemptCount} 次）
                </h2>
              </div>
              {attemptsOverview.bestAttempt && (
                <span className="text-xs font-medium tabular-nums text-slate-500 dark:text-slate-400">
                  历史最高：{attemptsOverview.bestAttempt.score}/{attemptsOverview.bestAttempt.total} ({attemptsOverview.bestAttempt.percent}%)
                </span>
              )}
            </div>

            <div className="flex flex-wrap gap-2.5">
              {attemptsOverview.attempts.map((att) => {
                const isLatest = att.attemptNumber === attemptsOverview.attemptCount;
                const tsLabel = formatAttemptTimestamp(att.finished_at);
                return (
                  <div
                    key={`${att.attemptNumber}-${att.finished_at}`}
                    className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm tabular-nums ${
                      att.isFullScore
                        ? 'border-emerald-300 bg-emerald-50/80 text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/35 dark:text-emerald-200'
                        : isLatest
                          ? 'border-blue-300 bg-blue-50/70 text-blue-900 dark:border-blue-700 dark:bg-blue-950/35 dark:text-blue-200'
                          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300'
                    }`}
                  >
                    <span className="font-semibold">第 {att.attemptNumber} 次</span>
                    <span className="font-mono font-bold">
                      {att.score}/{att.total}
                    </span>
                    <span className="text-xs opacity-80">({att.percent}%)</span>
                    {att.deltaFromPrev !== null && att.deltaFromPrev !== 0 && (
                      <span
                        className={`text-xs font-semibold ${
                          att.deltaFromPrev > 0
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {att.deltaFromPrev > 0 ? `+${att.deltaFromPrev}` : att.deltaFromPrev}
                      </span>
                    )}
                    {att.isFullScore && (
                      <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[11px] font-semibold text-white dark:bg-emerald-500">
                        满分
                      </span>
                    )}
                    {isLatest && (
                      <span className="rounded bg-slate-900/10 px-1.5 py-0.5 text-[11px] font-medium dark:bg-white/10">
                        本次
                      </span>
                    )}
                    {tsLabel && <span className="text-xs opacity-65">{tsLabel}</span>}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 本次查询过的单词 */}
        {result.words_looked_up.length > 0 && (
          <section className="space-y-2 border-t border-slate-200 pt-6 dark:border-slate-800">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              本次点词查询记录（{result.words_looked_up.length} 词）
            </h2>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              {result.words_looked_up.join(' · ')}
            </p>
          </section>
        )}

        {/* 错题列表 */}
        <section className="space-y-4 border-t border-slate-200 pt-6 dark:border-slate-800">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            {wrongQuestions.length > 0
              ? `错题与未作答回顾（${wrongQuestions.length} 题）`
              : '全部答对，没有错题'}
          </h2>

          {wrongQuestions.length > 0 && (
            <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#131C31]">
              {wrongQuestions.map(({ question, index, chosenIndex }) => (
                <article key={question.id} className="space-y-3 p-6">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-mono font-medium">
                      第 {index + 1} 题 · {question.id}
                    </span>
                    {question.source && <span>{question.source}</span>}
                  </div>

                  <div
                    data-study-selectable="true"
                    data-study-source={`${activeQuiz.title} · Q${index + 1}`}
                    data-study-subject={activeQuiz.subject}
                    className={`${READING_SIZE_CLASS[fontScale]} text-slate-900 dark:text-slate-100`}
                  >
                    <MarkdownContent
                      text={question.stem}
                      interactive
                      glossary={activeQuiz.glossary}
                      source={`${activeQuiz.title} · Q${index + 1}`}
                      subject={activeQuiz.subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={handleQuizWordClick}
                    />
                  </div>

                  <div className="grid gap-3 text-sm sm:grid-cols-2">
                    <div className="space-y-1 text-red-700 dark:text-red-400">
                      <span className="font-medium">你的选择：</span>
                      {chosenIndex >= 0 ? (
                        <div className="flex items-baseline gap-1.5">
                          <span className="shrink-0 font-mono font-semibold">{OPTION_LETTERS[chosenIndex]}.</span>
                          <div className="min-w-0 flex-1">
                            <MarkdownContent
                              text={question.options[chosenIndex]}
                              interactive
                              compact
                              glossary={activeQuiz.glossary}
                              source={`${activeQuiz.title} · Q${index + 1}`}
                              subject={activeQuiz.subject}
                              vocabLookupMap={vocabLookupMap}
                              onWordClick={handleQuizWordClick}
                            />
                          </div>
                        </div>
                      ) : (
                        <span>已跳过</span>
                      )}
                    </div>
                    <div className="space-y-1 font-medium text-emerald-700 dark:text-emerald-400">
                      <span>正确答案：</span>
                      <div className="flex items-baseline gap-1.5">
                        <span className="shrink-0 font-mono font-semibold">{OPTION_LETTERS[question.correct_index]}.</span>
                        <div className="min-w-0 flex-1">
                          <MarkdownContent
                            text={question.options[question.correct_index]}
                            interactive
                            compact
                            glossary={activeQuiz.glossary}
                            source={`${activeQuiz.title} · Q${index + 1}`}
                            subject={activeQuiz.subject}
                            vocabLookupMap={vocabLookupMap}
                            onWordClick={handleQuizWordClick}
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                    <p className="font-semibold text-slate-700 dark:text-slate-200">解析：</p>
                    <MarkdownContent
                      text={question.explanation_zh}
                      interactive
                      compact
                      glossary={activeQuiz.glossary}
                      source={`${activeQuiz.title} · Q${index + 1}`}
                      subject={activeQuiz.subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={handleQuizWordClick}
                    />
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // ==================== 视图 2：答题进行中 ====================
  if (activeQuiz && currentQuestion) {
    const progressPercent = Math.round(((currentIndex + 1) / activeQuiz.questions.length) * 100);
    const isHintVisible = Boolean(hintRevealedMap[currentQuestion.id]);
    const questionSource = `${activeQuiz.title} · Q${currentIndex + 1}`;
    const isCorrectAnswer =
      isAnswered && currentAnswer.chosen_index === currentQuestion.correct_index;
    const hasSavedDraft = Object.keys(answersMap).length > 0 || currentIndex > 0;

    return (
      <div className="mx-auto max-w-4xl space-y-6">
        {/* 顶部栏与进度条 */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <button
              type="button"
              onClick={() => {
                setSelectedSubject(activeQuiz.subject || '未分类');
                setActiveQuiz(null);
              }}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>{hasSavedDraft ? '保存并返回列表' : '返回列表'}</span>
            </button>

            <div className="flex flex-wrap items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
              {hasSavedDraft && (
                <span className="rounded-md bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                  断点已自动保存
                </span>
              )}
              <span className="font-medium text-slate-900 dark:text-slate-100">
                {activeQuiz.title}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                第 {currentIndex + 1} / {activeQuiz.questions.length} 题
              </span>
            </div>
          </div>

          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
            role="progressbar"
            aria-valuenow={progressPercent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="答题进度"
          >
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-200 dark:bg-blue-500"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>

        {/* 题目主面板 */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8 dark:border-slate-800 dark:bg-[#131C31]">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>
              {currentQuestion.type === 'true_false' ? '判断题' : '单选题'} · 点英文单词查词翻译 ·
              点左侧字母、选项空白处或按 1–{currentQuestion.options.length} 作答
            </span>
            {currentQuestion.source && <span>{currentQuestion.source}</span>}
          </div>

          <div
            data-testid="quiz-question-stem"
            data-study-selectable="true"
            data-study-source={questionSource}
            data-study-subject={activeQuiz.subject}
            className={`mt-5 font-medium text-slate-900 dark:text-slate-50 ${READING_SIZE_CLASS[fontScale]}`}
          >
            <MarkdownContent
              text={currentQuestion.stem}
              interactive
              glossary={activeQuiz.glossary}
              source={questionSource}
              subject={activeQuiz.subject}
              vocabLookupMap={vocabLookupMap}
              onWordClick={handleQuizWordClick}
            />
          </div>

          {isHintVisible && currentQuestion.hint && (
            <div
              data-study-selectable="true"
              data-study-source={questionSource}
              data-study-subject={activeQuiz.subject}
              className="mt-5 space-y-1 rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 text-sm text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200"
            >
              <p className="font-semibold">提示：</p>
              <MarkdownContent
                text={currentQuestion.hint}
                interactive
                compact
                glossary={activeQuiz.glossary}
                source={questionSource}
                subject={activeQuiz.subject}
                vocabLookupMap={vocabLookupMap}
                onWordClick={handleQuizWordClick}
              />
            </div>
          )}

          {/* 选项列表 */}
          <div className="mt-6 space-y-3" data-testid="quiz-options-list">
            {currentQuestion.options.map((optText, idx) => {
              const letter = OPTION_LETTERS[idx] || String(idx + 1);
              const isChosen = isAnswered && currentAnswer.chosen_index === idx;
              const isRight = idx === currentQuestion.correct_index;

              let rowStyle =
                'border-slate-200 bg-slate-50/60 hover:border-blue-300 hover:bg-blue-50/40 dark:border-slate-800 dark:bg-slate-900/50 dark:hover:border-blue-700 dark:hover:bg-blue-950/30';
              let letterBtnStyle =
                'border-slate-300 bg-white text-slate-700 hover:border-blue-600 hover:bg-blue-600 hover:text-white dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-blue-500 dark:hover:bg-blue-500';

              if (isAnswered) {
                if (isRight) {
                  rowStyle =
                    'border-emerald-300 bg-emerald-50/70 dark:border-emerald-700 dark:bg-emerald-950/35';
                  letterBtnStyle =
                    'border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500';
                } else if (isChosen) {
                  rowStyle =
                    'border-red-300 bg-red-50/70 dark:border-red-800 dark:bg-red-950/35';
                  letterBtnStyle =
                    'border-red-600 bg-red-600 text-white dark:border-red-500 dark:bg-red-500';
                } else {
                  rowStyle =
                    'border-slate-200 bg-white opacity-70 dark:border-slate-800 dark:bg-slate-900/30';
                }
              }

              return (
                <div
                  key={idx}
                  data-testid={`quiz-option-${idx}`}
                  onClick={() => {
                    const sel = window.getSelection()?.toString().trim();
                    if (sel) return;
                    selectAnswer(idx);
                  }}
                  className={`flex items-start gap-4 rounded-xl border p-4 transition-colors ${
                    isAnswered ? '' : 'cursor-pointer'
                  } ${rowStyle}`}
                >
                  <button
                    type="button"
                    disabled={isAnswered}
                    aria-label={`选择选项 ${letter}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectAnswer(idx);
                    }}
                    className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border font-mono text-sm font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${letterBtnStyle}`}
                  >
                    {letter}
                  </button>

                  <div
                    data-study-selectable="true"
                    data-study-source={questionSource}
                    data-study-subject={activeQuiz.subject}
                    className={`min-w-0 flex-1 pt-0.5 text-slate-800 dark:text-slate-100 ${READING_SIZE_CLASS[fontScale]}`}
                  >
                    <MarkdownContent
                      text={optText}
                      interactive
                      compact
                      glossary={activeQuiz.glossary}
                      source={questionSource}
                      subject={activeQuiz.subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={handleQuizWordClick}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {isAnswered && (
            <div
              data-testid="quiz-answer-feedback"
              className={`mt-6 rounded-xl border p-5 ${
                isCorrectAnswer
                  ? 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-800/70 dark:bg-emerald-950/30'
                  : 'border-red-200 bg-red-50/60 dark:border-red-800/70 dark:bg-red-950/30'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  className={`inline-flex items-center gap-2 text-base font-semibold ${
                    isCorrectAnswer
                      ? 'text-emerald-800 dark:text-emerald-300'
                      : 'text-red-800 dark:text-red-300'
                  }`}
                >
                  {isCorrectAnswer ? (
                    <>
                      <CheckCircle2 className="h-5 w-5" />
                      <span>回答正确</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-5 w-5" />
                      <span>
                        回答错误 · 正确答案是 {OPTION_LETTERS[currentQuestion.correct_index]}
                      </span>
                    </>
                  )}
                </p>
                {currentQuestion.source && (
                  <span className="text-xs text-slate-600 dark:text-slate-400">
                    出处：{currentQuestion.source}
                  </span>
                )}
              </div>
              <div
                data-study-selectable="true"
                data-study-source={questionSource}
                data-study-subject={activeQuiz.subject}
                className="mt-2.5 text-base leading-relaxed text-slate-800 dark:text-slate-200"
              >
                <MarkdownContent
                  text={currentQuestion.explanation_zh}
                  interactive
                  compact
                  glossary={activeQuiz.glossary}
                  source={questionSource}
                  subject={activeQuiz.subject}
                  vocabLookupMap={vocabLookupMap}
                  onWordClick={handleQuizWordClick}
                />
              </div>
            </div>
          )}

          {/* 底部控制栏 */}
          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-5 dark:border-slate-800">
            <div className="flex items-center gap-2">
              {currentQuestion.hint && !isAnswered && (
                <button
                  type="button"
                  onClick={handleRevealHint}
                  disabled={isHintVisible}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <HelpCircle className="h-4 w-4" />
                  <span>{isHintVisible ? '已显示提示' : '提示 (Hint)'}</span>
                </button>
              )}

              {!isAnswered && (
                <button
                  type="button"
                  onClick={handleSkip}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <SkipForward className="h-4 w-4" />
                  <span>跳过 (Skip)</span>
                </button>
              )}
            </div>

            {isAnswered && (
              <button
                type="button"
                onClick={handleNext}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
              >
                <span>
                  {currentIndex + 1 < activeQuiz.questions.length ? '下一题' : '完成并查看成绩'}
                </span>
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ==================== 视图 3B：指定科目工作区（左侧科目切换栏 + 右侧测验列表） ====================
  const activeGroup = selectedSubject
    ? subjectGroups.find((g) => g.subject === selectedSubject) ?? null
    : null;

  if (activeGroup) {
    return (
      <div className="mx-auto max-w-6xl">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
          {/* 左侧科目功能栏 */}
          <aside
            aria-label="科目切换栏"
            className="w-full shrink-0 rounded-xl border border-slate-200 bg-white p-3.5 lg:sticky lg:top-8 lg:w-64 dark:border-slate-800 dark:bg-[#131C31]"
          >
            <button
              type="button"
              onClick={() => setSelectedSubject(null)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800/70 dark:hover:text-slate-50"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span>返回全部科目</span>
            </button>

            <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-800">
              <p className="px-2.5 pb-2 text-xs font-semibold tracking-wide text-slate-400 dark:text-slate-500">
                切换科目 ({subjectGroups.length})
              </p>

              <div className="flex gap-2 overflow-x-auto pb-1 lg:flex-col lg:gap-1 lg:overflow-visible lg:pb-0">
                {subjectGroups.map((group) => {
                  const isCurrent = group.subject === activeGroup.subject;
                  const allMastered =
                    group.quizzes.length > 0 && group.masteredCount === group.quizzes.length;
                  return (
                    <button
                      key={group.subject}
                      type="button"
                      aria-current={isCurrent ? 'page' : undefined}
                      onClick={() => setSelectedSubject(group.subject)}
                      className={`flex shrink-0 items-start justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors lg:w-full ${
                        isCurrent
                          ? 'border-blue-300 bg-blue-50/90 text-blue-900 dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-100'
                          : 'border-transparent text-slate-700 hover:bg-slate-100/80 dark:text-slate-300 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="line-clamp-2 text-sm font-semibold leading-snug">
                          {group.subject}
                        </p>
                        <p className="mt-0.5 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                          {group.quizzes.length} 套测验 · 满分 {group.masteredCount}/{group.quizzes.length}
                        </p>
                      </div>
                      <div className="mt-0.5 flex shrink-0 items-center gap-1">
                        {group.inProgressCount > 0 && (
                          <span
                            title="有未完成的作答进度"
                            className="h-2 w-2 rounded-full bg-blue-500"
                          />
                        )}
                        {allMastered && (
                          <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </aside>

          {/* 右侧当前科目测验列表 */}
          <div className="min-w-0 flex-1 space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-800">
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
                  {activeGroup.subject}
                </h1>
                <p className="mt-1 text-sm text-slate-500 tabular-nums dark:text-slate-400">
                  {activeGroup.quizzes.length} 套测验 · 共 {activeGroup.totalQuestions} 题 · 已满分{' '}
                  {activeGroup.masteredCount}/{activeGroup.quizzes.length}
                </p>
              </div>
            </div>

            <div className="space-y-4">
              {activeGroup.quizzes.map((quiz) => {
                const total = quiz.questions.length;
                const glossaryCount = quiz.glossary ? Object.keys(quiz.glossary).length : 0;
                const progress = progressByQuizId.get(quiz.quiz_id);
                const attempts = attemptsByQuizId.get(quiz.quiz_id);
                const attemptCount = attempts?.attemptCount ?? 0;
                const hasFullScore = attempts?.hasFullScore ?? false;
                const best = attempts?.bestAttempt ?? null;

                const showAllHistory = Boolean(expandedHistoryByQuiz[quiz.quiz_id]);
                const displayedAttempts =
                  attempts && !showAllHistory && attempts.attempts.length > 8
                    ? attempts.attempts.slice(-8)
                    : attempts?.attempts ?? [];

                let statusBadge: React.ReactNode;
                if (progress) {
                  statusBadge = (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-700 tabular-nums dark:bg-blue-950/60 dark:text-blue-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-blue-600 dark:bg-blue-400" />
                      进行中 · 第 {progress.resumeQuestionNumber}/{total} 题
                    </span>
                  );
                } else if (hasFullScore) {
                  statusBadge = (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                      <Trophy className="h-3.5 w-3.5" />
                      <span>满分通关</span>
                    </span>
                  );
                } else if (attemptCount > 0) {
                  statusBadge = (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                      <span>待冲刺满分</span>
                    </span>
                  );
                } else {
                  statusBadge = (
                    <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                      未开始
                    </span>
                  );
                }

                return (
                  <article
                    key={quiz.quiz_id}
                    className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#131C31]"
                  >
                    <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-50">
                            {quiz.title}
                          </h2>
                          {statusBadge}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-slate-500 dark:text-slate-400">
                          <span className="tabular-nums">{total} 题</span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">及格线 {quiz.pass_rate}%</span>
                          {glossaryCount > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="tabular-nums">内置专业术语 {glossaryCount} 条</span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* 明确的操作按钮（替代原本的单一箭头） */}
                      <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                        {progress ? (
                          <>
                            <button
                              type="button"
                              onClick={() => startQuiz(quiz, { resume: true })}
                              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                            >
                              <Play className="h-4 w-4" />
                              <span>继续作答</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => startQuiz(quiz, { resume: false })}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                            >
                              <RotateCcw className="h-4 w-4" />
                              <span>从头重测</span>
                            </button>
                          </>
                        ) : hasFullScore ? (
                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: false })}
                            className="inline-flex items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50/80 px-4 py-2.5 text-sm font-semibold text-emerald-800 transition-colors hover:bg-emerald-100 whitespace-nowrap dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-200 dark:hover:bg-emerald-950/70"
                          >
                            <RotateCcw className="h-4 w-4" />
                            <span>再练一次</span>
                          </button>
                        ) : attemptCount > 0 ? (
                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: false })}
                            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                          >
                            <RotateCcw className="h-4 w-4" />
                            <span>重新测验</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: false })}
                            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                          >
                            <Play className="h-4 w-4" />
                            <span>开始测验</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 断点进度条 */}
                    {progress && (
                      <div className="space-y-2 rounded-lg border border-blue-200/80 bg-blue-50/50 p-3.5 dark:border-blue-900/60 dark:bg-blue-950/25">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-blue-900 dark:text-blue-200">
                          <span className="tabular-nums">
                            上次做到第 {progress.resumeQuestionNumber} / {total} 题（已答{' '}
                            {progress.answeredCount} 题，答对 {progress.correctCount} 题）
                          </span>
                          <span className="font-mono tabular-nums">{progress.percent}%</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-blue-900/50">
                          <div
                            className="h-full rounded-full bg-blue-600 transition-all dark:bg-blue-400"
                            style={{ width: `${progress.percent}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {/* 历次测验成绩列表 */}
                    {attempts && attempts.attemptCount > 0 && (
                      <div className="space-y-2 border-t border-slate-100 pt-3.5 dark:border-slate-800/80">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <History className="h-3.5 w-3.5 text-slate-400" />
                            <span>
                              已测 {attempts.attemptCount} 次 · 最高{' '}
                              {best ? `${best.score}/${best.total} (${best.percent}%)` : '-'}
                              {hasFullScore && attempts.firstFullScoreAttemptNumber
                                ? ` · 第 ${attempts.firstFullScoreAttemptNumber} 次拿到满分`
                                : ' · 尚未满分，可重测冲刺'}
                            </span>
                          </span>
                          {attempts.attempts.length > 8 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedHistoryByQuiz((prev) => ({
                                  ...prev,
                                  [quiz.quiz_id]: !prev[quiz.quiz_id],
                                }))
                              }
                              className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                            >
                              {showAllHistory ? '收起早期记录' : `查看全部 ${attempts.attempts.length} 次`}
                            </button>
                          )}
                        </div>

                        <div className="flex flex-wrap gap-2">
                          {displayedAttempts.map((att) => (
                            <span
                              key={`${att.attemptNumber}-${att.finished_at}`}
                              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs tabular-nums ${
                                att.isFullScore
                                  ? 'border-emerald-300 bg-emerald-50 font-semibold text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                  : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300'
                              }`}
                            >
                              <span>第 {att.attemptNumber} 次</span>
                              <span className="font-mono font-semibold">
                                {att.score}/{att.total}
                              </span>
                              {att.isFullScore && <span>满分 ✓</span>}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== 视图 3A：全部科目入口 ====================
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="border-b border-slate-200 pb-5 dark:border-slate-800">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
          全部科目
        </h1>
        <p className="mt-1 text-sm text-slate-500 tabular-nums dark:text-slate-400">
          {overviewStats.totalSubjects} 个科目 · {overviewStats.totalQuizzes} 套测验 · 共{' '}
          {overviewStats.totalQuestions} 题
          {overviewStats.inProgressQuizzes > 0 && ` · 进行中 ${overviewStats.inProgressQuizzes} 套`}
          {overviewStats.masteredQuizzes > 0 &&
            ` · 已满分 ${overviewStats.masteredQuizzes}/${overviewStats.totalQuizzes}`}
        </p>
      </div>

      {quizzes.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-[#131C31]">
          <p className="text-base font-medium text-slate-800 dark:text-slate-200">暂无测验</p>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
            正在实时监听本地 <span className="font-mono">quizzes/</span> 目录，本地 Agent 写入测验
            JSON 后会自动出现在这里。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
          {subjectGroups.map((group) => {
            const isExpanded = Boolean(expandedSubjects[group.subject]);
            return (
              <div
                key={group.subject}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors hover:border-slate-300 dark:border-slate-800 dark:bg-[#131C31] dark:hover:border-slate-700"
              >
                {/* 头部：左侧进入科目，右侧独立向下箭头展开进度（避免嵌套 button） */}
                <div className="flex items-stretch">
                  <button
                    type="button"
                    onClick={() => setSelectedSubject(group.subject)}
                    className="group flex min-w-0 flex-1 items-center gap-3.5 p-5 text-left transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                  >
                    <FolderOpen className="h-5 w-5 shrink-0 text-blue-600 dark:text-blue-400" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <h2 className="truncate text-lg font-semibold text-slate-900 group-hover:text-blue-700 dark:text-slate-50 dark:group-hover:text-blue-300">
                        {group.subject}
                      </h2>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                        <span>
                          {group.quizzes.length} 套测验 · 共 {group.totalQuestions} 题
                        </span>
                        {group.inProgressCount > 0 && (
                          <span className="rounded bg-blue-50 px-1.5 py-0.5 font-semibold text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                            进行中 {group.inProgressCount}
                          </span>
                        )}
                        {group.masteredCount > 0 && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                            满分 {group.masteredCount}/{group.quizzes.length}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? '收起' : '展开'} ${group.subject} 测验进度`}
                    onClick={() => toggleSubjectExpand(group.subject)}
                    className="flex shrink-0 items-center gap-1.5 border-l border-slate-100 px-4 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800/60 dark:hover:text-slate-50"
                  >
                    <span>进度</span>
                    <ChevronDown
                      className={`h-4 w-4 transition-transform duration-200 ${
                        isExpanded ? 'rotate-180' : ''
                      }`}
                    />
                  </button>
                </div>

                {/* 展开后的单科测验进度面板 */}
                {isExpanded && (
                  <div className="divide-y divide-slate-100 border-t border-slate-200 bg-slate-50/60 dark:divide-slate-800/80 dark:border-slate-800 dark:bg-slate-900/35">
                    {group.quizzes.map((quiz) => {
                      const total = quiz.questions.length;
                      const progress = progressByQuizId.get(quiz.quiz_id);
                      const attempts = attemptsByQuizId.get(quiz.quiz_id);
                      const attemptCount = attempts?.attemptCount ?? 0;
                      const hasFullScore = attempts?.hasFullScore ?? false;
                      const best = attempts?.bestAttempt ?? null;

                      let progressBarWidth = 0;
                      let progressBarColor = 'bg-slate-300 dark:bg-slate-700';
                      let progressText = `未开始 · 0 / ${total} 题`;

                      if (progress) {
                        progressBarWidth = progress.percent;
                        progressBarColor = 'bg-blue-600 dark:bg-blue-400';
                        progressText = `做到第 ${progress.resumeQuestionNumber} / ${total} 题（已答 ${progress.answeredCount} 题）`;
                      } else if (hasFullScore) {
                        progressBarWidth = 100;
                        progressBarColor = 'bg-emerald-600 dark:bg-emerald-400';
                        progressText = `满分通关 ${total}/${total}（共 ${attemptCount} 次）`;
                      } else if (attemptCount > 0 && best) {
                        progressBarWidth = best.percent;
                        progressBarColor = 'bg-amber-500 dark:bg-amber-400';
                        progressText = `已测 ${attemptCount} 次 · 最高 ${best.score}/${best.total}（未满分）`;
                      }

                      return (
                        <div
                          key={quiz.quiz_id}
                          className="flex items-center justify-between gap-3 px-5 py-3.5"
                        >
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                              {quiz.title}
                            </p>
                            <p className="text-xs text-slate-600 tabular-nums dark:text-slate-400">
                              {progressText}
                            </p>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                              <div
                                className={`h-full rounded-full transition-all ${progressBarColor}`}
                                style={{ width: `${progressBarWidth}%` }}
                              />
                            </div>
                            {attempts && attempts.attemptCount > 0 && (
                              <p className="truncate text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                                历次：
                                {attempts.attempts
                                  .map((a) => `第${a.attemptNumber}次 ${a.score}/${a.total}`)
                                  .join(' · ')}
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: Boolean(progress) })}
                            className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                              progress
                                ? 'bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600'
                                : hasFullScore
                                  ? 'border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                  : attemptCount > 0
                                    ? 'bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600'
                                    : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                            }`}
                          >
                            {progress
                              ? '继续作答'
                              : hasFullScore
                                ? '再练一次'
                                : attemptCount > 0
                                  ? '重新测验'
                                  : '开始测验'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
