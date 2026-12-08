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
  SubjectCode,
  VocabEntry,
} from '../types/studyhub';
import { PageAnalysisContext, type WordClickPayload } from './InteractiveText';
import { MarkdownContent } from './MarkdownContent';
import { getSubjectTone, PaneloHatchProgress } from './ui/PaneloPrimitives';

interface FlashcardsViewProps {
  decks: FlashcardDeckFile[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  isPopoverOpen: boolean;
  externalLaunchDeck?: { deckId: string; seq: number } | null;
  onWordClick: (payload: WordClickPayload) => void;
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
}) => {
  const [selectedSubject, setSelectedSubject] = useState<SubjectCode | null>(null);
  const [activeDeck, setActiveDeck] = useState<FlashcardDeckFile | null>(null);
  const [sessionCards, setSessionCards] = useState<FlashcardItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isFlipped, setIsFlipped] = useState(false);
  const [isShuffled, setIsShuffled] = useState(false);
  const [masteredIds, setMasteredIds] = useState<string[]>([]);
  const [needsReviewIds, setNeedsReviewIds] = useState<string[]>([]);
  const [sessionDone, setSessionDone] = useState(false);
  const [showCardTranslation, setShowCardTranslation] = useState(false);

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
    (deck: FlashcardDeckFile, subsetCards?: FlashcardItem[], shuffleMode = false) => {
      const baseCards = subsetCards && subsetCards.length > 0 ? subsetCards : deck.cards;
      setActiveDeck(deck);
      setSessionCards(shuffleMode ? shuffleArray(baseCards) : [...baseCards]);
      setCurrentIndex(0);
      setIsFlipped(false);
      setIsShuffled(shuffleMode);
      setMasteredIds([]);
      setNeedsReviewIds([]);
      setSessionDone(false);
    },
    [],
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
    setMasteredIds([]);
    setNeedsReviewIds([]);
    setSessionDone(false);
  }, [activeDeck, isShuffled, sessionCards]);

  const currentCard = activeDeck && !sessionDone ? sessionCards[currentIndex] ?? null : null;
  const [showFrontTranslation, setShowFrontTranslation] = useState(false);
  const [showBackTranslation, setShowBackTranslation] = useState(false);

  useEffect(() => {
    setShowCardTranslation(false);
    setShowFrontTranslation(false);
    setShowBackTranslation(false);
  }, [activeDeck?.deck_id, currentIndex]);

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
      if (!currentCard) return;
      const cid = currentCard.id;
      if (mastered) {
        setMasteredIds((prev) => (prev.includes(cid) ? prev : [...prev, cid]));
        setNeedsReviewIds((prev) => prev.filter((id) => id !== cid));
      } else {
        setNeedsReviewIds((prev) => (prev.includes(cid) ? prev : [...prev, cid]));
        setMasteredIds((prev) => prev.filter((id) => id !== cid));
      }
      goNext();
    },
    [currentCard, goNext],
  );

  // 键盘快捷键：Space 翻面，左右方向键切卡，1/2 标记
  useEffect(() => {
    if (!activeDeck || sessionDone || !currentCard) return;

    const handleKeyDown = (e: KeyboardEvent) => {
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
  }, [activeDeck, sessionDone, currentCard, isPopoverOpen, isFlipped, goPrev, goNext, markCard]);

  // ==================== 视图 1：本轮背卡总结 ====================
  if (activeDeck && sessionDone) {
    const reviewSubset = sessionCards.filter((c) => needsReviewIds.includes(c.id));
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
    const frontAnalysis = getBlockAnalysis(currentCard.front);
    const backAnalysis = getBlockAnalysis(currentCard.back);
    const analyzingCard = isAnalyzingText(currentCard.front);
    const cardAnalysisError = getAnalysisError(currentCard.front);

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
                onClick={() => startDeck(activeDeck, undefined, false)}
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
            <span>
              正面 · 问题（点单词/虚线词组查义 · 点击卡片空白处或按空格翻面）
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {canAutoPreAnalyze && (
                <div className="flex flex-wrap items-center gap-1.5">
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
                    <>
                      <button
                        type="button"
                        aria-pressed={showCardTranslation}
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowCardTranslation((prev) => {
                            const next = !prev;
                            setShowFrontTranslation(next);
                            setShowBackTranslation(next);
                            return next;
                          });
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
              )}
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
              <MarkdownContent
                text={currentCard.front}
                interactive
                glossary={activeDeck.glossary}
                source={cardSource}
                subject={activeDeck.subject}
                vocabLookupMap={vocabLookupMap}
                onWordClick={onWordClick}
              />
            </div>

            {canAutoPreAnalyze && (
              <button
                type="button"
                data-testid="flashcard-front-translate-btn"
                aria-pressed={showFrontTranslation}
                title={showFrontTranslation ? '收起正面中文翻译' : '点击查看正面中文翻译'}
                onClick={(e) => {
                  e.stopPropagation();
                  const next = !showFrontTranslation;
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
                  <MarkdownContent
                    text={currentCard.back}
                    interactive
                    glossary={activeDeck.glossary}
                    source={cardSource}
                    subject={activeDeck.subject}
                    vocabLookupMap={vocabLookupMap}
                    onWordClick={onWordClick}
                  />
                </div>

                {canAutoPreAnalyze && (
                  <button
                    type="button"
                    data-testid="flashcard-back-translate-btn"
                    aria-pressed={showBackTranslation}
                    title={showBackTranslation ? '收起背面中文翻译' : '点击查看背面中文翻译'}
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = !showBackTranslation;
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
          {activeGroup.decks.map((deck) => (
            <div
              key={deck.deck_id}
              className="flex flex-col justify-between gap-3 p-4 sm:flex-row sm:items-center sm:gap-4 sm:p-6"
            >
              <div className="min-w-0 space-y-1">
                <h2 className="text-base font-semibold text-[var(--panelo-fg)] sm:text-lg">
                  {deck.title}
                </h2>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--panelo-fg-muted)] sm:text-sm">
                  <span className="font-medium text-[var(--panelo-fg-secondary)]">
                    {deck.subject}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{deck.cards.length} 张卡片</span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => startDeck(deck)}
                className="panelo-cta inline-flex shrink-0 items-center justify-center gap-2 rounded-[10px] px-4 py-2 text-xs font-semibold whitespace-nowrap sm:px-5 sm:py-2.5 sm:text-sm"
              >
                <BookOpen className="h-4 w-4" />
                <span>开始背卡</span>
              </button>
            </div>
          ))}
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
