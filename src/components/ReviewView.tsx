/**
 * 复习卡片页面（艾宾浩斯遗忘曲线：第 1 → 3 → 7 → 15 天，共 4 轮；忘了回到第 1 天）
 * - 支持三种练习模式：自测（classic）、挖空（cloze）、听音（audio），持久化至 localStorage
 * - 支持高频盲点（lookup_count >= 2）、20词快刷与测验本卷查词子集复习
 * - 内置原句朗读（E）与原地 [骨架] 拆骨（G，与中文译文互斥，一键直达语法拆骨练习）
 * - 同义词三句对比卡支持「浏览 | 3选1辨析」模式、整句朗读、按 lookup_count 降序预生成及全学习范围 SRS 评分
 */

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Award,
  Check,
  CheckCircle2,
  Eye,
  Headphones,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  FontScale,
  ReviewPracticeMode,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  VocabEntry,
  VocabStatus,
  VocabSynonymCardCache,
} from '../types/studyhub';
import {
  buildClozeOptions,
  calculateNextReview,
  findVocabEntryForWord,
  formatDateYmd,
  getDueReviewWords,
  getReviewStageInfo,
  normalizeWordKey,
  resolveBestClozeSentence,
  splitSentenceForCloze,
} from '../lib/vocabLogic';
import {
  buildShuffledSynonymChoices,
  buildSynonymHighlightSegments,
  getMissingSynonymGenerationQueue,
  getSynonymReviewQueue,
  hasValidSynonymCard,
  type SynonymPracticeMode,
} from '../lib/synonymCard';
import {
  resolveSentenceSkeleton,
  SKELETON_ROLE_META,
} from '../lib/pageAnalysis';
import { extractErrorMessage } from '../lib/errors';
import { formatPhoneticDisplay } from '../lib/lookupHelpers';
import { speakWord } from '../lib/speech';
import {
  InteractiveText,
  PageAnalysisContext,
  StudyWordButton,
  type WordClickPayload,
} from './InteractiveText';
import { WordSpeakButton } from './WordSpeakButton';
import { PaneloUnderlineTabs } from './ui/PaneloPrimitives';

export interface ReviewViewProps {
  words: VocabEntry[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  isPopoverOpen: boolean;
  canGenerateSynonymCard: boolean;
  translationConfigured: boolean;
  onGenerateSynonymCard: (entry: VocabEntry) => Promise<VocabSynonymCardCache>;
  onRecordReview: (id: string, remembered: boolean) => Promise<void>;
  onMarkWordStatus: (id: string, status: VocabStatus) => Promise<void>;
  onWordClick: (payload: WordClickPayload) => void;
  onNavigateVocab: () => void;
  onOpenGrammarNode?: (nodeId?: string) => void;
  dueGrammarCount?: number;
  externalSubsetReview?: { words: string[]; title?: string; seq: number } | null;
}

interface RequeuedReviewEntry {
  id: string;
  waitCards: number;
  alreadyRecordedForgot: boolean;
}

interface ActiveSubsetReview {
  words: string[];
  title?: string;
  seq: number;
}

interface ClozeOutcome {
  picked: string;
  correct: boolean;
}

const REVIEW_PRACTICE_MODE_STORAGE_KEY = 'studyhub_review_practice_mode_v1';
const SYNONYM_PRACTICE_MODE_STORAGE_KEY = 'studyhub_synonym_practice_mode_v1';

// 记录用户已手动退出的外部子集序号，避免切页重新挂载时误重开旧子集横幅
let lastDismissedSubsetSeq = 0;

const READING_SIZE_CLASS: Record<FontScale, string> = {
  normal: 'text-[16px] leading-[1.65]',
  large: 'text-[18px] leading-[1.7]',
  xlarge: 'text-[20px] leading-[1.75]',
};

function loadStoredPracticeMode(): ReviewPracticeMode {
  try {
    const raw = window.localStorage.getItem(REVIEW_PRACTICE_MODE_STORAGE_KEY);
    if (raw === 'classic' || raw === 'cloze' || raw === 'audio') {
      return raw;
    }
  } catch {
    // ignore storage access issues
  }
  return 'classic';
}

function persistPracticeMode(mode: ReviewPracticeMode): void {
  try {
    window.localStorage.setItem(REVIEW_PRACTICE_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage access issues
  }
}

function loadStoredSynonymPracticeMode(): SynonymPracticeMode {
  try {
    const raw = window.localStorage.getItem(SYNONYM_PRACTICE_MODE_STORAGE_KEY);
    if (raw === 'browse' || raw === 'discriminate') {
      return raw;
    }
  } catch {
    // ignore storage access issues
  }
  return 'browse';
}

function persistSynonymPracticeMode(mode: SynonymPracticeMode): void {
  try {
    window.localStorage.setItem(SYNONYM_PRACTICE_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage access issues
  }
}

function formatLearnedDate(iso: string | null): string {
  if (!iso) return '已掌握';
  return iso.slice(0, 10);
}

function getDisplaySynonyms(item: VocabEntry): string[] {
  return Array.from(
    new Map(
      (item.ai_cache?.synonyms || [])
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== item.word.trim().toLowerCase())
        .map((s) => [s.toLowerCase(), s]),
    ).values(),
  ).slice(0, 3);
}

function maskTargetWordInText(text: string, targetWord: string, matchedSurface?: string): string {
  if (!text) return text;
  let remaining = text;
  let out = '';
  for (let guard = 0; guard < 5; guard++) {
    const hit =
      (matchedSurface ? splitSentenceForCloze(remaining, matchedSurface) : null) ??
      splitSentenceForCloze(remaining, targetWord);
    if (!hit) break;
    out += `${hit.before}_____`;
    remaining = hit.after;
  }
  return out + remaining;
}

function renderMaskedOrInteractiveText(params: {
  text: string;
  contextText: string;
  targetWord: string;
  matchedSurface?: string;
  maskTarget: boolean;
  source: string;
  subject: string;
  vocabLookupMap: Map<string, VocabEntry>;
  onWordClick: (payload: WordClickPayload) => void;
}) {
  const {
    text,
    contextText,
    targetWord,
    matchedSurface,
    maskTarget,
    source,
    subject,
    vocabLookupMap,
    onWordClick,
  } = params;

  if (maskTarget && text) {
    const pieces: Array<{ kind: 'text' | 'blank'; value: string }> = [];
    let remaining = text;
    for (let guard = 0; guard < 5; guard++) {
      const hit =
        (matchedSurface ? splitSentenceForCloze(remaining, matchedSurface) : null) ??
        splitSentenceForCloze(remaining, targetWord);
      if (!hit) break;
      if (hit.before) pieces.push({ kind: 'text', value: hit.before });
      pieces.push({ kind: 'blank', value: hit.matched });
      remaining = hit.after;
    }
    if (pieces.length > 0) {
      if (remaining) pieces.push({ kind: 'text', value: remaining });
      return (
        <>
          {pieces.map((p, idx) =>
            p.kind === 'blank' ? (
              <span
                key={`blank-${idx}`}
                className="mx-0.5 inline-flex items-center rounded border border-dashed border-[#4062e0]/60 bg-[var(--panelo-accent-soft)]/70 px-1.5 py-0 font-mono text-[0.85em] font-semibold text-[var(--panelo-accent-fg)]"
              >
                _____
              </span>
            ) : (
              <InteractiveText
                key={`txt-${idx}`}
                text={p.value}
                contextText={contextText}
                source={source}
                subject={subject}
                vocabLookupMap={vocabLookupMap}
                onWordClick={onWordClick}
              />
            ),
          )}
        </>
      );
    }
  }

  return (
    <InteractiveText
      text={text}
      contextText={contextText}
      source={source}
      subject={subject}
      vocabLookupMap={vocabLookupMap}
      onWordClick={onWordClick}
    />
  );
}

export const ReviewView: React.FC<ReviewViewProps> = ({
  words,
  vocabLookupMap,
  fontScale,
  speechAccent,
  speechRate,
  speechEngine,
  isPopoverOpen,
  canGenerateSynonymCard,
  translationConfigured,
  onGenerateSynonymCard,
  onRecordReview,
  onMarkWordStatus,
  onWordClick,
  onNavigateVocab,
  onOpenGrammarNode,
  dueGrammarCount,
  externalSubsetReview,
}) => {
  const [subTab, setSubTab] = useState<'due' | 'synonym' | 'learned'>('due');
  const [practiceMode, setPracticeMode] = useState<ReviewPracticeMode>(loadStoredPracticeMode);
  const [highLookupOnly, setHighLookupOnly] = useState(false);
  const [quick20Mode, setQuick20Mode] = useState(false);
  const [quickBatchIds, setQuickBatchIds] = useState<string[]>([]);

  const [activeSubset, setActiveSubset] = useState<ActiveSubsetReview | null>(null);
  const [subsetDoneIds, setSubsetDoneIds] = useState<string[]>([]);
  const lastSubsetSeqRef = useRef<number>(0);

  const [revealed, setRevealed] = useState(false);
  const [showContextTranslation, setShowContextTranslation] = useState(false);
  const [showContextSkeleton, setShowContextSkeleton] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [completedCount, setCompletedCount] = useState(0);
  const [graduatedCount, setGraduatedCount] = useState(0);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  // 挖空模式与错词 2 词后重练状态
  const [requeuedEntries, setRequeuedEntries] = useState<RequeuedReviewEntry[]>([]);
  const [clozeOutcome, setClozeOutcome] = useState<ClozeOutcome | null>(null);
  const [clozeFlashOption, setClozeFlashOption] = useState<string | null>(null);
  const [cardTurnSeq, setCardTurnSeq] = useState(0);
  const clozeFlashTimerRef = useRef<number | null>(null);
  const clozeFlashingRef = useRef(false);
  const lastAudioSpokenKeyRef = useRef('');

  const today = formatDateYmd();
  const wordById = useMemo(() => new Map(words.map((w) => [w.id, w])), [words]);
  const dueWords = useMemo(() => getDueReviewWords(words, today), [words, today]);
  const dueWordIdSet = useMemo(() => new Set(dueWords.map((w) => w.id)), [dueWords]);
  const highLookupDueCount = useMemo(
    () => dueWords.filter((w) => w.lookup_count >= 2).length,
    [dueWords],
  );
  const learningWordsCount = useMemo(
    () => words.filter((w) => w.status === 'learning').length,
    [words],
  );

  // 同义词复习卡状态
  const [synonymScope, setSynonymScope] = useState<'due' | 'all_learning'>(() =>
    dueWords.length > 0 ? 'due' : 'all_learning',
  );
  const [synonymPracticeMode, setSynonymPracticeMode] = useState<SynonymPracticeMode>(
    loadStoredSynonymPracticeMode,
  );
  const [synonymCardId, setSynonymCardId] = useState<string | null>(null);
  const [synonymRevealed, setSynonymRevealed] = useState(false);
  const [synonymSolvedRows, setSynonymSolvedRows] = useState<number[]>([]);
  const [synonymFlashRow, setSynonymFlashRow] = useState<number | null>(null);
  const [synonymWrongChoiceIdx, setSynonymWrongChoiceIdx] = useState<number | null>(null);
  const [synonymShakePhase, setSynonymShakePhase] = useState<0 | 1 | 2>(0);
  const synonymTimersRef = useRef<number[]>([]);

  const [generatingSynonymIds, setGeneratingSynonymIds] = useState<Record<string, boolean>>({});
  const [synonymErrors, setSynonymErrors] = useState<Record<string, string>>({});
  const inFlightSynonymIdsRef = useRef<Set<string>>(new Set());
  const failedSynonymIdsRef = useRef<Set<string>>(new Set());

  const clearSynonymTimers = useCallback(() => {
    for (const timer of synonymTimersRef.current) {
      window.clearTimeout(timer);
    }
    synonymTimersRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      if (clozeFlashTimerRef.current !== null) {
        window.clearTimeout(clozeFlashTimerRef.current);
      }
      clearSynonymTimers();
    };
  }, [clearSynonymTimers]);

  // 接收来自测验报告的「本卷查词」子集复习请求
  useEffect(() => {
    if (
      !externalSubsetReview ||
      externalSubsetReview.seq === lastSubsetSeqRef.current ||
      externalSubsetReview.seq <= lastDismissedSubsetSeq ||
      externalSubsetReview.words.length === 0
    ) {
      return;
    }
    lastSubsetSeqRef.current = externalSubsetReview.seq;
    setActiveSubset({
      words: externalSubsetReview.words,
      title: externalSubsetReview.title,
      seq: externalSubsetReview.seq,
    });
    setSubsetDoneIds([]);
    setRequeuedEntries([]);
    setRevealed(false);
    setClozeOutcome(null);
    setClozeFlashOption(null);
    setShowContextTranslation(false);
    setShowContextSkeleton(false);
    setCardTurnSeq((s) => s + 1);
    setSubTab('due');
    setPracticeMode('cloze');
  }, [externalSubsetReview]);

  const handleSelectPracticeMode = useCallback((mode: ReviewPracticeMode) => {
    if (clozeFlashTimerRef.current !== null) {
      window.clearTimeout(clozeFlashTimerRef.current);
      clozeFlashTimerRef.current = null;
    }
    clozeFlashingRef.current = false;
    setPracticeMode(mode);
    persistPracticeMode(mode);
    setRevealed(false);
    setClozeOutcome(null);
    setClozeFlashOption(null);
    lastAudioSpokenKeyRef.current = '';
  }, []);

  const handleSelectSynonymPracticeMode = useCallback(
    (mode: SynonymPracticeMode) => {
      clearSynonymTimers();
      setSynonymPracticeMode(mode);
      persistSynonymPracticeMode(mode);
      setSynonymSolvedRows([]);
      setSynonymFlashRow(null);
      setSynonymWrongChoiceIdx(null);
      setSynonymShakePhase(0);
      setSynonymRevealed(false);
    },
    [clearSynonymTimers],
  );

  // 按筛选条件计算普通待复习候选池
  const filteredDueWords = useMemo(
    () => (highLookupOnly ? dueWords.filter((w) => w.lookup_count >= 2) : dueWords),
    [dueWords, highLookupOnly],
  );

  // 开启/切换 20 词快刷时锁定 20 词会话快照，便于 20 → 0 清晰倒数
  const startQuick20Batch = useCallback(
    (sourceList: VocabEntry[]) => {
      setQuickBatchIds(sourceList.slice(0, 20).map((w) => w.id));
    },
    [],
  );

  const toggleQuick20Mode = useCallback(() => {
    setQuick20Mode((prev) => {
      const next = !prev;
      if (next) {
        setQuickBatchIds(filteredDueWords.slice(0, 20).map((w) => w.id));
      } else {
        setQuickBatchIds([]);
      }
      return next;
    });
  }, [filteredDueWords]);

  const toggleHighLookupOnly = useCallback(() => {
    setHighLookupOnly((prev) => {
      const next = !prev;
      if (quick20Mode) {
        const nextFiltered = next ? dueWords.filter((w) => w.lookup_count >= 2) : dueWords;
        setQuickBatchIds(nextFiltered.slice(0, 20).map((w) => w.id));
      }
      return next;
    });
  }, [quick20Mode, dueWords]);

  // 匹配外部子集复习词条（支持词形还原匹配，不受 next_review 日期限制）
  const subsetMatchedEntries = useMemo(() => {
    if (!activeSubset) return [];
    const seen = new Set<string>();
    const out: VocabEntry[] = [];
    for (const raw of activeSubset.words) {
      const trimmed = (raw || '').trim();
      if (!trimmed) continue;
      const key = normalizeWordKey(trimmed);
      const found =
        findVocabEntryForWord(trimmed, vocabLookupMap) ??
        words.find((w) => normalizeWordKey(w.word) === key);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return out;
  }, [activeSubset, vocabLookupMap, words]);

  const subsetDoneIdSet = useMemo(() => new Set(subsetDoneIds), [subsetDoneIds]);

  const activeRequeueItems = useMemo(
    () =>
      requeuedEntries.filter((item) => {
        const w = wordById.get(item.id);
        return Boolean(w && w.status !== 'learned');
      }),
    [requeuedEntries, wordById],
  );

  const waitingRequeueIdSet = useMemo(
    () => new Set(activeRequeueItems.filter((r) => r.waitCards > 0).map((r) => r.id)),
    [activeRequeueItems],
  );

  const baseQueueWords = useMemo(() => {
    if (activeSubset) {
      return subsetMatchedEntries.filter(
        (w) => !subsetDoneIdSet.has(w.id) && !waitingRequeueIdSet.has(w.id),
      );
    }
    if (quick20Mode) {
      const allowed = new Map(filteredDueWords.map((w) => [w.id, w]));
      const out: VocabEntry[] = [];
      for (const id of quickBatchIds) {
        if (waitingRequeueIdSet.has(id)) continue;
        const entry = allowed.get(id);
        if (entry) out.push(entry);
      }
      return out;
    }
    return filteredDueWords.filter((w) => !waitingRequeueIdSet.has(w.id));
  }, [
    activeSubset,
    subsetMatchedEntries,
    subsetDoneIdSet,
    quick20Mode,
    quickBatchIds,
    filteredDueWords,
    waitingRequeueIdSet,
  ]);

  const readyRequeueItem = useMemo(() => {
    const dueNow = activeRequeueItems.find((r) => r.waitCards <= 0);
    if (dueNow) return dueNow;
    if (baseQueueWords.length === 0 && activeRequeueItems.length > 0) {
      return activeRequeueItems[0];
    }
    return null;
  }, [activeRequeueItems, baseQueueWords.length]);

  const currentCardEntry = useMemo<{
    card: VocabEntry | null;
    requeuedItem: RequeuedReviewEntry | null;
  }>(() => {
    if (readyRequeueItem) {
      const card = wordById.get(readyRequeueItem.id) ?? null;
      if (card) return { card, requeuedItem: readyRequeueItem };
    }
    return { card: baseQueueWords[0] ?? null, requeuedItem: null };
  }, [readyRequeueItem, wordById, baseQueueWords]);

  const currentCard = currentCardEntry.card;
  const currentRequeuedItem = currentCardEntry.requeuedItem;
  const isCurrentCardRequeued = Boolean(currentRequeuedItem);

  const activeQueueRemainingCount = useMemo(() => {
    const ids = new Set<string>(baseQueueWords.map((w) => w.id));
    for (const item of activeRequeueItems) {
      ids.add(item.id);
    }
    return ids.size;
  }, [baseQueueWords, activeRequeueItems]);

  const quickBatchTotalCount = quickBatchIds.length;

  const clozeSentence = useMemo(
    () => (currentCard ? resolveBestClozeSentence(currentCard) : null),
    [currentCard],
  );
  const clozeOptions = useMemo(
    () => (currentCard ? buildClozeOptions(currentCard, words, 4) : []),
    [currentCard, words],
  );
  const activeContextSentence = useMemo(() => {
    if (!currentCard) return '';
    if (practiceMode === 'cloze') {
      if (clozeSentence?.sentence) return clozeSentence.sentence;
      return revealed ? currentCard.context || '' : '';
    }
    return currentCard.context || '';
  }, [currentCard, practiceMode, clozeSentence, revealed]);

  const synonymQueue = useMemo(
    () => getSynonymReviewQueue(words, synonymScope, today),
    [words, synonymScope, today],
  );
  const activeSynonymIndex = useMemo(() => {
    if (synonymQueue.length === 0) return -1;
    if (synonymCardId) {
      const idx = synonymQueue.findIndex((w) => w.id === synonymCardId);
      if (idx !== -1) return idx;
    }
    return 0;
  }, [synonymQueue, synonymCardId]);
  const activeSynonymEntry =
    activeSynonymIndex >= 0 ? synonymQueue[activeSynonymIndex] ?? null : null;

  const activeSynonymCard =
    activeSynonymEntry && hasValidSynonymCard(activeSynonymEntry)
      ? activeSynonymEntry.ai_cache?.synonym_card ?? null
      : null;

  const shuffledSynonymChoices = useMemo(() => {
    if (!activeSynonymEntry || !activeSynonymCard) return [];
    const seed = `${activeSynonymEntry.id}|${activeSynonymCard.items.map((i) => i.word).join('|')}`;
    return buildShuffledSynonymChoices(activeSynonymCard.items, seed);
  }, [activeSynonymEntry, activeSynonymCard]);

  const activeSynonymDiscriminateRow = useMemo(() => {
    if (!activeSynonymCard) return -1;
    for (let i = 0; i < activeSynonymCard.items.length; i++) {
      if (!synonymSolvedRows.includes(i)) return i;
    }
    return -1;
  }, [activeSynonymCard, synonymSolvedRows]);

  useEffect(() => {
    if (synonymScope === 'due' && dueWords.length === 0 && learningWordsCount > 0) {
      setSynonymScope('all_learning');
    }
  }, [synonymScope, dueWords.length, learningWordsCount]);

  const learnedWords = useMemo(
    () =>
      words
        .filter((w) => w.status === 'learned')
        .sort((a, b) => (b.learned_at || b.added_at).localeCompare(a.learned_at || a.added_at)),
    [words],
  );

  const {
    getBlockAnalysis,
    isAnalyzingText,
    requestPageAnalysis,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
  } = useContext(PageAnalysisContext);

  useEffect(() => {
    setRevealed(false);
    setShowContextTranslation(false);
    setShowContextSkeleton(false);
    setClozeOutcome(null);
    setClozeFlashOption(null);
    clozeFlashingRef.current = false;
  }, [currentCard?.id, cardTurnSeq]);

  // 听音模式：切换或首次挂载卡片时自动朗读当前单词
  useEffect(() => {
    if (subTab !== 'due' || practiceMode !== 'audio' || !currentCard || revealed) {
      if (subTab !== 'due' || practiceMode !== 'audio') {
        lastAudioSpokenKeyRef.current = '';
      }
      return;
    }
    const key = `${currentCard.id}|${cardTurnSeq}`;
    if (lastAudioSpokenKeyRef.current === key) return;
    lastAudioSpokenKeyRef.current = key;
    const timer = window.setTimeout(() => {
      void speakWord(currentCard.word, {
        accent: speechAccent,
        rate: speechRate,
        engine: speechEngine,
      });
    }, 100);
    return () => window.clearTimeout(timer);
  }, [
    subTab,
    practiceMode,
    currentCard?.id,
    currentCard?.word,
    cardTurnSeq,
    revealed,
    speechAccent,
    speechRate,
    speechEngine,
  ]);

  useEffect(() => {
    if (
      subTab !== 'due' ||
      !activeContextSentence ||
      !canAutoPreAnalyze ||
      !autoPreAnalyzeEnabled ||
      !currentCard
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void requestPageAnalysis([activeContextSentence], {
        subject: currentCard.subject,
        silent: true,
      });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [
    subTab,
    currentCard?.id,
    activeContextSentence,
    currentCard?.subject,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
    requestPageAnalysis,
  ]);

  const toggleContextSkeleton = useCallback(() => {
    if (!activeContextSentence || !currentCard) return;
    setShowContextSkeleton((prev) => {
      const next = !prev;
      if (next) {
        setShowContextTranslation(false);
        if (
          canAutoPreAnalyze &&
          !getBlockAnalysis(activeContextSentence)?.skeleton &&
          !isAnalyzingText(activeContextSentence)
        ) {
          void requestPageAnalysis([activeContextSentence], {
            subject: currentCard.subject,
            silent: true,
          });
        }
      }
      return next;
    });
  }, [
    activeContextSentence,
    currentCard,
    canAutoPreAnalyze,
    getBlockAnalysis,
    isAnalyzingText,
    requestPageAnalysis,
  ]);

  const toggleContextTranslation = useCallback(() => {
    if (!activeContextSentence || !currentCard) return;
    setShowContextTranslation((prev) => {
      const next = !prev;
      if (next) {
        setShowContextSkeleton(false);
        if (
          !getBlockAnalysis(activeContextSentence)?.translation_zh &&
          !isAnalyzingText(activeContextSentence)
        ) {
          void requestPageAnalysis([activeContextSentence], {
            subject: currentCard.subject,
            force: true,
          });
        }
      }
      return next;
    });
  }, [
    activeContextSentence,
    currentCard,
    getBlockAnalysis,
    isAnalyzingText,
    requestPageAnalysis,
  ]);

  const triggerSynonymGeneration = useCallback(
    async (entry: VocabEntry, options: { force?: boolean; silent?: boolean } = {}) => {
      if (!canGenerateSynonymCard) return;
      if (inFlightSynonymIdsRef.current.has(entry.id)) return;
      if (!options.force && failedSynonymIdsRef.current.has(entry.id)) return;

      inFlightSynonymIdsRef.current.add(entry.id);
      if (options.force) {
        failedSynonymIdsRef.current.delete(entry.id);
      }
      setSynonymErrors((prev) => {
        if (!(entry.id in prev)) return prev;
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      setGeneratingSynonymIds((prev) => ({ ...prev, [entry.id]: true }));

      try {
        await onGenerateSynonymCard(entry);
        failedSynonymIdsRef.current.delete(entry.id);
      } catch (err) {
        failedSynonymIdsRef.current.add(entry.id);
        if (!options.silent) {
          const msg = extractErrorMessage(err, '生成同义词三句对比失败，请检查模型配置或网络');
          setSynonymErrors((prev) => ({ ...prev, [entry.id]: msg }));
        }
      } finally {
        inFlightSynonymIdsRef.current.delete(entry.id);
        setGeneratingSynonymIds((prev) => {
          if (!(entry.id in prev)) return prev;
          const next = { ...prev };
          delete next[entry.id];
          return next;
        });
      }
    },
    [canGenerateSynonymCard, onGenerateSynonymCard],
  );

  // 同义词复习卡：当前卡未缓存时立即生成；就绪后按 lookup_count 降序静默预生成缺失卡片
  useEffect(() => {
    if (subTab !== 'synonym' || !canGenerateSynonymCard || !activeSynonymEntry) return;
    if (!hasValidSynonymCard(activeSynonymEntry)) {
      if (
        !inFlightSynonymIdsRef.current.has(activeSynonymEntry.id) &&
        !failedSynonymIdsRef.current.has(activeSynonymEntry.id)
      ) {
        void triggerSynonymGeneration(activeSynonymEntry);
      }
      return;
    }

    const excluded = new Set<string>([
      activeSynonymEntry.id,
      ...inFlightSynonymIdsRef.current,
      ...failedSynonymIdsRef.current,
    ]);
    const nextUncached = getMissingSynonymGenerationQueue(synonymQueue, excluded)[0];
    if (!nextUncached) return;
    const timer = window.setTimeout(() => {
      void triggerSynonymGeneration(nextUncached, { silent: true });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [
    subTab,
    canGenerateSynonymCard,
    activeSynonymEntry,
    synonymQueue,
    triggerSynonymGeneration,
  ]);

  useEffect(() => {
    clearSynonymTimers();
    setSynonymRevealed(false);
    setSynonymSolvedRows([]);
    setSynonymFlashRow(null);
    setSynonymWrongChoiceIdx(null);
    setSynonymShakePhase(0);
  }, [activeSynonymEntry?.id, activeSynonymCard?.generated_at, clearSynonymTimers]);

  const navigateSynonymCard = useCallback(
    (delta: number) => {
      if (synonymQueue.length <= 1 || activeSynonymIndex < 0) return;
      const nextIdx = (activeSynonymIndex + delta + synonymQueue.length) % synonymQueue.length;
      const target = synonymQueue[nextIdx];
      if (target) {
        setSynonymCardId(target.id);
        setSynonymRevealed(false);
      }
    },
    [synonymQueue, activeSynonymIndex],
  );

  const advanceAfterCard = useCallback(
    (
      cardId: string,
      options: {
        requeueAfterTwo?: boolean;
        markSubsetDone?: boolean;
      } = {},
    ) => {
      setRequeuedEntries((prev) => {
        const decremented = prev
          .filter((item) => item.id !== cardId)
          .map((item) => ({ ...item, waitCards: Math.max(0, item.waitCards - 1) }));
        if (options.requeueAfterTwo) {
          decremented.push({
            id: cardId,
            waitCards: 2,
            alreadyRecordedForgot: true,
          });
        }
        return decremented;
      });
      if (activeSubset && options.markSubsetDone) {
        setSubsetDoneIds((prev) => (prev.includes(cardId) ? prev : [...prev, cardId]));
      }
      setRevealed(false);
      setClozeOutcome(null);
      setClozeFlashOption(null);
      setShowContextTranslation(false);
      setShowContextSkeleton(false);
      setCardTurnSeq((s) => s + 1);
    },
    [activeSubset],
  );

  const handleAnswer = useCallback(
    async (remembered: boolean) => {
      if (!currentCard || submitting || clozeFlashingRef.current) return;
      const shouldRequeueClozeWrong =
        !remembered && practiceMode === 'cloze' && Boolean(clozeOutcome && !clozeOutcome.correct);
      setSubmitting(true);
      try {
        if (!remembered) {
          if (!currentRequeuedItem?.alreadyRecordedForgot) {
            await onRecordReview(currentCard.id, false);
            setCompletedCount((c) => c + 1);
          }
          advanceAfterCard(currentCard.id, {
            requeueAfterTwo: shouldRequeueClozeWrong,
            markSubsetDone: !shouldRequeueClozeWrong,
          });
        } else {
          if (!currentRequeuedItem?.alreadyRecordedForgot) {
            await onRecordReview(currentCard.id, true);
            setCompletedCount((c) => c + 1);
          }
          advanceAfterCard(currentCard.id, {
            requeueAfterTwo: false,
            markSubsetDone: true,
          });
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      currentCard,
      submitting,
      practiceMode,
      clozeOutcome,
      currentRequeuedItem,
      onRecordReview,
      advanceAfterCard,
    ],
  );

  const handleGraduateLearned = useCallback(async () => {
    if (!currentCard || submitting || clozeFlashingRef.current) return;
    setSubmitting(true);
    try {
      await onMarkWordStatus(currentCard.id, 'learned');
      setCompletedCount((c) => c + 1);
      setGraduatedCount((c) => c + 1);
      advanceAfterCard(currentCard.id, {
        requeueAfterTwo: false,
        markSubsetDone: true,
      });
    } finally {
      setSubmitting(false);
    }
  }, [currentCard, submitting, onMarkWordStatus, advanceAfterCard]);

  const handleClozePick = useCallback(
    (option: string) => {
      if (!currentCard || revealed || submitting || clozeFlashingRef.current) return;
      const isCorrect = normalizeWordKey(option) === normalizeWordKey(currentCard.word);
      if (isCorrect) {
        clozeFlashingRef.current = true;
        setClozeFlashOption(option);
        setClozeOutcome({ picked: option, correct: true });
        const targetId = currentCard.id;
        const alreadyForgotRetry = Boolean(currentRequeuedItem?.alreadyRecordedForgot);
        if (clozeFlashTimerRef.current !== null) {
          window.clearTimeout(clozeFlashTimerRef.current);
        }
        clozeFlashTimerRef.current = window.setTimeout(() => {
          clozeFlashTimerRef.current = null;
          void (async () => {
            setSubmitting(true);
            try {
              if (!alreadyForgotRetry) {
                await onRecordReview(targetId, true);
                setCompletedCount((c) => c + 1);
              }
              advanceAfterCard(targetId, {
                requeueAfterTwo: false,
                markSubsetDone: true,
              });
            } finally {
              clozeFlashingRef.current = false;
              setSubmitting(false);
            }
          })();
        }, 260);
      } else {
        setClozeOutcome({ picked: option, correct: false });
        setRevealed(true);
      }
    },
    [currentCard, revealed, submitting, currentRequeuedItem, onRecordReview, advanceAfterCard],
  );

  const handleRestoreLearning = async (id: string) => {
    setRestoringId(id);
    try {
      await onMarkWordStatus(id, 'learning');
    } finally {
      setRestoringId(null);
    }
  };

  const handleSynonymAnswer = useCallback(
    async (remembered: boolean) => {
      if (!activeSynonymEntry || submitting) return;
      setSubmitting(true);
      try {
        const nextFallbackId =
          synonymQueue.length > 1 && activeSynonymIndex >= 0
            ? synonymQueue[(activeSynonymIndex + 1) % synonymQueue.length]?.id ?? null
            : null;
        await onRecordReview(activeSynonymEntry.id, remembered);
        setCompletedCount((c) => c + 1);
        setSynonymRevealed(false);
        if (nextFallbackId && nextFallbackId !== activeSynonymEntry.id) {
          setSynonymCardId(nextFallbackId);
        }
      } finally {
        setSubmitting(false);
      }
    },
    [activeSynonymEntry, submitting, synonymQueue, activeSynonymIndex, onRecordReview],
  );

  const handleSynonymGraduateLearned = useCallback(async () => {
    if (!activeSynonymEntry || submitting) return;
    setSubmitting(true);
    try {
      const nextFallbackId =
        synonymQueue.length > 1 && activeSynonymIndex >= 0
          ? synonymQueue[(activeSynonymIndex + 1) % synonymQueue.length]?.id ?? null
          : null;
      await onMarkWordStatus(activeSynonymEntry.id, 'learned');
      setCompletedCount((c) => c + 1);
      setGraduatedCount((c) => c + 1);
      setSynonymRevealed(false);
      if (nextFallbackId && nextFallbackId !== activeSynonymEntry.id) {
        setSynonymCardId(nextFallbackId);
      }
    } finally {
      setSubmitting(false);
    }
  }, [activeSynonymEntry, submitting, synonymQueue, activeSynonymIndex, onMarkWordStatus]);

  const handleSynonymDiscriminatePick = useCallback(
    (choiceIdx: number) => {
      if (
        !activeSynonymCard ||
        synonymPracticeMode !== 'discriminate' ||
        synonymRevealed ||
        activeSynonymDiscriminateRow < 0
      ) {
        return;
      }
      const choice = shuffledSynonymChoices[choiceIdx];
      if (!choice || synonymSolvedRows.includes(choice.itemIndex)) return;

      if (choice.itemIndex === activeSynonymDiscriminateRow) {
        const solvedRow = activeSynonymDiscriminateRow;
        const nextSolved = [...synonymSolvedRows, solvedRow];
        setSynonymSolvedRows(nextSolved);
        setSynonymWrongChoiceIdx(null);
        setSynonymShakePhase(0);
        setSynonymFlashRow(solvedRow);

        const flashTimer = window.setTimeout(() => {
          setSynonymFlashRow((curr) => (curr === solvedRow ? null : curr));
        }, 340);
        synonymTimersRef.current.push(flashTimer);

        if (nextSolved.length >= activeSynonymCard.items.length) {
          const revealTimer = window.setTimeout(() => {
            setSynonymRevealed(true);
          }, 300);
          synonymTimersRef.current.push(revealTimer);
        }
      } else {
        setSynonymWrongChoiceIdx(choiceIdx);
        setSynonymShakePhase(1);
        const t1 = window.setTimeout(() => setSynonymShakePhase(2), 90);
        const t2 = window.setTimeout(() => setSynonymShakePhase(0), 180);
        const t3 = window.setTimeout(() => {
          setSynonymWrongChoiceIdx((curr) => (curr === choiceIdx ? null : curr));
        }, 420);
        synonymTimersRef.current.push(t1, t2, t3);
      }
    },
    [
      activeSynonymCard,
      synonymPracticeMode,
      synonymRevealed,
      activeSynonymDiscriminateRow,
      shuffledSynonymChoices,
      synonymSolvedRows,
    ],
  );

  // 键盘快捷键：
  // - 今日待复习：Space 翻面，1-4 挖空选词，翻面后 1=忘了 / 2=记得 / 3=已学会，R 朗读单词，E 朗读原句，G 切换 [骨架]
  // - 同义词复习卡：Space 翻面，3选1辨析下 1-3 选词，翻面后 1/2/3 评分，左右方向键切卡，R 朗读主词
  useEffect(() => {
    if (subTab === 'due' && currentCard) {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        if (isPopoverOpen) return;

        if (!revealed && e.code === 'Space') {
          e.preventDefault();
          setRevealed(true);
          return;
        }

        if (!revealed && practiceMode === 'cloze' && ['1', '2', '3', '4'].includes(e.key)) {
          const idx = Number(e.key) - 1;
          if (idx >= 0 && idx < clozeOptions.length) {
            e.preventDefault();
            handleClozePick(clozeOptions[idx]);
          }
          return;
        }

        if (revealed && ['1', '2', '3'].includes(e.key)) {
          e.preventDefault();
          if (e.key === '1') void handleAnswer(false);
          else if (e.key === '2') void handleAnswer(true);
          else if (e.key === '3') void handleGraduateLearned();
          return;
        }

        if (e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          void speakWord(currentCard.word, {
            accent: speechAccent,
            rate: speechRate,
            engine: speechEngine,
          });
        } else if ((e.key === 'e' || e.key === 'E') && activeContextSentence) {
          e.preventDefault();
          void speakWord(activeContextSentence, {
            accent: speechAccent,
            rate: speechRate,
            engine: speechEngine,
          });
        } else if ((e.key === 'g' || e.key === 'G') && activeContextSentence) {
          e.preventDefault();
          toggleContextSkeleton();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }

    if (subTab === 'synonym' && activeSynonymEntry) {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        if (isPopoverOpen) return;

        if (!synonymRevealed && e.code === 'Space') {
          e.preventDefault();
          setSynonymRevealed(true);
          return;
        }

        if (
          !synonymRevealed &&
          synonymPracticeMode === 'discriminate' &&
          activeSynonymCard &&
          ['1', '2', '3'].includes(e.key)
        ) {
          const idx = Number(e.key) - 1;
          if (idx >= 0 && idx < shuffledSynonymChoices.length) {
            e.preventDefault();
            handleSynonymDiscriminatePick(idx);
          }
          return;
        }

        if (synonymRevealed && ['1', '2', '3'].includes(e.key)) {
          e.preventDefault();
          if (e.key === '1') void handleSynonymAnswer(false);
          else if (e.key === '2') void handleSynonymAnswer(true);
          else if (e.key === '3') void handleSynonymGraduateLearned();
          return;
        }

        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          navigateSynonymCard(-1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          navigateSynonymCard(1);
        } else if (e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          void speakWord(activeSynonymEntry.word, {
            accent: speechAccent,
            rate: speechRate,
            engine: speechEngine,
          });
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }
  }, [
    subTab,
    currentCard,
    revealed,
    practiceMode,
    clozeOptions,
    activeContextSentence,
    handleClozePick,
    handleAnswer,
    handleGraduateLearned,
    toggleContextSkeleton,
    activeSynonymEntry,
    activeSynonymCard,
    synonymRevealed,
    synonymPracticeMode,
    shuffledSynonymChoices,
    handleSynonymDiscriminatePick,
    handleSynonymAnswer,
    handleSynonymGraduateLearned,
    navigateSynonymCard,
    isPopoverOpen,
    speechAccent,
    speechRate,
    speechEngine,
  ]);

  const exitSubsetReview = useCallback(() => {
    if (activeSubset) {
      lastDismissedSubsetSeq = Math.max(lastDismissedSubsetSeq, activeSubset.seq);
    }
    setActiveSubset(null);
    setSubsetDoneIds([]);
    setRequeuedEntries([]);
    setRevealed(false);
    setClozeOutcome(null);
    setClozeFlashOption(null);
    setCardTurnSeq((s) => s + 1);
  }, [activeSubset]);

  const headerSection = (
    <div className="shrink-0 space-y-2.5 border-b border-[var(--panelo-hairline)] pb-2.5 md:flex md:flex-row md:items-center md:justify-between md:gap-3 md:space-y-0 md:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2 md:flex-nowrap md:justify-start md:gap-3.5">
        <div className="flex shrink-0 items-center gap-2">
          <h1 className="text-xl font-bold tracking-[-0.02em] text-[var(--panelo-fg)] md:text-lg">
            每日复习
          </h1>
          <span className="hidden rounded-full bg-[var(--panelo-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-muted)] 2xl:inline-flex">
            艾宾浩斯 1→3→7→15 天
          </span>
        </div>
        <p className="w-full text-xs text-[var(--panelo-fg-muted)] md:hidden">
          艾宾浩斯遗忘曲线 4 轮间隔与同义词三句对比；最后一天点「会了」即记入「已学会」
        </p>

        {/* 复习页内置「今日待复习 / 同义词复习卡 / 已学会」Panelo 下划线切换 */}
        <PaneloUnderlineTabs
          ariaLabel="复习视图切换"
          layoutId="review-subtab-indicator"
          activeId={subTab}
          onChange={setSubTab}
          className="w-full gap-3.5 md:w-auto md:border-b-0"
          items={[
            { id: 'due', label: '今日待复习', count: dueWords.length },
            {
              id: 'synonym',
              label: '同义词复习卡',
              count: learningWordsCount,
              icon: Sparkles,
              testId: 'review-tab-synonym',
            },
            { id: 'learned', label: '已学会', count: learnedWords.length, icon: CheckCircle2 },
          ]}
        />
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs font-medium tabular-nums text-[var(--panelo-fg-secondary)] md:flex-nowrap md:justify-end">
        <span className="whitespace-nowrap">
          <span className="xl:hidden">
            待复习 {dueWords.length} · 完成 {completedCount}
          </span>
          <span className="hidden xl:inline">
            今日待复习 {dueWords.length} 词 · 本次完成 {completedCount} 词
            {graduatedCount > 0 ? `（含会了 ${graduatedCount} 词）` : ''}
          </span>
        </span>
        {onOpenGrammarNode && (
          <button
            type="button"
            data-testid="review-grammar-bridge-btn"
            onClick={() => onOpenGrammarNode()}
            className={`inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
              (dueGrammarCount ?? 0) > 0
                ? 'border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/75 text-[var(--panelo-accent-fg)] hover:bg-[var(--panelo-accent-soft)]'
                : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-secondary)] hover:bg-[var(--panelo-subtle)]'
            }`}
          >
            {(dueGrammarCount ?? 0) > 0 ? `语法待查 (${dueGrammarCount}) →` : '语法拆骨 →'}
          </button>
        )}
      </div>
    </div>
  );

  // =========================================================================
  // Tab 2: 同义词复习卡
  // =========================================================================
  if (subTab === 'synonym') {
    const entry = activeSynonymEntry;
    const synonymCard = activeSynonymCard;
    const isGenerating = Boolean(entry && generatingSynonymIds[entry.id]);
    const genError = entry ? synonymErrors[entry.id] : undefined;
    const entryStageInfo = entry ? getReviewStageInfo(entry.review.interval_days) : null;
    const entryNextRemembered = entry
      ? calculateNextReview(entry.review.interval_days, true, today)
      : null;
    const isDiscriminateActive =
      synonymPracticeMode === 'discriminate' && Boolean(synonymCard) && !synonymRevealed;

    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 md:h-full md:min-h-0">
        {headerSection}

        {!entry ? (
          <div className="panelo-card flex flex-col items-center justify-center p-10 text-center md:flex-1">
            <p className="text-lg font-semibold text-[var(--panelo-fg)]">
              {synonymScope === 'due' && learningWordsCount > 0
                ? '今日到期复习词已全部刷完'
                : '单词库中暂无学习中的单词'}
            </p>
            <p className="mt-2 text-sm text-[var(--panelo-fg-muted)]">
              {synonymScope === 'due' && learningWordsCount > 0
                ? `词库里还有 ${learningWordsCount} 个学习中词汇，可切换为「全部学习中」继续用同义词对比复习`
                : '在测验或闪卡中点词加入单词库后，即可自动生成 3 行同句同义词对比卡片'}
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-3">
              {synonymScope === 'due' && learningWordsCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setSynonymScope('all_learning')}
                  className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
                >
                  查看全部学习中词汇 ({learningWordsCount})
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onNavigateVocab}
                  className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
                >
                  前往单词库
                </button>
              )}
            </div>
          </div>
        ) : (
          <div
            data-testid="synonym-review-card"
            className="panelo-card flex flex-col p-4 sm:p-5 md:min-h-0 md:flex-1 md:overflow-hidden md:px-6 md:py-3.5 lg:px-7 lg:py-4"
          >
            {/* Zone 1: 顶部状态、范围切换与「浏览 | 3选1辨析」内联模式切换（0px 增高） */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex items-center rounded-lg bg-[var(--panelo-subtle)] p-0.5 ring-1 ring-[var(--panelo-hairline)]">
                  <button
                    type="button"
                    onClick={() => {
                      setSynonymScope('due');
                      setSynonymCardId(null);
                    }}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-all ${
                      synonymScope === 'due'
                        ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                        : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                    }`}
                  >
                    今日待复习 ({dueWords.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSynonymScope('all_learning');
                      setSynonymCardId(null);
                    }}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-all ${
                      synonymScope === 'all_learning'
                        ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                        : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                    }`}
                  >
                    全部学习中 ({learningWordsCount})
                  </button>
                </div>

                <div
                  data-testid="synonym-mode-toggle"
                  className="inline-flex items-center rounded-lg bg-[var(--panelo-subtle)] p-0.5 ring-1 ring-[var(--panelo-hairline)]"
                >
                  <button
                    type="button"
                    onClick={() => handleSelectSynonymPracticeMode('browse')}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition-all ${
                      synonymPracticeMode === 'browse'
                        ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                        : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                    }`}
                  >
                    浏览
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSelectSynonymPracticeMode('discriminate')}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition-all ${
                      synonymPracticeMode === 'discriminate'
                        ? 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)] shadow-xs'
                        : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                    }`}
                  >
                    3选1辨析
                  </button>
                </div>

                <span className="hidden max-w-[120px] truncate rounded-md bg-[var(--panelo-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-muted)] sm:inline-block">
                  {entry.subject}
                </span>
                <span className="font-mono text-xs tabular-nums text-[var(--panelo-fg-muted)]">
                  {activeSynonymIndex + 1} / {synonymQueue.length}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {isGenerating ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--panelo-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--panelo-accent-fg)]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>生成中…</span>
                  </span>
                ) : synonymCard ? (
                  <span className="hidden items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-700 sm:inline-flex dark:text-emerald-300">
                    <Sparkles className="h-3 w-3" />
                    <span className="lg:hidden">已缓存</span>
                    <span className="hidden lg:inline">AI 三句已缓存</span>
                  </span>
                ) : null}

                {canGenerateSynonymCard && (
                  <button
                    type="button"
                    data-testid="synonym-regenerate-btn"
                    disabled={isGenerating}
                    title="重新让大模型生成 3 行同句同义词对比"
                    onClick={() => void triggerSynonymGeneration(entry, { force: true })}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--panelo-border)] bg-[var(--panelo-card)] px-2 py-1 text-[11px] font-medium text-[var(--panelo-fg-secondary)] transition-colors hover:bg-[var(--panelo-subtle)] disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${isGenerating ? 'animate-spin' : ''}`} />
                    <span>重新生成</span>
                  </button>
                )}
              </div>
            </div>

            {/* Zone 2: 三词并排 Hero 同义词簇（3选1辨析模式下洗牌为可点选 1/2/3 胶囊） */}
            <div className="mt-2.5 flex shrink-0 flex-wrap items-center justify-center gap-1.5 sm:gap-2">
              {synonymCard && isDiscriminateActive ? (
                <div
                  data-testid="synonym-discriminate-choices"
                  className="flex flex-wrap items-center justify-center gap-2"
                >
                  {shuffledSynonymChoices.map((choice, cIdx) => {
                    const isUsed = synonymSolvedRows.includes(choice.itemIndex);
                    const isWrong = synonymWrongChoiceIdx === cIdx;
                    const shakeClass =
                      isWrong && synonymShakePhase === 1
                        ? '-translate-x-1'
                        : isWrong && synonymShakePhase === 2
                          ? 'translate-x-1'
                          : 'translate-x-0';
                    return (
                      <div
                        key={`${entry.id}-choice-${choice.itemIndex}`}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-all duration-100 ${shakeClass} ${
                          isUsed
                            ? 'border-emerald-300/80 bg-emerald-50/70 text-emerald-700 opacity-60 dark:border-emerald-700/60 dark:bg-emerald-950/35 dark:text-emerald-300'
                            : isWrong
                              ? 'border-amber-400 bg-amber-50 text-amber-900 ring-2 ring-amber-400/50 dark:border-amber-500 dark:bg-amber-950/50 dark:text-amber-200'
                              : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg)] hover:border-[#4062e0] hover:bg-[var(--panelo-accent-soft)]/50'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={isUsed}
                          onClick={() => handleSynonymDiscriminatePick(cIdx)}
                          className="inline-flex items-center gap-1.5 px-1 py-0.5 text-sm font-bold disabled:cursor-default sm:text-[15px]"
                        >
                          <span
                            className={`inline-flex h-4 w-4 items-center justify-center rounded font-mono text-[10px] font-bold ${
                              isUsed
                                ? 'bg-emerald-500 text-white'
                                : isWrong
                                  ? 'bg-amber-500 text-white'
                                  : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)]'
                            }`}
                          >
                            {isUsed ? '✓' : cIdx + 1}
                          </span>
                          <span>{choice.word}</span>
                        </button>
                        <WordSpeakButton
                          text={choice.word}
                          accent={speechAccent}
                          rate={speechRate}
                          engine={speechEngine}
                          size="sm"
                        />
                      </div>
                    );
                  })}
                </div>
              ) : synonymCard ? (
                synonymCard.items.map((item, idx) => (
                  <React.Fragment key={item.word}>
                    {idx > 0 && (
                      <span className="font-mono text-xs text-[var(--panelo-fg-muted)]">≈</span>
                    )}
                    <div
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 ${
                        item.is_target
                          ? 'border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/70 text-[var(--panelo-fg)]'
                          : 'border-[var(--panelo-border)] bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)]'
                      }`}
                    >
                      {item.is_target && (
                        <span className="rounded bg-[#4062e0] px-1 py-0.2 text-[10px] font-semibold text-white dark:bg-[#7498ff] dark:text-[#0a0a0a]">
                          主词
                        </span>
                      )}
                      {synonymRevealed ? (
                        <StudyWordButton
                          word={item.word}
                          dataStudyWord={item.word}
                          className="study-word cursor-pointer text-sm font-bold text-[var(--panelo-fg)] sm:text-[15px]"
                          onTrigger={(rect, trigger) =>
                            onWordClick({
                              surface: item.word,
                              sentence: item.sentence_en,
                              anchorRect: rect,
                              source: entry.source || '同义词复习卡',
                              subject: entry.subject,
                              trigger,
                            })
                          }
                        />
                      ) : (
                        <span className="text-sm font-bold text-[var(--panelo-fg)] sm:text-[15px]">
                          {item.word}
                        </span>
                      )}
                      <WordSpeakButton
                        text={item.word}
                        accent={speechAccent}
                        rate={speechRate}
                        engine={speechEngine}
                        size="sm"
                      />
                      {formatPhoneticDisplay(item.phonetic || (item.is_target ? entry.phonetic : '')) && (
                        <span className="hidden font-mono text-[11px] text-[var(--panelo-fg-muted)] sm:inline">
                          {formatPhoneticDisplay(item.phonetic || (item.is_target ? entry.phonetic : ''))}
                        </span>
                      )}
                    </div>
                  </React.Fragment>
                ))
              ) : (
                <div className="inline-flex items-center gap-2 rounded-full border border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/60 px-3.5 py-1">
                  <span className="rounded bg-[#4062e0] px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-[#7498ff] dark:text-[#0a0a0a]">
                    主词
                  </span>
                  <span className="text-base font-bold text-[var(--panelo-fg)]">{entry.word}</span>
                  <WordSpeakButton
                    text={entry.word}
                    accent={speechAccent}
                    rate={speechRate}
                    engine={speechEngine}
                    size="sm"
                  />
                  {formatPhoneticDisplay(entry.phonetic) && (
                    <span className="font-mono text-xs text-[var(--panelo-fg-muted)]">
                      {formatPhoneticDisplay(entry.phonetic)}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Zone 3: 三行同句平行对比区 */}
            <div className="flex min-h-0 flex-1 flex-col justify-center gap-2 py-2.5 md:overflow-y-auto lg:gap-2.5 lg:py-2.5">
              {isGenerating && !synonymCard ? (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-center gap-2 text-xs font-medium text-[var(--panelo-accent-fg)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>正在让大模型生成 3 行同句同义词对比…</span>
                  </div>
                  {[0, 1, 2].map((idx) => (
                    <div
                      key={idx}
                      className="h-14 animate-pulse rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)]"
                    />
                  ))}
                </div>
              ) : !synonymCard ? (
                <div className="rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-bg)]/80 p-5 text-center">
                  <div className="mx-auto flex max-w-md flex-col items-center gap-2">
                    <AlertCircle className="h-5 w-5 text-[var(--panelo-fg-muted)]" />
                    <p className="text-sm font-semibold text-[var(--panelo-fg)]">
                      {!translationConfigured
                        ? '尚未配置外部翻译大模型'
                        : !canGenerateSynonymCard
                          ? '当前为纯直译模型，无法生成同义词三句对比'
                          : genError || '暂未生成同义词对比卡'}
                    </p>
                    <p className="text-xs text-[var(--panelo-fg-muted)]">
                      {!translationConfigured || !canGenerateSynonymCard
                        ? '请在「设置 → 翻译模型」选择通用对话模型（如 DeepSeek / Gemini）后即可自动生成并永久缓存。'
                        : '可点击下方「重新生成」重试，或切换至下一张已缓存卡片。'}
                    </p>
                    {entry.context && (
                      <p className="mt-1 rounded-lg border border-[var(--panelo-hairline)] bg-[var(--panelo-card)] px-3 py-2 text-xs text-[var(--panelo-fg-secondary)]">
                        原句：{entry.context}
                      </p>
                    )}
                    {canGenerateSynonymCard && (
                      <button
                        type="button"
                        onClick={() => void triggerSynonymGeneration(entry, { force: true })}
                        className="panelo-cta mt-2 inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>重试生成</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {synonymCard.items.map((item, idx) => {
                    const isPrimary = Boolean(item.is_target || idx === 0);
                    const isRowSolved = !isDiscriminateActive || synonymSolvedRows.includes(idx);
                    const isRowActive = isDiscriminateActive && idx === activeSynonymDiscriminateRow;
                    const isRowFlashing = synonymFlashRow === idx;
                    const segments = buildSynonymHighlightSegments(
                      item.sentence_en,
                      item.word,
                      item.form_in_sentence,
                    );

                    return (
                      <div
                        key={`${entry.id}-${item.word}-${idx}`}
                        data-testid="synonym-sentence-row"
                        className={`flex flex-col gap-1 rounded-xl border px-3.5 py-2 transition-colors sm:px-4 md:flex-row md:items-start md:gap-3.5 md:py-2 lg:py-2.5 ${
                          isRowFlashing
                            ? 'border-emerald-400 bg-emerald-50/75 dark:border-emerald-500/80 dark:bg-emerald-950/35'
                            : isRowActive
                              ? 'border-[#4062e0] bg-[var(--panelo-accent-soft)]/35 ring-1 ring-[#4062e0]/25 dark:border-[#7498ff] dark:ring-[#7498ff]/30'
                              : isDiscriminateActive && !isRowSolved
                                ? 'border-[var(--panelo-border)] bg-[var(--panelo-bg)]/55 opacity-80'
                                : isPrimary
                                  ? 'border-[var(--panelo-border)] border-l-[3px] border-l-[#4062e0] bg-[var(--panelo-accent-soft)]/25 dark:border-l-[#7498ff]'
                                  : 'border-[var(--panelo-border)] bg-[var(--panelo-bg)]/70'
                        }`}
                      >
                        <div className="flex shrink-0 items-center gap-1.5 md:w-[148px] md:pt-0.5 lg:w-[168px]">
                          <span className="font-mono text-[11px] font-semibold text-[var(--panelo-fg-muted)]">
                            0{idx + 1}
                          </span>
                          {isRowSolved ? (
                            <>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                  isPrimary
                                    ? 'bg-[#4062e0] text-white dark:bg-[#7498ff] dark:text-[#0a0a0a]'
                                    : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)]'
                                }`}
                              >
                                {isPrimary ? '主词' : '同义'}
                              </span>
                              <span className="truncate text-[13px] font-bold text-[var(--panelo-fg)]">
                                {item.word}
                              </span>
                              <WordSpeakButton
                                text={item.word}
                                accent={speechAccent}
                                rate={speechRate}
                                engine={speechEngine}
                                size="sm"
                              />
                            </>
                          ) : (
                            <span
                              className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                                isRowActive
                                  ? 'bg-[#4062e0] text-white dark:bg-[#7498ff] dark:text-[#0a0a0a]'
                                  : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)]'
                              }`}
                            >
                              {isRowActive ? '当前待填 (按 1-3)' : '待填入'}
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <div
                              data-study-selectable="true"
                              data-study-source={entry.source || '同义词复习卡'}
                              data-study-subject={entry.subject}
                              className="min-w-0 flex-1 text-[14.5px] leading-[1.55] text-[var(--panelo-fg)] lg:text-[15.5px]"
                            >
                              {segments.map((seg, sIdx) =>
                                seg.isTarget ? (
                                  !isRowSolved ? (
                                    <mark
                                      key={sIdx}
                                      className="rounded border border-dashed border-[#4062e0]/60 bg-[var(--panelo-accent-soft)]/70 px-2 py-0.5 font-mono text-[13px] font-semibold text-[var(--panelo-accent-fg)]"
                                    >
                                      _____
                                    </mark>
                                  ) : (
                                    <mark
                                      key={sIdx}
                                      className={`rounded px-1.5 py-0.5 font-semibold ${
                                        isRowFlashing
                                          ? 'bg-emerald-200 text-emerald-950 dark:bg-emerald-800/70 dark:text-emerald-100'
                                          : isPrimary
                                            ? 'bg-blue-100 text-blue-900 dark:bg-blue-900/60 dark:text-blue-200'
                                            : 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                                      }`}
                                    >
                                      {synonymRevealed ? (
                                        <StudyWordButton
                                          word={seg.text}
                                          dataStudyWord={item.word}
                                          className="study-word inline cursor-pointer text-left font-inherit align-baseline"
                                          onTrigger={(rect, trigger) =>
                                            onWordClick({
                                              surface: item.word,
                                              sentence: item.sentence_en,
                                              anchorRect: rect,
                                              source: entry.source || '同义词复习卡',
                                              subject: entry.subject,
                                              trigger,
                                            })
                                          }
                                        />
                                      ) : (
                                        seg.text
                                      )}
                                    </mark>
                                  )
                                ) : (
                                  <InteractiveText
                                    key={sIdx}
                                    text={seg.text}
                                    contextText={item.sentence_en}
                                    source={entry.source || '同义词复习卡'}
                                    subject={entry.subject}
                                    vocabLookupMap={vocabLookupMap}
                                    onWordClick={onWordClick}
                                  />
                                ),
                              )}
                            </div>

                            <WordSpeakButton
                              text={item.sentence_en}
                              accent={speechAccent}
                              rate={speechRate}
                              engine={speechEngine}
                              size="sm"
                              title={isRowSolved ? '朗读本句' : '听本句发音提示'}
                            />
                          </div>

                          {(synonymRevealed || isDiscriminateActive) && item.nuance_zh && (
                            <p
                              className={`mt-1 text-[12px] leading-snug ${
                                isRowActive
                                  ? 'font-medium text-[var(--panelo-accent-fg)]'
                                  : 'text-[var(--panelo-fg-muted)]'
                              }`}
                            >
                              {isRowActive ? `辨析提示：${item.nuance_zh}` : item.nuance_zh}
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {synonymRevealed && (
                    <div
                      data-testid="synonym-shared-translation"
                      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/50 px-3.5 py-2 text-[12.5px] leading-snug text-[var(--panelo-fg)] lg:text-[13px]"
                    >
                      {synonymCard.shared_meaning_zh && (
                        <span>
                          <strong className="font-semibold text-[var(--panelo-accent-fg)]">
                            共同释义：
                          </strong>
                          {synonymCard.shared_meaning_zh}
                        </span>
                      )}
                      {synonymCard.shared_sentence_zh && (
                        <span>
                          <strong className="font-semibold text-[var(--panelo-accent-fg)]">
                            同句译文：
                          </strong>
                          {synonymCard.shared_sentence_zh}
                        </span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Zone 4: 底部单行固定操作栏（due 与 all_learning 均支持 忘了/记得/已学会 SRS 评分） */}
            <div className="mt-2 shrink-0 border-t border-[var(--panelo-hairline)] pt-2.5 lg:mt-2.5 lg:pt-3">
              {!synonymRevealed ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={synonymQueue.length <= 1}
                    onClick={() => navigateSynonymCard(-1)}
                    className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold disabled:opacity-40 sm:text-sm"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>上一张</span>
                  </button>

                  <button
                    type="button"
                    data-testid="synonym-reveal-btn"
                    onClick={() => setSynonymRevealed(true)}
                    className="panelo-cta inline-flex items-center gap-2 rounded-[10px] px-5 py-2 text-sm font-semibold"
                  >
                    <Eye className="h-4 w-4" />
                    <span>
                      {isDiscriminateActive
                        ? '直接揭晓全部答案'
                        : '显示中文释义与辨析'}
                      <span className="hidden sm:inline">（Space）</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={synonymQueue.length <= 1}
                    onClick={() => navigateSynonymCard(1)}
                    className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold disabled:opacity-40 sm:text-sm"
                  >
                    <span>下一张</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={synonymQueue.length <= 1}
                    aria-label="上一张同义词卡"
                    onClick={() => navigateSynonymCard(-1)}
                    className="panelo-btn-secondary inline-flex h-9 items-center gap-1 rounded-[10px] px-3 text-xs font-semibold disabled:opacity-40"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">上一张</span>
                  </button>

                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {entryNextRemembered && (
                      <>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void handleSynonymAnswer(false)}
                          className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-red-200 bg-red-50 px-3.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 sm:text-sm dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-900/40"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          <span>
                            忘了（明天）<span className="hidden opacity-65 sm:inline"> 1</span>
                          </span>
                        </button>

                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void handleSynonymAnswer(true)}
                          className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 sm:text-sm dark:bg-emerald-500 dark:hover:bg-emerald-600"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>
                            {entryStageInfo?.isFinalStage
                              ? '再按 15 天'
                              : `记得（第 ${entryNextRemembered.interval_days} 天）`}
                            <span className="hidden opacity-75 sm:inline"> 2</span>
                          </span>
                        </button>

                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void handleSynonymGraduateLearned()}
                          className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-3.5 text-xs font-semibold text-[var(--panelo-fg-secondary)] transition-colors hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-50 sm:text-sm dark:hover:border-emerald-700 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300"
                        >
                          <Award className="h-3.5 w-3.5" />
                          <span>
                            已学会<span className="hidden opacity-65 sm:inline"> 3</span>
                          </span>
                        </button>
                      </>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={synonymQueue.length <= 1}
                    aria-label="下一张同义词卡"
                    onClick={() => navigateSynonymCard(1)}
                    className="panelo-btn-secondary inline-flex h-9 items-center gap-1 rounded-[10px] px-3 text-xs font-semibold disabled:opacity-40"
                  >
                    <span className="hidden sm:inline">下一张</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // Tab 3: 已学会
  // =========================================================================
  if (subTab === 'learned') {
    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 md:h-full md:min-h-0">
        {headerSection}

        {learnedWords.length === 0 ? (
          <div className="panelo-card flex flex-col items-center justify-center p-10 text-center md:flex-1">
            <p className="text-lg font-semibold text-[var(--panelo-fg)]">
              还没有记录「已学会」的单词
            </p>
            <p className="mt-2 text-sm text-[var(--panelo-fg-muted)]">
              在复习时点「会了」或「已会了」，就会自动收录到这里
            </p>
            <button
              type="button"
              onClick={() => setSubTab('due')}
              className="panelo-cta mt-5 rounded-[10px] px-5 py-2.5 text-sm font-semibold"
            >
              返回今日复习
            </button>
          </div>
        ) : (
          <div
            data-testid="review-learned-list"
            className="panelo-card divide-y divide-[var(--panelo-hairline)] overflow-hidden md:min-h-0 md:flex-1 md:overflow-y-auto"
          >
            {learnedWords.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-3 p-5 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <StudyWordButton
                      word={item.word}
                      dataStudyWord={item.word}
                      className="study-word cursor-pointer text-left text-lg font-bold text-slate-900 dark:text-slate-50"
                      onTrigger={(rect, trigger) =>
                        onWordClick({
                          surface: item.word,
                          sentence: item.context,
                          anchorRect: rect,
                          source: item.source || '复习已学会',
                          subject: item.subject,
                          trigger,
                        })
                      }
                    />
                    <WordSpeakButton
                      text={item.word}
                      accent={speechAccent}
                      rate={speechRate}
                      engine={speechEngine}
                    />
                    {formatPhoneticDisplay(item.phonetic) && (
                      <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                        {formatPhoneticDisplay(item.phonetic)}
                      </span>
                    )}
                    {item.pos && (
                      <span className="text-xs text-slate-500 dark:text-slate-400">{item.pos}</span>
                    )}
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      <span>已学会 · {formatLearnedDate(item.learned_at)}</span>
                    </span>
                  </div>

                  {(() => {
                    const synonyms = getDisplaySynonyms(item);
                    if (synonyms.length === 0) return null;
                    return (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                          同义：
                        </span>
                        {synonyms.map((syn) => (
                          <StudyWordButton
                            key={syn}
                            word={syn}
                            dataStudyWord={syn}
                            className="study-word inline-flex cursor-pointer items-center rounded-md border border-slate-200/90 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 transition-colors hover:border-blue-300 hover:bg-blue-50 dark:border-slate-700/80 dark:bg-slate-800/80 dark:text-blue-300 dark:hover:border-blue-600 dark:hover:bg-blue-950/50"
                            onTrigger={(rect, trigger) =>
                              onWordClick({
                                surface: syn,
                                sentence: item.context,
                                anchorRect: rect,
                                source: item.source || '复习已学会',
                                subject: item.subject,
                                trigger,
                              })
                            }
                          />
                        ))}
                      </div>
                    );
                  })()}

                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    {item.meaning_zh || '（暂无中文释义）'}
                  </p>

                  {item.context && (
                    <p
                      data-study-selectable="true"
                      data-study-source={item.source || '复习已学会'}
                      data-study-subject={item.subject}
                      className="text-xs leading-relaxed text-slate-500 dark:text-slate-400"
                    >
                      <InteractiveText
                        text={item.context}
                        source={item.source}
                        subject={item.subject}
                        vocabLookupMap={vocabLookupMap}
                        onWordClick={onWordClick}
                      />
                    </p>
                  )}

                  <p className="text-xs text-slate-400 dark:text-slate-500">
                    {item.subject} · {item.source} · 已累计查询 {item.lookup_count} 次
                  </p>
                </div>

                <button
                  type="button"
                  disabled={restoringId === item.id}
                  onClick={() => void handleRestoreLearning(item.id)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{restoringId === item.id ? '处理中…' : '重回复习'}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // Tab 1: 今日待复习（自测 / 挖空 / 听音）
  // =========================================================================
  const subsetBanner = activeSubset ? (
    <div
      data-testid="review-subset-banner"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/55 px-3.5 py-1.5 text-xs text-[var(--panelo-accent-fg)]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 rounded bg-[#4062e0] px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-[#7498ff] dark:text-[#0a0a0a]">
          本卷查词
        </span>
        <span className="truncate font-semibold">
          {activeSubset.title || '测验查词专项复习'}
        </span>
        <span className="shrink-0 font-mono text-[11px] opacity-80">
          剩余 {activeQueueRemainingCount} / {subsetMatchedEntries.length} 词
        </span>
      </div>
      <button
        type="button"
        data-testid="review-exit-subset-btn"
        onClick={exitSubsetReview}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--panelo-accent-border)] bg-[var(--panelo-card)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--panelo-fg)] transition-colors hover:bg-[var(--panelo-subtle)]"
      >
        <X className="h-3 w-3" />
        <span>退出本卷查词</span>
      </button>
    </div>
  ) : null;

  const inlineModeAndFilterControls = (
    <div className="flex flex-wrap items-center gap-1.5">
      <div
        data-testid="review-mode-switcher"
        className="inline-flex items-center rounded-lg bg-[var(--panelo-subtle)] p-0.5 ring-1 ring-[var(--panelo-hairline)]"
      >
        {(
          [
            { id: 'classic', label: '自测' },
            { id: 'cloze', label: '挖空' },
            { id: 'audio', label: '听音' },
          ] as const
        ).map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => handleSelectPracticeMode(m.id)}
            className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition-all ${
              practiceMode === m.id
                ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      {!activeSubset && (
        <>
          <button
            type="button"
            data-testid="review-filter-high-lookup"
            aria-pressed={highLookupOnly}
            onClick={toggleHighLookupOnly}
            title="仅复习查询次数 ≥ 2 的高频盲点词"
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
              highLookupOnly
                ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-600 dark:bg-amber-950/50 dark:text-amber-200'
                : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
            }`}
          >
            <span>高频盲点</span>
            <span className="font-mono text-[10px] opacity-80">{highLookupDueCount}</span>
          </button>

          <button
            type="button"
            data-testid="review-filter-quick20"
            aria-pressed={quick20Mode}
            onClick={toggleQuick20Mode}
            title="将本轮复习队列切分为 20 词快刷，轻松消化积压词"
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
              quick20Mode
                ? 'border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
            }`}
          >
            <span>20词快刷</span>
            {quick20Mode && (
              <span className="font-mono text-[10px]">
                {activeQueueRemainingCount}/{quickBatchTotalCount}
              </span>
            )}
          </button>
        </>
      )}
    </div>
  );

  if (!currentCard) {
    const isSubsetEmpty = Boolean(activeSubset);
    const isQuick20Finished = !activeSubset && quick20Mode && filteredDueWords.length > 0;
    const isHighLookupEmpty = !activeSubset && highLookupOnly && dueWords.length > 0;

    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 md:h-full md:min-h-0">
        {headerSection}
        {subsetBanner}

        <div className="panelo-card flex flex-col items-center justify-center p-8 text-center md:flex-1">
          <div className="mb-5">{inlineModeAndFilterControls}</div>

          <p className="text-xl font-semibold text-[var(--panelo-fg)]">
            {isSubsetEmpty
              ? subsetMatchedEntries.length === 0
                ? '本卷查词尚未收录到单词库'
                : `太棒了！本卷 ${subsetMatchedEntries.length} 个查词已全部复习完成`
              : isQuick20Finished
                ? `20 词快刷已完成！还有 ${filteredDueWords.length} 个到期词`
                : isHighLookupEmpty
                  ? '高频盲点词已全部刷完'
                  : completedCount > 0
                    ? `太棒了！今日 ${completedCount} 个到期单词已全部复习完成`
                    : '今日没有到期的复习单词'}
          </p>
          <p className="mt-2 text-sm text-[var(--panelo-fg-muted)]">
            {isSubsetEmpty
              ? subsetMatchedEntries.length === 0
                ? '请先在测验报告中点击「一键加入未收录词」，再进行专项挖空复习'
                : '可以点击下方按钮返回日常艾宾浩斯复习队列'
              : isQuick20Finished
                ? '可以趁热再来 20 词，或关闭快刷查看全部到期词汇'
                : isHighLookupEmpty
                  ? `今日队列中还有 ${dueWords.length} 个普通频次到期词`
                  : '已标记为「已学会」的单词不会再出现在复习队列中'}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {isSubsetEmpty && (
              <button
                type="button"
                onClick={exitSubsetReview}
                className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
              >
                退出本卷查词
              </button>
            )}
            {isQuick20Finished && (
              <>
                <button
                  type="button"
                  onClick={() => startQuick20Batch(filteredDueWords)}
                  className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
                >
                  再来 20 词
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setQuick20Mode(false);
                    setQuickBatchIds([]);
                  }}
                  className="panelo-btn-secondary rounded-[10px] px-5 py-2.5 text-sm font-semibold"
                >
                  切换全部到期 ({filteredDueWords.length})
                </button>
              </>
            )}
            {isHighLookupEmpty && (
              <button
                type="button"
                onClick={() => setHighLookupOnly(false)}
                className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
              >
                查看全部今日到期 ({dueWords.length})
              </button>
            )}
            {!isSubsetEmpty && !isQuick20Finished && !isHighLookupEmpty && (
              <>
                {learnedWords.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSubTab('learned')}
                    className="inline-flex items-center gap-1.5 rounded-[10px] border border-emerald-200 bg-emerald-50 px-5 py-2.5 text-sm font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-900/40"
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    <span>查看已学会记录 ({learnedWords.length})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onNavigateVocab}
                  className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
                >
                  前往单词库查看全部词汇
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  const nextRemembered = calculateNextReview(currentCard.review.interval_days, true, today);
  const stageInfo = getReviewStageInfo(currentCard.review.interval_days);
  const isClozePreReveal = practiceMode === 'cloze' && !revealed;
  const isAudioPreReveal = practiceMode === 'audio' && !revealed;
  const isClozeWrongRevealed =
    practiceMode === 'cloze' && revealed && Boolean(clozeOutcome && !clozeOutcome.correct);
  const activeSkeleton =
    showContextSkeleton && activeContextSentence
      ? resolveSentenceSkeleton(getBlockAnalysis(activeContextSentence), activeContextSentence)
      : null;

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 md:h-full md:min-h-0">
      {headerSection}
      {subsetBanner}

      <div
        data-testid="review-card"
        className="panelo-card flex flex-col p-5 sm:p-6 md:min-h-0 md:flex-1 md:overflow-hidden md:px-7 md:py-4 lg:px-8 lg:py-5"
      >
        {/* 顶部：模式/筛选内联控制 + 元数据 + 艾宾浩斯 4 段式进度（0px 垂直增高） */}
        <div className="shrink-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 text-xs text-[var(--panelo-fg-muted)]">
            {inlineModeAndFilterControls}

            <div className="flex flex-wrap items-center gap-1.5">
              <span
                title={`${currentCard.subject} · ${currentCard.source}`}
                className="max-w-[140px] truncate lg:max-w-[220px]"
              >
                {currentCard.subject}
                {currentCard.source ? ` · ${currentCard.source}` : ''}
              </span>
              {isCurrentCardRequeued && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                  重练
                </span>
              )}
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                  stageInfo.isFinalStage
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                }`}
              >
                第 {stageInfo.stage}/{stageInfo.totalStages} 轮 · {currentCard.review.interval_days}天
              </span>
              <span
                className={`tabular-nums ${
                  currentCard.lookup_count >= 2
                    ? 'font-semibold text-amber-700 dark:text-amber-300'
                    : ''
                }`}
              >
                查 {currentCard.lookup_count} 次
              </span>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-1.5" aria-label="艾宾浩斯 4 轮记忆进度">
            {Array.from({ length: stageInfo.totalStages }, (_, idx) => {
              const filled = idx < stageInfo.stage;
              return (
                <div
                  key={idx}
                  className={`h-1.5 rounded-full transition-colors ${
                    filled
                      ? stageInfo.isFinalStage
                        ? 'bg-emerald-500 dark:bg-emerald-400'
                        : 'bg-[#4062e0] dark:bg-[#7498ff]'
                      : 'panelo-hatch'
                  }`}
                />
              );
            })}
          </div>
        </div>

        {/* 中部：Hero + 原句（支持朗读 / [骨架] / [中]） + 揭晓释义（桌面端居中，极小屏内部滚动） */}
        <div className="flex min-h-0 flex-1 flex-col justify-center py-4 md:overflow-y-auto md:py-2 lg:py-2.5">
          {/* Hero 区：按模式切换（自测=单词，挖空未揭晓=中文释义+词性，听音未揭晓=模糊遮罩） */}
          <div className="text-center">
            {isClozePreReveal ? (
              <div className="space-y-1">
                <div className="inline-flex flex-wrap items-center justify-center gap-2">
                  <h2 className="text-2xl font-bold tracking-tight text-[var(--panelo-fg)] sm:text-[26px]">
                    {currentCard.meaning_zh || '（暂无中文释义）'}
                  </h2>
                  {currentCard.pos && (
                    <span className="rounded-md bg-[var(--panelo-subtle)] px-2 py-0.5 font-mono text-xs font-medium text-[var(--panelo-fg-muted)]">
                      {currentCard.pos}
                    </span>
                  )}
                </div>
                {!clozeSentence && (
                  <p className="text-xs text-[var(--panelo-fg-muted)]">
                    中译英快测：按 1–4 选出匹配英文词
                  </p>
                )}
              </div>
            ) : isAudioPreReveal ? (
              <div className="flex flex-col items-center justify-center gap-1.5">
                <div className="inline-flex items-center justify-center gap-2.5">
                  <button
                    type="button"
                    data-testid="audio-spelling-mask"
                    onClick={() => setRevealed(true)}
                    className="group relative inline-flex items-center justify-center rounded-xl border border-dashed border-[var(--panelo-border)] bg-[var(--panelo-subtle)]/80 px-5 py-1.5 transition-colors hover:border-[#4062e0] hover:bg-[var(--panelo-accent-soft)]/45"
                  >
                    <span
                      aria-hidden="true"
                      className="pointer-events-none select-none text-2xl font-bold tracking-tight text-[var(--panelo-fg)] opacity-35 blur-[7px]"
                    >
                      {currentCard.word}
                    </span>
                    <span className="absolute inset-0 flex items-center justify-center gap-1.5 text-xs font-semibold text-[var(--panelo-fg-secondary)] group-hover:text-[var(--panelo-accent-fg)]">
                      <Headphones className="h-3.5 w-3.5" />
                      <span>点击或按空格显示拼写</span>
                    </span>
                  </button>
                  <WordSpeakButton
                    text={currentCard.word}
                    accent={speechAccent}
                    rate={speechRate}
                    engine={speechEngine}
                    size="sm"
                    title="重播发音 (快捷键 R)"
                  />
                </div>
                {currentCard.pos && (
                  <p className="font-mono text-xs text-[var(--panelo-fg-muted)]">
                    {currentCard.pos} · 听音辨词（R 重读词 / E 读原句）
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className="inline-flex items-center justify-center gap-2.5">
                  {revealed ? (
                    <StudyWordButton
                      word={currentCard.word}
                      dataStudyWord={currentCard.word}
                      className="study-word cursor-pointer text-3xl font-bold tracking-tight text-[var(--panelo-fg)]"
                      onTrigger={(rect, trigger) =>
                        onWordClick({
                          surface: currentCard.word,
                          sentence: activeContextSentence || currentCard.context,
                          anchorRect: rect,
                          source: currentCard.source || '每日复习',
                          subject: currentCard.subject,
                          trigger,
                        })
                      }
                    />
                  ) : (
                    <h2 className="text-3xl font-bold tracking-tight text-[var(--panelo-fg)]">
                      {currentCard.word}
                    </h2>
                  )}
                  <WordSpeakButton
                    text={currentCard.word}
                    accent={speechAccent}
                    rate={speechRate}
                    engine={speechEngine}
                    size="sm"
                    title={`点我朗读 ${currentCard.word} (快捷键 R)`}
                  />
                </div>
                {(formatPhoneticDisplay(currentCard.phonetic) || currentCard.pos) && (
                  <p className="mt-1 font-mono text-sm text-[var(--panelo-fg-muted)]">
                    {formatPhoneticDisplay(currentCard.phonetic)}
                    {formatPhoneticDisplay(currentCard.phonetic) && currentCard.pos ? ' · ' : ''}
                    {currentCard.pos}
                  </p>
                )}
              </>
            )}

            {isClozeWrongRevealed && clozeOutcome && (
              <div className="mt-2 inline-flex flex-wrap items-center justify-center gap-1.5 rounded-lg border border-red-200/80 bg-red-50/75 px-3 py-1 text-xs dark:border-red-900/60 dark:bg-red-950/35">
                <span className="text-red-700 dark:text-red-300">
                  误选：<strong className="line-through">{clozeOutcome.picked}</strong>
                </span>
                <span className="text-[var(--panelo-fg-muted)]">→</span>
                <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                  正确：{currentCard.word}
                </span>
                <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                  2词后重练
                </span>
              </div>
            )}
          </div>

          {/* 语境例句区（支持挖空、听音遮词、原地 [骨架] 拆骨与互斥中文译文） */}
          {activeContextSentence ? (
            <div className="mt-4 space-y-2 lg:mt-3.5">
              <div className="flex items-start justify-between gap-2.5 rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-bg)]/75 px-4 py-3 lg:px-5 lg:py-3">
                <div
                  data-study-selectable="true"
                  data-study-source={currentCard.source}
                  data-study-subject={currentCard.subject}
                  className={`min-w-0 flex-1 text-[var(--panelo-fg-secondary)] ${READING_SIZE_CLASS[fontScale]}`}
                >
                  {activeSkeleton ? (
                    <div
                      data-testid="review-skeleton-inline"
                      className="flex flex-wrap items-baseline gap-y-1.5"
                    >
                      {activeSkeleton.chunks.map((chunk, cIdx) => {
                        const meta =
                          SKELETON_ROLE_META[chunk.role] ?? SKELETON_ROLE_META.modifier;
                        return (
                          <React.Fragment key={`${chunk.role}-${cIdx}`}>
                            {cIdx > 0 && (
                              <span
                                aria-hidden="true"
                                className="mx-1.5 select-none font-mono text-xs text-[var(--panelo-fg-muted)]/60"
                              >
                                /
                              </span>
                            )}
                            <span
                              className={`inline-flex flex-wrap items-baseline gap-1 rounded-md border px-1.5 py-0.5 ${meta.chipClass} ${
                                meta.dim ? 'opacity-70 transition-opacity hover:opacity-100' : ''
                              }`}
                            >
                              <span className="select-none font-mono text-[10px] font-semibold opacity-75">
                                {meta.shortLabel}
                              </span>
                              <span>
                                {renderMaskedOrInteractiveText({
                                  text: chunk.text,
                                  contextText: activeContextSentence,
                                  targetWord: currentCard.word,
                                  matchedSurface: clozeSentence?.matched,
                                  maskTarget: isClozePreReveal || isAudioPreReveal,
                                  source: currentCard.source,
                                  subject: currentCard.subject,
                                  vocabLookupMap,
                                  onWordClick,
                                })}
                              </span>
                            </span>
                          </React.Fragment>
                        );
                      })}
                    </div>
                  ) : practiceMode === 'cloze' && clozeSentence ? (
                    <span>
                      {clozeSentence.before && (
                        <InteractiveText
                          text={clozeSentence.before}
                          contextText={clozeSentence.sentence}
                          source={currentCard.source}
                          subject={currentCard.subject}
                          vocabLookupMap={vocabLookupMap}
                          onWordClick={onWordClick}
                        />
                      )}
                      {clozeFlashOption ? (
                        <mark className="mx-1 rounded bg-emerald-200 px-1.5 py-0.5 font-semibold text-emerald-950 dark:bg-emerald-800/75 dark:text-emerald-100">
                          {clozeSentence.matched}
                        </mark>
                      ) : !revealed ? (
                        <span className="mx-1 inline-flex items-center rounded-md border border-dashed border-[#4062e0]/60 bg-[var(--panelo-accent-soft)]/70 px-2.5 py-0.5 font-mono text-[0.88em] font-semibold text-[var(--panelo-accent-fg)]">
                          _____
                        </span>
                      ) : (
                        <mark className="mx-0.5 rounded bg-emerald-100 px-1.5 py-0.5 font-semibold text-emerald-900 dark:bg-emerald-900/60 dark:text-emerald-200">
                          <StudyWordButton
                            word={clozeSentence.matched}
                            dataStudyWord={currentCard.word}
                            className="study-word inline cursor-pointer text-left font-inherit align-baseline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                            onTrigger={(rect, trigger) =>
                              onWordClick({
                                surface: currentCard.word,
                                sentence: clozeSentence.sentence,
                                anchorRect: rect,
                                source: currentCard.source || '每日复习',
                                subject: currentCard.subject,
                                trigger,
                              })
                            }
                          />
                        </mark>
                      )}
                      {clozeSentence.after && (
                        <InteractiveText
                          text={clozeSentence.after}
                          contextText={clozeSentence.sentence}
                          source={currentCard.source}
                          subject={currentCard.subject}
                          vocabLookupMap={vocabLookupMap}
                          onWordClick={onWordClick}
                        />
                      )}
                    </span>
                  ) : isAudioPreReveal ? (
                    renderMaskedOrInteractiveText({
                      text: activeContextSentence,
                      contextText: activeContextSentence,
                      targetWord: currentCard.word,
                      maskTarget: true,
                      source: currentCard.source,
                      subject: currentCard.subject,
                      vocabLookupMap,
                      onWordClick,
                    })
                  ) : (
                    (() => {
                      const escaped = currentCard.word
                        .trim()
                        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                      const parts = escaped
                        ? activeContextSentence.split(
                            new RegExp(`(${escaped}(?:s|es|ed|ing|'s|’s|')?)`, 'gi'),
                          )
                        : [activeContextSentence];
                      return parts.map((part, idx) =>
                        idx % 2 === 1 ? (
                          <mark
                            key={idx}
                            className="rounded bg-blue-100 px-1 py-0.5 font-semibold text-blue-900 dark:bg-blue-900/60 dark:text-blue-200"
                          >
                            {revealed ? (
                              <StudyWordButton
                                word={part}
                                dataStudyWord={currentCard.word}
                                className="study-word inline cursor-pointer text-left font-inherit align-baseline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                                onTrigger={(rect, trigger) =>
                                  onWordClick({
                                    surface: currentCard.word,
                                    sentence: activeContextSentence,
                                    anchorRect: rect,
                                    source: currentCard.source || '每日复习',
                                    subject: currentCard.subject,
                                    trigger,
                                  })
                                }
                              />
                            ) : (
                              part
                            )}
                          </mark>
                        ) : (
                          <InteractiveText
                            key={idx}
                            text={part}
                            contextText={activeContextSentence}
                            source={currentCard.source}
                            subject={currentCard.subject}
                            vocabLookupMap={vocabLookupMap}
                            onWordClick={onWordClick}
                          />
                        ),
                      );
                    })()
                  )}
                </div>

                {/* 原句右侧紧凑工具组：整句朗读 (E) + [骨架] (G) + [中] 翻译 */}
                <div className="mt-0.5 flex shrink-0 items-center gap-1.5">
                  <WordSpeakButton
                    text={activeContextSentence}
                    accent={speechAccent}
                    rate={speechRate}
                    engine={speechEngine}
                    size="sm"
                    title="朗读英文原句 (快捷键 E)"
                  />
                  <button
                    type="button"
                    data-testid="review-skeleton-toggle"
                    aria-pressed={showContextSkeleton}
                    title={
                      showContextSkeleton
                        ? '收起句子骨架拆解 (快捷键 G)'
                        : '原地拆解句子主干与修饰结构 (快捷键 G)'
                    }
                    onClick={toggleContextSkeleton}
                    className={`inline-flex h-7 shrink-0 items-center justify-center rounded-md border px-2 text-[11px] font-semibold transition-colors ${
                      showContextSkeleton
                        ? 'border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                        : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-muted)] hover:border-blue-300 hover:text-blue-600 dark:hover:border-blue-600 dark:hover:text-blue-300'
                    }`}
                  >
                    骨架
                  </button>
                  {canAutoPreAnalyze && (
                    <button
                      type="button"
                      data-testid="review-context-translate-btn"
                      aria-pressed={showContextTranslation}
                      title={showContextTranslation ? '收起本句中文翻译' : '点击查看本句中文翻译'}
                      onClick={toggleContextTranslation}
                      className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold transition-colors ${
                        showContextTranslation
                          ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/60 dark:text-blue-300'
                          : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-muted)] hover:border-blue-300 hover:text-blue-600 dark:hover:border-blue-600 dark:hover:text-blue-300'
                      }`}
                    >
                      {showContextTranslation && isAnalyzingText(activeContextSentence) ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        '中'
                      )}
                    </button>
                  )}
                </div>
              </div>

              {/* 与中文译文互斥的 1 行骨架摘要栏 */}
              {activeSkeleton && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/40 px-3.5 py-1.5 text-xs leading-snug text-[var(--panelo-fg)]">
                  <span className="min-w-0 flex-1">
                    <strong className="font-semibold text-[var(--panelo-accent-fg)]">主干：</strong>
                    <span className="font-medium">
                      {isClozePreReveal || isAudioPreReveal
                        ? maskTargetWordInText(
                            activeSkeleton.core_en,
                            currentCard.word,
                            clozeSentence?.matched,
                          )
                        : activeSkeleton.core_en}
                    </span>
                    <span className="mx-1.5 text-[var(--panelo-fg-muted)]">·</span>
                    <span className="text-[var(--panelo-fg-secondary)]">
                      {activeSkeleton.pattern_zh}
                    </span>
                  </span>
                  {onOpenGrammarNode && (
                    <button
                      type="button"
                      data-testid="review-skeleton-grammar-btn"
                      onClick={() => onOpenGrammarNode(activeSkeleton.grammar_node_id)}
                      className="inline-flex shrink-0 items-center rounded-md border border-[var(--panelo-accent-border)] bg-[var(--panelo-card)] px-2 py-0.5 text-[11px] font-semibold text-[var(--panelo-accent-fg)] transition-colors hover:bg-[var(--panelo-accent-soft)]"
                    >
                      去练此结构 →
                    </button>
                  )}
                </div>
              )}

              {showContextTranslation && !showContextSkeleton && (
                <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-3.5 py-2 text-[13px] leading-snug text-slate-700 dark:border-blue-900/50 dark:bg-blue-950/25 dark:text-slate-200">
                  <span className="mr-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300">
                    本句译文：
                  </span>
                  <span>
                    {getBlockAnalysis(activeContextSentence)?.translation_zh ||
                      (isAnalyzingText(activeContextSentence) ? '正在翻译本句…' : '暂无译文')}
                  </span>
                </div>
              )}
            </div>
          ) : isClozePreReveal && currentCard.ai_cache?.plain_zh ? (
            <div className="mt-4 rounded-xl border border-dashed border-[var(--panelo-border)] bg-[var(--panelo-bg)]/60 px-4 py-3 text-center text-xs text-[var(--panelo-fg-secondary)]">
              大白话提示：{currentCard.ai_cache.plain_zh}
            </div>
          ) : null}

          {/* 揭晓区：中文释义 + 语境/大白话说明 + 同义词 + 跳转同义三句对比 */}
          {revealed && (
            <div className="mt-4 border-t border-[var(--panelo-hairline)] pt-3.5 text-center lg:mt-3.5 lg:pt-3">
              <p className="text-[11px] font-medium text-[var(--panelo-fg-muted)]">中文释义</p>
              <p
                data-testid="review-meaning-zh"
                className="mt-1 text-xl font-bold text-[var(--panelo-fg)] sm:text-2xl"
              >
                {currentCard.meaning_zh || '（暂无中文释义）'}
              </p>
              {(currentCard.ai_cache?.plain_zh || currentCard.ai_cache?.context_zh) && (
                <p className="mt-1 text-xs leading-snug text-[var(--panelo-fg-muted)]">
                  {currentCard.ai_cache.plain_zh || currentCard.ai_cache.context_zh}
                </p>
              )}
              {(() => {
                const synonyms = getDisplaySynonyms(currentCard);
                if (synonyms.length === 0 && !canGenerateSynonymCard) return null;
                return (
                  <div className="mt-2 flex flex-wrap items-center justify-center gap-1.5">
                    {synonyms.length > 0 && (
                      <>
                        <span className="text-[11px] font-medium text-[var(--panelo-fg-muted)]">
                          同义：
                        </span>
                        {synonyms.map((syn) => (
                          <StudyWordButton
                            key={syn}
                            word={syn}
                            dataStudyWord={syn}
                            className="study-word inline-flex cursor-pointer items-center rounded-md border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 transition-colors hover:border-blue-300 hover:bg-blue-50 dark:text-blue-300 dark:hover:border-blue-600 dark:hover:bg-blue-950/50"
                            onTrigger={(rect, trigger) =>
                              onWordClick({
                                surface: syn,
                                sentence: activeContextSentence || currentCard.context,
                                anchorRect: rect,
                                source: currentCard.source || '每日复习',
                                subject: currentCard.subject,
                                trigger,
                              })
                            }
                          />
                        ))}
                      </>
                    )}
                    <button
                      type="button"
                      data-testid="jump-to-synonym-card-btn"
                      onClick={() => {
                        setSynonymCardId(currentCard.id);
                        setSynonymScope(dueWordIdSet.has(currentCard.id) ? 'due' : 'all_learning');
                        setSynonymRevealed(false);
                        setSubTab('synonym');
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--panelo-accent-border)] bg-[var(--panelo-accent-soft)]/70 px-2 py-0.5 text-[11px] font-semibold text-[var(--panelo-accent-fg)] transition-colors hover:bg-[var(--panelo-accent-soft)]"
                    >
                      <Sparkles className="h-3 w-3" />
                      <span>同义三句对比 →</span>
                    </button>
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* 底部固定操作栏：挖空模式未揭晓时 4 选 1 直接替换「显示中文释义」槽位（0px 增高） */}
        <div className="mt-3 shrink-0 border-t border-[var(--panelo-hairline)] pt-3 md:mt-2.5 md:pt-2.5 lg:pt-3">
          {!revealed ? (
            practiceMode === 'cloze' ? (
              <div
                data-testid="review-cloze-options"
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
              >
                {clozeOptions.map((option, idx) => {
                  const isFlashing = clozeFlashOption === option;
                  return (
                    <button
                      key={`${currentCard.id}-opt-${option}`}
                      type="button"
                      disabled={submitting || Boolean(clozeFlashOption)}
                      title={option}
                      onClick={() => handleClozePick(option)}
                      className={`inline-flex h-10 items-center gap-2 rounded-[10px] border px-3 text-left text-sm font-semibold transition-all disabled:cursor-default ${
                        isFlashing
                          ? 'border-emerald-500 bg-emerald-500 text-white shadow-sm'
                          : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg)] hover:border-[#4062e0] hover:bg-[var(--panelo-accent-soft)]/50'
                      }`}
                    >
                      <span
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded font-mono text-[11px] font-bold ${
                          isFlashing
                            ? 'bg-white/25 text-white'
                            : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)]'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{option}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setRevealed(true)}
                  className="panelo-cta inline-flex items-center gap-2 rounded-[10px] px-6 py-2.5 text-sm font-semibold"
                >
                  <Eye className="h-4 w-4 sm:h-4.5 sm:w-4.5" />
                  <span>
                    {practiceMode === 'audio' ? '显示拼写与释义' : '显示中文释义'}
                    <span className="hidden sm:inline">（Space）</span>
                  </span>
                </button>
              </div>
            )
          ) : stageInfo.isFinalStage ? (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(false)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-900/40"
              >
                <RotateCcw className="h-4 w-4" />
                <span>
                  {isClozeWrongRevealed ? '忘了（2词后重练）' : '忘了（回到第 1 天）'}
                  <span className="hidden opacity-65 sm:inline"> · 1</span>
                </span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(true)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] border border-[var(--panelo-border)] bg-[var(--panelo-card)] px-4 py-2.5 text-sm font-semibold text-[var(--panelo-fg-secondary)] transition-colors hover:bg-[var(--panelo-subtle)] disabled:opacity-50"
              >
                <Check className="h-4 w-4" />
                <span>
                  再按 15 天复习<span className="hidden opacity-65 sm:inline"> · 2</span>
                </span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleGraduateLearned()}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <Award className="h-4 w-4" />
                <span>
                  会了（记入已学会）<span className="hidden opacity-75 sm:inline"> · 3</span>
                </span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_auto]">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(false)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-900/40"
              >
                <RotateCcw className="h-4 w-4" />
                <span>
                  {isClozeWrongRevealed ? '忘了（2词后重练）' : '忘了（明天再复习）'}
                  <span className="hidden opacity-65 sm:inline"> · 1</span>
                </span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(true)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <Check className="h-4 w-4" />
                <span>
                  记得（第 {nextRemembered.interval_days} 天后再复习）
                  <span className="hidden opacity-75 sm:inline"> · 2</span>
                </span>
              </button>

              <button
                type="button"
                disabled={submitting}
                title="已彻底会了，提前记入「已学会」"
                onClick={() => void handleGraduateLearned()}
                className="inline-flex items-center justify-center gap-1.5 rounded-[10px] border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-4 py-2.5 text-sm font-semibold text-[var(--panelo-fg-secondary)] transition-colors hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-50 sm:col-span-2 lg:col-span-1 dark:hover:border-emerald-700 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300"
              >
                <Award className="h-4 w-4 shrink-0" />
                <span>
                  提前记入「已学会」<span className="hidden opacity-65 sm:inline"> · 3</span>
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
