/**
 * 闪卡学习模式页面
 * - 自动读取 StudyHub/flashcards/*.json（支持实时监听更新）
 * - 二级科目导航：全部科目 → 指定科目下的闪卡套组列表 → 背卡翻页
 * - 正面与背面均支持点词查义、本句中文翻译、发音与划词工具栏
 * - 支持空格翻面、左右方向键切换、1/2 快速标记「还需复习 / 已掌握」、随机打乱与错题重刷
 */

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  HelpCircle,
  Languages,
  Loader2,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Sparkles,
} from 'lucide-react';
import type {
  FlashcardDeckFile,
  FlashcardItem,
  FontScale,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  SubjectCode,
  VocabEntry,
} from '../types/studyhub';
import {
  hasAnalyzableEnglish,
  resolveSentenceSkeleton,
  stripBasicMarkdown,
} from '../lib/pageAnalysis';
import {
  applyFlashcardMark,
  FLASHCARD_PROGRESS_STORAGE_KEY,
  parseFlashcardProgressStore,
  sanitizeFlashcardDeckProgress,
  type FlashcardDeckProgress,
  type FlashcardProgressStore,
} from '../lib/quizLogic';
import { normalizeSpeechEngine } from '../lib/speech';
import {
  PageAnalysisContext,
  SentenceSkeletonInline,
  type WordClickPayload,
} from './InteractiveText';
import { MarkdownContent } from './MarkdownContent';
import { WordSpeakButton } from './WordSpeakButton';
import { getSubjectTone, PaneloHatchProgress } from './ui/PaneloPrimitives';

interface FlashcardsViewProps {
  decks: FlashcardDeckFile[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  isPopoverOpen: boolean;
  externalLaunchDeck?: { deckId: string; seq: number } | null;
  onWordClick: (payload: WordClickPayload) => void;
  onOpenGrammarNode?: (nodeId?: string) => void;
  speechAccent?: SpeechAccent;
  speechRate?: SpeechRate;
  speechEngine?: SpeechEngine;
}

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

function loadFlashcardProgressStore(): FlashcardProgressStore {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return parseFlashcardProgressStore(
        window.localStorage.getItem(FLASHCARD_PROGRESS_STORAGE_KEY),
      );
    }
  } catch {
    // 忽略本地闪卡进度读取异常
  }
  return {};
}

function saveFlashcardProgressStore(store: FlashcardProgressStore): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(FLASHCARD_PROGRESS_STORAGE_KEY, JSON.stringify(store));
    }
  } catch {
    // 忽略本地存储写入异常
  }
}

const READING_SIZE_CLASS: Record<FontScale, string> = {
  normal: 'text-[17px] leading-[1.75]',
  large: 'text-[19px] leading-[1.8]',
  xlarge: 'text-[21px] leading-[1.85]',
};

function shuffleArray<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export const FlashcardsView: React.FC<FlashcardsViewProps> = ({
  decks,
  vocabLookupMap,
  fontScale,
  isPopoverOpen,
  externalLaunchDeck,
  onWordClick,
  onOpenGrammarNode,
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
  const [activeDeck, setActiveDeck] = useState<FlashcardDeckFile | null>(null);
  const [sessionCards, setSessionCards] = useState<FlashcardItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isFlipped, setIsFlipped] = useState(false);
  const [isShuffled, setIsShuffled] = useState(false);
  const [deckProgressStore, setDeckProgressStore] = useState<FlashcardProgressStore>(() =>
    loadFlashcardProgressStore(),
  );
  const [masteredIds, setMasteredIds] = useState<string[]>([]);
  const [needsReviewIds, setNeedsReviewIds] = useState<string[]>([]);
  const [sessionDone, setSessionDone] = useState(false);
  const [showCardTranslation, setShowCardTranslation] = useState(false);
  const [showCardSkeleton, setShowCardSkeleton] = useState(false);
  const [showHint, setShowHint] = useState(false);

  const deckProgressStoreRef = useRef<FlashcardProgressStore>(deckProgressStore);
  deckProgressStoreRef.current = deckProgressStore;

  const persistDeckProgress = useCallback(
    (deckId: string, nextProgress: FlashcardDeckProgress | null) => {
      const nextStore: FlashcardProgressStore = { ...deckProgressStoreRef.current };
      if (
        !nextProgress ||
        (nextProgress.masteredIds.length === 0 && nextProgress.needsReviewIds.length === 0)
      ) {
        delete nextStore[deckId];
      } else {
        nextStore[deckId] = nextProgress;
      }
      deckProgressStoreRef.current = nextStore;
      setDeckProgressStore(nextStore);
      saveFlashcardProgressStore(nextStore);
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

  const subjectGroups = useMemo(() => {
    const map = new Map<
      SubjectCode,
      {
        subject: SubjectCode;
        decks: FlashcardDeckFile[];
        totalCards: number;
      }
    >();
    for (const d of decks) {
      const subj = d.subject || '未分类';
      let group = map.get(subj);
      if (!group) {
        group = { subject: subj, decks: [], totalCards: 0 };
        map.set(subj, group);
      }
      group.decks.push(d);
      group.totalCards += d.cards.length;
    }
    return Array.from(map.values());
  }, [decks]);

  useEffect(() => {
    if (selectedSubject !== null && !subjectGroups.some((g) => g.subject === selectedSubject)) {
      setSelectedSubject(null);
    }
  }, [selectedSubject, subjectGroups]);

  const startDeck = useCallback(
    (
      deck: FlashcardDeckFile,
      subsetCards?: FlashcardItem[],
      shuffleMode = false,
      options?: { resetProgress?: boolean },
    ) => {
      const baseCards = subsetCards && subsetCards.length > 0 ? subsetCards : deck.cards;
      setActiveDeck(deck);
      setSessionCards(shuffleMode ? shuffleArray(baseCards) : [...baseCards]);
      setCurrentIndex(0);
      setIsFlipped(false);
      setIsShuffled(shuffleMode);
      if (options?.resetProgress) {
        setMasteredIds([]);
        setNeedsReviewIds([]);
        persistDeckProgress(deck.deck_id, null);
      } else {
        const validIds = deck.cards.map((c) => c.id);
        const restored = sanitizeFlashcardDeckProgress(
          deckProgressStore[deck.deck_id],
          validIds,
        );
        setMasteredIds(restored.masteredIds);
        setNeedsReviewIds(restored.needsReviewIds);
      }
      setSessionDone(false);
    },
    [deckProgressStore, persistDeckProgress],
  );

  const lastLaunchDeckSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!externalLaunchDeck || externalLaunchDeck.seq === lastLaunchDeckSeqRef.current) return;
    lastLaunchDeckSeqRef.current = externalLaunchDeck.seq;
    const target = decks.find((d) => d.deck_id === externalLaunchDeck.deckId);
    if (target) {
      setSelectedSubject(target.subject || '未分类');
      startDeck(target);
    }
  }, [externalLaunchDeck, decks, startDeck]);

  const toggleShuffle = useCallback(() => {
    if (!activeDeck) return;
    const nextShuffled = !isShuffled;
    const nextOrder = nextShuffled ? shuffleArray(sessionCards) : [...activeDeck.cards];
    setSessionCards(nextOrder);
    setCurrentIndex(0);
    setIsFlipped(false);
    setIsShuffled(nextShuffled);
    setSessionDone(false);
  }, [activeDeck, isShuffled, sessionCards]);

  const currentCard = activeDeck && !sessionDone ? sessionCards[currentIndex] ?? null : null;
  const [showFrontTranslation, setShowFrontTranslation] = useState(false);
  const [showBackTranslation, setShowBackTranslation] = useState(false);
  const currentFrontAnalysis = currentCard ? getBlockAnalysis(currentCard.front) : undefined;
  const currentBackAnalysis = currentCard ? getBlockAnalysis(currentCard.back) : undefined;
  const frontSkeleton = useMemo(
    () =>
      showCardSkeleton && currentCard && hasAnalyzableEnglish(currentCard.front)
        ? resolveSentenceSkeleton(currentFrontAnalysis, currentCard.front)
        : null,
    [showCardSkeleton, currentFrontAnalysis, currentCard],
  );
  const backSkeleton = useMemo(
    () =>
      showCardSkeleton && currentCard && isFlipped && hasAnalyzableEnglish(currentCard.back)
        ? resolveSentenceSkeleton(currentBackAnalysis, currentCard.back)
        : null,
    [showCardSkeleton, currentBackAnalysis, currentCard, isFlipped],
  );

  useEffect(() => {
    setShowCardTranslation(false);
    setShowFrontTranslation(false);
    setShowBackTranslation(false);
    setShowCardSkeleton(false);
    setShowHint(false);
  }, [activeDeck?.deck_id, currentIndex]);

  useEffect(() => {
    if (
      !activeDeck ||
      sessionDone ||
      !currentCard ||
      !showCardSkeleton ||
      !isFlipped ||
      !canAutoPreAnalyze
    ) {
      return;
    }
    if (
      hasAnalyzableEnglish(currentCard.back) &&
      !getBlockAnalysis(currentCard.back)?.skeleton &&
      !isAnalyzingText(currentCard.back)
    ) {
      void requestPageAnalysis([currentCard.back], {
        subject: activeDeck.subject,
        silent: true,
      });
    }
  }, [
    activeDeck,
    sessionDone,
    currentCard,
    showCardSkeleton,
    isFlipped,
    canAutoPreAnalyze,
    getBlockAnalysis,
    isAnalyzingText,
    requestPageAnalysis,
  ]);

  const toggleCardSkeleton = useCallback(() => {
    if (!activeDeck || !currentCard) return;
    const next = !showCardSkeleton;
    setShowCardSkeleton(next);
    if (next) {
      setShowCardTranslation(false);
      setShowFrontTranslation(false);
      setShowBackTranslation(false);
      const missingBlocks: string[] = [];
      if (
        hasAnalyzableEnglish(currentCard.front) &&
        !getBlockAnalysis(currentCard.front)?.skeleton &&
        !isAnalyzingText(currentCard.front)
      ) {
        missingBlocks.push(currentCard.front);
      }
      if (
        isFlipped &&
        hasAnalyzableEnglish(currentCard.back) &&
        !getBlockAnalysis(currentCard.back)?.skeleton &&
        !isAnalyzingText(currentCard.back)
      ) {
        missingBlocks.push(currentCard.back);
      }
      if (missingBlocks.length > 0 && canAutoPreAnalyze) {
        void requestPageAnalysis(missingBlocks, {
          subject: activeDeck.subject,
          silent: true,
        });
      }
    }
  }, [
    activeDeck,
    currentCard,
    showCardSkeleton,
    isFlipped,
    getBlockAnalysis,
    isAnalyzingText,
    canAutoPreAnalyze,
    requestPageAnalysis,
  ]);

  useEffect(() => {
    if (!activeDeck || sessionDone || !currentCard || !canAutoPreAnalyze || !autoPreAnalyzeEnabled) {
      return;
    }
    const currentBlocks = [currentCard.front, currentCard.back];
    const currentTimer = window.setTimeout(() => {
      void requestPageAnalysis(currentBlocks, { subject: activeDeck.subject });
    }, 80);

    const nextCard = sessionCards[currentIndex + 1];
    let prefetchTimer: number | null = null;
    if (nextCard) {
      prefetchTimer = window.setTimeout(() => {
        void requestPageAnalysis([nextCard.front, nextCard.back], {
          subject: activeDeck.subject,
          silent: true,
        });
      }, 1200);
    }

    return () => {
      window.clearTimeout(currentTimer);
      if (prefetchTimer !== null) {
        window.clearTimeout(prefetchTimer);
      }
    };
  }, [
    activeDeck,
    sessionDone,
    currentCard,
    currentIndex,
    sessionCards,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
    requestPageAnalysis,
  ]);

  const goPrev = useCallback(() => {
    if (!activeDeck || currentIndex <= 0) return;
    setCurrentIndex((i) => i - 1);
    setIsFlipped(false);
  }, [activeDeck, currentIndex]);

  const goNext = useCallback(() => {
    if (!activeDeck) return;
    if (currentIndex + 1 < sessionCards.length) {
      setCurrentIndex((i) => i + 1);
      setIsFlipped(false);
    } else {
      setSessionDone(true);
    }
  }, [activeDeck, currentIndex, sessionCards.length]);

  const markCard = useCallback(
    (mastered: boolean) => {
      if (!activeDeck || !currentCard) return;
      const nextProgress = applyFlashcardMark(
        { masteredIds, needsReviewIds },
        currentCard.id,
        mastered,
      );
      setMasteredIds(nextProgress.masteredIds);
      setNeedsReviewIds(nextProgress.needsReviewIds);
      persistDeckProgress(activeDeck.deck_id, nextProgress);
      goNext();
    },
    [activeDeck, currentCard, masteredIds, needsReviewIds, persistDeckProgress, goNext],
  );

  // 键盘快捷键：Space 翻面，左右方向键切卡，H 提示，G 骨架，1/2 标记
  useEffect(() => {
    if (!activeDeck || sessionDone || !currentCard) return;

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

      if (e.code === 'Space') {
        e.preventDefault();
        setIsFlipped((prev) => !prev);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      } else if ((e.key === 'h' || e.key === 'H') && currentCard.hint) {
        e.preventDefault();
        setShowHint((prev) => !prev);
      } else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        toggleCardSkeleton();
      } else if (isFlipped && e.key === '1') {
        e.preventDefault();
        markCard(false);
      } else if (isFlipped && e.key === '2') {
        e.preventDefault();
        markCard(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeDeck,
    sessionDone,
    currentCard,
    isPopoverOpen,
    isFlipped,
    goPrev,
    goNext,
    toggleCardSkeleton,
    markCard,
  ]);

  // ==================== 视图 1：本轮背卡总结 ====================
  if (activeDeck && sessionDone) {
    const reviewSubset = activeDeck.cards.filter((c) => needsReviewIds.includes(c.id));
    return (
      <div className="mx-auto max-w-4xl space-y-8">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {activeDeck.subject} · 本轮闪卡完成
            </p>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
              {activeDeck.title}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {reviewSubset.length > 0 && (
              <button
                type="button"
                onClick={() => startDeck(activeDeck, reviewSubset, false)}
                className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-800 transition-colors hover:bg-amber-100 whitespace-nowrap dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/70"
              >
                <RotateCcw className="h-4 w-4" />
                <span>只复习未掌握的 {reviewSubset.length} 张</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => startDeck(activeDeck, undefined, false)}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RotateCcw className="h-4 w-4" />
              <span>重新开始整套</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveDeck(null);
                setSessionDone(false);
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>返回闪卡列表</span>
            </button>
          </div>
        </div>

        <section className="grid grid-cols-1 gap-6 rounded-xl border border-slate-200 bg-white p-6 sm:grid-cols-3 dark:border-slate-800 dark:bg-[#131C31]">
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">本轮卡片总数</p>
            <p className="mt-2 font-mono text-4xl font-bold tabular-nums text-slate-900 dark:text-slate-50">
              {sessionCards.length}
            </p>
          </div>
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">已掌握</p>
            <p className="mt-2 font-mono text-4xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
              {masteredIds.length}
              {sessionCards.length !== activeDeck.cards.length && (
                <span className="text-lg font-normal text-slate-400 dark:text-slate-500">
                  {' '}
                  / {activeDeck.cards.length}
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">还需复习</p>
            <p className="mt-2 font-mono text-4xl font-bold tabular-nums text-amber-600 dark:text-amber-400">
              {needsReviewIds.length}
            </p>
          </div>
        </section>
      </div>
    );
  }

  // ==================== 视图 2：背卡翻面进行中 ====================
  if (activeDeck && currentCard) {
    const progressPercent = Math.round(((currentIndex + 1) / sessionCards.length) * 100);
    const cardSource = `${activeDeck.title} · C${currentIndex + 1}`;
    const cardBlocks = [currentCard.front, currentCard.back];
    const frontAnalysis = currentFrontAnalysis;
    const backAnalysis = currentBackAnalysis;
    const analyzingCard = isAnalyzingText(currentCard.front);
    const cardAnalysisError = getAnalysisError(currentCard.front);
    const currentCardMastered = masteredIds.includes(currentCard.id);
    const currentCardNeedsReview = needsReviewIds.includes(currentCard.id);

    return (
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <button
              type="button"
              onClick={() => setActiveDeck(null)}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>返回列表</span>
            </button>

            <div className="flex flex-wrap items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
              <span className="font-medium text-slate-900 dark:text-slate-100">
                {activeDeck.title}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                第 {currentIndex + 1} / {sessionCards.length} 张
              </span>
              {(masteredIds.length > 0 || needsReviewIds.length > 0) && (
                <span className="inline-flex items-center gap-1.5 rounded-md bg-[var(--panelo-subtle)] px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums">
                  <span className="text-emerald-600 dark:text-emerald-400">
                    ✓ {masteredIds.length}
                  </span>
                  {needsReviewIds.length > 0 && (
                    <span className="text-amber-600 dark:text-amber-400">
                      · 复 {needsReviewIds.length}
                    </span>
                  )}
                </span>
              )}
              <button
                type="button"
                onClick={toggleShuffle}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                  isShuffled
                    ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-950/40 dark:text-blue-300'
                    : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Shuffle className="h-3.5 w-3.5" />
                <span>{isShuffled ? '已打乱' : '随机打乱'}</span>
              </button>
              <button
                type="button"
                title="清空本套掌握进度并从第 1 张重新开始"
                onClick={() => startDeck(activeDeck, undefined, false, { resetProgress: true })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>重置</span>
              </button>
            </div>
          </div>

          <PaneloHatchProgress
            percent={progressPercent}
            tone="accent"
            heightClass="h-1.5"
            ariaLabel="闪卡进度"
          />
        </div>

        {/* 闪卡主面板 */}
        <div
          onClick={(e) => {
            const target = e.target as HTMLElement;
            if (target.closest('button') || target.closest('[data-study-word]')) return;
            const sel = window.getSelection()?.toString().trim();
            if (sel) return;
            setIsFlipped((prev) => !prev);
          }}
          className="panelo-card cursor-pointer p-4 sm:p-8"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                正面 · 问题（点单词/虚线词组查义 · 点击卡片空白处或按空格翻面）
              </span>
              {currentCardMastered && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" />
                  <span>已掌握</span>
                </span>
              )}
              {!currentCardMastered && currentCardNeedsReview && (
                <span className="inline-flex items-center rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                  还需复习
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {currentCard.hint && (
                  <button
                    type="button"
                    data-testid="flashcard-hint-toggle"
                    aria-pressed={showHint}
                    title={showHint ? '收起提示 (H)' : '显示提示 (H)'}
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowHint((prev) => !prev);
                    }}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      showHint
                        ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    <HelpCircle className="h-3 w-3" />
                    <span>提示 (H)</span>
                  </button>
                )}

                {canAutoPreAnalyze && (
                  <>
                    {analyzingCard ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>AI 识别词组与词义中…</span>
                      </span>
                    ) : cardAnalysisError ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void requestPageAnalysis(cardBlocks, {
                            subject: activeDeck.subject,
                            force: true,
                          });
                        }}
                        title={cardAnalysisError}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                      >
                        <RefreshCw className="h-3 w-3" />
                        <span>AI 预译失败 · 重试</span>
                      </button>
                    ) : !frontAnalysis ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void requestPageAnalysis(cardBlocks, {
                            subject: activeDeck.subject,
                            force: true,
                          });
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:border-blue-300 hover:text-blue-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>AI 分析本卡词组</span>
                      </button>
                    ) : null}

                    {frontAnalysis && (
                      <button
                        type="button"
                        aria-pressed={showCardTranslation}
                        onClick={(e) => {
                          e.stopPropagation();
                          const next = !showCardTranslation;
                          setShowCardTranslation(next);
                          if (next) setShowCardSkeleton(false);
                          setShowFrontTranslation(next);
                          setShowBackTranslation(next);
                        }}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          showCardTranslation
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
                  data-testid="flashcard-skeleton-toggle"
                  aria-pressed={showCardSkeleton}
                  title={showCardSkeleton ? '收起句型骨架拆解 (G)' : '一键拆解句型主干与从句骨架 (G)'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleCardSkeleton();
                  }}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    showCardSkeleton
                      ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <GitBranch className="h-3 w-3" />
                  <span>骨架</span>
                </button>

                {canAutoPreAnalyze && frontAnalysis && (
                  <>
                    <button
                      type="button"
                      aria-pressed={showInlineGloss}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleInlineGloss();
                      }}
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
                      title="重新用 AI 分析本卡词组与释义"
                      onClick={(e) => {
                        e.stopPropagation();
                        void requestPageAnalysis(cardBlocks, {
                          subject: activeDeck.subject,
                          force: true,
                        });
                      }}
                      className="inline-flex items-center justify-center rounded-md border border-slate-200 bg-white p-1 text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
              {currentCard.source && <span>{currentCard.source}</span>}
            </div>
          </div>

          <div className="mt-5 flex items-start justify-between gap-2.5">
            <div
              data-study-selectable="true"
              data-study-source={cardSource}
              data-study-subject={activeDeck.subject}
              className={`min-w-0 flex-1 font-medium text-slate-900 dark:text-slate-50 ${READING_SIZE_CLASS[fontScale]}`}
            >
              {showCardSkeleton && frontSkeleton ? (
                <SentenceSkeletonInline
                  text={currentCard.front}
                  skeleton={frontSkeleton}
                  glossary={activeDeck.glossary}
                  source={cardSource}
                  subject={activeDeck.subject}
                  vocabLookupMap={vocabLookupMap}
                  onWordClick={onWordClick}
                  onOpenGrammarNode={onOpenGrammarNode}
                />
              ) : (
                <MarkdownContent
                  text={currentCard.front}
                  interactive
                  glossary={activeDeck.glossary}
                  source={cardSource}
                  subject={activeDeck.subject}
                  vocabLookupMap={vocabLookupMap}
                  onWordClick={onWordClick}
                />
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <WordSpeakButton
                text={stripBasicMarkdown(currentCard.front)}
                accent={speechPrefs.accent}
                rate={speechPrefs.rate}
                engine={speechPrefs.engine}
                size="sm"
                title="朗读正面内容"
              />
              {canAutoPreAnalyze && (
                <button
                  type="button"
                  data-testid="flashcard-front-translate-btn"
                  aria-pressed={showFrontTranslation}
                  title={showFrontTranslation ? '收起正面中文翻译' : '点击查看正面中文翻译'}
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = !showFrontTranslation;
                    if (next) setShowCardSkeleton(false);
                    setShowFrontTranslation(next);
                    if (
                      next &&
                      !frontAnalysis?.translation_zh &&
                      !isAnalyzingText(currentCard.front)
                    ) {
                      void requestPageAnalysis([currentCard.front], {
                        subject: activeDeck.subject,
                        force: true,
                      });
                    }
                  }}
                  className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold transition-colors ${
                    showFrontTranslation
                      ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/60 dark:text-blue-300'
                      : 'border-slate-200 bg-slate-50 text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-400 dark:hover:border-blue-600 dark:hover:text-blue-300'
                  }`}
                >
                  {showFrontTranslation && isAnalyzingText(currentCard.front) ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    '中'
                  )}
                </button>
              )}
            </div>
          </div>

          {showHint && currentCard.hint && (
            <div
              data-testid="flashcard-hint-callout"
              onClick={(e) => e.stopPropagation()}
              className="mt-3 flex items-baseline gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50/70 px-3 py-1.5 text-xs leading-snug text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200"
            >
              <span className="shrink-0 font-semibold text-amber-800 dark:text-amber-300">
                提示：
              </span>
              <div className="min-w-0 flex-1">
                <MarkdownContent
                  text={currentCard.hint}
                  interactive
                  compact
                  glossary={activeDeck.glossary}
                  source={cardSource}
                  subject={activeDeck.subject}
                  vocabLookupMap={vocabLookupMap}
                  onWordClick={onWordClick}
                />
              </div>
            </div>
          )}

          {showFrontTranslation && (
            <div className="mt-3 rounded-lg border border-blue-100 bg-blue-50/60 px-3.5 py-2.5 text-sm leading-relaxed text-slate-700 dark:border-blue-900/50 dark:bg-blue-950/25 dark:text-slate-200">
              <span className="mr-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300">
                正面参考译文：
              </span>
              <span>
                {frontAnalysis?.translation_zh ||
                  (isAnalyzingText(currentCard.front) ? '正在翻译本句…' : '暂无译文')}
              </span>
            </div>
          )}

          {isFlipped && (
            <div className="mt-6 border-t border-slate-200 pt-6 dark:border-slate-800">
              <div className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                背面 · 答案
              </div>
              <div className="mt-3 flex items-start justify-between gap-2.5">
                <div
                  data-study-selectable="true"
                  data-study-source={cardSource}
                  data-study-subject={activeDeck.subject}
                  className={`min-w-0 flex-1 text-slate-800 dark:text-slate-100 ${READING_SIZE_CLASS[fontScale]}`}
                >
                  {showCardSkeleton && backSkeleton ? (
                    <SentenceSkeletonInline
                      text={currentCard.back}
                      skeleton={backSkeleton}
                      glossary={activeDeck.glossary}
                      source={cardSource}
                      subject={activeDeck.subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={onWordClick}
                      onOpenGrammarNode={onOpenGrammarNode}
                    />
                  ) : (
                    <MarkdownContent
                      text={currentCard.back}
                      interactive
                      glossary={activeDeck.glossary}
                      source={cardSource}
                      subject={activeDeck.subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={onWordClick}
                    />
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <WordSpeakButton
                    text={stripBasicMarkdown(currentCard.back)}
                    accent={speechPrefs.accent}
                    rate={speechPrefs.rate}
                    engine={speechPrefs.engine}
                    size="sm"
                    title="朗读背面答案"
                  />
                  {canAutoPreAnalyze && (
                    <button
                      type="button"
                      data-testid="flashcard-back-translate-btn"
                      aria-pressed={showBackTranslation}
                      title={showBackTranslation ? '收起背面中文翻译' : '点击查看背面中文翻译'}
                      onClick={(e) => {
                        e.stopPropagation();
                        const next = !showBackTranslation;
                        if (next) setShowCardSkeleton(false);
                        setShowBackTranslation(next);
                        if (
                          next &&
                          !backAnalysis?.translation_zh &&
                          !isAnalyzingText(currentCard.back)
                        ) {
                          void requestPageAnalysis([currentCard.back], {
                            subject: activeDeck.subject,
                            force: true,
                          });
                        }
                      }}
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold transition-colors ${
                        showBackTranslation
                          ? 'border-emerald-400 bg-emerald-50 text-emerald-700 dark:border-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'border-slate-200 bg-slate-50 text-slate-500 hover:border-emerald-300 hover:text-emerald-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-400 dark:hover:border-emerald-600 dark:hover:text-emerald-300'
                      }`}
                    >
                      {showBackTranslation && isAnalyzingText(currentCard.back) ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        '中'
                      )}
                    </button>
                  )}
                </div>
              </div>
              {showBackTranslation && (
                <div className="mt-3 rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-3.5 py-2.5 text-sm leading-relaxed text-slate-700 dark:border-emerald-900/50 dark:bg-emerald-950/25 dark:text-slate-200">
                  <span className="mr-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    背面参考译文：
                  </span>
                  <span>
                    {backAnalysis?.translation_zh ||
                      (isAnalyzingText(currentCard.back) ? '正在翻译本句…' : '暂无译文')}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* 底部控制栏 */}
          <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--panelo-hairline)] pt-4 sm:mt-8 sm:gap-3 sm:pt-5">
            <div className="flex items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                disabled={currentIndex === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  goPrev();
                }}
                className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium disabled:opacity-40 whitespace-nowrap sm:gap-1.5 sm:px-3.5 sm:py-2 sm:text-sm"
              >
                <ArrowLeft className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                <span>上一张</span>
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsFlipped((prev) => !prev);
                }}
                className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium whitespace-nowrap sm:gap-1.5 sm:px-4 sm:py-2 sm:text-sm"
              >
                {isFlipped ? <EyeOff className="h-3.5 w-3.5 sm:h-4 sm:w-4" /> : <Eye className="h-3.5 w-3.5 sm:h-4 sm:w-4" />}
                <span>
                  {isFlipped ? '收起答案' : '显示答案'}
                  <span className="hidden sm:inline"> (空格)</span>
                </span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {isFlipped ? (
                <>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      markCard(false);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-[10px] bg-amber-500/12 px-3 py-2 text-xs font-semibold text-amber-800 ring-1 ring-amber-500/30 transition-colors hover:bg-amber-500/20 whitespace-nowrap sm:px-4 sm:text-sm dark:text-amber-300"
                  >
                    <span>
                      还需复习<span className="hidden sm:inline"> (1)</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      markCard(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-[10px] bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap sm:px-4 sm:text-sm dark:bg-emerald-500 dark:hover:bg-emerald-600"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                    <span>
                      已掌握<span className="hidden sm:inline"> (2)</span>
                    </span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    goNext();
                  }}
                  className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold whitespace-nowrap sm:text-sm"
                >
                  <span>{currentIndex + 1 < sessionCards.length ? '下一张' : '结束本轮'}</span>
                  <ArrowRight className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== 视图 3B：指定科目下的闪卡套组列表 ====================
  const activeGroup = selectedSubject
    ? subjectGroups.find((g) => g.subject === selectedSubject) ?? null
    : null;

  if (activeGroup) {
    return (
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="space-y-3 border-b border-slate-200 pb-5 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setSelectedSubject(null)}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>返回全部科目</span>
          </button>

          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
              {activeGroup.subject}
            </h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              {activeGroup.decks.length} 套闪卡 · 共 {activeGroup.totalCards} 张
            </p>
          </div>
        </div>

        <div className="panelo-card divide-y divide-[var(--panelo-hairline)] overflow-hidden">
          {activeGroup.decks.map((deck) => {
            const saved = sanitizeFlashcardDeckProgress(
              deckProgressStore[deck.deck_id],
              deck.cards.map((c) => c.id),
            );
            const reviewCards = deck.cards.filter((c) => saved.needsReviewIds.includes(c.id));
            return (
              <div
                key={deck.deck_id}
                className="flex flex-col justify-between gap-3 p-4 sm:flex-row sm:items-center sm:gap-4 sm:p-6"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold text-[var(--panelo-fg)] sm:text-lg">
                      {deck.title}
                    </h2>
                    {saved.masteredIds.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" />
                        <span>
                          已掌握 {saved.masteredIds.length}/{deck.cards.length}
                        </span>
                      </span>
                    )}
                    {saved.needsReviewIds.length > 0 && (
                      <span className="inline-flex items-center rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-semibold text-amber-800 tabular-nums dark:text-amber-300">
                        待复习 {saved.needsReviewIds.length}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--panelo-fg-muted)] sm:text-sm">
                    <span className="font-medium text-[var(--panelo-fg-secondary)]">
                      {deck.subject}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{deck.cards.length} 张卡片</span>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {reviewCards.length > 0 && (
                    <button
                      type="button"
                      onClick={() => startDeck(deck, reviewCards, false)}
                      className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[10px] border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-100 whitespace-nowrap sm:px-3.5 sm:py-2.5 sm:text-sm dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/70"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>复习未掌握 ({reviewCards.length})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => startDeck(deck)}
                    className="panelo-cta inline-flex shrink-0 items-center justify-center gap-2 rounded-[10px] px-4 py-2 text-xs font-semibold whitespace-nowrap sm:px-5 sm:py-2.5 sm:text-sm"
                  >
                    <BookOpen className="h-4 w-4" />
                    <span>{saved.masteredIds.length > 0 || saved.needsReviewIds.length > 0 ? '继续背卡' : '开始背卡'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ==================== 视图 3A：全部科目入口 ====================
  return (
    <div className="mx-auto max-w-5xl space-y-4 sm:space-y-6">
      <div className="border-b border-[var(--panelo-hairline)] pb-3.5 sm:pb-5">
        <h1 className="text-xl font-bold tracking-[-0.02em] text-[var(--panelo-fg)] sm:text-2xl">
          全部科目
        </h1>
        <p className="mt-1 text-xs text-[var(--panelo-fg-muted)] sm:text-sm">
          选择一个科目进入对应的闪卡列表 · 自动监听本地 flashcards/ 文件夹
        </p>
      </div>

      {decks.length === 0 ? (
        <div className="panelo-card p-10 text-center">
          <p className="text-base font-medium text-[var(--panelo-fg)]">
            暂无闪卡
          </p>
          <p className="mt-1.5 text-sm text-[var(--panelo-fg-muted)]">
            正在实时监听本地 <span className="font-mono">flashcards/</span> 目录，写入闪卡 JSON 后会自动出现在这里。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4">
          {subjectGroups.map((group) => {
            const tone = getSubjectTone(group.subject);
            return (
              <button
                key={group.subject}
                type="button"
                onClick={() => setSelectedSubject(group.subject)}
                className="panelo-card group flex items-center justify-between gap-4 p-4 text-left transition-colors hover:bg-[var(--panelo-subtle)] sm:p-5"
              >
                <div className="flex min-w-0 items-center gap-3.5">
                  <span
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px] ${tone.iconBox}`}
                  >
                    <FolderOpen className="h-5 w-5" />
                  </span>
                  <div className="min-w-0 space-y-1">
                    <h2 className="truncate text-base font-semibold text-[var(--panelo-fg)] sm:text-[17px]">
                      {group.subject}
                    </h2>
                    <p className="text-xs text-[var(--panelo-fg-muted)] tabular-nums sm:text-sm">
                      {group.decks.length} 套闪卡 · 共 {group.totalCards} 张
                    </p>
                  </div>
                </div>
                <ChevronRight className="h-5 w-5 shrink-0 text-[var(--panelo-fg-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--panelo-fg)]" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
