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

import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Award,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Clock,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  HelpCircle,
  History,
  Languages,
  LayoutGrid,
  Loader2,
  Maximize2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Shuffle,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Target,
  Trophy,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  AppPreferences,
  FontScale,
  QuizFile,
  QuizLayoutMode,
  QuizProgressAnswer,
  QuizProgressEntry,
  QuizQuestion,
  QuizResultFile,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  SubjectCode,
  VocabEntry,
  WordLookupTrigger,
} from '../types/studyhub';
import {
  buildQuizSubset,
  buildSessionOrders,
  computeNextQuizFitLevel,
  formatAttemptTimestamp,
  formatClockDuration,
  formatReadableDuration,
  getLatestWrongQuestionIds,
  getOptionOrderForQuestion,
  getQuizAutoAdvancePlan,
  getQuizProgressMetrics,
  gradeQuiz,
  isValidQuestionPermutation,
  QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS,
  shouldAutoPauseQuizTimer,
  summarizeQuizAttempts,
  toggleAllQuizAnnotations,
  type QuizAttemptsOverview,
  type QuizGradeSummary,
  type QuizProgressMetrics,
} from '../lib/quizLogic';
import { extractErrorMessage } from '../lib/errors';
import { resolveSentenceSkeleton, stripBasicMarkdown } from '../lib/pageAnalysis';
import { normalizeSpeechEngine } from '../lib/speech';
import { findVocabEntryForWord } from '../lib/vocabLogic';
import {
  PageAnalysisContext,
  SentenceSkeletonInline,
  TextDisplayOptionsContext,
  type WordClickPayload,
} from './InteractiveText';
import { MarkdownContent } from './MarkdownContent';
import { WordSpeakButton } from './WordSpeakButton';
import {
  getSubjectTone,
  PaneloBottomSheet,
  PaneloHatchProgress,
} from './ui/PaneloPrimitives';

interface QuizViewProps {
  quizzes: QuizFile[];
  results: QuizResultFile[];
  quizProgress: Record<string, QuizProgressEntry>;
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  wordLookupTrigger: WordLookupTrigger;
  quizSafeAnswerMode: boolean;
  quizAutoAdvance: boolean;
  quizShuffleQuestions: boolean;
  quizShuffleOptions: boolean;
  quizLayoutMode: QuizLayoutMode;
  quizShowPhraseUnderline: boolean;
  quizShowVocabHighlight: boolean;
  isCompactViewport?: boolean;
  onActiveQuizSessionChange?: (active: boolean) => void;
  onUpdatePreferences: (patch: Partial<AppPreferences>) => void;
  isPopoverOpen: boolean;
  externalLaunchQuiz?: { quizId: string; seq: number } | null;
  onWordClick: (payload: WordClickPayload) => void;
  onSaveResult: (filename: string, result: QuizResultFile) => Promise<void>;
  onUpdateQuizProgress: (quizId: string, entry: QuizProgressEntry | null) => void;
  onOpenGrammarNode?: (nodeId?: string) => void;
  onBatchAddLookedUpWords?: (words: string[], quizTitle: string, subject: string) => void;
  onReviewSubsetWords?: (words: string[], title?: string) => void;
  speechAccent?: SpeechAccent;
  speechRate?: SpeechRate;
  speechEngine?: SpeechEngine;
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D'];
const MAX_SINGLE_TICK_MS = 10_000;
const PREFS_STORAGE_KEY = 'studyhub_preferences_v1';

function readStoredSpeechPrefs(): {
  accent: SpeechAccent;
  rate: SpeechRate;
  engine: SpeechEngine;
} {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const accent: SpeechAccent = parsed.speechAccent === 'en-GB' ? 'en-GB' : 'en-US';
        const rate: SpeechRate =
          parsed.speechRate === 0.75 ||
          parsed.speechRate === 0.85 ||
          parsed.speechRate === 1.15
            ? parsed.speechRate
            : 1;
        const engine: SpeechEngine = normalizeSpeechEngine(parsed.speechEngine);
        return { accent, rate, engine };
      }
    }
  } catch {
    // 忽略本地偏好读取异常
  }
  return { accent: 'en-US', rate: 1, engine: 'edge_neural' };
}

const READING_SIZE_CLASS: Record<FontScale, string> = {
  normal: 'text-[14.5px] leading-[1.55] sm:text-[17px] sm:leading-[1.75]',
  large: 'text-[16px] leading-[1.6] sm:text-[19px] sm:leading-[1.8]',
  xlarge: 'text-[17.5px] leading-[1.65] sm:text-[21px] sm:leading-[1.85]',
};

export const QuizView: React.FC<QuizViewProps> = ({
  quizzes,
  results,
  quizProgress,
  vocabLookupMap,
  fontScale,
  wordLookupTrigger,
  quizSafeAnswerMode,
  quizAutoAdvance,
  quizShuffleQuestions,
  quizShuffleOptions,
  quizLayoutMode,
  quizShowPhraseUnderline,
  quizShowVocabHighlight,
  isCompactViewport: _isCompactViewport = false,
  onActiveQuizSessionChange,
  onUpdatePreferences,
  isPopoverOpen,
  externalLaunchQuiz,
  onWordClick,
  onSaveResult,
  onUpdateQuizProgress,
  onOpenGrammarNode,
  onBatchAddLookedUpWords,
  onReviewSubsetWords,
  speechAccent,
  speechRate,
  speechEngine,
}) => {
  const speechPrefs = useMemo(() => {
    const stored = readStoredSpeechPrefs();
    return {
      accent: speechAccent ?? stored.accent,
      rate: speechRate ?? stored.rate,
      engine: speechEngine ?? stored.engine,
    };
  }, [speechAccent, speechRate, speechEngine]);
  const [selectedSubject, setSelectedSubject] = useState<SubjectCode | null>(null);
  const [expandedSubjects, setExpandedSubjects] = useState<Record<SubjectCode, boolean>>({});
  const [expandedHistoryByQuiz, setExpandedHistoryByQuiz] = useState<Record<string, boolean>>({});

  const [activeQuiz, setActiveQuiz] = useState<QuizFile | null>(null);
  const [sessionMode, setSessionMode] = useState<'standard' | 'wrong_only'>('standard');
  const [questionOrder, setQuestionOrder] = useState<string[]>([]);
  const [optionOrders, setOptionOrders] = useState<Record<string, number[]>>({});
  const [showNavigator, setShowNavigator] = useState(false);
  const [showMobileOptionsSheet, setShowMobileOptionsSheet] = useState(false);
  const [showAnnotationMenu, setShowAnnotationMenu] = useState(false);
  const annotationMenuRef = useRef<HTMLDivElement | null>(null);
  const [showSubmitWarning, setShowSubmitWarning] = useState(false);
  const [autoAdvanceState, setAutoAdvanceState] = useState<{
    questionId: string;
    mode: 'correct' | 'wrong';
    remainingSeconds: number;
  } | null>(null);
  const cancelAutoAdvance = useCallback(() => {
    setAutoAdvanceState(null);
  }, []);

  const textDisplayOptions = useMemo(
    () => ({
      showPhraseUnderline: quizShowPhraseUnderline,
      showVocabHighlight: quizShowVocabHighlight,
    }),
    [quizShowPhraseUnderline, quizShowVocabHighlight],
  );

  useEffect(() => {
    if (!showAnnotationMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (annotationMenuRef.current && !annotationMenuRef.current.contains(e.target as Node)) {
        setShowAnnotationMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowAnnotationMenu(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [showAnnotationMenu]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [answersMap, setAnswersMap] = useState<Record<string, QuizProgressAnswer>>({});
  const [hintRevealedMap, setHintRevealedMap] = useState<Record<string, boolean>>({});
  const [lookedUpWords, setLookedUpWords] = useState<string[]>([]);
  const [sessionStartedAt, setSessionStartedAt] = useState<string>('');
  const [gradeSummary, setGradeSummary] = useState<QuizGradeSummary | null>(null);
  const [saveNotice, setSaveNotice] = useState<string>('');
  const [batchAddedNotice, setBatchAddedNotice] = useState(false);
  const [showQuestionTranslation, setShowQuestionTranslation] = useState(false);
  const [showStemSkeleton, setShowStemSkeleton] = useState(false);
  const [revealedTranslations, setRevealedTranslations] = useState<Record<string, boolean>>({});
  const revealedTranslationKey = useMemo(
    () =>
      Object.entries(revealedTranslations)
        .map(([k, v]) => `${k}:${v ? 1 : 0}`)
        .sort()
        .join('|'),
    [revealedTranslations],
  );

  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [timerPaused, setTimerPaused] = useState(false);
  const [idleAutoPaused, setIdleAutoPaused] = useState(false);
  const accumulatedMsRef = useRef(0);
  const lastTickAtRef = useRef<number | null>(null);
  const elapsedSecondsRef = useRef(0);
  const lastActivityAtRef = useRef<number>(Date.now());

  const flushElapsedSeconds = useCallback(
    (opts?: { stopClock?: boolean; startClock?: boolean; silent?: boolean }): number => {
      const now = Date.now();
      if (lastTickAtRef.current !== null) {
        const delta = now - lastTickAtRef.current;
        if (delta > 0) {
          accumulatedMsRef.current += delta <= MAX_SINGLE_TICK_MS ? delta : 1000;
        }
        lastTickAtRef.current = opts?.stopClock ? null : now;
      } else if (opts?.startClock) {
        lastTickAtRef.current = now;
      }
      const nextSec = Math.floor(accumulatedMsRef.current / 1000);
      elapsedSecondsRef.current = nextSec;
      if (!opts?.silent) {
        setElapsedSeconds((prev) => (prev === nextSec ? prev : nextSec));
      }
      return nextSec;
    },
    [],
  );

  const {
    getBlockAnalysis,
    requestPageAnalysis,
    isAnalyzingText,
    getAnalysisError,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
    showInlineGloss,
    onToggleInlineGloss,
  } = useContext(PageAnalysisContext);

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
      nextQuestionOrder?: string[],
      nextOptionOrders?: Record<string, number[]>,
      nextElapsedSeconds?: number,
    ) => {
      if (sessionMode !== 'standard') {
        return;
      }
      if (Object.keys(nextAnswers).length === 0 && nextIndex === 0) {
        return;
      }
      const nowIso = new Date().toISOString();
      const revealedHints = Object.entries(nextHints)
        .filter(([, revealed]) => revealed)
        .map(([qid]) => qid);

      const orderToSave = nextQuestionOrder ?? questionOrder;
      const defaultOrder = quiz.questions.map((q) => q.id);
      const isCustomOrder =
        isValidQuestionPermutation(quiz, orderToSave) &&
        orderToSave.some((id, i) => id !== defaultOrder[i]);

      const optionsToSave = nextOptionOrders ?? optionOrders;
      const hasOptionOrders = Object.keys(optionsToSave).length > 0;
      const elapsedToSave = nextElapsedSeconds ?? flushElapsedSeconds();

      onUpdateQuizProgress(quiz.quiz_id, {
        quiz_id: quiz.quiz_id,
        current_index: nextIndex,
        answers: nextAnswers,
        revealed_hints: revealedHints,
        words_looked_up: nextLookedUp,
        started_at: startedAt || nowIso,
        updated_at: nowIso,
        elapsed_seconds: elapsedToSave,
        ...(isCustomOrder ? { question_order: orderToSave } : {}),
        ...(hasOptionOrders ? { option_orders: optionsToSave } : {}),
      });
    },
    [onUpdateQuizProgress, sessionMode, questionOrder, optionOrders, flushElapsedSeconds],
  );

  const startQuiz = useCallback(
    (quiz: QuizFile, options?: { resume?: boolean }) => {
      const targetSubject = quiz.subject || '未分类';
      setSelectedSubject(targetSubject);
      setSessionMode('standard');
      setShowNavigator(false);
      setShowSubmitWarning(false);

      const resumeMetrics = options?.resume ? progressByQuizId.get(quiz.quiz_id) : undefined;
      if (resumeMetrics) {
        const restoredHints: Record<string, boolean> = {};
        for (const qid of resumeMetrics.entry.revealed_hints) {
          restoredHints[qid] = true;
        }
        const restoredOrder =
          resumeMetrics.entry.question_order &&
          isValidQuestionPermutation(quiz, resumeMetrics.entry.question_order)
            ? [...resumeMetrics.entry.question_order]
            : quiz.questions.map((q) => q.id);
        const restoredOptionOrders = resumeMetrics.entry.option_orders
          ? { ...resumeMetrics.entry.option_orders }
          : {};

        const restoredElapsed = resumeMetrics.elapsedSeconds;
        accumulatedMsRef.current = restoredElapsed * 1000;
        elapsedSecondsRef.current = restoredElapsed;
        lastTickAtRef.current = Date.now();
        lastActivityAtRef.current = Date.now();
        setElapsedSeconds(restoredElapsed);
        setTimerPaused(false);
        setIdleAutoPaused(false);

        setActiveQuiz(quiz);
        setQuestionOrder(restoredOrder);
        setOptionOrders(restoredOptionOrders);
        setCurrentIndex(resumeMetrics.resumeIndex);
        setAnswersMap({ ...resumeMetrics.entry.answers });
        setHintRevealedMap(restoredHints);
        setLookedUpWords([...resumeMetrics.entry.words_looked_up]);
        setSessionStartedAt(resumeMetrics.entry.started_at || new Date().toISOString());
        setGradeSummary(null);
        setSaveNotice('');
        setBatchAddedNotice(false);
        return;
      }

      const { questionOrder: nextQOrder, optionOrders: nextOptOrders } = buildSessionOrders(quiz, {
        shuffleQuestions: quizShuffleQuestions,
        shuffleOptions: quizShuffleOptions,
      });

      accumulatedMsRef.current = 0;
      elapsedSecondsRef.current = 0;
      lastTickAtRef.current = Date.now();
      lastActivityAtRef.current = Date.now();
      setElapsedSeconds(0);
      setTimerPaused(false);
      setIdleAutoPaused(false);

      onUpdateQuizProgress(quiz.quiz_id, null);
      setActiveQuiz(quiz);
      setQuestionOrder(nextQOrder);
      setOptionOrders(nextOptOrders);
      setCurrentIndex(0);
      setAnswersMap({});
      setHintRevealedMap({});
      setLookedUpWords([]);
      setSessionStartedAt(new Date().toISOString());
      setGradeSummary(null);
      setSaveNotice('');
      setBatchAddedNotice(false);
    },
    [progressByQuizId, onUpdateQuizProgress, quizShuffleQuestions, quizShuffleOptions],
  );

  const lastLaunchSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!externalLaunchQuiz || externalLaunchQuiz.seq === lastLaunchSeqRef.current) return;
    lastLaunchSeqRef.current = externalLaunchQuiz.seq;
    const target = quizzes.find((q) => q.quiz_id === externalLaunchQuiz.quizId);
    if (target) {
      startQuiz(target, { resume: progressByQuizId.has(target.quiz_id) });
    }
  }, [externalLaunchQuiz, quizzes, progressByQuizId, startQuiz]);

  const startWrongPractice = useCallback(
    (quiz: QuizFile, wrongIds: string[]) => {
      const { questionOrder: nextQOrder, optionOrders: nextOptOrders } = buildSessionOrders(quiz, {
        shuffleQuestions: quizShuffleQuestions,
        shuffleOptions: quizShuffleOptions,
        subsetIds: wrongIds,
      });
      if (nextQOrder.length === 0) return;

      const targetSubject = quiz.subject || '未分类';
      setSelectedSubject(targetSubject);
      setSessionMode('wrong_only');
      setShowNavigator(false);
      setShowSubmitWarning(false);
      accumulatedMsRef.current = 0;
      elapsedSecondsRef.current = 0;
      lastTickAtRef.current = Date.now();
      lastActivityAtRef.current = Date.now();
      setElapsedSeconds(0);
      setTimerPaused(false);
      setIdleAutoPaused(false);
      setActiveQuiz(quiz);
      setQuestionOrder(nextQOrder);
      setOptionOrders(nextOptOrders);
      setCurrentIndex(0);
      setAnswersMap({});
      setHintRevealedMap({});
      setLookedUpWords([]);
      setSessionStartedAt(new Date().toISOString());
      setGradeSummary(null);
      setSaveNotice('');
      setBatchAddedNotice(false);
    },
    [quizShuffleQuestions, quizShuffleOptions],
  );

  const sessionQuestions = useMemo(() => {
    if (!activeQuiz) return [] as QuizQuestion[];
    if (questionOrder.length === 0) return activeQuiz.questions;
    const byId = new Map<string, QuizQuestion>();
    for (const q of activeQuiz.questions) {
      byId.set(q.id, q);
    }
    const list = questionOrder
      .map((id) => byId.get(id))
      .filter((q): q is QuizQuestion => Boolean(q));
    return list.length > 0 ? list : activeQuiz.questions;
  }, [activeQuiz, questionOrder]);

  const currentQuestion = sessionQuestions[currentIndex] ?? null;
  const currentAnswer = currentQuestion ? answersMap[currentQuestion.id] : undefined;
  const isSkipped = currentAnswer?.chosen_index === -1;
  const isLockedAnswered = currentAnswer !== undefined && currentAnswer.chosen_index >= 0;
  const isInActiveQuestion = Boolean(activeQuiz && !gradeSummary && currentQuestion);
  const isHintVisibleForLayout = Boolean(currentQuestion && hintRevealedMap[currentQuestion.id]);
  const isTimerActive = Boolean(activeQuiz && !gradeSummary && !timerPaused);
  const currentStemAnalysis = currentQuestion ? getBlockAnalysis(currentQuestion.stem) : undefined;
  const stemSkeleton = useMemo(
    () =>
      showStemSkeleton && currentQuestion
        ? resolveSentenceSkeleton(currentStemAnalysis, currentQuestion.stem)
        : null,
    [showStemSkeleton, currentStemAnalysis, currentQuestion],
  );

  const [fitLevel, setFitLevel] = useState<0 | 1 | 2 | 3>(0);
  const [viewportRevision, setViewportRevision] = useState(0);
  const fillBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onActiveQuizSessionChange?.(isInActiveQuestion);
    return () => {
      onActiveQuizSessionChange?.(false);
    };
  }, [isInActiveQuestion, onActiveQuizSessionChange]);

  useEffect(() => {
    if (quizLayoutMode !== 'fill' || !isInActiveQuestion) return;
    let lastW = window.innerWidth;
    let lastH = window.innerHeight;
    let rafId: number | null = null;
    const onResize = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const w = window.innerWidth;
        const h = window.innerHeight;
        if (Math.abs(w - lastW) > 4 || Math.abs(h - lastH) > 4) {
          lastW = w;
          lastH = h;
          setViewportRevision((v) => v + 1);
        }
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [quizLayoutMode, isInActiveQuestion]);

  useLayoutEffect(() => {
    setFitLevel(0);
  }, [
    quizLayoutMode,
    activeQuiz?.quiz_id,
    currentIndex,
    isLockedAnswered,
    isHintVisibleForLayout,
    showQuestionTranslation,
    showStemSkeleton,
    revealedTranslationKey,
    showInlineGloss,
    showSubmitWarning,
    fontScale,
    viewportRevision,
  ]);

  useLayoutEffect(() => {
    if (quizLayoutMode !== 'fill' || !isInActiveQuestion) return;
    const el = fillBodyRef.current;
    if (!el) return;
    const next = computeNextQuizFitLevel(fitLevel, el.scrollHeight, el.clientHeight);
    if (next !== fitLevel) {
      setFitLevel(next);
    }
  }, [
    quizLayoutMode,
    isInActiveQuestion,
    fitLevel,
    activeQuiz?.quiz_id,
    currentIndex,
    isLockedAnswered,
    isHintVisibleForLayout,
    showQuestionTranslation,
    showStemSkeleton,
    revealedTranslationKey,
    showInlineGloss,
    showSubmitWarning,
    fontScale,
    viewportRevision,
  ]);

  const latestSessionRef = useRef({
    activeQuiz,
    gradeSummary,
    sessionMode,
    currentIndex,
    answersMap,
    hintRevealedMap,
    lookedUpWords,
    sessionStartedAt,
    questionOrder,
    optionOrders,
    persistCheckpoint,
  });
  latestSessionRef.current = {
    activeQuiz,
    gradeSummary,
    sessionMode,
    currentIndex,
    answersMap,
    hintRevealedMap,
    lookedUpWords,
    sessionStartedAt,
    questionOrder,
    optionOrders,
    persistCheckpoint,
  };

  useEffect(() => {
    if (!isTimerActive) {
      flushElapsedSeconds({ stopClock: true });
      return;
    }
    const now = Date.now();
    lastActivityAtRef.current = now;
    lastTickAtRef.current = document.visibilityState === 'visible' ? now : null;

    const pauseForIdle = () => {
      const sec = flushElapsedSeconds({ stopClock: true });
      setTimerPaused(true);
      setIdleAutoPaused(true);
      const s = latestSessionRef.current;
      if (
        s.activeQuiz &&
        !s.gradeSummary &&
        s.sessionMode === 'standard' &&
        (Object.keys(s.answersMap).length > 0 || s.currentIndex > 0)
      ) {
        s.persistCheckpoint(
          s.activeQuiz,
          s.currentIndex,
          s.answersMap,
          s.hintRevealedMap,
          s.lookedUpWords,
          s.sessionStartedAt,
          s.questionOrder,
          s.optionOrders,
          sec,
        );
      }
    };

    const markUserActivity = () => {
      lastActivityAtRef.current = Date.now();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushElapsedSeconds({ stopClock: true });
      } else if (shouldAutoPauseQuizTimer(lastActivityAtRef.current, Date.now())) {
        pauseForIdle();
      } else {
        lastActivityAtRef.current = Date.now();
        flushElapsedSeconds({ startClock: true });
      }
    };

    window.addEventListener('pointerdown', markUserActivity, { passive: true });
    window.addEventListener('pointermove', markUserActivity, { passive: true });
    window.addEventListener('keydown', markUserActivity, { passive: true });
    window.addEventListener('touchstart', markUserActivity, { passive: true });
    window.addEventListener('wheel', markUserActivity, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const intervalId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (shouldAutoPauseQuizTimer(lastActivityAtRef.current, Date.now())) {
        pauseForIdle();
        return;
      }
      flushElapsedSeconds();
    }, 1000);

    return () => {
      window.removeEventListener('pointerdown', markUserActivity);
      window.removeEventListener('pointermove', markUserActivity);
      window.removeEventListener('keydown', markUserActivity);
      window.removeEventListener('touchstart', markUserActivity);
      window.removeEventListener('wheel', markUserActivity);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(intervalId);
      flushElapsedSeconds({ stopClock: true });
    };
  }, [isTimerActive, activeQuiz?.quiz_id, sessionStartedAt, flushElapsedSeconds]);

  // 每 30 秒自动落盘一次当前用时，防止意外关闭丢失
  useEffect(() => {
    if (!isTimerActive) return;
    const checkpointTimer = window.setInterval(() => {
      const s = latestSessionRef.current;
      if (
        s.activeQuiz &&
        !s.gradeSummary &&
        s.sessionMode === 'standard' &&
        (Object.keys(s.answersMap).length > 0 || s.currentIndex > 0)
      ) {
        const sec = flushElapsedSeconds();
        s.persistCheckpoint(
          s.activeQuiz,
          s.currentIndex,
          s.answersMap,
          s.hintRevealedMap,
          s.lookedUpWords,
          s.sessionStartedAt,
          s.questionOrder,
          s.optionOrders,
          sec,
        );
      }
    }, 30_000);
    return () => window.clearInterval(checkpointTimer);
  }, [isTimerActive, flushElapsedSeconds]);

  // 切换标签页卸载组件时静默保存当前已用时
  useEffect(
    () => () => {
      const s = latestSessionRef.current;
      if (
        s.activeQuiz &&
        !s.gradeSummary &&
        s.sessionMode === 'standard' &&
        (Object.keys(s.answersMap).length > 0 || s.currentIndex > 0)
      ) {
        const finalSec = flushElapsedSeconds({ stopClock: true, silent: true });
        s.persistCheckpoint(
          s.activeQuiz,
          s.currentIndex,
          s.answersMap,
          s.hintRevealedMap,
          s.lookedUpWords,
          s.sessionStartedAt,
          s.questionOrder,
          s.optionOrders,
          finalSec,
        );
      }
    },
    [flushElapsedSeconds],
  );

  const handleToggleTimerPause = useCallback(() => {
    if (!timerPaused) {
      const sec = flushElapsedSeconds({ stopClock: true });
      setTimerPaused(true);
      setIdleAutoPaused(false);
      if (
        activeQuiz &&
        !gradeSummary &&
        sessionMode === 'standard' &&
        (Object.keys(answersMap).length > 0 || currentIndex > 0)
      ) {
        persistCheckpoint(
          activeQuiz,
          currentIndex,
          answersMap,
          hintRevealedMap,
          lookedUpWords,
          sessionStartedAt,
          questionOrder,
          optionOrders,
          sec,
        );
      }
    } else {
      const now = Date.now();
      lastTickAtRef.current = now;
      lastActivityAtRef.current = now;
      setIdleAutoPaused(false);
      setTimerPaused(false);
    }
  }, [
    timerPaused,
    flushElapsedSeconds,
    activeQuiz,
    gradeSummary,
    sessionMode,
    answersMap,
    currentIndex,
    hintRevealedMap,
    lookedUpWords,
    sessionStartedAt,
    questionOrder,
    optionOrders,
    persistCheckpoint,
  ]);

  useEffect(() => {
    setShowQuestionTranslation(false);
    setShowStemSkeleton(false);
    setRevealedTranslations({});
  }, [activeQuiz?.quiz_id, currentIndex]);

  const toggleStemSkeleton = useCallback(() => {
    if (!activeQuiz || !currentQuestion) return;
    const next = !showStemSkeleton;
    setShowStemSkeleton(next);
    if (next) {
      setShowQuestionTranslation(false);
      setRevealedTranslations((prevRev) =>
        prevRev.stem ? { ...prevRev, stem: false } : prevRev,
      );
      if (
        !getBlockAnalysis(currentQuestion.stem)?.skeleton &&
        canAutoPreAnalyze &&
        !isAnalyzingText(currentQuestion.stem)
      ) {
        void requestPageAnalysis([currentQuestion.stem], {
          subject: activeQuiz.subject,
          silent: true,
        });
      }
    }
  }, [
    activeQuiz,
    currentQuestion,
    showStemSkeleton,
    getBlockAnalysis,
    canAutoPreAnalyze,
    isAnalyzingText,
    requestPageAnalysis,
  ]);

  // 翻页自动触发本页 AI 词组识别与逐词预译（并静默预加载下一题）
  useEffect(() => {
    if (!activeQuiz || gradeSummary || !currentQuestion || !canAutoPreAnalyze || !autoPreAnalyzeEnabled) {
      return;
    }
    const currentBlocks = [
      currentQuestion.stem,
      ...currentQuestion.options,
      ...(currentQuestion.explanation_zh ? [currentQuestion.explanation_zh] : []),
    ];
    const currentTimer = window.setTimeout(() => {
      void requestPageAnalysis(currentBlocks, { subject: activeQuiz.subject });
    }, 80);

    const nextQ = sessionQuestions[currentIndex + 1];
    let prefetchTimer: number | null = null;
    if (nextQ) {
      const nextBlocks = [
        nextQ.stem,
        ...nextQ.options,
        ...(nextQ.explanation_zh ? [nextQ.explanation_zh] : []),
      ];
      prefetchTimer = window.setTimeout(() => {
        void requestPageAnalysis(nextBlocks, { subject: activeQuiz.subject, silent: true });
      }, 1200);
    }

    return () => {
      window.clearTimeout(currentTimer);
      if (prefetchTimer !== null) {
        window.clearTimeout(prefetchTimer);
      }
    };
  }, [
    activeQuiz,
    gradeSummary,
    currentQuestion,
    currentIndex,
    sessionQuestions,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
    requestPageAnalysis,
  ]);

  // 展开提示时自动预译提示文本
  useEffect(() => {
    if (
      !activeQuiz ||
      gradeSummary ||
      !currentQuestion?.hint ||
      !hintRevealedMap[currentQuestion.id] ||
      !canAutoPreAnalyze ||
      !autoPreAnalyzeEnabled
    ) {
      return;
    }
    void requestPageAnalysis([currentQuestion.hint], {
      subject: activeQuiz.subject,
      silent: true,
    });
  }, [
    activeQuiz,
    gradeSummary,
    currentQuestion,
    hintRevealedMap,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
    requestPageAnalysis,
  ]);

  const displayOptionOrder = useMemo(
    () => (currentQuestion ? getOptionOrderForQuestion(currentQuestion, optionOrders) : []),
    [currentQuestion, optionOrders],
  );

  const sessionStats = useMemo(() => {
    let answeredCount = 0;
    let correctCount = 0;
    let wrongCount = 0;
    let skippedCount = 0;
    const pendingIndices: number[] = [];

    sessionQuestions.forEach((q, idx) => {
      const ans = answersMap[q.id];
      if (ans === undefined) {
        pendingIndices.push(idx);
      } else if (ans.chosen_index === -1) {
        skippedCount++;
        pendingIndices.push(idx);
      } else if (ans.chosen_index >= 0) {
        answeredCount++;
        if (ans.chosen_index === q.correct_index) {
          correctCount++;
        } else {
          wrongCount++;
        }
      }
    });

    return {
      answeredCount,
      correctCount,
      wrongCount,
      skippedCount,
      pendingIndices,
      allAnswered: sessionQuestions.length > 0 && pendingIndices.length === 0,
    };
  }, [sessionQuestions, answersMap]);

  const handleQuizWordClick = useCallback(
    (payload: WordClickPayload) => {
      const token = payload.matchedGlossaryKey || payload.surface;
      const currentLookedUp = latestSessionRef.current.lookedUpWords;
      if (!currentLookedUp.includes(token)) {
        const nextLookedUp = [...currentLookedUp, token];
        latestSessionRef.current.lookedUpWords = nextLookedUp;
        setLookedUpWords(nextLookedUp);
        if (
          activeQuiz &&
          !gradeSummary &&
          sessionMode === 'standard' &&
          (Object.keys(answersMap).length > 0 || currentIndex > 0)
        ) {
          persistCheckpoint(
            activeQuiz,
            currentIndex,
            answersMap,
            hintRevealedMap,
            nextLookedUp,
            sessionStartedAt,
          );
        }
      }
      onWordClick(payload);
    },
    [
      onWordClick,
      activeQuiz,
      gradeSummary,
      sessionMode,
      answersMap,
      currentIndex,
      hintRevealedMap,
      sessionStartedAt,
      persistCheckpoint,
    ],
  );

  const selectAnswer = useCallback(
    (originalOptionIndex: number) => {
      if (!activeQuiz || !currentQuestion || isLockedAnswered) return;
      if (originalOptionIndex < 0 || originalOptionIndex >= currentQuestion.options.length) return;
      const nextAnswers: Record<string, QuizProgressAnswer> = {
        ...answersMap,
        [currentQuestion.id]: {
          chosen_index: originalOptionIndex,
          used_hint: Boolean(hintRevealedMap[currentQuestion.id]),
        },
      };
      setAnswersMap(nextAnswers);
      setShowSubmitWarning(false);
      persistCheckpoint(
        activeQuiz,
        currentIndex,
        nextAnswers,
        hintRevealedMap,
        lookedUpWords,
        sessionStartedAt,
      );
      const plan = getQuizAutoAdvancePlan(
        quizAutoAdvance,
        originalOptionIndex === currentQuestion.correct_index,
      );
      if (plan.action === 'instant') {
        setAutoAdvanceState({
          questionId: currentQuestion.id,
          mode: 'correct',
          remainingSeconds: 0,
        });
      } else if (plan.action === 'countdown') {
        setAutoAdvanceState({
          questionId: currentQuestion.id,
          mode: 'wrong',
          remainingSeconds: plan.seconds,
        });
      } else {
        setAutoAdvanceState(null);
      }
    },
    [
      activeQuiz,
      currentQuestion,
      isLockedAnswered,
      answersMap,
      hintRevealedMap,
      currentIndex,
      lookedUpWords,
      sessionStartedAt,
      persistCheckpoint,
      quizAutoAdvance,
    ],
  );

  const finishQuiz = useCallback(
    async (finalAnswers: Record<string, QuizProgressAnswer>) => {
      if (!activeQuiz) return;
      const finalDurationSeconds = flushElapsedSeconds({ stopClock: true });
      setBatchAddedNotice(false);
      if (sessionMode === 'wrong_only') {
        const subsetQuiz = buildQuizSubset(activeQuiz, questionOrder);
        const graded = gradeQuiz(subsetQuiz, finalAnswers, lookedUpWords, new Date(), {
          durationSeconds: finalDurationSeconds,
        });
        setGradeSummary(graded);
        setSaveNotice('');
        return;
      }

      const graded = gradeQuiz(activeQuiz, finalAnswers, lookedUpWords, new Date(), {
        durationSeconds: finalDurationSeconds,
      });
      setGradeSummary(graded);
      try {
        await onSaveResult(graded.filename, graded.result);
        setSaveNotice(`results/${graded.filename}`);
        onUpdateQuizProgress(activeQuiz.quiz_id, null);
      } catch (err) {
        setSaveNotice(`结果保存失败：${extractErrorMessage(err, '未知错误')}`);
      }
    },
    [
      activeQuiz,
      sessionMode,
      questionOrder,
      lookedUpWords,
      onSaveResult,
      onUpdateQuizProgress,
      flushElapsedSeconds,
    ],
  );

  const jumpToQuestion = useCallback(
    (nextIdx: number) => {
      if (!activeQuiz || sessionQuestions.length === 0) return;
      const clamped = Math.max(0, Math.min(sessionQuestions.length - 1, nextIdx));
      setCurrentIndex(clamped);
      setShowSubmitWarning(false);
      if (Object.keys(answersMap).length > 0 || clamped > 0) {
        persistCheckpoint(
          activeQuiz,
          clamped,
          answersMap,
          hintRevealedMap,
          lookedUpWords,
          sessionStartedAt,
        );
      }
    },
    [
      activeQuiz,
      sessionQuestions.length,
      answersMap,
      hintRevealedMap,
      lookedUpWords,
      sessionStartedAt,
      persistCheckpoint,
    ],
  );

  const handlePrev = useCallback(() => {
    if (currentIndex > 0) {
      jumpToQuestion(currentIndex - 1);
    }
  }, [currentIndex, jumpToQuestion]);

  const handleRequestFinish = useCallback(
    (targetAnswers: Record<string, QuizProgressAnswer>) => {
      const hasPending = sessionQuestions.some((q) => {
        const ans = targetAnswers[q.id];
        return ans === undefined || ans.chosen_index === -1;
      });
      if (hasPending) {
        setShowSubmitWarning(true);
        return;
      }
      void finishQuiz(targetAnswers);
    },
    [sessionQuestions, finishQuiz],
  );

  const handleNext = useCallback(() => {
    if (!activeQuiz) return;
    setAutoAdvanceState(null);
    if (currentIndex + 1 < sessionQuestions.length) {
      jumpToQuestion(currentIndex + 1);
    } else {
      handleRequestFinish(answersMap);
    }
  }, [activeQuiz, currentIndex, sessionQuestions.length, jumpToQuestion, handleRequestFinish, answersMap]);

  // 切题、交卷、关闭开关、打开查词弹窗或暂停计时时立即取消自动跳题倒计时
  useEffect(() => {
    setAutoAdvanceState(null);
  }, [activeQuiz?.quiz_id, currentIndex, gradeSummary]);

  useEffect(() => {
    if (!quizAutoAdvance || isPopoverOpen || timerPaused) {
      setAutoAdvanceState(null);
    }
  }, [quizAutoAdvance, isPopoverOpen, timerPaused]);

  // 执行自动跳题（选对短闪后直跳；选错 3s 倒数后跳题）
  useEffect(() => {
    if (
      !autoAdvanceState ||
      !activeQuiz ||
      gradeSummary ||
      !currentQuestion ||
      autoAdvanceState.questionId !== currentQuestion.id
    ) {
      return;
    }

    if (autoAdvanceState.mode === 'correct') {
      const timer = window.setTimeout(() => {
        setAutoAdvanceState(null);
        handleNext();
      }, QUIZ_AUTO_ADVANCE_CORRECT_DELAY_MS);
      return () => window.clearTimeout(timer);
    }

    if (autoAdvanceState.remainingSeconds <= 1) {
      const timer = window.setTimeout(() => {
        setAutoAdvanceState(null);
        handleNext();
      }, 1000);
      return () => window.clearTimeout(timer);
    }

    const timer = window.setTimeout(() => {
      setAutoAdvanceState((prev) =>
        prev && prev.questionId === currentQuestion.id && prev.mode === 'wrong'
          ? { ...prev, remainingSeconds: prev.remainingSeconds - 1 }
          : null,
      );
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [autoAdvanceState, activeQuiz, gradeSummary, currentQuestion, handleNext]);

  const handleSkip = useCallback(() => {
    if (!activeQuiz || !currentQuestion || isLockedAnswered) return;
    const nextAnswers: Record<string, QuizProgressAnswer> = {
      ...answersMap,
      [currentQuestion.id]: {
        chosen_index: -1,
        used_hint: Boolean(hintRevealedMap[currentQuestion.id]),
      },
    };
    setAnswersMap(nextAnswers);
    if (currentIndex + 1 < sessionQuestions.length) {
      const nextIndex = currentIndex + 1;
      setCurrentIndex(nextIndex);
      setShowSubmitWarning(false);
      persistCheckpoint(
        activeQuiz,
        nextIndex,
        nextAnswers,
        hintRevealedMap,
        lookedUpWords,
        sessionStartedAt,
      );
    } else {
      persistCheckpoint(
        activeQuiz,
        currentIndex,
        nextAnswers,
        hintRevealedMap,
        lookedUpWords,
        sessionStartedAt,
      );
      setShowSubmitWarning(true);
    }
  }, [
    activeQuiz,
    currentQuestion,
    isLockedAnswered,
    answersMap,
    hintRevealedMap,
    currentIndex,
    sessionQuestions.length,
    lookedUpWords,
    sessionStartedAt,
    persistCheckpoint,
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

  // 键盘快捷键：1–4 / A–D 作答，S 跳过，G 骨架，Enter/Space 下一题，←/→ 切题
  useEffect(() => {
    if (!activeQuiz || gradeSummary || !currentQuestion) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (isPopoverOpen) return;

      if (!isLockedAnswered && ['1', '2', '3', '4'].includes(e.key)) {
        const displayIdx = Number(e.key) - 1;
        const originalIdx = displayOptionOrder[displayIdx];
        if (originalIdx !== undefined && originalIdx < currentQuestion.options.length) {
          e.preventDefault();
          selectAnswer(originalIdx);
        }
      } else if (!isLockedAnswered && ['a', 'b', 'c', 'd'].includes(e.key.toLowerCase())) {
        const displayIdx = e.key.toLowerCase().charCodeAt(0) - 97;
        const originalIdx = displayOptionOrder[displayIdx];
        if (originalIdx !== undefined && originalIdx < currentQuestion.options.length) {
          e.preventDefault();
          selectAnswer(originalIdx);
        }
      } else if (!isLockedAnswered && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        handleSkip();
      } else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        toggleStemSkeleton();
      } else if (isLockedAnswered && e.key === 'Enter') {
        if (target?.tagName === 'BUTTON') return;
        e.preventDefault();
        handleNext();
      } else if (isLockedAnswered && e.code === 'Space') {
        e.preventDefault();
        handleNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePrev();
      } else if (
        e.key === 'ArrowRight' &&
        currentIndex + 1 < sessionQuestions.length &&
        (isLockedAnswered || isSkipped)
      ) {
        e.preventDefault();
        jumpToQuestion(currentIndex + 1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeQuiz,
    gradeSummary,
    currentQuestion,
    isLockedAnswered,
    isSkipped,
    isPopoverOpen,
    displayOptionOrder,
    currentIndex,
    sessionQuestions.length,
    selectAnswer,
    handleSkip,
    toggleStemSkeleton,
    handleNext,
    handlePrev,
    jumpToQuestion,
  ]);

  // ==================== 视图 1：测验成绩报告 ====================
  if (activeQuiz && gradeSummary) {
    const { result, passed, wrongQuestions } = gradeSummary;
    const isWrongOnly = sessionMode === 'wrong_only';
    const isFullScore = result.total > 0 && result.score === result.total;
    const remainingWrong = Math.max(0, result.total - result.score);
    const wrongIds = wrongQuestions.map((w) => w.question.id);
    const attemptsOverview = summarizeQuizAttempts(
      activeQuiz.quiz_id,
      results,
      isWrongOnly ? null : result,
    );

    return (
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {activeQuiz.subject} · {isWrongOnly ? '错题专项练习结果' : '测验结果报告'}
            </p>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
              {activeQuiz.title}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => startQuiz(activeQuiz, { resume: false })}
              className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3 py-2 text-xs font-medium whitespace-nowrap sm:gap-2 sm:px-4 sm:text-sm"
            >
              <RotateCcw className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
              <span>{isWrongOnly ? '开始整套测验' : isFullScore ? '再练一次' : '重新测验'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedSubject(activeQuiz.subject || '未分类');
                setActiveQuiz(null);
                setGradeSummary(null);
              }}
              className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-3 py-2 text-xs font-semibold whitespace-nowrap sm:gap-2 sm:px-4 sm:text-sm"
            >
              <ArrowLeft className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
              <span>返回科目测验列表</span>
            </button>
          </div>
        </div>

        {/* 满分通关 / 错题专练 / 重测冲刺引导横幅 */}
        {isWrongOnly ? (
          isFullScore ? (
            <section
              aria-label="错题专练通关提示"
              className="flex flex-col justify-between gap-4 rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 sm:flex-row sm:items-center dark:border-emerald-800/70 dark:bg-emerald-950/30"
            >
              <div className="flex items-start gap-3.5">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-600 text-white dark:bg-emerald-500">
                  <Trophy className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-emerald-900 dark:text-emerald-200">
                    本轮 {result.total} 道错题已全部攻克！
                  </h2>
                  <p className="mt-1 text-sm text-emerald-800 dark:text-emerald-300">
                    错题专练不计入正式成绩，现在可以回到整套测验冲刺正式满分。
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => startQuiz(activeQuiz, { resume: false })}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap dark:bg-emerald-500 dark:hover:bg-emerald-600"
                >
                  <Play className="h-4 w-4" />
                  <span>立即开始整套测验（冲刺满分）</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedSubject(activeQuiz.subject || '未分类');
                    setActiveQuiz(null);
                    setGradeSummary(null);
                  }}
                  className="inline-flex items-center gap-2 rounded-lg border border-emerald-300 bg-white px-3.5 py-2 text-sm font-medium text-emerald-900 transition-colors hover:bg-emerald-100/60 whitespace-nowrap dark:border-emerald-700 dark:bg-slate-900 dark:text-emerald-200 dark:hover:bg-slate-800"
                >
                  <span>返回科目测验列表</span>
                </button>
              </div>
            </section>
          ) : (
            <section
              aria-label="错题专练继续提示"
              className="flex flex-col justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50/80 p-5 sm:flex-row sm:items-center dark:border-amber-800/70 dark:bg-amber-950/30"
            >
              <div className="flex items-start gap-3.5">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-500 text-white dark:bg-amber-600">
                  <Target className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-amber-950 dark:text-amber-200">
                    错题专练得分 {result.score} / {result.total}，还剩 {remainingWrong} 道
                  </h2>
                  <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-300">
                    可以先看下方解析，再继续只练这 {remainingWrong} 道剩余错题，或直接重新开始整套测验。
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => startWrongPractice(activeQuiz, wrongIds)}
                  className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                >
                  <Target className="h-4 w-4" />
                  <span>继续只练剩余 {remainingWrong} 道错题</span>
                </button>
                <button
                  type="button"
                  onClick={() => startQuiz(activeQuiz, { resume: false })}
                  className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-white px-3.5 py-2 text-sm font-medium text-amber-900 transition-colors hover:bg-amber-100/60 whitespace-nowrap dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200 dark:hover:bg-slate-800"
                >
                  <RotateCcw className="h-4 w-4" />
                  <span>重新开始整套测验</span>
                </button>
              </div>
            </section>
          )
        ) : isFullScore ? (
          <section
            aria-label="满分通关提示"
            className="flex flex-col justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 sm:flex-row sm:items-center sm:gap-4 sm:p-5 dark:border-emerald-800/70 dark:bg-emerald-950/30"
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
            className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 sm:p-5 dark:border-amber-800/70 dark:bg-amber-950/30"
          >
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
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
                    。建议先只重练这 {wrongIds.length} 道错题，或直接重测整套冲刺满分。
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                {wrongIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => startWrongPractice(activeQuiz, wrongIds)}
                    className="inline-flex items-center gap-2 rounded-lg border border-blue-300 bg-white px-4 py-2 text-sm font-semibold text-blue-700 transition-colors hover:bg-blue-50 whitespace-nowrap dark:border-blue-700 dark:bg-slate-900 dark:text-blue-300 dark:hover:bg-blue-950/40"
                  >
                    <Target className="h-4 w-4" />
                    <span>只重练这 {wrongIds.length} 道错题</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => startQuiz(activeQuiz, { resume: false })}
                  className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                >
                  <RotateCcw className="h-4 w-4" />
                  <span>立即重新测验（冲刺满分）</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-amber-200/70 pt-3 text-xs dark:border-amber-800/50">
              <span className="text-amber-900/80 dark:text-amber-300/90">下次开考/重测顺序：</span>
              <button
                type="button"
                aria-pressed={quizShuffleQuestions}
                onClick={() => onUpdatePreferences({ quizShuffleQuestions: !quizShuffleQuestions })}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-medium transition-colors ${
                  quizShuffleQuestions
                    ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/50 dark:text-blue-300'
                    : 'border-amber-300/80 bg-white/80 text-amber-900 hover:bg-white dark:border-amber-800 dark:bg-slate-900/70 dark:text-amber-200'
                }`}
              >
                <Shuffle className="h-3.5 w-3.5" />
                <span>乱序出题：{quizShuffleQuestions ? '开' : '关'}</span>
              </button>
              <button
                type="button"
                aria-pressed={quizShuffleOptions}
                onClick={() => onUpdatePreferences({ quizShuffleOptions: !quizShuffleOptions })}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-medium transition-colors ${
                  quizShuffleOptions
                    ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/50 dark:text-blue-300'
                    : 'border-amber-300/80 bg-white/80 text-amber-900 hover:bg-white dark:border-amber-800 dark:bg-slate-900/70 dark:text-amber-200'
                }`}
              >
                <Shuffle className="h-3.5 w-3.5" />
                <span>乱序选项：{quizShuffleOptions ? '开' : '关'}</span>
              </button>
            </div>
          </section>
        )}

        {/* 核心成绩概览 */}
        <section
          aria-label="成绩统计"
          className="panelo-card grid grid-cols-2 gap-4 p-4 sm:grid-cols-2 sm:gap-6 sm:p-6 lg:grid-cols-4"
        >
          <div>
            <p className="text-xs font-medium text-[var(--panelo-fg-muted)] sm:text-sm">本次得分</p>
            <p className="mt-2 font-mono text-3xl font-bold tabular-nums text-[var(--panelo-fg)] sm:text-4xl">
              {result.score}
              <span className="text-lg font-normal text-[var(--panelo-fg-muted)] sm:text-xl"> / {result.total}</span>
            </p>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-[var(--panelo-fg-muted)] sm:text-sm">
              正确率（及格线 {activeQuiz.pass_rate}%）
            </p>
            <div className="flex items-baseline gap-2.5">
              <span className="font-mono text-3xl font-bold tabular-nums text-[var(--panelo-fg)] sm:text-4xl">
                {result.percent}%
              </span>
              <span
                className={
                  isFullScore || passed
                    ? 'inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 sm:text-sm dark:text-emerald-400'
                    : 'inline-flex items-center gap-1 text-xs font-semibold text-rose-700 sm:text-sm dark:text-rose-400'
                }
              >
                {passed ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
                {isFullScore ? '满分' : passed ? '已及格' : '未及格'}
              </span>
            </div>
            <PaneloHatchProgress
              percent={result.percent}
              tone={passed ? 'emerald' : 'rose'}
              heightClass="h-2"
              goalPercent={activeQuiz.pass_rate}
              goalLabel={`及格线 ${activeQuiz.pass_rate}%`}
              ariaLabel="测验正确率"
            />
          </div>

          <div data-testid="quiz-result-duration">
            <p className="text-sm text-slate-500 dark:text-slate-400">本次用时</p>
            <p className="mt-2 font-mono text-3xl font-bold tabular-nums text-slate-900 dark:text-slate-50">
              {typeof result.duration_seconds === 'number' && Number.isFinite(result.duration_seconds)
                ? formatReadableDuration(result.duration_seconds)
                : '-'}
            </p>
            {typeof result.duration_seconds === 'number' &&
              Number.isFinite(result.duration_seconds) &&
              result.total > 0 && (
                <p className="mt-1 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  平均 {formatReadableDuration(Math.round(result.duration_seconds / result.total))}/题
                </p>
              )}
          </div>

          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {isWrongOnly ? '练习模式说明' : '结果文件已自动写出'}
            </p>
            <p className="mt-2 break-all font-mono text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              {isWrongOnly
                ? '错题专项练习 · 不写入正式成绩，不影响历次满分记录'
                : saveNotice || '保存中…'}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              已累计记录 {attemptsOverview.attemptCount} 次正式完整作答
            </p>
          </div>
        </section>

        {/* 历次作答成绩记录 */}
        {!isWrongOnly && attemptsOverview.attemptCount > 0 && (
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
                    {att.durationSeconds !== null && (
                      <span className="inline-flex items-center gap-1 text-xs opacity-75">
                        <Clock className="h-3 w-3" />
                        {formatReadableDuration(att.durationSeconds)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 本次查询过的单词 */}
        {result.words_looked_up.length > 0 && (() => {
          const lookedUpItems = result.words_looked_up.map((word) => {
            const savedEntry = findVocabEntryForWord(word, vocabLookupMap);
            return { word, savedEntry, isSaved: Boolean(savedEntry) };
          });
          const unsavedWords = lookedUpItems
            .filter((item) => !item.isSaved)
            .map((item) => item.word);

          return (
            <section
              data-testid="quiz-report-looked-up"
              className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    本次点词查询记录（{result.words_looked_up.length} 词）
                  </h2>
                  {unsavedWords.length === 0 && !batchAddedNotice && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      <span>已全部收录</span>
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {onBatchAddLookedUpWords && unsavedWords.length > 0 && !batchAddedNotice && (
                    <button
                      type="button"
                      data-testid="quiz-report-batch-add-btn"
                      onClick={() => {
                        onBatchAddLookedUpWords(unsavedWords, activeQuiz.title, activeQuiz.subject);
                        setBatchAddedNotice(true);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-100 whitespace-nowrap dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-950/70"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>一键加入未收录词 ({unsavedWords.length})</span>
                    </button>
                  )}
                  {batchAddedNotice && (
                    <span
                      data-testid="quiz-report-batch-added-badge"
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/12 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-500/25 dark:text-emerald-300"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>已收录</span>
                    </span>
                  )}
                  {onReviewSubsetWords && (
                    <button
                      type="button"
                      data-testid="quiz-report-review-subset-btn"
                      onClick={() => onReviewSubsetWords(result.words_looked_up, activeQuiz.title)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                    >
                      <BookOpen className="h-3.5 w-3.5" />
                      <span>立即挖空复习本卷查词 →</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {lookedUpItems.map(({ word, savedEntry, isSaved }) => (
                  <button
                    key={word}
                    type="button"
                    data-study-word={word}
                    data-saved={isSaved ? 'true' : 'false'}
                    title={
                      isSaved
                        ? savedEntry?.meaning_zh
                          ? `${savedEntry.meaning_zh}（已收录，点击查看）`
                          : '已收录，点击查看'
                        : '未收录，点击查词与收录'
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      onWordClick({
                        surface: word,
                        sentence: savedEntry?.context || '',
                        anchorRect: e.currentTarget.getBoundingClientRect(),
                        glossary: activeQuiz.glossary,
                        source: activeQuiz.title,
                        subject: activeQuiz.subject,
                        trigger: 'click',
                      });
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                      isSaved
                        ? 'border-emerald-200 bg-emerald-50/75 text-emerald-800 hover:bg-emerald-100/80 dark:border-emerald-800/70 dark:bg-emerald-950/35 dark:text-emerald-200 dark:hover:bg-emerald-950/60'
                        : 'border-amber-300/80 bg-amber-50/75 text-amber-900 hover:bg-amber-100/80 dark:border-amber-700/70 dark:bg-amber-950/35 dark:text-amber-200 dark:hover:bg-amber-950/60'
                    }`}
                  >
                    {isSaved && (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    )}
                    <span>{word}</span>
                  </button>
                ))}
              </div>
            </section>
          );
        })()}

        {/* 错题列表 */}
        <section className="space-y-4 border-t border-slate-200 pt-6 dark:border-slate-800">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            {wrongQuestions.length > 0
              ? `错题与未作答回顾（${wrongQuestions.length} 题）`
              : '全部答对，没有错题'}
          </h2>

          {wrongQuestions.length > 0 && (
            <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#131C31]">
              {wrongQuestions.map(({ question, index, chosenIndex }) => {
                const qOptionOrder = getOptionOrderForQuestion(question, optionOrders);
                const chosenDisplayIdx = chosenIndex >= 0 ? qOptionOrder.indexOf(chosenIndex) : -1;
                const correctDisplayIdx = qOptionOrder.indexOf(question.correct_index);
                const chosenLetter =
                  chosenDisplayIdx >= 0
                    ? OPTION_LETTERS[chosenDisplayIdx] || String(chosenDisplayIdx + 1)
                    : OPTION_LETTERS[chosenIndex] || '';
                const correctLetter =
                  correctDisplayIdx >= 0
                    ? OPTION_LETTERS[correctDisplayIdx] || String(correctDisplayIdx + 1)
                    : OPTION_LETTERS[question.correct_index] || '';

                return (
                <article key={question.id} className="space-y-3 p-4 sm:p-6">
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
                          <span className="shrink-0 font-mono font-semibold">{chosenLetter}.</span>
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
                        <span className="shrink-0 font-mono font-semibold">{correctLetter}.</span>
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
                );
              })}
            </div>
          )}
        </section>
      </div>
    );
  }

  // ==================== 视图 2：答题进行中 ====================
  if (activeQuiz && currentQuestion) {
    const totalQuestionsInSession = sessionQuestions.length;
    const progressPercent = Math.round(((currentIndex + 1) / totalQuestionsInSession) * 100);
    const isHintVisible = Boolean(hintRevealedMap[currentQuestion.id]);
    const questionSource = `${activeQuiz.title} · Q${currentIndex + 1}`;
    const isCorrectAnswer =
      isLockedAnswered && currentAnswer.chosen_index === currentQuestion.correct_index;
    const hasSavedDraft =
      sessionMode === 'standard' && (Object.keys(answersMap).length > 0 || currentIndex > 0);
    const correctDisplayIdx = displayOptionOrder.indexOf(currentQuestion.correct_index);
    const correctDisplayLetter =
      correctDisplayIdx >= 0
        ? OPTION_LETTERS[correctDisplayIdx] || String(correctDisplayIdx + 1)
        : OPTION_LETTERS[currentQuestion.correct_index] || '';
    const firstPendingIdx = sessionStats.pendingIndices[0] ?? -1;

    const lookupHintText =
      wordLookupTrigger === 'hover'
        ? '指到英文单词/虚线词组自动查词'
        : '点英文单词/虚线词组查词翻译';
    const currentBlocks = [
      currentQuestion.stem,
      ...currentQuestion.options,
      ...(currentQuestion.explanation_zh ? [currentQuestion.explanation_zh] : []),
    ];
    const stemAnalysis = getBlockAnalysis(currentQuestion.stem);
    const analyzingQuestion = isAnalyzingText(currentQuestion.stem);
    const questionAnalysisError = getAnalysisError(currentQuestion.stem);

    const isBlockTranslationShown = (key: string): boolean =>
      showQuestionTranslation
        ? revealedTranslations[key] !== false
        : Boolean(revealedTranslations[key]);

    const toggleBlockTranslation = (key: string, text: string) => {
      const currentlyShown = isBlockTranslationShown(key);
      const nextShown = !currentlyShown;
      if (key === 'stem' && nextShown) {
        setShowStemSkeleton(false);
      }
      setRevealedTranslations((prev) => ({ ...prev, [key]: nextShown }));
      if (
        nextShown &&
        canAutoPreAnalyze &&
        !getBlockAnalysis(text)?.translation_zh &&
        !isAnalyzingText(text)
      ) {
        void requestPageAnalysis([text], { subject: activeQuiz.subject, force: true });
      }
    };

    const stemTranslationShown = isBlockTranslationShown('stem');
    const answerHintText = quizSafeAnswerMode
      ? `仅点左侧 ${OPTION_LETTERS.slice(0, currentQuestion.options.length).join('/')} 或按 1–${currentQuestion.options.length} / A–${OPTION_LETTERS[currentQuestion.options.length - 1] || 'D'} 作答`
      : `点左侧字母、选项空白处或按 1–${currentQuestion.options.length} / A–${OPTION_LETTERS[currentQuestion.options.length - 1] || 'D'} 作答`;

    const isFillMode = quizLayoutMode === 'fill';
    const outerContainerClass =
      quizLayoutMode === 'narrow'
        ? 'mx-auto max-w-2xl space-y-5'
        : quizLayoutMode === 'wide'
          ? 'mx-auto max-w-6xl space-y-5'
          : isFillMode
            ? 'relative flex h-full min-h-0 w-full flex-col gap-2 sm:gap-2.5 overflow-hidden'
            : 'mx-auto max-w-4xl space-y-5';

    const fillCardPadding = ['p-4 sm:p-5 md:p-6', 'p-3 sm:p-4 md:p-5', 'p-2.5 sm:p-3.5 md:p-4', 'p-2.5 sm:p-3'][fitLevel];
    const fillBodyGap = [
      'mt-3 gap-3.5 sm:mt-3 sm:gap-3.5',
      'mt-2 gap-2.5 sm:mt-2.5 sm:gap-2.5',
      'mt-1.5 gap-2 sm:mt-2 sm:gap-2',
      'mt-1.5 gap-1.5 sm:mt-1.5 sm:gap-1.5',
    ][fitLevel];
    const fillStemClass =
      fitLevel === 0
        ? fontScale === 'xlarge'
          ? 'text-[17.5px] leading-[1.56] sm:text-[19px] sm:leading-[1.55]'
          : fontScale === 'large'
            ? 'text-[16.5px] leading-[1.56] sm:text-[18px] sm:leading-[1.55]'
            : 'text-[15.5px] leading-[1.56] sm:text-[16.5px] sm:leading-[1.55]'
        : fitLevel === 1
          ? 'text-[14.5px] leading-[1.46] sm:text-[15.5px] sm:leading-[1.48]'
          : fitLevel === 2
            ? 'text-[13.5px] leading-[1.38] sm:text-[14.5px] sm:leading-[1.42]'
            : 'text-[12.5px] leading-[1.35] sm:text-[13.5px] sm:leading-[1.35]';
    const fillOptionsGridGap = ['gap-2.5 sm:gap-3', 'gap-2 sm:gap-2.5', 'gap-1.5 sm:gap-2', 'gap-1.5 sm:gap-1.5'][fitLevel];
    const fillOptionRowPad = [
      'gap-2.5 px-3 py-2.5 sm:gap-3 sm:p-3.5',
      'gap-2 px-2.5 py-2 sm:gap-2.5 sm:p-3',
      'gap-2 px-2.5 py-1.5 sm:gap-2 sm:p-2.5',
      'gap-1.5 px-2 py-1.5 sm:gap-2 sm:p-2',
    ][fitLevel];
    const fillLetterSize = [
      'h-7 w-7 text-xs sm:h-8 sm:w-8 sm:text-sm',
      'h-6 w-6 text-xs sm:h-7 sm:w-7 sm:text-xs',
      'h-6 w-6 text-[11px] sm:h-7 sm:w-7 sm:text-xs',
      'h-5 w-5 text-[11px] sm:h-6 sm:w-6 sm:text-xs',
    ][fitLevel];
    const fillOptionTextClass = [
      'text-[14px] leading-[1.48] sm:text-[15.5px] sm:leading-[1.48]',
      'text-[13.5px] leading-[1.4] sm:text-[14.5px] sm:leading-[1.42]',
      'text-[12.5px] leading-[1.34] sm:text-[13.5px] sm:leading-[1.36]',
      'text-[12px] leading-[1.3] sm:text-[12.5px] sm:leading-[1.3]',
    ][fitLevel];
    const fillFeedbackPad = ['p-3 sm:p-3.5', 'p-2.5 sm:p-3', 'p-2 sm:p-2.5', 'p-2'][fitLevel];
    const fillFeedbackTextClass = [
      'mt-1.5 text-[13px] leading-relaxed sm:mt-1.5 sm:text-sm sm:leading-relaxed',
      'mt-1 text-xs leading-snug sm:mt-1.5 sm:text-[13.5px] sm:leading-snug',
      'mt-1 text-[11.5px] leading-snug sm:text-[13px] sm:leading-snug',
      'mt-1 text-[11.5px] leading-snug sm:text-xs sm:leading-snug',
    ][fitLevel];

    const hasMobileToolbarBadges =
      quizSafeAnswerMode ||
      quizAutoAdvance ||
      !quizShowPhraseUnderline ||
      !quizShowVocabHighlight;

    return (
      <div className={outerContainerClass}>
        {/* 顶部栏（手机端极简 1 行 + 底部抽屉；桌面端全部控制平铺一行） */}
        <div className={`relative shrink-0 ${isFillMode ? 'space-y-2' : 'space-y-2.5 sm:space-y-3'}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <button
                type="button"
                aria-label={sessionMode === 'wrong_only' ? '退出错题专练' : '保存进度并返回列表'}
                title={
                  sessionMode === 'wrong_only'
                    ? '退出错题专练'
                    : hasSavedDraft
                      ? '进度已自动保存，点击返回列表'
                      : '返回列表'
                }
                onClick={() => {
                  const sec = flushElapsedSeconds({ stopClock: true });
                  if (
                    sessionMode === 'standard' &&
                    (Object.keys(answersMap).length > 0 || currentIndex > 0)
                  ) {
                    persistCheckpoint(
                      activeQuiz,
                      currentIndex,
                      answersMap,
                      hintRevealedMap,
                      lookedUpWords,
                      sessionStartedAt,
                      questionOrder,
                      optionOrders,
                      sec,
                    );
                  }
                  setSelectedSubject(activeQuiz.subject || '未分类');
                  setActiveQuiz(null);
                }}
                className="panelo-btn-secondary inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-[var(--panelo-fg-secondary)] whitespace-nowrap sm:h-auto sm:w-auto sm:gap-1 sm:rounded-lg sm:px-2.5 sm:py-1 sm:text-xs sm:font-medium"
              >
                <ArrowLeft className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                <span className="hidden sm:inline">
                  {sessionMode === 'wrong_only' ? '退出' : '返回'}
                </span>
              </button>

              <div className="flex min-w-0 items-center gap-1.5 text-xs sm:hidden">
                <span className="font-mono font-semibold tabular-nums text-[var(--panelo-fg)]">
                  {currentIndex + 1}/{totalQuestionsInSession}
                </span>
                {sessionMode === 'wrong_only' && (
                  <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                    错题
                  </span>
                )}
                {sessionStats.answeredCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--panelo-subtle)] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-[var(--panelo-fg-secondary)]">
                    <span className="text-emerald-600 dark:text-emerald-400">✓{sessionStats.correctCount}</span>
                    {sessionStats.wrongCount > 0 && (
                      <span className="text-rose-600 dark:text-rose-400">·✗{sessionStats.wrongCount}</span>
                    )}
                  </span>
                )}
              </div>

              <div className="hidden min-w-0 flex-1 items-center gap-2 sm:flex">
                <span
                  title={activeQuiz.title}
                  className="hidden min-w-0 truncate text-xs font-semibold text-[var(--panelo-fg)] md:inline-block lg:text-sm"
                >
                  {activeQuiz.title}
                </span>

                <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-[var(--panelo-fg-muted)]">
                  {currentIndex + 1}/{totalQuestionsInSession}
                </span>

                {sessionMode === 'wrong_only' && (
                  <span
                    title="错题专项练习 · 不计入正式成绩"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300"
                  >
                    <Target className="h-3 w-3" />
                    <span>错题</span>
                  </span>
                )}

                {sessionStats.answeredCount > 0 && (
                  <span
                    title={sessionStats.wrongCount === 0 ? '满分保持中' : undefined}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                      sessionStats.wrongCount === 0
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg)]'
                    }`}
                  >
                    <span>✓ {sessionStats.correctCount}</span>
                    {sessionStats.wrongCount > 0 && (
                      <span className="text-rose-600 dark:text-rose-400">
                        · ✗ {sessionStats.wrongCount}
                      </span>
                    )}
                  </span>
                )}

                {sessionStats.skippedCount > 0 && (
                  <span
                    title="已跳过题数"
                    className="shrink-0 rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-amber-700 dark:text-amber-300"
                  >
                    跳 {sessionStats.skippedCount}
                  </span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 text-[var(--panelo-fg-secondary)]">

              <button
                type="button"
                data-testid="quiz-timer"
                aria-pressed={timerPaused}
                title={
                  timerPaused
                    ? idleAutoPaused
                      ? '超过 3 分钟无操作已自动暂停计时，点击继续计时'
                      : '计时已暂停，点击继续计时'
                    : '点击暂停计时'
                }
                onClick={(e) => {
                  handleToggleTimerPause();
                  e.currentTarget.blur();
                }}
                className={`inline-flex h-8 shrink-0 items-center gap-1 rounded-[10px] px-2 font-mono text-[11px] font-medium tabular-nums transition-colors whitespace-nowrap sm:h-auto sm:gap-1.5 sm:rounded-lg sm:px-2.5 sm:py-1 sm:text-xs ${
                  timerPaused
                    ? 'bg-amber-500/15 text-amber-800 ring-1 ring-amber-500/35 dark:text-amber-300'
                    : 'panelo-btn-secondary text-[var(--panelo-fg)]'
                }`}
              >
                {timerPaused ? <Pause className="h-3.5 w-3.5" /> : <Clock className="h-3.5 w-3.5" />}
                <span>{formatClockDuration(elapsedSeconds)}</span>
                {timerPaused && <span className="hidden font-sans text-[11px] sm:inline">已暂停</span>}
              </button>

              {/* 手机端：答题卡图标 + 测验选项底部抽屉按钮 */}
              <button
                type="button"
                aria-label="打开答题卡"
                aria-expanded={showNavigator}
                onClick={() => setShowNavigator((prev) => !prev)}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-[10px] transition-colors sm:hidden ${
                  showNavigator
                    ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                    : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                }`}
              >
                <LayoutGrid className="h-4 w-4" />
              </button>

              <button
                type="button"
                aria-label="测验辅助设置"
                onClick={() => setShowMobileOptionsSheet(true)}
                className="panelo-btn-secondary relative inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[var(--panelo-fg-secondary)] sm:hidden"
              >
                <SlidersHorizontal className="h-4 w-4" />
                {hasMobileToolbarBadges && (
                  <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[#4062e0] dark:bg-[#7498ff]" />
                )}
              </button>

              {/* 桌面端：防误点、纯净下拉、版面切换、答题卡保持平铺一行 */}
              <button
                type="button"
                aria-pressed={quizSafeAnswerMode}
                title="开启后仅点左侧 A/B/C/D 或按键盘作答，点选项空白处不会误交卷"
                onClick={() => onUpdatePreferences({ quizSafeAnswerMode: !quizSafeAnswerMode })}
                className={`hidden sm:inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  quizSafeAnswerMode
                    ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                    : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                }`}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>防误点</span>
              </button>

              <button
                type="button"
                data-testid="quiz-auto-advance-toggle"
                aria-pressed={quizAutoAdvance}
                title="开启后：选对直接跳下一题，选错倒数 3 秒跳下一题（查词或点击停留可取消）"
                onClick={() => onUpdatePreferences({ quizAutoAdvance: !quizAutoAdvance })}
                className={`hidden sm:inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  quizAutoAdvance
                    ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                    : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                }`}
              >
                <Zap className="h-3.5 w-3.5" />
                <span>自动跳</span>
              </button>

              <div ref={annotationMenuRef} className="relative hidden sm:inline-flex items-center">
                <div
                  className={`inline-flex items-center overflow-hidden rounded-lg text-xs font-medium transition-colors ${
                    !quizShowPhraseUnderline && !quizShowVocabHighlight
                      ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                      : !quizShowPhraseUnderline || !quizShowVocabHighlight
                        ? 'bg-amber-500/15 text-amber-800 ring-1 ring-amber-500/35 dark:text-amber-300'
                        : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                  }`}
                >
                  <button
                    type="button"
                    data-testid="quiz-annotations-toggle-all"
                    aria-pressed={!quizShowPhraseUnderline && !quizShowVocabHighlight}
                    title={
                      !quizShowPhraseUnderline && !quizShowVocabHighlight
                        ? '已隐藏划线与标黄，点击一键恢复'
                        : !quizShowPhraseUnderline
                          ? '已隐藏词组划线，点击一键全关'
                          : !quizShowVocabHighlight
                            ? '已隐藏生词标黄，点击一键全关'
                            : '一键关闭词组划线与生词标黄'
                    }
                    onClick={() => {
                      onUpdatePreferences(
                        toggleAllQuizAnnotations(quizShowPhraseUnderline, quizShowVocabHighlight),
                      );
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 whitespace-nowrap hover:bg-black/5 dark:hover:bg-white/5"
                  >
                    {quizShowPhraseUnderline && quizShowVocabHighlight ? (
                      <Eye className="h-3.5 w-3.5" />
                    ) : (
                      <EyeOff className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {!quizShowPhraseUnderline && !quizShowVocabHighlight
                        ? '纯净中'
                        : !quizShowPhraseUnderline
                          ? '仅标黄'
                          : !quizShowVocabHighlight
                            ? '仅划线'
                            : '纯净'}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-testid="quiz-annotations-menu-btn"
                    aria-expanded={showAnnotationMenu}
                    aria-label="自定义显示词组划线与生词标黄"
                    title="自定义显示词组划线或生词标黄"
                    onClick={() => setShowAnnotationMenu((prev) => !prev)}
                    className="border-l border-current/15 px-1.5 py-1 hover:bg-black/5 dark:hover:bg-white/5"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </div>

                {showAnnotationMenu && (
                  <div
                    role="menu"
                    className="absolute right-0 top-full z-40 mt-1.5 w-48 rounded-xl bg-[var(--panelo-popover)] p-1.5 shadow-[var(--panelo-shadow-popover)] ring-1 ring-[var(--panelo-border)]"
                  >
                    <button
                      type="button"
                      data-testid="quiz-toggle-phrase-underline"
                      onClick={() =>
                        onUpdatePreferences({ quizShowPhraseUnderline: !quizShowPhraseUnderline })
                      }
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-[var(--panelo-fg)] hover:bg-[var(--panelo-subtle)]"
                    >
                      <span>词组划线</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                          quizShowPhraseUnderline
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-[var(--panelo-muted)] text-[var(--panelo-fg-muted)]'
                        }`}
                      >
                        {quizShowPhraseUnderline ? '开启' : '关闭'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="quiz-toggle-vocab-highlight"
                      onClick={() =>
                        onUpdatePreferences({ quizShowVocabHighlight: !quizShowVocabHighlight })
                      }
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-[var(--panelo-fg)] hover:bg-[var(--panelo-subtle)]"
                    >
                      <span>生词标黄</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                          quizShowVocabHighlight
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-[var(--panelo-muted)] text-[var(--panelo-fg-muted)]'
                        }`}
                      >
                        {quizShowVocabHighlight ? '开启' : '关闭'}
                      </span>
                    </button>
                    <div className="my-1 border-t border-[var(--panelo-hairline)]" />
                    <button
                      type="button"
                      onClick={() => {
                        onUpdatePreferences(
                          toggleAllQuizAnnotations(
                            quizShowPhraseUnderline,
                            quizShowVocabHighlight,
                          ),
                        );
                        setShowAnnotationMenu(false);
                      }}
                      className="flex w-full items-center justify-center rounded-lg px-2.5 py-1.5 text-xs font-semibold text-[#4062e0] hover:bg-[var(--panelo-accent-soft)] dark:text-[#7498ff]"
                    >
                      {quizShowPhraseUnderline || quizShowVocabHighlight
                        ? '一键全关（纯净模式）'
                        : '恢复全部标注'}
                    </button>
                  </div>
                )}
              </div>

              <label className="panelo-btn-secondary hidden items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--panelo-fg-secondary)] sm:inline-flex">
                <Maximize2 className="h-3.5 w-3.5 shrink-0" />
                <select
                  aria-label="测验版面模式"
                  data-testid="quiz-layout-mode-select"
                  value={quizLayoutMode}
                  onChange={(e) => {
                    onUpdatePreferences({ quizLayoutMode: e.target.value as QuizLayoutMode });
                    e.currentTarget.blur();
                  }}
                  className="cursor-pointer bg-transparent text-xs font-medium focus:outline-none dark:bg-[var(--panelo-card)]"
                >
                  <option value="narrow">窄版</option>
                  <option value="default">默认</option>
                  <option value="wide">宽屏</option>
                  <option value="fill">满屏</option>
                </select>
              </label>

              <button
                type="button"
                aria-expanded={showNavigator}
                onClick={() => setShowNavigator((prev) => !prev)}
                className={`hidden sm:inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  showNavigator
                    ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                    : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                <span>答题卡</span>
              </button>
            </div>
          </div>

          <PaneloHatchProgress
            percent={progressPercent}
            tone="accent"
            heightClass="h-1.5"
            ariaLabel="答题进度"
          />

          {/* 桌面端可折叠题号导航（答题卡） */}
          {showNavigator && (
            <div
              data-testid="quiz-navigator"
              className={`hidden sm:block space-y-3 rounded-[14px] bg-[var(--panelo-popover)] p-4 shadow-[var(--panelo-shadow-popover)] ring-1 ring-[var(--panelo-border)] ${
                isFillMode
                  ? 'absolute inset-x-0 top-full z-30 mt-2 max-h-[60vh] overflow-y-auto'
                  : ''
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    题目导航（点击任意题号跳转）
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500" />
                    正确
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-red-500" />
                    错误
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-amber-400" />
                    已跳过
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-slate-300 dark:bg-slate-700" />
                    未答
                  </span>
                </div>

                {firstPendingIdx >= 0 && (
                  <button
                    type="button"
                    onClick={() => jumpToQuestion(firstPendingIdx)}
                    className="font-semibold text-blue-600 hover:underline dark:text-blue-400"
                  >
                    跳到下一未答题（第 {firstPendingIdx + 1} 题）
                  </button>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {sessionQuestions.map((q, idx) => {
                  const ans = answersMap[q.id];
                  const isCurrent = idx === currentIndex;
                  let pillClass =
                    'border-slate-200 bg-slate-50 text-slate-700 hover:border-blue-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300';
                  if (ans !== undefined) {
                    if (ans.chosen_index === -1) {
                      pillClass =
                        'border-amber-300 bg-amber-50 font-semibold text-amber-800 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-300';
                    } else if (ans.chosen_index === q.correct_index) {
                      pillClass =
                        'border-emerald-300 bg-emerald-50 font-semibold text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300';
                    } else {
                      pillClass =
                        'border-red-300 bg-red-50 font-semibold text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300';
                    }
                  }

                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => jumpToQuestion(idx)}
                      aria-current={isCurrent ? 'step' : undefined}
                      className={`flex h-8 min-w-[2.1rem] items-center justify-center rounded-md border px-2 font-mono text-xs tabular-nums transition-colors ${pillClass} ${
                        isCurrent ? 'ring-2 ring-blue-600 ring-offset-1 dark:ring-blue-400 dark:ring-offset-slate-900' : ''
                      }`}
                    >
                      {idx + 1}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 题目主面板 */}
        <TextDisplayOptionsContext.Provider value={textDisplayOptions}>
          <div
            className={
              isFillMode
                ? `panelo-card flex min-h-0 flex-1 flex-col overflow-hidden ${fillCardPadding}`
                : 'panelo-card p-5 sm:p-8'
            }
          >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-slate-100 pb-2 text-[11px] text-slate-500 sm:gap-2 sm:border-b-0 sm:pb-0 sm:text-xs dark:border-slate-800/80 dark:text-slate-400">
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <span className="rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-600 sm:rounded-none sm:bg-transparent sm:p-0 sm:font-normal sm:text-slate-500 dark:bg-slate-800 dark:text-slate-300 dark:sm:bg-transparent dark:sm:text-slate-400">
                {currentQuestion.type === 'true_false' ? '判断题' : '单选题'}
                <span className="hidden sm:inline">
                  {' '}
                  · {lookupHintText} · {answerHintText}
                </span>
              </span>
              {isSkipped && (
                <span className="rounded bg-amber-50 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                  已跳过 · 可直接补答
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <WordSpeakButton
                text={stripBasicMarkdown(currentQuestion.stem)}
                accent={speechPrefs.accent}
                rate={speechPrefs.rate}
                engine={speechPrefs.engine}
                size="sm"
                title="朗读本题题干"
              />
              <div className="flex flex-wrap items-center gap-1.5">
                {canAutoPreAnalyze && (
                  <>
                    {analyzingQuestion ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>AI 识别词组与词义中…</span>
                      </span>
                    ) : questionAnalysisError ? (
                      <button
                        type="button"
                        onClick={() =>
                          void requestPageAnalysis(currentBlocks, {
                            subject: activeQuiz.subject,
                            force: true,
                          })
                        }
                        title={questionAnalysisError}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                      >
                        <RefreshCw className="h-3 w-3" />
                        <span>AI 预译失败 · 重试</span>
                      </button>
                    ) : !stemAnalysis ? (
                      <button
                        type="button"
                        onClick={() =>
                          void requestPageAnalysis(currentBlocks, {
                            subject: activeQuiz.subject,
                            force: true,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:border-blue-300 hover:text-blue-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>AI 分析本页词组</span>
                      </button>
                    ) : null}

                    {stemAnalysis && (
                      <button
                        type="button"
                        aria-pressed={showQuestionTranslation}
                        onClick={() => {
                          const next = !showQuestionTranslation;
                          setShowQuestionTranslation(next);
                          if (next) setShowStemSkeleton(false);
                          setRevealedTranslations({});
                        }}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          showQuestionTranslation
                            ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-300'
                            : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <Languages className="h-3 w-3" />
                        <span>译文</span>
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  data-testid="quiz-skeleton-toggle"
                  aria-pressed={showStemSkeleton}
                  title={showStemSkeleton ? '收起题干句型骨架 (G)' : '一键拆解本句主干与从句骨架 (G)'}
                  onClick={(e) => {
                    toggleStemSkeleton();
                    e.currentTarget.blur();
                  }}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    showStemSkeleton
                      ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <GitBranch className="h-3 w-3" />
                  <span>骨架</span>
                </button>

                {canAutoPreAnalyze && stemAnalysis && (
                  <>
                    <button
                      type="button"
                      aria-pressed={showInlineGloss}
                      onClick={onToggleInlineGloss}
                      title="在英文单词和词组上方显示精简中文注"
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        showInlineGloss
                          ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-300'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                      }`}
                    >
                      <span>逐词注</span>
                    </button>

                    <button
                      type="button"
                      title="重新用 AI 分析本题词组与释义"
                      onClick={() =>
                        void requestPageAnalysis(currentBlocks, {
                          subject: activeQuiz.subject,
                          force: true,
                        })
                      }
                      className="inline-flex items-center justify-center rounded-md border border-slate-200 bg-white p-1 text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
              {currentQuestion.source && (
                <span className="hidden sm:inline">{currentQuestion.source}</span>
              )}
            </div>
          </div>

          <div
            ref={isFillMode ? fillBodyRef : undefined}
            className={
              isFillMode
                ? `flex min-h-0 flex-1 flex-col ${fitLevel === 3 ? 'overflow-y-auto' : 'overflow-hidden'} ${fillBodyGap}`
                : ''
            }
          >
          <div className="flex items-start justify-between gap-2.5">
            <div
              data-testid="quiz-question-stem"
              data-study-selectable="true"
              data-study-source={questionSource}
              data-study-subject={activeQuiz.subject}
              className={`min-w-0 flex-1 ${
                isFillMode
                  ? `shrink-0 font-medium text-slate-900 dark:text-slate-50 ${fillStemClass}`
                  : `mt-5 font-medium text-slate-900 dark:text-slate-50 ${READING_SIZE_CLASS[fontScale]}`
              }`}
            >
              {showStemSkeleton && stemSkeleton ? (
                <SentenceSkeletonInline
                  text={currentQuestion.stem}
                  skeleton={stemSkeleton}
                  glossary={activeQuiz.glossary}
                  source={questionSource}
                  subject={activeQuiz.subject}
                  vocabLookupMap={vocabLookupMap}
                  onWordClick={handleQuizWordClick}
                  onOpenGrammarNode={onOpenGrammarNode}
                  compact={isFillMode && fitLevel >= 1}
                />
              ) : (
                <MarkdownContent
                  text={currentQuestion.stem}
                  interactive
                  glossary={activeQuiz.glossary}
                  source={questionSource}
                  subject={activeQuiz.subject}
                  vocabLookupMap={vocabLookupMap}
                  onWordClick={handleQuizWordClick}
                />
              )}
            </div>

            {canAutoPreAnalyze && (
              <button
                type="button"
                data-testid="quiz-stem-translate-btn"
                data-quiz-option-translate="true"
                aria-pressed={stemTranslationShown}
                title={stemTranslationShown ? '收起本句中文翻译' : '点击查看本句中文翻译'}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleBlockTranslation('stem', currentQuestion.stem);
                  e.currentTarget.blur();
                }}
                className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold transition-colors ${
                  isFillMode ? 'mt-0.5' : 'mt-5'
                } ${
                  stemTranslationShown
                    ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/60 dark:text-blue-300'
                    : 'border-slate-200 bg-slate-50 text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-400 dark:hover:border-blue-600 dark:hover:text-blue-300'
                }`}
              >
                {stemTranslationShown && analyzingQuestion ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  '中'
                )}
              </button>
            )}
          </div>

          {stemTranslationShown && (
            <div
              className={
                isFillMode
                  ? `shrink-0 rounded-lg border border-blue-100 bg-blue-50/60 px-3 py-2 leading-snug text-slate-700 dark:border-blue-900/50 dark:bg-blue-950/25 dark:text-slate-200 ${
                      fitLevel >= 2 ? 'text-xs' : 'text-sm'
                    }`
                  : 'mt-3 rounded-lg border border-blue-100 bg-blue-50/60 px-3.5 py-2.5 text-sm leading-relaxed text-slate-700 dark:border-blue-900/50 dark:bg-blue-950/25 dark:text-slate-200'
              }
            >
              <span className="mr-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300">
                本句译文：
              </span>
              <span>
                {stemAnalysis?.translation_zh ||
                  (analyzingQuestion ? '正在翻译本句…' : questionAnalysisError || '暂无译文')}
              </span>
            </div>
          )}

          {isHintVisible && currentQuestion.hint && (
            <div
              data-study-selectable="true"
              data-study-source={questionSource}
              data-study-subject={activeQuiz.subject}
              className={
                isFillMode
                  ? `shrink-0 space-y-0.5 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200 ${
                      fitLevel >= 2 ? 'text-xs' : 'text-sm'
                    }`
                  : 'mt-5 space-y-1 rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 text-sm text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200'
              }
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

          {/* 选项列表（支持选项乱序、2x2 网格与防误点模式） */}
          <div
            className={
              isFillMode
                ? `grid shrink-0 grid-cols-1 md:grid-cols-2 ${fillOptionsGridGap}`
                : quizLayoutMode === 'wide'
                  ? 'mt-6 grid grid-cols-1 gap-3 lg:grid-cols-2'
                  : 'mt-6 space-y-3'
            }
            data-testid="quiz-options-list"
          >
            {displayOptionOrder.map((originalIdx, displayIdx) => {
              const optText = currentQuestion.options[originalIdx];
              const letter = OPTION_LETTERS[displayIdx] || String(displayIdx + 1);
              const isChosen = isLockedAnswered && currentAnswer.chosen_index === originalIdx;
              const isRight = originalIdx === currentQuestion.correct_index;

              let rowStyle = quizSafeAnswerMode
                ? 'border border-[var(--panelo-border)] bg-[var(--panelo-bg)]/60'
                : 'border border-[var(--panelo-border)] bg-[var(--panelo-bg)]/60 hover:border-[#4062e0]/45 hover:bg-[var(--panelo-accent-soft)]/35 active:scale-[0.996]';
              let letterBtnStyle =
                'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-secondary)] hover:border-[var(--panelo-cta-bg)] hover:bg-[var(--panelo-cta-bg)] hover:text-[var(--panelo-cta-fg)]';

              if (isLockedAnswered) {
                if (isRight) {
                  rowStyle =
                    'border border-emerald-500/40 bg-emerald-500/10';
                  letterBtnStyle =
                    'border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500';
                } else if (isChosen) {
                  rowStyle =
                    'border border-rose-500/40 bg-rose-500/10';
                  letterBtnStyle =
                    'border-rose-600 bg-rose-600 text-white dark:border-rose-500 dark:bg-rose-500';
                } else {
                  rowStyle =
                    'border border-[var(--panelo-hairline)] bg-[var(--panelo-card)] opacity-60';
                }
              }

              return (
                <div
                  key={`${currentQuestion.id}-${originalIdx}`}
                  data-testid={`quiz-option-${displayIdx}`}
                  data-quiz-option-row="true"
                  onClick={() => {
                    if (quizSafeAnswerMode || isLockedAnswered) return;
                    const sel = window.getSelection()?.toString().trim();
                    if (sel) return;
                    selectAnswer(originalIdx);
                  }}
                  className={`flex items-start rounded-xl border transition-colors ${
                    isFillMode ? fillOptionRowPad : 'gap-4 p-4'
                  } ${
                    isLockedAnswered || quizSafeAnswerMode ? '' : 'cursor-pointer'
                  } ${rowStyle}`}
                >
                  <button
                    type="button"
                    data-quiz-option-letter="true"
                    disabled={isLockedAnswered}
                    aria-label={`选择选项 ${letter}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectAnswer(originalIdx);
                    }}
                    className={`mt-[1px] flex shrink-0 items-center justify-center rounded-lg border font-mono font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 sm:mt-0.5 ${
                      isFillMode ? fillLetterSize : 'h-9 w-9 text-sm'
                    } ${letterBtnStyle}`}
                  >
                    {letter}
                  </button>

                  <div
                    data-study-selectable="true"
                    data-study-source={questionSource}
                    data-study-subject={activeQuiz.subject}
                    className={`min-w-0 flex-1 pt-[2px] text-slate-800 sm:pt-0.5 dark:text-slate-100 ${
                      isFillMode ? fillOptionTextClass : READING_SIZE_CLASS[fontScale]
                    }`}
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
                    {isBlockTranslationShown(`opt-${originalIdx}`) && (
                      <p className="mt-1 text-xs leading-snug text-blue-700/90 dark:text-blue-300/90">
                        {getBlockAnalysis(optText)?.translation_zh ||
                          (isAnalyzingText(optText) ? '正在翻译本句…' : '暂无译文')}
                      </p>
                    )}
                  </div>

                  {canAutoPreAnalyze && currentQuestion.type !== 'true_false' && (
                    <button
                      type="button"
                      data-testid={`quiz-option-translate-${displayIdx}`}
                      data-quiz-option-translate="true"
                      aria-pressed={isBlockTranslationShown(`opt-${originalIdx}`)}
                      title={
                        isBlockTranslationShown(`opt-${originalIdx}`)
                          ? '收起本句中文翻译'
                          : '点击查看本句中文翻译'
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleBlockTranslation(`opt-${originalIdx}`, optText);
                        e.currentTarget.blur();
                      }}
                      className={`mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold transition-colors ${
                        isBlockTranslationShown(`opt-${originalIdx}`)
                          ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/60 dark:text-blue-300'
                          : 'border-slate-200 bg-white/80 text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-400 dark:hover:border-blue-600 dark:hover:text-blue-300'
                      }`}
                    >
                      {isBlockTranslationShown(`opt-${originalIdx}`) && isAnalyzingText(optText) ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        '中'
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {isLockedAnswered && (
            <div
              data-testid="quiz-answer-feedback"
              className={`rounded-xl border ${
                isFillMode
                  ? `${fillFeedbackPad} ${fitLevel === 3 ? 'min-h-0 flex-1 overflow-y-auto' : 'shrink-0'}`
                  : 'mt-6 p-5'
              } ${
                isCorrectAnswer
                  ? 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-800/70 dark:bg-emerald-950/30'
                  : 'border-red-200 bg-red-50/60 dark:border-red-800/70 dark:bg-red-950/30'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  className={`inline-flex items-center gap-2 font-semibold ${
                    isFillMode && fitLevel >= 2 ? 'text-xs' : isFillMode ? 'text-sm' : 'text-base'
                  } ${
                    isCorrectAnswer
                      ? 'text-emerald-800 dark:text-emerald-300'
                      : 'text-red-800 dark:text-red-300'
                  }`}
                >
                  {isCorrectAnswer ? (
                    <>
                      <CheckCircle2 className={isFillMode && fitLevel >= 2 ? 'h-4 w-4' : 'h-5 w-5'} />
                      <span>回答正确</span>
                    </>
                  ) : (
                    <>
                      <XCircle className={isFillMode && fitLevel >= 2 ? 'h-4 w-4' : 'h-5 w-5'} />
                      <span>回答错误 · 正确答案是 {correctDisplayLetter}</span>
                    </>
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {autoAdvanceState?.mode === 'wrong' &&
                    autoAdvanceState.questionId === currentQuestion.id && (
                      <button
                        type="button"
                        data-testid="quiz-auto-advance-cancel"
                        onClick={cancelAutoAdvance}
                        className="inline-flex items-center gap-1 rounded-full bg-red-600/12 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-red-700 ring-1 ring-red-500/25 transition-colors hover:bg-red-600/20 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25"
                      >
                        <Zap className="h-3 w-3" />
                        <span>{autoAdvanceState.remainingSeconds}s 后跳题 · 停留看解析</span>
                      </button>
                    )}
                  {currentQuestion.source && (
                    <span className="text-xs text-slate-600 dark:text-slate-400">
                      出处：{currentQuestion.source}
                    </span>
                  )}
                </div>
              </div>
              <div
                data-study-selectable="true"
                data-study-source={questionSource}
                data-study-subject={activeQuiz.subject}
                className={
                  isFillMode
                    ? `${fillFeedbackTextClass} text-slate-800 dark:text-slate-200`
                    : 'mt-2.5 text-base leading-relaxed text-slate-800 dark:text-slate-200'
                }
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

          {/* 尚有跳过/未答题的交卷前提示 */}
          {showSubmitWarning && sessionStats.pendingIndices.length > 0 && (
            <div
              role="alert"
              className={`flex flex-col justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/85 sm:flex-row sm:items-center dark:border-amber-700/80 dark:bg-amber-950/40 ${
                isFillMode ? 'shrink-0 p-3' : 'mt-6 p-4'
              }`}
            >
              <div className="text-sm text-amber-950 dark:text-amber-200">
                <p className="font-semibold">
                  还有 {sessionStats.pendingIndices.length} 题未作答或已跳过（第{' '}
                  {sessionStats.pendingIndices
                    .slice(0, 6)
                    .map((idx) => idx + 1)
                    .join('、')}
                  {sessionStats.pendingIndices.length > 6 ? ' 等' : ''} 题）
                </p>
                <p className="mt-0.5 text-xs opacity-85">
                  未作答或跳过的题交卷后将计为答错，建议先回去补答。
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => jumpToQuestion(sessionStats.pendingIndices[0])}
                  className="rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
                >
                  去补答第 {sessionStats.pendingIndices[0] + 1} 题
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowSubmitWarning(false);
                    void finishQuiz(answersMap);
                  }}
                  className="rounded-lg border border-amber-400 bg-white px-3.5 py-2 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-100 whitespace-nowrap dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200 dark:hover:bg-slate-800"
                >
                  仍要直接交卷
                </button>
              </div>
            </div>
          )}
          </div>

          {/* 底部控制栏 */}
          <div
            className={`flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 sm:gap-3 dark:border-slate-800 ${
              isFillMode
                ? `mt-auto shrink-0 ${fitLevel >= 2 ? 'pt-2 sm:pt-2.5' : 'pt-2.5 sm:pt-3.5'}`
                : 'mt-5 pt-4 sm:mt-6 sm:pt-5'
            }`}
          >
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                disabled={currentIndex === 0}
                onClick={handlePrev}
                className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium disabled:opacity-40 whitespace-nowrap sm:gap-1.5 sm:px-3.5 sm:py-2 sm:text-sm"
              >
                <ArrowLeft className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                <span>上一题</span>
              </button>

              {currentQuestion.hint && !isLockedAnswered && (
                <button
                  type="button"
                  onClick={handleRevealHint}
                  disabled={isHintVisible}
                  className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium disabled:opacity-50 whitespace-nowrap sm:gap-1.5 sm:px-4 sm:py-2 sm:text-sm"
                >
                  <HelpCircle className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                  <span>
                    {isHintVisible ? (
                      '已显示提示'
                    ) : (
                      <>
                        提示<span className="hidden sm:inline"> (Hint)</span>
                      </>
                    )}
                  </span>
                </button>
              )}

              {!isLockedAnswered && (
                <button
                  type="button"
                  onClick={handleSkip}
                  className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium text-[var(--panelo-fg-muted)] whitespace-nowrap sm:gap-1.5 sm:px-4 sm:py-2 sm:text-sm"
                >
                  <SkipForward className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                  <span>
                    {isSkipped ? '仍跳过' : '跳过'}
                    <span className="hidden sm:inline"> (S)</span>
                  </span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {sessionStats.allAnswered && currentIndex + 1 < totalQuestionsInSession && (
                <button
                  type="button"
                  onClick={() => handleRequestFinish(answersMap)}
                  className="inline-flex items-center gap-1 rounded-[10px] bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap sm:gap-1.5 sm:px-4 sm:py-2.5 sm:text-sm dark:bg-emerald-500 dark:hover:bg-emerald-600"
                >
                  <CheckCircle2 className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                  <span className="sm:hidden">交卷</span>
                  <span className="hidden sm:inline">全部已答 · 交卷</span>
                </button>
              )}

              {isLockedAnswered ? (
                <button
                  type="button"
                  onClick={handleNext}
                  className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold whitespace-nowrap sm:gap-2 sm:px-5 sm:py-2.5 sm:text-sm"
                >
                  <span>
                    {currentIndex + 1 < totalQuestionsInSession ? (
                      '下一题'
                    ) : (
                      <>
                        <span className="sm:hidden">查看成绩</span>
                        <span className="hidden sm:inline">完成并查看成绩</span>
                      </>
                    )}
                    {autoAdvanceState?.mode === 'wrong' &&
                      autoAdvanceState.questionId === currentQuestion.id && (
                        <span className="ml-1 font-mono tabular-nums opacity-85">
                          ({autoAdvanceState.remainingSeconds}s)
                        </span>
                      )}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                </button>
              ) : (
                isSkipped &&
                currentIndex + 1 < totalQuestionsInSession && (
                  <button
                    type="button"
                    onClick={() => jumpToQuestion(currentIndex + 1)}
                    className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3.5 py-2 text-xs font-medium whitespace-nowrap sm:gap-1.5 sm:px-4 sm:py-2 sm:text-sm"
                  >
                    <span>下一题</span>
                    <ArrowRight className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                  </button>
                )
              )}
            </div>
          </div>
          </div>
        </TextDisplayOptionsContext.Provider>

        {/* 手机端答题卡底部抽屉 */}
        <div className="sm:hidden">
          <PaneloBottomSheet
            open={showNavigator}
            onClose={() => setShowNavigator(false)}
            title="答题卡"
            subtitle={`共 ${totalQuestionsInSession} 题 · 已答 ${sessionStats.answeredCount} 题`}
          >
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--panelo-fg-muted)]">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500" />
                    正确
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-rose-500" />
                    错误
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-amber-400" />
                    跳过
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-zinc-300 dark:bg-zinc-700" />
                    未答
                  </span>
                </div>
                {firstPendingIdx >= 0 && (
                  <button
                    type="button"
                    onClick={() => jumpToQuestion(firstPendingIdx)}
                    className="font-semibold text-[#4062e0] dark:text-[#7498ff]"
                  >
                    跳至第 {firstPendingIdx + 1} 题 →
                  </button>
                )}
              </div>
              <div className="grid grid-cols-5 gap-2">
                {sessionQuestions.map((q, idx) => {
                  const ans = answersMap[q.id];
                  const isCurrent = idx === currentIndex;
                  let pillClass =
                    'bg-[var(--panelo-muted)] text-[var(--panelo-fg-secondary)] ring-1 ring-[var(--panelo-border)]';
                  if (ans !== undefined) {
                    if (ans.chosen_index === -1) {
                      pillClass =
                        'bg-amber-500/15 font-semibold text-amber-700 ring-1 ring-amber-500/35 dark:text-amber-300';
                    } else if (ans.chosen_index === q.correct_index) {
                      pillClass =
                        'bg-emerald-500/15 font-semibold text-emerald-700 ring-1 ring-emerald-500/35 dark:text-emerald-300';
                    } else {
                      pillClass =
                        'bg-rose-500/15 font-semibold text-rose-700 ring-1 ring-rose-500/35 dark:text-rose-300';
                    }
                  }
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => jumpToQuestion(idx)}
                      className={`flex h-10 items-center justify-center rounded-[10px] font-mono text-xs tabular-nums transition-colors ${pillClass} ${
                        isCurrent ? 'ring-2 ring-[#4062e0] dark:ring-[#7498ff]' : ''
                      }`}
                    >
                      {idx + 1}
                    </button>
                  );
                })}
              </div>
            </div>
          </PaneloBottomSheet>
        </div>

        {/* 手机端测验辅助设置底部抽屉 */}
        <PaneloBottomSheet
          open={showMobileOptionsSheet}
          onClose={() => setShowMobileOptionsSheet(false)}
          title="做题辅助选项"
          subtitle="仅影响当前设备展示与防误触体验"
        >
          <div className="divide-y divide-[var(--panelo-hairline)] rounded-[12px] ring-1 ring-[var(--panelo-border)]">
            <button
              type="button"
              onClick={() => onUpdatePreferences({ quizSafeAnswerMode: !quizSafeAnswerMode })}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
            >
              <div>
                <p className="text-sm font-medium text-[var(--panelo-fg)]">防误点作答</p>
                <p className="text-xs text-[var(--panelo-fg-muted)]">仅点击左侧 A/B/C/D 键帽才交卷</p>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  quizSafeAnswerMode
                    ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                    : 'bg-[var(--panelo-muted)] text-[var(--panelo-fg-muted)]'
                }`}
              >
                {quizSafeAnswerMode ? '开启' : '关闭'}
              </span>
            </button>
            <button
              type="button"
              data-testid="quiz-mobile-auto-advance-toggle"
              onClick={() => onUpdatePreferences({ quizAutoAdvance: !quizAutoAdvance })}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
            >
              <div>
                <p className="text-sm font-medium text-[var(--panelo-fg)]">自动跳题</p>
                <p className="text-xs text-[var(--panelo-fg-muted)]">
                  选对直接跳下一题，选错倒数 3 秒跳下一题
                </p>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  quizAutoAdvance
                    ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                    : 'bg-[var(--panelo-muted)] text-[var(--panelo-fg-muted)]'
                }`}
              >
                {quizAutoAdvance ? '开启' : '关闭'}
              </span>
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdatePreferences({ quizShowPhraseUnderline: !quizShowPhraseUnderline })
              }
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
            >
              <div>
                <p className="text-sm font-medium text-[var(--panelo-fg)]">词组虚线标注</p>
                <p className="text-xs text-[var(--panelo-fg-muted)]">识别专业词组并显示蓝色虚线</p>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  quizShowPhraseUnderline
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-[var(--panelo-muted)] text-[var(--panelo-fg-muted)]'
                }`}
              >
                {quizShowPhraseUnderline ? '开启' : '关闭'}
              </span>
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdatePreferences({ quizShowVocabHighlight: !quizShowVocabHighlight })
              }
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
            >
              <div>
                <p className="text-sm font-medium text-[var(--panelo-fg)]">生词标黄高亮</p>
                <p className="text-xs text-[var(--panelo-fg-muted)]">高亮单词库中正在学习的词条</p>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  quizShowVocabHighlight
                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : 'bg-[var(--panelo-muted)] text-[var(--panelo-fg-muted)]'
                }`}
              >
                {quizShowVocabHighlight ? '开启' : '关闭'}
              </span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              onUpdatePreferences(
                toggleAllQuizAnnotations(quizShowPhraseUnderline, quizShowVocabHighlight),
              );
              setShowMobileOptionsSheet(false);
            }}
            className="panelo-cta mt-3 w-full rounded-[10px] py-2.5 text-xs font-semibold"
          >
            {quizShowPhraseUnderline || quizShowVocabHighlight
              ? '一键进入纯净模式（全关标注）'
              : '恢复全部词组与生词标注'}
          </button>
        </PaneloBottomSheet>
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
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:gap-6">
          {/* 手机端轻量化单行学科横滑栏 */}
          <div className="flex items-center gap-2 lg:hidden">
            <button
              type="button"
              aria-label="返回全部科目"
              onClick={() => setSelectedSubject(null)}
              className="panelo-btn-secondary inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-[var(--panelo-fg-secondary)]"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
              {subjectGroups.map((group) => {
                const isCurrent = group.subject === activeGroup.subject;
                return (
                  <button
                    key={group.subject}
                    type="button"
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() => setSelectedSubject(group.subject)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      isCurrent
                        ? 'bg-[var(--panelo-cta-bg)] text-[var(--panelo-cta-fg)] shadow-xs'
                        : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                    }`}
                  >
                    <span className="max-w-[140px] truncate">{group.subject}</span>
                    <span className="font-mono text-[10.5px] opacity-75">
                      {group.masteredCount}/{group.quizzes.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 桌面端左侧科目功能栏 */}
          <aside
            aria-label="科目切换栏"
            className="hidden lg:sticky lg:top-6 lg:block lg:w-60 lg:shrink-0 lg:rounded-[14px] lg:bg-[var(--panelo-bg)] lg:p-3 lg:ring-1 lg:ring-[var(--panelo-border)]"
          >
            <button
              type="button"
              onClick={() => setSelectedSubject(null)}
              className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-medium text-[var(--panelo-fg-secondary)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span>返回全部科目</span>
            </button>

            <div className="mt-2.5 border-t border-[var(--panelo-hairline)] pt-2.5">
              <p className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-wide text-[var(--panelo-fg-muted)]">
                切换科目 ({subjectGroups.length})
              </p>

              <div className="flex flex-col gap-1">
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
                      className={`flex w-full items-start justify-between gap-2 rounded-[10px] px-3 py-2 text-left transition-all ${
                        isCurrent
                          ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-[var(--panelo-shadow-card)]'
                          : 'text-[var(--panelo-fg-muted)] hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="line-clamp-2 text-[13px] font-semibold leading-snug">
                          {group.subject}
                        </p>
                        <p className="mt-0.5 text-[11.5px] tabular-nums text-[var(--panelo-fg-muted)]">
                          {group.quizzes.length} 套测验 · 满分 {group.masteredCount}/{group.quizzes.length}
                        </p>
                      </div>
                      <div className="mt-0.5 flex shrink-0 items-center gap-1">
                        {group.inProgressCount > 0 && (
                          <span
                            title="有未完成的作答进度"
                            className="h-2 w-2 rounded-full bg-[#4062e0] dark:bg-[#7498ff]"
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
          <div className="min-w-0 flex-1 space-y-3.5 sm:space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--panelo-hairline)] pb-3.5 sm:gap-4 sm:pb-4">
              <div>
                <h1 className="text-lg font-bold tracking-tight text-[var(--panelo-fg)] sm:text-2xl">
                  {activeGroup.subject}
                </h1>
                <p className="mt-1 text-xs text-[var(--panelo-fg-muted)] tabular-nums sm:text-sm">
                  {activeGroup.quizzes.length} 套测验 · 共 {activeGroup.totalQuestions} 题 · 已满分{' '}
                  {activeGroup.masteredCount}/{activeGroup.quizzes.length}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-xs sm:gap-2">
                <button
                  type="button"
                  aria-pressed={quizShuffleQuestions}
                  onClick={() =>
                    onUpdatePreferences({ quizShuffleQuestions: !quizShuffleQuestions })
                  }
                  className={`inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1.5 font-medium transition-colors ${
                    quizShuffleQuestions
                      ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                      : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                  }`}
                >
                  <Shuffle className="h-3.5 w-3.5" />
                  <span>乱序出题</span>
                </button>
                <button
                  type="button"
                  aria-pressed={quizShuffleOptions}
                  onClick={() => onUpdatePreferences({ quizShuffleOptions: !quizShuffleOptions })}
                  className={`inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1.5 font-medium transition-colors ${
                    quizShuffleOptions
                      ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                      : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                  }`}
                >
                  <Shuffle className="h-3.5 w-3.5" />
                  <span>乱序选项</span>
                </button>
                <button
                  type="button"
                  aria-pressed={quizSafeAnswerMode}
                  title="开启后仅点左侧 A/B/C/D 或按键盘作答，点选项空白处不会误交卷"
                  onClick={() => onUpdatePreferences({ quizSafeAnswerMode: !quizSafeAnswerMode })}
                  className={`inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1.5 font-medium transition-colors ${
                    quizSafeAnswerMode
                      ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                      : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                  }`}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>防误点作答</span>
                </button>
                <button
                  type="button"
                  aria-pressed={quizAutoAdvance}
                  title="开启后：选对直接跳下一题，选错倒数 3 秒跳下一题（查词或点击停留可取消）"
                  onClick={() => onUpdatePreferences({ quizAutoAdvance: !quizAutoAdvance })}
                  className={`inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1.5 font-medium transition-colors ${
                    quizAutoAdvance
                      ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)]'
                      : 'panelo-btn-secondary text-[var(--panelo-fg-secondary)]'
                  }`}
                >
                  <Zap className="h-3.5 w-3.5" />
                  <span>自动跳题</span>
                </button>
              </div>
            </div>

            <div className="space-y-3 sm:space-y-4">
              {activeGroup.quizzes.map((quiz) => {
                const total = quiz.questions.length;
                const glossaryCount = quiz.glossary ? Object.keys(quiz.glossary).length : 0;
                const progress = progressByQuizId.get(quiz.quiz_id);
                const attempts = attemptsByQuizId.get(quiz.quiz_id);
                const attemptCount = attempts?.attemptCount ?? 0;
                const hasFullScore = attempts?.hasFullScore ?? false;
                const best = attempts?.bestAttempt ?? null;
                const latestWrongIds = getLatestWrongQuestionIds(quiz, results);

                const showAllHistory = Boolean(expandedHistoryByQuiz[quiz.quiz_id]);
                const displayedAttempts =
                  attempts && !showAllHistory && attempts.attempts.length > 8
                    ? attempts.attempts.slice(-8)
                    : attempts?.attempts ?? [];

                let statusBadge: React.ReactNode;
                if (progress) {
                  statusBadge = (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--panelo-accent-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--panelo-accent-fg)] ring-1 ring-[var(--panelo-accent-border)] tabular-nums">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#4062e0] dark:bg-[#7498ff]" />
                      进行中 · 第 {progress.resumeQuestionNumber}/{total} 题
                    </span>
                  );
                } else if (hasFullScore) {
                  statusBadge = (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-500/25 dark:text-emerald-300">
                      <Trophy className="h-3.5 w-3.5" />
                      <span>满分通关</span>
                    </span>
                  );
                } else if (attemptCount > 0) {
                  statusBadge = (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2.5 py-0.5 text-xs font-semibold text-amber-800 ring-1 ring-amber-500/25 dark:text-amber-300">
                      <span>待冲刺满分</span>
                    </span>
                  );
                } else {
                  statusBadge = (
                    <span className="inline-flex items-center rounded-full bg-[var(--panelo-subtle)] px-2.5 py-0.5 text-xs font-medium text-[var(--panelo-fg-muted)]">
                      未开始
                    </span>
                  );
                }

                return (
                  <article
                    key={quiz.quiz_id}
                    className="panelo-card space-y-3 p-4 sm:space-y-4 sm:p-6"
                  >
                    <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start sm:gap-4">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
                          <h2 className="text-base font-semibold text-[var(--panelo-fg)] sm:text-lg">
                            {quiz.title}
                          </h2>
                          {statusBadge}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--panelo-fg-muted)] sm:gap-x-2.5 sm:text-sm">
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

                      {/* 明确的操作按钮 */}
                      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:gap-2.5">
                        {!hasFullScore && latestWrongIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => startWrongPractice(quiz, latestWrongIds)}
                            className="inline-flex items-center gap-1.5 rounded-[10px] bg-amber-500/12 px-3 py-2 text-xs font-semibold text-amber-900 ring-1 ring-amber-500/30 transition-colors hover:bg-amber-500/20 whitespace-nowrap sm:px-3.5 sm:py-2 sm:text-sm dark:text-amber-200"
                          >
                            <Target className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                            <span>错题专练 ({latestWrongIds.length} 题)</span>
                          </button>
                        )}
                        {progress ? (
                          <>
                            <button
                              type="button"
                              onClick={() => startQuiz(quiz, { resume: true })}
                              className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold whitespace-nowrap sm:gap-2 sm:px-4 sm:py-2 sm:text-sm"
                            >
                              <Play className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                              <span>继续作答</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => startQuiz(quiz, { resume: false })}
                              className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3 py-2 text-xs font-medium whitespace-nowrap sm:px-3.5 sm:py-2 sm:text-sm"
                            >
                              <RotateCcw className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                              <span>从头重测</span>
                            </button>
                          </>
                        ) : hasFullScore ? (
                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: false })}
                            className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold text-emerald-700 whitespace-nowrap sm:gap-2 sm:px-4 sm:py-2 sm:text-sm dark:text-emerald-300"
                          >
                            <RotateCcw className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                            <span>再练一次</span>
                          </button>
                        ) : attemptCount > 0 ? (
                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: false })}
                            className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold whitespace-nowrap sm:gap-2 sm:px-4 sm:py-2 sm:text-sm"
                          >
                            <RotateCcw className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                            <span>重新测验</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: false })}
                            className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold whitespace-nowrap sm:gap-2 sm:px-5 sm:py-2 sm:text-sm"
                          >
                            <Play className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                            <span>开始测验</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 断点进度条 */}
                    {progress && (
                      <div className="space-y-2 rounded-[12px] bg-[var(--panelo-accent-soft)]/55 p-3.5 ring-1 ring-[var(--panelo-accent-border)]">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-[var(--panelo-accent-fg)]">
                          <span className="tabular-nums">
                            上次做到第 {progress.resumeQuestionNumber} / {total} 题（已答{' '}
                            {progress.answeredCount} 题，答对 {progress.correctCount} 题
                            {progress.skippedCount > 0 ? `，跳过 ${progress.skippedCount} 题` : ''}
                            {progress.elapsedSeconds > 0
                              ? ` · 已用时 ${formatReadableDuration(progress.elapsedSeconds)}`
                              : ''}
                            ）
                          </span>
                          <span className="font-mono tabular-nums">{progress.percent}%</span>
                        </div>
                        <PaneloHatchProgress
                          percent={progress.percent}
                          tone="accent"
                          heightClass="h-1.5"
                          ariaLabel="断点进度"
                        />
                      </div>
                    )}

                    {/* 历次测验成绩列表 */}
                    {attempts && attempts.attemptCount > 0 && (
                      <div className="space-y-2 border-t border-[var(--panelo-hairline)] pt-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--panelo-fg-muted)]">
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <History className="h-3.5 w-3.5" />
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
                              className="text-xs font-medium text-[#4062e0] hover:underline dark:text-[#7498ff]"
                            >
                              {showAllHistory ? '收起早期记录' : `查看全部 ${attempts.attempts.length} 次`}
                            </button>
                          )}
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {displayedAttempts.map((att) => (
                            <span
                              key={`${att.attemptNumber}-${att.finished_at}`}
                              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs tabular-nums ${
                                att.isFullScore
                                  ? 'bg-emerald-500/12 font-semibold text-emerald-700 ring-1 ring-emerald-500/25 dark:text-emerald-300'
                                  : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)] ring-1 ring-[var(--panelo-hairline)]'
                              }`}
                            >
                              <span>第 {att.attemptNumber} 次</span>
                              <span className="font-mono font-semibold">
                                {att.score}/{att.total}
                              </span>
                              {att.durationSeconds !== null && (
                                <span className="opacity-75">
                                  · {formatReadableDuration(att.durationSeconds)}
                                </span>
                              )}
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
  const firstResumeEntry = quizzes
    .map((q) => ({ quiz: q, metrics: progressByQuizId.get(q.quiz_id) }))
    .find((item): item is { quiz: QuizFile; metrics: QuizProgressMetrics } => Boolean(item.metrics));
  const masteryPercent =
    overviewStats.totalQuizzes > 0
      ? Math.round((overviewStats.masteredQuizzes / overviewStats.totalQuizzes) * 100)
      : 0;

  return (
    <div className="mx-auto max-w-5xl space-y-4 sm:space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--panelo-hairline)] pb-3.5 sm:pb-4">
        <div>
          <h1 className="text-xl font-bold tracking-[-0.02em] text-[var(--panelo-fg)] sm:text-2xl">
            全部科目
          </h1>
          <p className="mt-1 text-xs text-[var(--panelo-fg-muted)] tabular-nums sm:text-sm">
            选择一个科目开始刷题 · 实时同步本地测验目录
          </p>
        </div>
        {firstResumeEntry && (
          <button
            type="button"
            onClick={() => startQuiz(firstResumeEntry.quiz, { resume: true })}
            className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold whitespace-nowrap sm:px-4 sm:text-sm"
          >
            <Play className="h-3.5 w-3.5" />
            <span className="max-w-[180px] truncate sm:max-w-[240px]">
              继续：{firstResumeEntry.quiz.title}
            </span>
          </button>
        )}
      </div>

      {/* Panelo Study Telemetry 概览条 */}
      {quizzes.length > 0 && (
        <section
          aria-label="学习进度概览"
          className="panelo-card grid grid-cols-2 gap-4 p-4 sm:grid-cols-4 sm:gap-5 sm:p-5"
        >
          <div>
            <p className="text-[11.5px] font-medium text-[var(--panelo-fg-muted)]">科目 / 套数</p>
            <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[var(--panelo-fg)]">
              {overviewStats.totalSubjects}
              <span className="ml-1 text-sm font-normal text-[var(--panelo-fg-muted)]">
                科 · {overviewStats.totalQuizzes} 套
              </span>
            </p>
          </div>
          <div>
            <p className="text-[11.5px] font-medium text-[var(--panelo-fg-muted)]">题库总量</p>
            <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[var(--panelo-fg)]">
              {overviewStats.totalQuestions}
              <span className="ml-1 text-sm font-normal text-[var(--panelo-fg-muted)]">题</span>
            </p>
          </div>
          <div>
            <p className="text-[11.5px] font-medium text-[var(--panelo-fg-muted)]">进行中断点</p>
            <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#4062e0] dark:text-[#7498ff]">
              {overviewStats.inProgressQuizzes}
              <span className="ml-1 text-sm font-normal text-[var(--panelo-fg-muted)]">套</span>
            </p>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--panelo-fg-muted)]">
              <span>满分达成</span>
              <span className="font-mono tabular-nums text-[var(--panelo-fg)]">
                {overviewStats.masteredQuizzes}/{overviewStats.totalQuizzes}
              </span>
            </div>
            <p className="font-mono text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
              {masteryPercent}%
            </p>
            <PaneloHatchProgress
              percent={masteryPercent}
              tone="emerald"
              heightClass="h-1.5"
              ariaLabel="总满分达成率"
            />
          </div>
        </section>
      )}

      {quizzes.length === 0 ? (
        <div className="panelo-card p-10 text-center">
          <p className="text-base font-medium text-[var(--panelo-fg)]">暂无测验</p>
          <p className="mt-1.5 text-sm text-[var(--panelo-fg-muted)]">
            正在实时监听本地 <span className="font-mono">quizzes/</span> 目录，本地 Agent 写入测验
            JSON 后会自动出现在这里。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-3 sm:gap-4 lg:grid-cols-2">
          {subjectGroups.map((group) => {
            const isExpanded = Boolean(expandedSubjects[group.subject]);
            const tone = getSubjectTone(group.subject);
            const groupMasteryPct =
              group.quizzes.length > 0
                ? Math.round((group.masteredCount / group.quizzes.length) * 100)
                : 0;
            return (
              <div
                key={group.subject}
                className="panelo-card overflow-hidden transition-shadow"
              >
                {/* 头部：左侧进入科目，右侧独立向下箭头展开进度（避免嵌套 button） */}
                <div className="flex items-stretch">
                  <button
                    type="button"
                    onClick={() => setSelectedSubject(group.subject)}
                    className="group flex min-w-0 flex-1 items-center gap-3 p-3.5 text-left transition-colors hover:bg-[var(--panelo-subtle)] sm:gap-3.5 sm:p-5"
                  >
                    <span
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px] ${tone.iconBox}`}
                    >
                      <FolderOpen className="h-5 w-5" />
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <h2 className="truncate text-[15px] font-semibold text-[var(--panelo-fg)] sm:text-[17px]">
                        {group.subject}
                      </h2>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--panelo-fg-muted)] tabular-nums">
                        <span>
                          {group.quizzes.length} 套测验 · 共 {group.totalQuestions} 题
                        </span>
                        {group.inProgressCount > 0 && (
                          <span className="rounded-md bg-[var(--panelo-accent-soft)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--panelo-accent-fg)]">
                            进行中 {group.inProgressCount}
                          </span>
                        )}
                        {group.masteredCount > 0 && (
                          <span className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                            满分 {group.masteredCount}/{group.quizzes.length}
                          </span>
                        )}
                      </div>
                      <PaneloHatchProgress
                        percent={groupMasteryPct}
                        tone={groupMasteryPct === 100 ? 'emerald' : 'accent'}
                        heightClass="h-1"
                        ariaLabel={`${group.subject} 满分进度`}
                      />
                    </div>
                  </button>

                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? '收起' : '展开'} ${group.subject} 测验进度`}
                    onClick={() => toggleSubjectExpand(group.subject)}
                    className="flex shrink-0 items-center gap-1 border-l border-[var(--panelo-hairline)] px-3.5 text-xs font-medium text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)] sm:px-4"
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
                  <div className="divide-y divide-[var(--panelo-hairline)] border-t border-[var(--panelo-hairline)] bg-[var(--panelo-bg)]/55">
                    {group.quizzes.map((quiz) => {
                      const total = quiz.questions.length;
                      const progress = progressByQuizId.get(quiz.quiz_id);
                      const attempts = attemptsByQuizId.get(quiz.quiz_id);
                      const attemptCount = attempts?.attemptCount ?? 0;
                      const hasFullScore = attempts?.hasFullScore ?? false;
                      const best = attempts?.bestAttempt ?? null;

                      let progressBarWidth = 0;
                      let progressTone: 'accent' | 'emerald' | 'amber' = 'accent';
                      let progressText = `未开始 · 0 / ${total} 题`;

                      if (progress) {
                        progressBarWidth = progress.percent;
                        progressTone = 'accent';
                        progressText = `做到第 ${progress.resumeQuestionNumber} / ${total} 题（已答 ${progress.answeredCount} 题${
                          progress.elapsedSeconds > 0
                            ? ` · 已用时 ${formatReadableDuration(progress.elapsedSeconds)}`
                            : ''
                        }）`;
                      } else if (hasFullScore) {
                        progressBarWidth = 100;
                        progressTone = 'emerald';
                        progressText = `满分通关 ${total}/${total}（共 ${attemptCount} 次）`;
                      } else if (attemptCount > 0 && best) {
                        progressBarWidth = best.percent;
                        progressTone = 'amber';
                        progressText = `已测 ${attemptCount} 次 · 最高 ${best.score}/${best.total}（未满分）`;
                      }

                      return (
                        <div
                          key={quiz.quiz_id}
                          className="flex items-center justify-between gap-2.5 px-3.5 py-3 sm:gap-3 sm:px-5 sm:py-3.5"
                        >
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <p className="truncate text-sm font-medium text-[var(--panelo-fg)]">
                              {quiz.title}
                            </p>
                            <p className="text-xs text-[var(--panelo-fg-muted)] tabular-nums">
                              {progressText}
                            </p>
                            <PaneloHatchProgress
                              percent={progressBarWidth}
                              tone={progressTone}
                              heightClass="h-1.5"
                              ariaLabel={quiz.title}
                            />
                            {attempts && attempts.attemptCount > 0 && (
                              <p className="truncate text-[11px] text-[var(--panelo-fg-muted)] tabular-nums">
                                历次：
                                {attempts.attempts
                                  .map((a) =>
                                    a.durationSeconds !== null
                                      ? `第${a.attemptNumber}次 ${a.score}/${a.total} (${formatReadableDuration(a.durationSeconds)})`
                                      : `第${a.attemptNumber}次 ${a.score}/${a.total}`,
                                  )
                                  .join(' · ')}
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => startQuiz(quiz, { resume: Boolean(progress) })}
                            className={`shrink-0 rounded-[9px] px-3 py-1.5 text-xs font-semibold whitespace-nowrap ${
                              progress || (!hasFullScore && attemptCount > 0)
                                ? 'panelo-cta'
                                : hasFullScore
                                  ? 'panelo-btn-secondary text-emerald-700 dark:text-emerald-300'
                                  : 'panelo-btn-secondary'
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
