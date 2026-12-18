/**
 * StudyHub 主应用入口
 * - 左侧固定导航：测验 / 阅读 / 单词库 / 复习 / 设置
 * - 全局点词翻译弹窗（WordLookupPopover）
 * - 通过 SSE (/api/events) 实时响应 quizzes/ 和 vocab_inbox/ 文件变更，无需重启
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Camera,
  ClipboardCheck,
  Download,
  Layers,
  Library,
  Loader2,
  MessageSquareQuote,
  Moon,
  MousePointerClick,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCw,
  Search,
  Settings,
  Smartphone,
  Sun,
  X,
} from 'lucide-react';
import type {
  AppPreferences,
  AppUpdateState,
  FetchModelsInput,
  FlashcardDeckFile,
  FolderStatus,
  LookupResult,
  PageBlockAnalysis,
  QuizFile,
  QuizProgressEntry,
  QuizProgressFile,
  QuizResultFile,
  SaveTranslationConfigInput,
  SpeakingBankFile,
  SyncExchangeReport,
  TranslationApiStatus,
  VocabEntry,
  VocabStatus,
  VocabSynonymCardCache,
} from './types/studyhub';
import { studyhubApi, type TranslationAlias } from './api/studyhubApi';
import { extractErrorMessage } from './lib/errors';
import { mergeSynonymCardIntoAiCache } from './lib/synonymCard';
import { isMobileClient, mergeSyncedPreferences } from './lib/syncLogic';
import {
  createEmptySpeakingBank,
  normalizeSpeakingBank,
} from './lib/speakingLogic';
import { GRAMMAR_NODES } from './lib/grammarCurriculum';
import { getDueGrammarNodes } from './lib/grammarLogic';
import { buildVocabLookupMap, collectSortedSubjects, findVocabEntryForWord, formatDateYmd, getDueReviewWords, normalizeWordKey } from './lib/vocabLogic';
import { normalizeQuizLayoutMode } from './lib/quizLogic';
import { isDedicatedTranslationModel, mergeLookupEnrichment, shouldIgnoreHoverLookup } from './lib/lookupHelpers';
import {
  buildCacheSeedsFromPageAnalysis,
  buildLookupFromPageAnalysis,
  chunkBlocksForPageAnalysis,
  hasAnalyzableEnglish,
  isCompleteRichLookup,
  isUltraTrivialStopWord,
  LEGACY_PAGE_ANALYSIS_CACHE_KEY,
  pageAnalysisCacheKey,
  patchPageBlockAnalysis,
  PersistentPageAnalysisCache,
  sanitizePageBlockAnalysis,
  stripBasicMarkdown,
} from './lib/pageAnalysis';
import {
  buildLookupFromVocabAiCache,
  hashSentence,
  isCorruptedLookupResult,
  isCorruptedTranslationText,
  LEGACY_TRANSLATION_CACHE_KEY,
  mergeVocabIntoLocalLookup,
  PersistentTranslationCache,
  shouldSkipAutoApiLookup,
  translationExactCacheKey,
  translationWordFallbackCacheKey,
  vocabAiCacheFromLookup,
} from './lib/translationCache';
import {
  getAccentForNeuralVoice,
  normalizeSpeechEngine,
  setDefaultSpeechNeuralVoice,
  setDefaultSpeechVoiceName,
} from './lib/speech';
import { cleanToken, extractPhraseWords } from './lib/textTokenize';
import {
  PageAnalysisContext,
  WordLookupBehaviorContext,
  type OriginPhraseContext,
  type WordClickPayload,
} from './components/InteractiveText';
import { SelectionToolbar } from './components/SelectionToolbar';
import {
  WordLookupPopover,
  type ActiveLookupState,
} from './components/WordLookupPopover';
import { QuizView } from './components/QuizView';
import { FlashcardsView } from './components/FlashcardsView';
import { SpeakingLabView } from './components/SpeakingLabView';
import { VocabView } from './components/VocabView';
import { ReviewView } from './components/ReviewView';
import { SettingsView } from './components/SettingsView';
import { SyncModal } from './components/SyncModal';
import { PaneloCommandPalette } from './components/ui/PaneloPrimitives';
import { StudyHubLogo } from './components/ui/StudyHubLogo';

type NavTab = 'quiz' | 'flashcards' | 'speaking' | 'vocab' | 'review' | 'settings';

const PREFS_STORAGE_KEY = 'studyhub_preferences_v1';
const QUIZ_PROGRESS_STORAGE_KEY = 'studyhub_quiz_progress_v1';
const SPEAKING_BANK_STORAGE_KEY = 'studyhub_speaking_bank_v1';
const SIDEBAR_COLLAPSED_KEY = 'studyhub_sidebar_collapsed_v1';

function loadLocalSpeakingBank(): SpeakingBankFile {
  try {
    const raw = localStorage.getItem(SPEAKING_BANK_STORAGE_KEY);
    if (raw) {
      return normalizeSpeakingBank(JSON.parse(raw));
    }
  } catch {
    // 忽略本地句构库缓存异常
  }
  return createEmptySpeakingBank();
}

function normalizeQuizProgressFile(raw: unknown): QuizProgressFile {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as { entries?: unknown };
    if (obj.entries && typeof obj.entries === 'object' && !Array.isArray(obj.entries)) {
      return {
        version: 1,
        entries: obj.entries as Record<string, QuizProgressEntry>,
      };
    }
  }
  return { version: 1, entries: {} };
}

function loadLocalQuizProgress(): QuizProgressFile {
  try {
    const raw = localStorage.getItem(QUIZ_PROGRESS_STORAGE_KEY);
    if (raw) {
      return normalizeQuizProgressFile(JSON.parse(raw));
    }
  } catch {
    // 忽略本地测验断点缓存异常
  }
  return { version: 1, entries: {} };
}

function loadPreferences(): AppPreferences {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        theme: parsed.theme === 'dark' ? 'dark' : 'light',
        fontScale:
          parsed.fontScale === 'large' || parsed.fontScale === 'xlarge'
            ? parsed.fontScale
            : 'normal',
        translationMode:
          parsed.translationMode === 'always_api' || parsed.translationMode === 'manual'
            ? parsed.translationMode
            : 'auto_fallback',
        autoAddTranslatedVocab: Boolean(parsed.autoAddTranslatedVocab),
        wordLookupTrigger: parsed.wordLookupTrigger === 'click' ? 'click' : 'hover',
        speechAccent: parsed.speechAccent === 'en-GB' ? 'en-GB' : 'en-US',
        speechRate:
          parsed.speechRate === 0.75 ||
          parsed.speechRate === 0.85 ||
          parsed.speechRate === 1.15
            ? parsed.speechRate
            : 1,
        speechEngine: normalizeSpeechEngine(parsed.speechEngine),
        speechVoiceName: typeof parsed.speechVoiceName === 'string' ? parsed.speechVoiceName : '',
        speechNeuralVoice: typeof parsed.speechNeuralVoice === 'string' ? parsed.speechNeuralVoice : '',
        quizSafeAnswerMode: Boolean(parsed.quizSafeAnswerMode),
        quizAutoAdvance: Boolean(parsed.quizAutoAdvance),
        quizShuffleQuestions: Boolean(parsed.quizShuffleQuestions),
        quizShuffleOptions: Boolean(parsed.quizShuffleOptions),
        quizLayoutMode: normalizeQuizLayoutMode(parsed.quizLayoutMode),
        autoPreAnalyzePage: parsed.autoPreAnalyzePage !== false,
        showInlineGloss: Boolean(parsed.showInlineGloss),
        quizShowPhraseUnderline: parsed.quizShowPhraseUnderline !== false,
        quizShowVocabHighlight: parsed.quizShowVocabHighlight !== false,
      };
    }
  } catch {
    // 忽略本地存储读取异常
  }
  return {
    theme: 'light',
    fontScale: 'normal',
    translationMode: 'auto_fallback',
    autoAddTranslatedVocab: false,
    wordLookupTrigger:
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(pointer: coarse)').matches || /android|iphone|ipad/i.test(navigator.userAgent))
        ? 'click'
        : 'hover',
    speechAccent: 'en-US',
    speechRate: 1,
    speechEngine: 'edge_neural',
    speechVoiceName: '',
    speechNeuralVoice: '',
    quizSafeAnswerMode: false,
    quizAutoAdvance: false,
    quizShuffleQuestions: false,
    quizShuffleOptions: false,
    quizLayoutMode: 'fill',
    autoPreAnalyzePage: true,
    showInlineGloss: false,
    quizShowPhraseUnderline: true,
    quizShowVocabHighlight: true,
  };
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('quiz');
  const [isQuizSessionActive, setIsQuizSessionActive] = useState(false);

  const [preferences, setPreferences] = useState<AppPreferences>(loadPreferences);
  const [words, setWords] = useState<VocabEntry[]>([]);
  const [quizzes, setQuizzes] = useState<QuizFile[]>([]);
  const [flashcards, setFlashcards] = useState<FlashcardDeckFile[]>([]);
  const [results, setResults] = useState<QuizResultFile[]>([]);
  const [quizProgress, setQuizProgress] = useState<QuizProgressFile>(loadLocalQuizProgress);
  const quizProgressRef = useRef<QuizProgressFile>(quizProgress);
  quizProgressRef.current = quizProgress;
  const [speakingBank, setSpeakingBank] = useState<SpeakingBankFile>(loadLocalSpeakingBank);
  const [isSpeakingViewportLocked, setIsSpeakingViewportLocked] = useState(false);
  const [folderStatus, setFolderStatus] = useState<FolderStatus | null>(null);
  const [translationStatus, setTranslationStatus] = useState<TranslationApiStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>('');
  const [liveBanner, setLiveBanner] = useState<string>('');
  const [startupAliases, setStartupAliases] = useState<TranslationAlias[]>([]);
  const [vocabAliasTick, setVocabAliasTick] = useState(0);
  const [updateState, setUpdateState] = useState<AppUpdateState | null>(null);
  const [updateRestartBusy, setUpdateRestartBusy] = useState(false);
  const [updateRestartError, setUpdateRestartError] = useState('');
  const [isSyncModalOpen, setIsSyncModalOpen] = useState(false);
  const [syncModalTab, setSyncModalTab] = useState<'lan' | 'file'>('lan');
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [commandQuizRequest, setCommandQuizRequest] = useState<{ quizId: string; seq: number } | null>(null);
  const [commandDeckRequest, setCommandDeckRequest] = useState<{ deckId: string; seq: number } | null>(null);
  const [commandGrammarNodeRequest, setCommandGrammarNodeRequest] = useState<{
    nodeId?: string;
    seq: number;
  } | null>(null);
  const [subsetReviewRequest, setSubsetReviewRequest] = useState<{
    words: string[];
    title?: string;
    seq: number;
  } | null>(null);
  const bridgeSeqRef = useRef(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // 忽略存储异常
      }
      return next;
    });
  }, []);
  const openSyncModal = useCallback((tab: 'lan' | 'file' = 'lan') => {
    setSyncModalTab(tab);
    setIsSyncModalOpen(true);
  }, []);
  const [isCompactViewport, setIsCompactViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );

  useEffect(() => {
    const onResize = () => setIsCompactViewport(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const isMobileDevice = isMobileClient(folderStatus?.platform);
  const isUpdateModalOpen = Boolean(
    !isMobileDevice &&
      updateState &&
      (updateState.phase === 'downloading' ||
        updateState.phase === 'downloaded' ||
        updateState.phase === 'installing'),
  );

  const [activeLookup, setActiveLookup] = useState<ActiveLookupState | null>(null);
  const activeLookupRef = useRef<ActiveLookupState | null>(null);
  activeLookupRef.current = activeLookup;
  const lookupSeqRef = useRef(0);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const persistentCacheRef = useRef<PersistentTranslationCache | null>(null);
  if (!persistentCacheRef.current) {
    persistentCacheRef.current = studyhubApi.isDesktopClient()
      ? new PersistentTranslationCache(null, undefined, 500)
      : new PersistentTranslationCache();
  }
  const pageAnalysisCacheRef = useRef<PersistentPageAnalysisCache | null>(null);
  if (!pageAnalysisCacheRef.current) {
    pageAnalysisCacheRef.current = studyhubApi.isDesktopClient()
      ? new PersistentPageAnalysisCache(null, undefined, 200)
      : new PersistentPageAnalysisCache();
  }
  const pendingTranslationUpsertsRef = useRef<Record<string, LookupResult>>({});
  const pendingTranslationTimerRef = useRef<number | null>(null);
  const pendingPageUpsertsRef = useRef<Record<string, PageBlockAnalysis>>({});
  const pendingPageTimerRef = useRef<number | null>(null);
  const hydratedPageKeysRef = useRef<Set<string>>(new Set());
  const hydratingPageKeysRef = useRef<Set<string>>(new Set());
  const pendingHydratePageKeysRef = useRef<Set<string>>(new Set());
  const pageHydrateMicrotaskScheduledRef = useRef(false);
  const inFlightPageKeysRef = useRef<Set<string>>(new Set());
  const pageErrorsRef = useRef<Map<string, string>>(new Map());
  const [pageAnalysisTick, setPageAnalysisTick] = useState(0);
  const inFlightTranslateRef = useRef<Map<string, Promise<LookupResult>>>(new Map());
  const failedAutoTranslateIdsRef = useRef<Set<string>>(new Set());
  const autoTranslatingIdRef = useRef<string | null>(null);
  const [autoTranslatingWordId, setAutoTranslatingWordId] = useState<string | null>(null);

  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setActiveLookup((prev) => (prev?.openedBy === 'hover' ? null : prev));
    }, 260);
  }, [cancelHoverClose]);

  useEffect(() => cancelHoverClose, [cancelHoverClose]);

  // 同步深色模式到 <html>、安卓状态栏与固定发音人声
  useEffect(() => {
    const root = document.documentElement;
    if (preferences.theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      (
        window as unknown as { StudyHubAndroidBridge?: { setTheme?: (dark: boolean) => void } }
      ).StudyHubAndroidBridge?.setTheme?.(preferences.theme === 'dark');
    } catch {
      // 非安卓端忽略
    }
    setDefaultSpeechVoiceName(preferences.speechVoiceName);
    setDefaultSpeechNeuralVoice(preferences.speechNeuralVoice);
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(preferences));
    } catch {
      // 忽略存储配额异常
    }
  }, [preferences]);

  // 全局 Ctrl+K / Cmd+K 快捷命令面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const updatePreferences = useCallback((patch: Partial<AppPreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSaveTranslationConfig = useCallback(async (input: SaveTranslationConfigInput) => {
    const next = await studyhubApi.saveTranslationConfig(input);
    setTranslationStatus(next);
    return next;
  }, []);

  const handleSelectTranslationProfile = useCallback(async (profileId: string) => {
    const next = await studyhubApi.selectTranslationProfile(profileId);
    setTranslationStatus(next);
    return next;
  }, []);

  const handleDeleteTranslationProfile = useCallback(async (profileId: string) => {
    const next = await studyhubApi.deleteTranslationProfile(profileId);
    setTranslationStatus(next);
    return next;
  }, []);

  const handleFetchTranslationModels = useCallback((input: FetchModelsInput) => {
    return studyhubApi.fetchTranslationModels(input);
  }, []);

  const resetClientCacheState = useCallback(() => {
    if (pendingTranslationTimerRef.current !== null) {
      window.clearTimeout(pendingTranslationTimerRef.current);
      pendingTranslationTimerRef.current = null;
    }
    pendingTranslationUpsertsRef.current = {};
    if (pendingPageTimerRef.current !== null) {
      window.clearTimeout(pendingPageTimerRef.current);
      pendingPageTimerRef.current = null;
    }
    pendingPageUpsertsRef.current = {};
    persistentCacheRef.current?.clear();
    pageAnalysisCacheRef.current?.clear();
    hydratedPageKeysRef.current.clear();
    hydratingPageKeysRef.current.clear();
    pendingHydratePageKeysRef.current.clear();
    setStartupAliases([]);
    setPageAnalysisTick((t) => t + 1);
    setVocabAliasTick((t) => t + 1);
  }, []);

  // 启动时在 Tauri 客户端清理历史版本遗留的 localStorage 缓存膨胀
  useEffect(() => {
    if (!studyhubApi.isDesktopClient()) return;
    try {
      localStorage.removeItem(LEGACY_TRANSLATION_CACHE_KEY);
      localStorage.removeItem(LEGACY_PAGE_ANALYSIS_CACHE_KEY);
    } catch {
      // 忽略本地存储清理异常
    }
  }, []);

  const refreshAll = useCallback(async () => {
    setLoadError('');
    try {
      const isDesktop = studyhubApi.isDesktopClient();
      const [
        vocabRes,
        quizRes,
        flashcardRes,
        resultRes,
        statusRes,
        tStatus,
        fileCache,
        diskAliases,
        diskProgress,
        pageCache,
        diskSpeakingBank,
      ] = await Promise.all([
        studyhubApi.getVocab(),
        studyhubApi.getQuizzes(),
        studyhubApi.getFlashcards().catch(() => ({ decks: [] as FlashcardDeckFile[] })),
        studyhubApi.getResults(),
        studyhubApi.getStatus(),
        studyhubApi.getTranslationStatus(),
        isDesktop
          ? Promise.resolve(null)
          : studyhubApi.getTranslationCache().catch(() => ({ version: 4, entries: {} })),
        isDesktop
          ? studyhubApi.getTranslationCacheAliases().catch(() => [] as TranslationAlias[])
          : Promise.resolve([] as TranslationAlias[]),
        studyhubApi.getQuizProgress().catch(() => null),
        isDesktop
          ? Promise.resolve(null)
          : studyhubApi.getPageAnalysisCache().catch(() => ({ version: 1, entries: {} })),
        studyhubApi.getSpeakingBank().catch(() => null),
      ]);
      if (diskSpeakingBank && typeof diskSpeakingBank === 'object') {
        const normalizedBank = normalizeSpeakingBank(diskSpeakingBank);
        setSpeakingBank(normalizedBank);
        try {
          localStorage.setItem(SPEAKING_BANK_STORAGE_KEY, JSON.stringify(normalizedBank));
        } catch {
          // 忽略存储配额异常
        }
      }
      if (isDesktop) {
        setStartupAliases(diskAliases);
        setVocabAliasTick((t) => t + 1);
      } else {
        if (fileCache && fileCache.version === 4 && fileCache.entries) {
          persistentCacheRef.current?.importEntries(fileCache.entries);
          setVocabAliasTick((t) => t + 1);
        }
        if (pageCache && pageCache.version === 1 && pageCache.entries) {
          pageAnalysisCacheRef.current?.importEntries(
            pageCache.entries as Record<string, PageBlockAnalysis>,
          );
          setPageAnalysisTick((t) => t + 1);
        }
      }
      if (diskProgress && typeof diskProgress === 'object' && diskProgress.entries) {
        const normalizedProgress = normalizeQuizProgressFile(diskProgress);
        quizProgressRef.current = normalizedProgress;
        setQuizProgress(normalizedProgress);
        try {
          localStorage.setItem(QUIZ_PROGRESS_STORAGE_KEY, JSON.stringify(normalizedProgress));
        } catch {
          // 忽略存储配额异常
        }
      }
      setWords(vocabRes.words);
      setQuizzes(quizRes.quizzes);
      setFlashcards(flashcardRes.decks);
      setResults(resultRes.results);
      setFolderStatus(statusRes);
      setTranslationStatus(tStatus);
    } catch (err) {
      setLoadError(extractErrorMessage(err, '加载本地学习数据失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  // 永久本地文件翻译缓存防抖写入 StudyHub/translation_cache.json（桌面端走增量 upsert，网页端走全量保存）
  useEffect(() => {
    if (studyhubApi.isDesktopClient()) {
      persistentCacheRef.current?.setOnPersist(null);
      const flushDelta = () => {
        if (pendingTranslationTimerRef.current !== null) {
          window.clearTimeout(pendingTranslationTimerRef.current);
          pendingTranslationTimerRef.current = null;
        }
        const batch = pendingTranslationUpsertsRef.current;
        pendingTranslationUpsertsRef.current = {};
        if (Object.keys(batch).length > 0) {
          void studyhubApi.upsertTranslationCacheEntries(batch).catch(() => {});
        }
      };
      persistentCacheRef.current?.setOnDelta((upserts) => {
        Object.assign(pendingTranslationUpsertsRef.current, upserts);
        if (pendingTranslationTimerRef.current !== null) {
          window.clearTimeout(pendingTranslationTimerRef.current);
        }
        pendingTranslationTimerRef.current = window.setTimeout(flushDelta, 250);
      });
      window.addEventListener('beforeunload', flushDelta);
      return () => {
        window.removeEventListener('beforeunload', flushDelta);
        if (pendingTranslationTimerRef.current !== null) {
          window.clearTimeout(pendingTranslationTimerRef.current);
          pendingTranslationTimerRef.current = null;
        }
        persistentCacheRef.current?.setOnDelta(null);
      };
    }

    let saveTimer: number | null = null;
    persistentCacheRef.current?.setOnDelta(null);
    persistentCacheRef.current?.setOnPersist((entries) => {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
      }
      saveTimer = window.setTimeout(() => {
        saveTimer = null;
        void studyhubApi.saveTranslationCache({ version: 4, entries }).catch(() => {});
      }, 500);
    });
    return () => {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
      }
      persistentCacheRef.current?.setOnPersist(null);
    };
  }, []);

  // 永久本地页面预译缓存防抖写入 StudyHub/page_analysis_cache.json（桌面端走增量 upsert，网页端走全量保存）
  useEffect(() => {
    if (studyhubApi.isDesktopClient()) {
      pageAnalysisCacheRef.current?.setOnPersist(null);
      const flushDelta = () => {
        if (pendingPageTimerRef.current !== null) {
          window.clearTimeout(pendingPageTimerRef.current);
          pendingPageTimerRef.current = null;
        }
        const batch = pendingPageUpsertsRef.current;
        pendingPageUpsertsRef.current = {};
        if (Object.keys(batch).length > 0) {
          void studyhubApi.upsertPageAnalysisCacheEntries(batch).catch(() => {});
        }
      };
      pageAnalysisCacheRef.current?.setOnDelta((upserts) => {
        Object.assign(pendingPageUpsertsRef.current, upserts);
        if (pendingPageTimerRef.current !== null) {
          window.clearTimeout(pendingPageTimerRef.current);
        }
        pendingPageTimerRef.current = window.setTimeout(flushDelta, 300);
      });
      window.addEventListener('beforeunload', flushDelta);
      return () => {
        window.removeEventListener('beforeunload', flushDelta);
        if (pendingPageTimerRef.current !== null) {
          window.clearTimeout(pendingPageTimerRef.current);
          pendingPageTimerRef.current = null;
        }
        pageAnalysisCacheRef.current?.setOnDelta(null);
      };
    }

    let saveTimer: number | null = null;
    pageAnalysisCacheRef.current?.setOnDelta(null);
    pageAnalysisCacheRef.current?.setOnPersist((entries) => {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
      }
      saveTimer = window.setTimeout(() => {
        saveTimer = null;
        void studyhubApi.savePageAnalysisCache({ version: 1, entries }).catch(() => {});
      }, 600);
    });
    return () => {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
      }
      pageAnalysisCacheRef.current?.setOnPersist(null);
    };
  }, []);

  // 首次加载与实时文件监听（Electron 客户端走原生 IPC；网页预览走 SSE）
  useEffect(() => {
    void refreshAll();

    const unsubEvents = studyhubApi.subscribeEvents((data) => {
      if (data.type === 'quizzes_updated') {
        void studyhubApi.getQuizzes().then((r) => setQuizzes(r.quizzes)).catch(() => {});
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
      } else if (data.type === 'flashcards_updated') {
        void studyhubApi.getFlashcards().then((r) => setFlashcards(r.decks)).catch(() => {});
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
      } else if (data.type === 'vocab_updated' || data.type === 'inbox_merged') {
        void studyhubApi.getVocab().then((r) => setWords(r.words)).catch(() => {});
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
      } else if (data.type === 'results_updated') {
        void studyhubApi.getResults().then((r) => setResults(r.results)).catch(() => {});
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
      } else if (data.type === 'dict_updated') {
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
      } else if (data.type === 'sync_completed') {
        resetClientCacheState();
        void refreshAll();
      }

      if (data.message) {
        setLiveBanner(data.message);
      }
    });

    void studyhubApi.getUpdateState().then(setUpdateState).catch(() => {});
    const unsubUpdate = studyhubApi.subscribeUpdateStatus(setUpdateState);

    return () => {
      unsubEvents();
      unsubUpdate();
    };
  }, [refreshAll, resetClientCacheState]);

  // 自动淡出文件同步提示条
  useEffect(() => {
    if (!liveBanner) return;
    const t = setTimeout(() => setLiveBanner(''), 4500);
    return () => clearTimeout(t);
  }, [liveBanner]);

  // 建立词库快速索引，供点词卡片和高亮使用（融合翻译缓存中的词形 -> 原形别名，如 obligates -> oblige）
  const vocabLookupMap = useMemo(() => {
    const aliases: Array<{ surface?: string; word?: string }> = [...startupAliases];
    const cachedEntries = persistentCacheRef.current?.exportEntries();
    if (cachedEntries) {
      for (const item of Object.values(cachedEntries)) {
        if (item?.surface && item?.word) {
          aliases.push({ surface: item.surface, word: item.word });
        }
      }
    }
    if (activeLookup?.result?.surface && activeLookup?.result?.word) {
      aliases.push({
        surface: activeLookup.result.surface,
        word: activeLookup.result.word,
      });
    }
    return buildVocabLookupMap(words, aliases);
  }, [words, startupAliases, vocabAliasTick, activeLookup?.result?.surface, activeLookup?.result?.word]);

  const dueReviewCount = useMemo(
    () => getDueReviewWords(words, formatDateYmd()).length,
    [words],
  );
  const dueGrammarCount = useMemo(() => {
    const today = formatDateYmd();
    return getDueGrammarNodes(GRAMMAR_NODES, speakingBank.grammar_progress, today).length;
  }, [speakingBank.grammar_progress]);
  const learningCount = useMemo(
    () => words.filter((w) => w.status === 'learning').length,
    [words],
  );
  const knownSubjects = useMemo(
    () =>
      collectSortedSubjects(
        [
          ...quizzes.map((q) => q.subject),
          ...flashcards.map((d) => d.subject),
          ...words.map((w) => w.subject),
        ],
        { includeOther: true },
      ),
    [quizzes, flashcards, words],
  );

  const handleAddVocab = useCallback(
    async (payload: {
      word: string;
      meaning_zh: string;
      phonetic: string;
      pos: string;
      context: string;
      source: string;
      subject: string;
      ai_cache?: VocabEntry['ai_cache'];
    }) => {
      const res = await studyhubApi.addVocab(payload);
      setWords(res.vocab.words);
      setVocabAliasTick((t) => t + 1);
      void studyhubApi.getStatus().then(setFolderStatus);
    },
    [],
  );

  const maybeAutoSaveTranslatedVocab = useCallback(
    async (
      resolved: LookupResult,
      meta: {
        sentence: string;
        source: string;
        subject: string;
        customSelection?: boolean;
      },
      trigger: 'hover' | 'click',
      model: string,
      options: { isExplicitManual?: boolean } = {},
    ): Promise<boolean> => {
      // 仅对显式查词（点击/划词/手动触发）自动入库，避免桌面端鼠标误扫产生垃圾词条
      const isExplicit =
        Boolean(options.isExplicitManual) ||
        trigger !== 'hover' ||
        Boolean(meta.customSelection);
      if (!isExplicit || !preferences.autoAddTranslatedVocab) return false;
      if (!resolved.meaning_zh.trim() || isCorruptedLookupResult(resolved)) return false;

      const alreadyInVocab =
        vocabLookupMap.get(normalizeWordKey(resolved.word)) ??
        findVocabEntryForWord(resolved.word, vocabLookupMap);
      if (alreadyInVocab) return false;

      const hasAiData =
        resolved.source === 'api' ||
        Boolean(resolved.context_zh?.trim()) ||
        Boolean(resolved.plain_zh?.trim()) ||
        Boolean(resolved.synonyms && resolved.synonyms.length > 0);
      try {
        const saved = await studyhubApi.addVocab({
          word: resolved.word,
          meaning_zh: resolved.meaning_zh,
          phonetic: resolved.phonetic || '',
          pos: resolved.pos || '',
          context: meta.sentence || resolved.example_en || '',
          source: meta.source,
          subject: meta.subject,
          ...(hasAiData ? { ai_cache: vocabAiCacheFromLookup(resolved, model) } : {}),
        });
        setWords(saved.vocab.words);
        setVocabAliasTick((t) => t + 1);
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
        return true;
      } catch {
        // 自动入库失败时仍保留翻译展示，允许用户手动点击加入
        return false;
      }
    },
    [preferences.autoAddTranslatedVocab, vocabLookupMap],
  );

  const recordExistingWordLookupCount = useCallback(
    async (
      finalResult: LookupResult,
      payload: WordClickPayload,
      trigger: 'hover' | 'click',
      autoSaved: boolean,
    ) => {
      // 保护 lookup_count、提前拉回复习与 learned 降级，绝不由被动 hover 误触发
      if (trigger === 'hover' && !payload.customSelection) return;
      const existing =
        vocabLookupMap.get(normalizeWordKey(finalResult.word)) ??
        findVocabEntryForWord(finalResult.word, vocabLookupMap) ??
        findVocabEntryForWord(payload.surface, vocabLookupMap);
      if (!existing || autoSaved) return;
      try {
        const updated = await studyhubApi.addVocab({
          word: existing.word,
          meaning_zh: existing.meaning_zh || finalResult.meaning_zh,
          phonetic: existing.phonetic || finalResult.phonetic,
          pos: existing.pos || finalResult.pos,
          context: payload.sentence,
          source: payload.source,
          subject: payload.subject,
        });
        setWords(updated.vocab.words);
      } catch {
        // 忽略后台计数失败，不影响展示
      }
    },
    [vocabLookupMap],
  );

  // 悬停或点击英文单词：先查本地词典并融合 vocab.json，按策略调用翻译模型，并跨重启持久化缓存
  const handleWordClick = useCallback(
    async (payload: WordClickPayload) => {
      const trigger = payload.trigger ?? 'click';
      const triggerKey = `${payload.surface}|${payload.source}|${Math.round(payload.anchorRect.left)}|${Math.round(payload.anchorRect.top)}`;
      if (shouldIgnoreHoverLookup(activeLookupRef.current, trigger, triggerKey)) {
        return;
      }
      cancelHoverClose();

      const seq = ++lookupSeqRef.current;
      const phraseCandidate =
        payload.matchedGlossaryKey || payload.matchedPhraseKey || payload.surface;
      const candidateWords = extractPhraseWords(phraseCandidate);
      const effectiveOriginPhrase: OriginPhraseContext | undefined =
        payload.originPhrase ??
        (candidateWords.length >= 2
          ? {
              text: phraseCandidate,
              surface: payload.surface,
              glossaryKey: payload.matchedGlossaryKey,
              phraseKey: payload.matchedPhraseKey,
              words: candidateWords,
            }
          : undefined);
      const apiConfigured = Boolean(translationStatus?.configured);
      const model = translationStatus?.model || '';
      const canUseRichPageAnalysis = Boolean(apiConfigured && !isDedicatedTranslationModel(model));
      const blockText = payload.blockText;
      let effectiveBlockAnalysis =
        (blockText && model ? pageAnalysisCacheRef.current?.get(model, blockText) : undefined) ??
        payload.blockAnalysis ??
        (model ? pageAnalysisCacheRef.current?.get(model, payload.sentence) : undefined);

      setActiveLookup({
        loading: true,
        translatingApi: false,
        apiError: '',
        autoSaved: false,
        openedBy: trigger,
        triggerKey,
        activeSurface: payload.surface,
        glossary: payload.glossary,
        blockAnalysis: effectiveBlockAnalysis,
        blockText,
        originPhrase: effectiveOriginPhrase,
        result: null,
        sentence: payload.sentence,
        source: payload.source,
        subject: payload.subject,
        anchorRect: payload.anchorRect,
      });

      let result = await studyhubApi.lookup(payload.surface, {
        glossary: payload.glossary,
        matchedGlossaryKey: payload.matchedGlossaryKey,
      });

      if (lookupSeqRef.current !== seq) return;

      // 融合单词库已有释义与音标（解决本地词典缺音标及用户已保存释义未回显问题）
      const existingBeforeApi =
        vocabLookupMap.get(normalizeWordKey(result.word)) ||
        vocabLookupMap.get(normalizeWordKey(payload.surface));
      result = mergeVocabIntoLocalLookup(result, existingBeforeApi);

      // 若单词库已有永久模型缓存，0ms 直接命中（除非用户删掉该词或手动点「重译」）
      if (existingBeforeApi?.ai_cache) {
        const permCached = buildLookupFromVocabAiCache(result, existingBeforeApi, payload.sentence);
        if (permCached) {
          setActiveLookup((prev) =>
            prev
              ? {
                  ...prev,
                  loading: false,
                  translatingApi: false,
                  result: permCached,
                }
              : null,
          );
          await recordExistingWordLookupCount(permCached, payload, trigger, false);
          return;
        }
      }

      const targetSurface =
        payload.matchedGlossaryKey || payload.matchedPhraseKey || payload.surface;
      const cacheWordKey = normalizeWordKey(result.word || targetSurface);
      const candidateKeys = Array.from(
        new Set(
          [
            cacheWordKey,
            normalizeWordKey(targetSurface),
            normalizeWordKey(cleanToken(payload.surface)),
          ].filter(Boolean),
        ),
      );
      const cache = persistentCacheRef.current!;

      // 永久固定缓存优先：无论何种翻译模式，只要 translation_cache.json 已有该语境下的缓存（含预译写入或手动重译），L1 命中则 0ms 返回；桌面端 L1 未命中时按需从 Rust 增量水合（含 exact 与 wordFallback 键）
      if (model) {
        let cachedExact =
          cache.getExactByKeys(model, candidateKeys, payload.sentence) ??
          (blockText && blockText !== payload.sentence
            ? cache.getExactByKeys(model, candidateKeys, blockText)
            : undefined);

        if (!cachedExact && studyhubApi.isDesktopClient()) {
          const sentences =
            blockText && blockText !== payload.sentence
              ? [payload.sentence, blockText]
              : [payload.sentence];
          const lookupKeys = Array.from(
            new Set([
              ...candidateKeys.flatMap((wk) =>
                sentences.map((sent) => translationExactCacheKey(model, wk, sent)),
              ),
              ...candidateKeys.map((wk) => translationWordFallbackCacheKey(model, wk)),
            ]),
          );
          if (lookupKeys.length > 0) {
            try {
              const fetched = await studyhubApi.lookupTranslationCacheKeys(lookupKeys);
              if (lookupSeqRef.current !== seq) return;
              if (Object.keys(fetched).length > 0) {
                cache.importEntries(fetched);
                cachedExact =
                  cache.getExactByKeys(model, candidateKeys, payload.sentence) ??
                  (blockText && blockText !== payload.sentence
                    ? cache.getExactByKeys(model, candidateKeys, blockText)
                    : undefined);
              }
            } catch {
              // 忽略增量缓存查询失败
            }
          }
        }

        if (cachedExact) {
          const mergedCached = mergeLookupEnrichment(result, cachedExact);
          setActiveLookup((prev) =>
            prev
              ? {
                  ...prev,
                  loading: false,
                  translatingApi: false,
                  result: mergedCached,
                }
              : null,
          );
          const autoSaved = await maybeAutoSaveTranslatedVocab(
            mergedCached,
            payload,
            trigger,
            model,
          );
          if (autoSaved && lookupSeqRef.current === seq) {
            setActiveLookup((prev) => (prev ? { ...prev, autoSaved: true } : null));
          }
          await recordExistingWordLookupCount(mergedCached, payload, trigger, autoSaved);
          return;
        }
      }

      // 桌面端若页面预译分析在 L1 未命中，即使关闭自动预译也先从 Rust 按需水合一次再构造 preAnalyzed
      if (!effectiveBlockAnalysis && studyhubApi.isDesktopClient() && model) {
        const pageTexts = Array.from(
          new Set(
            [blockText, payload.sentence].filter((t): t is string =>
              Boolean(t && hasAnalyzableEnglish(t)),
            ),
          ),
        );
        if (pageTexts.length > 0) {
          const pageKeys = pageTexts.map((t) => pageAnalysisCacheKey(model, t));
          try {
            const fetchedPage = await studyhubApi.getPageAnalysisCacheEntries(pageKeys);
            if (lookupSeqRef.current !== seq) return;
            for (const k of pageKeys) {
              hydratedPageKeysRef.current.add(k);
            }
            if (Object.keys(fetchedPage).length > 0) {
              pageAnalysisCacheRef.current?.importEntries(fetchedPage);
              setPageAnalysisTick((t) => t + 1);
              effectiveBlockAnalysis =
                (blockText ? pageAnalysisCacheRef.current?.get(model, blockText) : undefined) ??
                pageAnalysisCacheRef.current?.get(model, payload.sentence);
              if (effectiveBlockAnalysis) {
                setActiveLookup((prev) =>
                  prev ? { ...prev, blockAnalysis: effectiveBlockAnalysis } : null,
                );
              }
            }
          } catch {
            // 忽略页面分析按需水合失败
          }
        }
      }

      // 若页面预译已包含该词组或单词，优先提取：完整词条直接冻结入永久缓存；若缺同义词则在后台自动补全一次
      const preAnalyzed =
        (apiConfigured
          ? buildLookupFromPageAnalysis(
              effectiveBlockAnalysis,
              payload.surface,
              payload.matchedGlossaryKey || payload.matchedPhraseKey,
            )
          : null) ?? payload.preAnalyzed;

      const needsSynCompletion = Boolean(
        preAnalyzed &&
          canUseRichPageAnalysis &&
          preferences.translationMode !== 'manual' &&
          !isCompleteRichLookup(preAnalyzed) &&
          !isUltraTrivialStopWord(targetSurface),
      );

      if (preAnalyzed && !needsSynCompletion) {
        const mergedPre = mergeLookupEnrichment(result, preAnalyzed);
        if (model && isCompleteRichLookup(preAnalyzed)) {
          cache.setBatch(
            candidateKeys.map((wordKey) => ({
              model,
              wordKey,
              sentence: payload.sentence,
              result: preAnalyzed,
              overwrite: false,
            })),
          );
        }
        setActiveLookup((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                translatingApi: false,
                result: mergedPre,
              }
            : null,
        );
        const autoSaved = await maybeAutoSaveTranslatedVocab(
          mergedPre,
          payload,
          trigger,
          model,
        );
        if (autoSaved && lookupSeqRef.current === seq) {
          setActiveLookup((prev) => (prev ? { ...prev, autoSaved: true } : null));
        }
        await recordExistingWordLookupCount(mergedPre, payload, trigger, autoSaved);
        return;
      }

      const shouldCallApi =
        apiConfigured &&
        (Boolean(payload.customSelection) ||
          !shouldSkipAutoApiLookup(targetSurface, result, preferences.translationMode));
      const autoEnrichForPage =
        canUseRichPageAnalysis &&
        preferences.autoPreAnalyzePage &&
        preferences.translationMode !== 'manual' &&
        !isUltraTrivialStopWord(targetSurface);
      const allowAutoApi =
        shouldCallApi ||
        autoEnrichForPage ||
        needsSynCompletion ||
        (apiConfigured && Boolean(payload.customSelection));

      const wordFallback = allowAutoApi ? cache.getWordFallback(model, cacheWordKey) : undefined;
      const immediateResult = preAnalyzed
        ? mergeLookupEnrichment(result, preAnalyzed)
        : wordFallback
          ? mergeLookupEnrichment(result, wordFallback)
          : result;
      const needBackgroundRefresh =
        allowAutoApi && (!wordFallback || Boolean(payload.sentence.trim()) || needsSynCompletion);

      setActiveLookup((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              translatingApi: needBackgroundRefresh,
              result: immediateResult,
            }
          : null,
      );

      let finalResult = immediateResult;
      let autoSaved = false;

      if (needBackgroundRefresh) {
        const inflightKey = `${model}|${cacheWordKey}|${hashSentence(payload.sentence)}`;
        try {
          let pending = inFlightTranslateRef.current.get(inflightKey);
          if (!pending) {
            pending = studyhubApi
              .translateWord({
                surface: targetSurface,
                sentence: payload.sentence,
                subject: payload.subject,
              })
              .finally(() => {
                inFlightTranslateRef.current.delete(inflightKey);
              });
            inFlightTranslateRef.current.set(inflightKey, pending);
          }

          const rawApiResult = await pending;
          if (lookupSeqRef.current !== seq) return;

          const allSaveKeys = Array.from(
            new Set([...candidateKeys, normalizeWordKey(rawApiResult.word)].filter(Boolean)),
          );
          const sentencesToSave =
            blockText && blockText !== payload.sentence
              ? [payload.sentence, blockText]
              : [payload.sentence];
          cache.setBatch(
            allSaveKeys.flatMap((wordKey) =>
              sentencesToSave.map((sent) => ({
                model,
                wordKey,
                sentence: sent,
                result: rawApiResult,
                overwrite: true,
              })),
            ),
          );
          if (rawApiResult.surface && rawApiResult.word && rawApiResult.surface !== rawApiResult.word) {
            setVocabAliasTick((t) => t + 1);
          }

          let nextBlockAnalysis = effectiveBlockAnalysis;
          if (blockText && effectiveBlockAnalysis && model) {
            nextBlockAnalysis = patchPageBlockAnalysis(
              effectiveBlockAnalysis,
              rawApiResult,
              targetSurface,
            );
            pageAnalysisCacheRef.current?.set(model, blockText, nextBlockAnalysis);
            setPageAnalysisTick((t) => t + 1);
          }

          const apiResult = mergeLookupEnrichment(result, rawApiResult);
          finalResult = apiResult;

          const alreadyInVocab =
            vocabLookupMap.get(normalizeWordKey(apiResult.word)) ??
            findVocabEntryForWord(apiResult.word, vocabLookupMap);
          autoSaved = await maybeAutoSaveTranslatedVocab(
            apiResult,
            payload,
            trigger,
            model,
          );
          if (
            !autoSaved &&
            alreadyInVocab &&
            (!alreadyInVocab.ai_cache ||
              isCorruptedTranslationText(alreadyInVocab.ai_cache.meaning_zh) ||
              isCorruptedTranslationText(alreadyInVocab.ai_cache.context_zh)) &&
            apiResult.meaning_zh.trim() &&
            !isCorruptedLookupResult(apiResult)
          ) {
            try {
              const updated = await studyhubApi.updateVocab(alreadyInVocab.id, {
                ai_cache: vocabAiCacheFromLookup(apiResult, model),
              });
              setWords(updated.words);
            } catch {
              // 忽略后台补充永久缓存失败
            }
          }

          if (lookupSeqRef.current !== seq) return;
          setActiveLookup((prev) =>
            prev
              ? {
                  ...prev,
                  translatingApi: false,
                  apiError: '',
                  autoSaved,
                  blockAnalysis: nextBlockAnalysis,
                  result: apiResult,
                }
              : null,
          );
        } catch (err) {
          if (lookupSeqRef.current !== seq) return;
          setActiveLookup((prev) =>
            prev
              ? {
                  ...prev,
                  translatingApi: false,
                  apiError: extractErrorMessage(err, '调用翻译接口失败'),
                }
              : null,
          );
        }
      } else if (wordFallback || preAnalyzed) {
        autoSaved = await maybeAutoSaveTranslatedVocab(
          finalResult,
          payload,
          trigger,
          model,
        );
        if (autoSaved && lookupSeqRef.current === seq) {
          setActiveLookup((prev) => (prev ? { ...prev, autoSaved: true } : null));
        }
      }

      await recordExistingWordLookupCount(finalResult, payload, trigger, autoSaved);
    },
    [
      cancelHoverClose,
      vocabLookupMap,
      translationStatus?.configured,
      translationStatus?.model,
      preferences.translationMode,
      preferences.autoPreAnalyzePage,
      maybeAutoSaveTranslatedVocab,
      recordExistingWordLookupCount,
    ],
  );

  // 在弹窗中手动触发「AI 多义词/重译」
  const handleRequestApiTranslate = useCallback(async () => {
    if (!activeLookup?.result) return;
    const seq = lookupSeqRef.current;
    const baseResult = activeLookup.result;
    const targetSurface = baseResult.surface || baseResult.word;
    const model = translationStatus?.model || '';
    const cacheWordKey = normalizeWordKey(baseResult.word || targetSurface);
    const deleteKeys = Array.from(
      new Set([cacheWordKey, normalizeWordKey(targetSurface)].filter(Boolean)),
    );
    const exactKeysToDelete: string[] = [];
    for (const k of deleteKeys) {
      persistentCacheRef.current?.deleteExact(model, k, activeLookup.sentence);
      if (model) {
        exactKeysToDelete.push(translationExactCacheKey(model, k, activeLookup.sentence));
      }
      if (activeLookup.blockText && activeLookup.blockText !== activeLookup.sentence) {
        persistentCacheRef.current?.deleteExact(model, k, activeLookup.blockText);
        if (model) {
          exactKeysToDelete.push(translationExactCacheKey(model, k, activeLookup.blockText));
        }
      }
    }
    if (studyhubApi.isDesktopClient() && exactKeysToDelete.length > 0) {
      for (const ek of exactKeysToDelete) {
        delete pendingTranslationUpsertsRef.current[ek];
      }
      void studyhubApi.deleteTranslationCacheKeys(exactKeysToDelete).catch(() => {});
    }

    setActiveLookup((prev) =>
      prev ? { ...prev, translatingApi: true, apiError: '', autoSaved: false } : null,
    );
    try {
      const rawApiResult = await studyhubApi.translateWord({
        surface: targetSurface,
        sentence: activeLookup.sentence,
        subject: activeLookup.subject,
      });
      if (lookupSeqRef.current !== seq) return;

      const cleanBase: LookupResult = {
        word: baseResult.word,
        surface: baseResult.surface,
        phonetic: baseResult.phonetic,
        pos: baseResult.pos,
        meaning_zh: baseResult.source === 'glossary' ? baseResult.meaning_zh : '',
        ...(baseResult.glossaryNote ? { glossaryNote: baseResult.glossaryNote } : {}),
        source: baseResult.source === 'glossary' ? 'glossary' : 'api',
        found: baseResult.found,
      };
      const saveKeys = Array.from(
        new Set([...deleteKeys, normalizeWordKey(rawApiResult.word)].filter(Boolean)),
      );
      const sentencesToSave =
        activeLookup.blockText && activeLookup.blockText !== activeLookup.sentence
          ? [activeLookup.sentence, activeLookup.blockText]
          : [activeLookup.sentence];
      persistentCacheRef.current?.setBatch(
        saveKeys.flatMap((wordKey) =>
          sentencesToSave.map((sent) => ({
            model,
            wordKey,
            sentence: sent,
            result: rawApiResult,
            overwrite: true,
          })),
        ),
      );

      let nextBlockAnalysis = activeLookup.blockAnalysis;
      if (activeLookup.blockText && activeLookup.blockAnalysis && model) {
        nextBlockAnalysis = patchPageBlockAnalysis(
          activeLookup.blockAnalysis,
          rawApiResult,
          targetSurface,
        );
        pageAnalysisCacheRef.current?.set(model, activeLookup.blockText, nextBlockAnalysis);
        setPageAnalysisTick((t) => t + 1);
      }

      const apiResult = mergeLookupEnrichment(cleanBase, rawApiResult);

      const alreadyInVocab =
        vocabLookupMap.get(normalizeWordKey(apiResult.word)) ??
        findVocabEntryForWord(apiResult.word, vocabLookupMap);
      const autoSaved = await maybeAutoSaveTranslatedVocab(
        apiResult,
        {
          sentence: activeLookup.sentence,
          source: activeLookup.source,
          subject: activeLookup.subject,
        },
        'click',
        model,
        { isExplicitManual: true },
      );
      if (
        !autoSaved &&
        alreadyInVocab &&
        apiResult.meaning_zh.trim() &&
        !isCorruptedLookupResult(apiResult)
      ) {
        try {
          const updated = await studyhubApi.updateVocab(alreadyInVocab.id, {
            ai_cache: vocabAiCacheFromLookup(apiResult, model),
          });
          setWords(updated.words);
        } catch {
          // 忽略手动重译同步永久缓存失败
        }
      }

      setActiveLookup((prev) =>
        prev
          ? {
              ...prev,
              translatingApi: false,
              apiError: '',
              autoSaved,
              blockAnalysis: nextBlockAnalysis,
              result: apiResult,
            }
          : null,
      );
    } catch (err) {
      if (lookupSeqRef.current !== seq) return;
      setActiveLookup((prev) =>
        prev
          ? {
              ...prev,
              translatingApi: false,
              apiError: extractErrorMessage(err, '调用翻译接口失败'),
            }
          : null,
      );
    }
  }, [activeLookup, vocabLookupMap, translationStatus?.model, maybeAutoSaveTranslatedVocab]);

  // 供单词库快速查词复用（先查离线词典做拼写纠错，有配置模型时始终走模型翻译并优先命中永久缓存）
  const handleLookupAndTranslate = useCallback(
    async (payload: {
      surface: string;
      sentence?: string;
      subject?: string;
      preferApi?: boolean;
    }): Promise<LookupResult> => {
      const localRes = await studyhubApi.lookup(payload.surface);
      const existing =
        vocabLookupMap.get(normalizeWordKey(localRes.word)) ||
        vocabLookupMap.get(normalizeWordKey(payload.surface));
      if (!payload.preferApi && existing?.ai_cache) {
        const permCached = buildLookupFromVocabAiCache(localRes, existing, payload.sentence || '');
        if (permCached) {
          return permCached;
        }
      }

      const shouldUseApi = Boolean(translationStatus?.configured);
      if (!shouldUseApi) {
        return localRes;
      }

      const apiRes = await studyhubApi.translateWord({
        surface: payload.surface,
        sentence: payload.sentence,
        subject: payload.subject,
      });
      let merged = mergeLookupEnrichment(localRes, apiRes);
      if (merged.word.trim().toLowerCase() !== localRes.word.trim().toLowerCase()) {
        try {
          const correctedLocal = await studyhubApi.lookup(merged.word);
          if (correctedLocal.found) {
            merged = {
              ...merged,
              phonetic: merged.phonetic || correctedLocal.phonetic,
              pos: merged.pos || correctedLocal.pos,
            };
          }
        } catch {
          // 忽略补充离线词典失败
        }
      }
      return merged;
    },
    [translationStatus?.configured, vocabLookupMap],
  );

  const handleUpdateWord = useCallback(
    async (
      id: string,
      patch: {
        word?: string;
        meaning_zh?: string;
        phonetic?: string;
        pos?: string;
        status?: VocabStatus;
        subject?: string;
        ai_cache?: VocabEntry['ai_cache'];
        clear_ai_cache?: boolean;
      },
    ) => {
      if (patch.word || patch.clear_ai_cache) {
        const oldEntry = words.find((w) => w.id === id);
        if (oldEntry) {
          const oldWordKey = normalizeWordKey(oldEntry.word);
          persistentCacheRef.current?.deleteByWord(oldWordKey);
          if (studyhubApi.isDesktopClient() && oldWordKey) {
            const normalized = oldEntry.word.trim().toLowerCase();
            for (const key of Object.keys(pendingTranslationUpsertsRef.current)) {
              const parts = key.split('|');
              if (parts.length >= 3 && parts[2] === normalized) {
                delete pendingTranslationUpsertsRef.current[key];
              }
            }
            void studyhubApi.deleteTranslationCacheByWord(oldWordKey).catch(() => {});
          }
        }
      }
      const updated = await studyhubApi.updateVocab(id, patch);
      setWords(updated.words);
      void studyhubApi.getStatus().then(setFolderStatus);
    },
    [words],
  );

  const handleDeleteWord = useCallback(
    async (id: string) => {
      const target = words.find((w) => w.id === id);
      if (target) {
        const targetWordKey = normalizeWordKey(target.word);
        persistentCacheRef.current?.deleteByWord(targetWordKey);
        if (studyhubApi.isDesktopClient() && targetWordKey) {
          const normalized = target.word.trim().toLowerCase();
          for (const key of Object.keys(pendingTranslationUpsertsRef.current)) {
            const parts = key.split('|');
            if (parts.length >= 3 && parts[2] === normalized) {
              delete pendingTranslationUpsertsRef.current[key];
            }
          }
          void studyhubApi.deleteTranslationCacheByWord(targetWordKey).catch(() => {});
        }
        failedAutoTranslateIdsRef.current.delete(id);
      }
      const updated = await studyhubApi.deleteVocab(id);
      setWords(updated.words);
      void studyhubApi.getStatus().then(setFolderStatus);
    },
    [words],
  );

  // 后台自动为未缓存过模型翻译的单词执行一次模型翻译并永久缓存（含无原句时自动生成例句）
  useEffect(() => {
    if (!translationStatus?.configured || loading) return;
    if (autoTranslatingIdRef.current) return;

    const nextWord = words.find(
      (w) =>
        (!w.ai_cache ||
          isCorruptedTranslationText(w.ai_cache.meaning_zh) ||
          isCorruptedTranslationText(w.ai_cache.context_zh)) &&
        !failedAutoTranslateIdsRef.current.has(w.id),
    );
    if (!nextWord) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled || autoTranslatingIdRef.current) return;
      autoTranslatingIdRef.current = nextWord.id;
      setAutoTranslatingWordId(nextWord.id);
      try {
        const res = await studyhubApi.translateWord({
          surface: nextWord.word,
          sentence: nextWord.context,
          subject: nextWord.subject,
        });
        if (cancelled) return;
        if (isCorruptedLookupResult(res)) {
          failedAutoTranslateIdsRef.current.add(nextWord.id);
          return;
        }
        const aiCache = vocabAiCacheFromLookup(res, translationStatus.model, nextWord.ai_cache);
        const patch: Parameters<typeof studyhubApi.updateVocab>[1] = {
          ai_cache: aiCache,
        };
        if (
          (!nextWord.meaning_zh.trim() || isCorruptedTranslationText(nextWord.meaning_zh)) &&
          res.meaning_zh.trim()
        ) {
          patch.meaning_zh = res.meaning_zh.trim();
        }
        if (!nextWord.phonetic.trim() && res.phonetic.trim()) {
          patch.phonetic = res.phonetic.trim();
        }
        if (!nextWord.pos.trim() && res.pos.trim()) {
          patch.pos = res.pos.trim();
        }
        if (!nextWord.context.trim() && res.example_en?.trim()) {
          patch.context = res.example_en.trim();
        }
        const updated = await studyhubApi.updateVocab(nextWord.id, patch);
        if (!cancelled) {
          setWords(updated.words);
        }
      } catch {
        failedAutoTranslateIdsRef.current.add(nextWord.id);
      } finally {
        autoTranslatingIdRef.current = null;
        if (!cancelled) {
          setAutoTranslatingWordId(null);
        }
      }
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [words, loading, translationStatus?.configured, translationStatus?.model]);

  const handleRecordReview = useCallback(async (id: string, remembered: boolean) => {
    const updated = await studyhubApi.recordReview(id, remembered);
    setWords(updated.words);
    void studyhubApi.getStatus().then(setFolderStatus);
  }, []);

  const handleGenerateSynonymCard = useCallback(
    async (entry: VocabEntry): Promise<VocabSynonymCardCache> => {
      const card = await studyhubApi.generateSynonymCard({
        word: entry.word,
        meaning_zh: entry.meaning_zh,
        pos: entry.pos,
        context: entry.context,
        subject: entry.subject,
        existing_synonyms: entry.ai_cache?.synonyms,
      });
      await handleUpdateWord(entry.id, {
        ai_cache: mergeSynonymCardIntoAiCache(entry, card),
      });
      return card;
    },
    [handleUpdateWord],
  );

  const handleSaveResult = useCallback(async (filename: string, result: QuizResultFile) => {
    await studyhubApi.saveResult(filename, result);
    const list = await studyhubApi.getResults();
    setResults(list.results);
    void studyhubApi.getStatus().then(setFolderStatus);
  }, []);

  const handleUpdateQuizProgress = useCallback(
    (quizId: string, entry: QuizProgressEntry | null) => {
      const nextEntries = { ...quizProgressRef.current.entries };
      if (entry) {
        nextEntries[quizId] = entry;
      } else {
        delete nextEntries[quizId];
      }
      const next: QuizProgressFile = {
        version: 1,
        entries: nextEntries,
      };
      quizProgressRef.current = next;
      setQuizProgress(next);
      try {
        localStorage.setItem(QUIZ_PROGRESS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // 忽略存储配额异常
      }
      void studyhubApi.saveQuizProgress(next).catch(() => {});
    },
    [],
  );

  const handleChangeDataDir = useCallback(
    async (dir: string) => {
      const nextStatus = await studyhubApi.setDataDir(dir);
      setFolderStatus(nextStatus);
      resetClientCacheState();
      await refreshAll();
    },
    [refreshAll, resetClientCacheState],
  );

  const handleImportInbox = useCallback(
    async (filename: string, data: { words: unknown[] }) => {
      const res = await studyhubApi.importInbox(filename, data);
      setWords(res.vocab.words);
      void studyhubApi.getStatus().then(setFolderStatus);
      return res.addedCount;
    },
    [],
  );

  const handleImportDictCsv = useCallback(async (filename: string, content: string) => {
    const nextStatus = await studyhubApi.importDictCsv(filename, content);
    setFolderStatus(nextStatus);
  }, []);

  const handleSaveSpeakingBank = useCallback(async (nextBank: SpeakingBankFile) => {
    const normalized = normalizeSpeakingBank(nextBank);
    setSpeakingBank(normalized);
    try {
      localStorage.setItem(SPEAKING_BANK_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // 忽略存储配额异常
    }
    await studyhubApi.saveSpeakingBank(normalized);
  }, []);

  const existingPopoverEntry = useMemo(() => {
    if (!activeLookup?.result) return null;
    return (
      findVocabEntryForWord(activeLookup.result.word, vocabLookupMap) ??
      findVocabEntryForWord(activeLookup.result.surface, vocabLookupMap) ??
      null
    );
  }, [activeLookup?.result, vocabLookupMap]);

  const navItems: Array<{
    id: NavTab;
    label: string;
    mobileLabel?: string;
    icon: React.ComponentType<{ className?: string }>;
    count?: number;
  }> = [
    { id: 'quiz', label: '测验', icon: ClipboardCheck, count: quizzes.length },
    { id: 'flashcards', label: '闪卡', icon: BookOpen, count: flashcards.length },
    { id: 'speaking', label: '语法结构', mobileLabel: '语法', icon: MessageSquareQuote, count: dueGrammarCount },
    { id: 'vocab', label: '单词库', mobileLabel: '词库', icon: Library, count: learningCount },
    { id: 'review', label: '复习', icon: Layers, count: dueReviewCount },
    { id: 'settings', label: '设置', icon: Settings },
  ];

  const selectNav = useCallback((tab: NavTab) => {
    setActiveTab(tab);
    if (tab !== 'quiz') {
      setIsQuizSessionActive(false);
    }
    if (tab !== 'speaking') {
      setIsSpeakingViewportLocked(false);
    }
    setCommandGrammarNodeRequest(null);
    setSubsetReviewRequest(null);
    setActiveLookup(null);
  }, []);

  const handleOpenGrammarNode = useCallback((nodeId?: string) => {
    setActiveTab('speaking');
    setIsQuizSessionActive(false);
    setActiveLookup(null);
    const nextSeq = ++bridgeSeqRef.current;
    setCommandGrammarNodeRequest({ nodeId, seq: nextSeq });
  }, []);

  const handleReviewSubsetWords = useCallback((wordList: string[], title?: string) => {
    const cleaned = Array.from(new Set(wordList.map((w) => w.trim()).filter(Boolean)));
    if (cleaned.length === 0) return;
    setActiveTab('review');
    setIsQuizSessionActive(false);
    setIsSpeakingViewportLocked(false);
    setActiveLookup(null);
    const nextSeq = ++bridgeSeqRef.current;
    setSubsetReviewRequest({ words: cleaned, title, seq: nextSeq });
  }, []);

  const handleBatchAddLookedUpWords = useCallback(
    async (wordList: string[], quizTitle: string, subject: string) => {
      const uniqueRaw = Array.from(new Set(wordList.map((w) => w.trim()).filter(Boolean)));
      if (uniqueRaw.length === 0) return;

      const model = translationStatus?.model || '';
      const cache = persistentCacheRef.current;
      const sourceQuiz = quizzes.find((q) => q.title === quizTitle);
      const findQuizSentenceForWord = (term: string): string => {
        if (!sourceQuiz) return '';
        const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!escaped) return '';
        const rx = new RegExp(`\\b${escaped}\\b`, 'i');
        for (const q of sourceQuiz.questions) {
          const candidates = [q.stem, ...(q.options || [])];
          for (const rawCandidate of candidates) {
            const cleaned = stripBasicMarkdown(rawCandidate || '').replace(/\s+/g, ' ').trim();
            if (!cleaned) continue;
            const enCount = (cleaned.match(/[A-Za-z]+/g) ?? []).length;
            if (enCount >= 6 && rx.test(cleaned)) {
              return cleaned;
            }
          }
        }
        return '';
      };

      if (model && cache && studyhubApi.isDesktopClient()) {
        const fallbackKeys = Array.from(
          new Set(
            uniqueRaw
              .map((w) => normalizeWordKey(w))
              .filter(Boolean)
              .map((wk) => translationWordFallbackCacheKey(model, wk)),
          ),
        );
        if (fallbackKeys.length > 0) {
          try {
            const fetched = await studyhubApi.lookupTranslationCacheKeys(fallbackKeys);
            if (Object.keys(fetched).length > 0) {
              cache.importEntries(fetched);
            }
          } catch {
            // 忽略桌面端缓存水合失败
          }
        }
      }

      const addedKeys = new Set<string>();
      let latestWords: VocabEntry[] | null = null;
      let addedCount = 0;

      for (const rawWord of uniqueRaw) {
        if (findVocabEntryForWord(rawWord, vocabLookupMap)) continue;
        const rawKey = normalizeWordKey(rawWord);
        if (!rawKey || addedKeys.has(rawKey)) continue;

        let localRes: LookupResult | null = null;
        try {
          localRes = await studyhubApi.lookup(rawWord, {
            glossary: sourceQuiz?.glossary,
          });
        } catch {
          localRes = null;
        }

        const candidateWord = (localRes?.word || rawWord).trim();
        const candidateKey = normalizeWordKey(candidateWord);
        if (
          !candidateKey ||
          addedKeys.has(candidateKey) ||
          findVocabEntryForWord(candidateWord, vocabLookupMap)
        ) {
          continue;
        }

        const cachedFallback =
          model && cache
            ? cache.getWordFallback(model, candidateKey) ?? cache.getWordFallback(model, rawKey)
            : undefined;

        let merged: LookupResult | null = localRes;
        if (cachedFallback && !isCorruptedLookupResult(cachedFallback)) {
          merged = localRes ? mergeLookupEnrichment(localRes, cachedFallback) : cachedFallback;
        }

        const quizContext =
          findQuizSentenceForWord(rawWord) ||
          (candidateWord !== rawWord ? findQuizSentenceForWord(candidateWord) : '');

        if ((!merged || !merged.meaning_zh.trim()) && translationStatus?.configured) {
          try {
            const apiRes = await studyhubApi.translateWord({
              surface: rawWord,
              sentence: quizContext || undefined,
              subject,
            });
            if (!isCorruptedLookupResult(apiRes)) {
              merged = merged ? mergeLookupEnrichment(merged, apiRes) : apiRes;
            }
          } catch {
            // 离线或接口异常时保留已有释义
          }
        }

        const finalWord = (merged?.word || candidateWord || rawWord).trim();
        const finalKey = normalizeWordKey(finalWord);
        if (
          !finalKey ||
          addedKeys.has(finalKey) ||
          findVocabEntryForWord(finalWord, vocabLookupMap)
        ) {
          continue;
        }

        const hasAiData = Boolean(
          merged &&
            !isCorruptedLookupResult(merged) &&
            (merged.source === 'api' ||
              merged.context_zh?.trim() ||
              merged.plain_zh?.trim() ||
              (merged.synonyms && merged.synonyms.length > 0)),
        );

        try {
          const saved = await studyhubApi.addVocab({
            word: finalWord,
            meaning_zh: merged?.meaning_zh?.trim() || '',
            phonetic: merged?.phonetic?.trim() || '',
            pos: merged?.pos?.trim() || '',
            context: quizContext || merged?.example_en?.trim() || '',
            source: quizTitle || '测验查词',
            subject: subject || '未分类',
            ...(hasAiData && merged
              ? { ai_cache: vocabAiCacheFromLookup(merged, model) }
              : {}),
          });
          addedKeys.add(rawKey);
          addedKeys.add(candidateKey);
          addedKeys.add(finalKey);
          latestWords = saved.vocab.words;
          if (saved.isNew) {
            addedCount += 1;
          }
        } catch {
          // 单个词条失败不中断其余批量收录
        }
      }

      if (latestWords) {
        setWords(latestWords);
        setVocabAliasTick((t) => t + 1);
        void studyhubApi.getStatus().then(setFolderStatus).catch(() => {});
        if (addedCount > 0) {
          setLiveBanner(`已批量收录 ${addedCount} 个生词到单词库`);
        }
      }
    },
    [quizzes, vocabLookupMap, translationStatus?.configured, translationStatus?.model],
  );

  const lockQuizViewport =
    activeTab === 'quiz' &&
    isQuizSessionActive &&
    preferences.quizLayoutMode === 'fill' &&
    !loading;
  const lockDesktopReviewViewport =
    (activeTab === 'review' || (activeTab === 'speaking' && isSpeakingViewportLocked)) && !loading;

  const handleWordClickStable = useCallback(
    (payload: WordClickPayload) => {
      void handleWordClick(payload);
    },
    [handleWordClick],
  );

  const isPinnedLookupOpen = activeLookup?.openedBy === 'click';

  const wordLookupBehavior = useMemo(
    () => ({
      triggerMode: preferences.wordLookupTrigger,
      isPinnedLookupOpen,
      onHoverScheduleClose: scheduleHoverClose,
      onHoverCancelClose: cancelHoverClose,
    }),
    [preferences.wordLookupTrigger, isPinnedLookupOpen, scheduleHoverClose, cancelHoverClose],
  );

  const activeTranslationModel = translationStatus?.model || '';
  const canAutoPreAnalyze = Boolean(
    translationStatus?.configured && !isDedicatedTranslationModel(activeTranslationModel),
  );

  const getBlockAnalysis = useCallback(
    (text: string): PageBlockAnalysis | undefined => {
      void pageAnalysisTick;
      if (!activeTranslationModel || !text) return undefined;
      const hit = pageAnalysisCacheRef.current?.get(activeTranslationModel, text);
      if (hit) return hit;

      if (studyhubApi.isDesktopClient() && hasAnalyzableEnglish(text)) {
        const key = pageAnalysisCacheKey(activeTranslationModel, text);
        if (
          !hydratedPageKeysRef.current.has(key) &&
          !hydratingPageKeysRef.current.has(key) &&
          !pendingHydratePageKeysRef.current.has(key)
        ) {
          pendingHydratePageKeysRef.current.add(key);
          if (!pageHydrateMicrotaskScheduledRef.current) {
            pageHydrateMicrotaskScheduledRef.current = true;
            queueMicrotask(() => {
              pageHydrateMicrotaskScheduledRef.current = false;
              const keysToFetch = Array.from(pendingHydratePageKeysRef.current);
              pendingHydratePageKeysRef.current.clear();
              if (keysToFetch.length === 0) return;
              for (const k of keysToFetch) {
                hydratingPageKeysRef.current.add(k);
              }
              void studyhubApi
                .getPageAnalysisCacheEntries(keysToFetch)
                .then((fetched) => {
                  for (const k of keysToFetch) {
                    hydratedPageKeysRef.current.add(k);
                  }
                  if (Object.keys(fetched).length > 0) {
                    pageAnalysisCacheRef.current?.importEntries(fetched);
                    setPageAnalysisTick((t) => t + 1);
                  }
                })
                .catch(() => {})
                .finally(() => {
                  for (const k of keysToFetch) {
                    hydratingPageKeysRef.current.delete(k);
                  }
                });
            });
          }
        }
      }
      return undefined;
    },
    [activeTranslationModel, pageAnalysisTick],
  );

  const isAnalyzingText = useCallback(
    (text: string): boolean => {
      void pageAnalysisTick;
      if (!activeTranslationModel || !text) return false;
      return inFlightPageKeysRef.current.has(pageAnalysisCacheKey(activeTranslationModel, text));
    },
    [activeTranslationModel, pageAnalysisTick],
  );

  const getAnalysisError = useCallback(
    (text: string): string | undefined => {
      void pageAnalysisTick;
      if (!activeTranslationModel || !text) return undefined;
      return pageErrorsRef.current.get(pageAnalysisCacheKey(activeTranslationModel, text));
    },
    [activeTranslationModel, pageAnalysisTick],
  );

  const requestPageAnalysis = useCallback(
    async (
      texts: string[],
      options?: { subject?: string; force?: boolean; silent?: boolean },
    ): Promise<void> => {
      const model = activeTranslationModel;
      const cache = pageAnalysisCacheRef.current;
      if (!cache || !model) return;

      const uniqueItems: Array<{ raw: string; key: string }> = [];
      const seenKeys = new Set<string>();
      for (const raw of texts) {
        if (!hasAnalyzableEnglish(raw)) continue;
        const key = pageAnalysisCacheKey(model, raw);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        uniqueItems.push({ raw, key });
      }
      if (uniqueItems.length === 0) return;

      if (!options?.force && studyhubApi.isDesktopClient()) {
        const toHydrate = uniqueItems.filter(
          (item) =>
            !cache.get(model, item.raw) && !hydratingPageKeysRef.current.has(item.key),
        );
        if (toHydrate.length > 0) {
          for (const item of toHydrate) {
            hydratingPageKeysRef.current.add(item.key);
          }
          try {
            const fetched = await studyhubApi.getPageAnalysisCacheEntries(
              toHydrate.map((item) => item.key),
            );
            for (const item of toHydrate) {
              hydratedPageKeysRef.current.add(item.key);
            }
            if (Object.keys(fetched).length > 0) {
              cache.importEntries(fetched);
              setPageAnalysisTick((t) => t + 1);
            }
          } catch {
            // 忽略批量按需水合失败
          } finally {
            for (const item of toHydrate) {
              hydratingPageKeysRef.current.delete(item.key);
            }
          }
        }
      }

      if (!canAutoPreAnalyze) return;
      if (!options?.force && !preferences.autoPreAnalyzePage) return;

      if (options?.force) {
        for (const item of uniqueItems) {
          cache.delete(model, item.raw);
          pageErrorsRef.current.delete(item.key);
          hydratedPageKeysRef.current.delete(item.key);
          if (studyhubApi.isDesktopClient()) {
            delete pendingPageUpsertsRef.current[item.key];
            void studyhubApi.deletePageAnalysisCacheEntry(item.key).catch(() => {});
          }
        }
      }

      const missing = uniqueItems.filter(
        (item) => !cache.get(model, item.raw) && !inFlightPageKeysRef.current.has(item.key),
      );
      if (missing.length === 0) return;

      for (const item of missing) {
        inFlightPageKeysRef.current.add(item.key);
        pageErrorsRef.current.delete(item.key);
      }
      if (!options?.silent) {
        setPageAnalysisTick((t) => t + 1);
      }

      const chunks = chunkBlocksForPageAnalysis(missing, 260, 2);
      const CONCURRENCY = 3;
      let cursor = 0;

      const runWorker = async () => {
        while (cursor < chunks.length) {
          const chunk = chunks[cursor++];
          if (!chunk || chunk.length === 0) continue;
          try {
            const res = await studyhubApi.analyzePageText({
              blocks: chunk.map((item, idx) => ({
                id: `b${idx}`,
                text: stripBasicMarkdown(item.raw),
              })),
              subject: options?.subject,
            });
            const byId = new Map(chunk.map((item, idx) => [`b${idx}`, item]));
            const batchSeeds: Array<{
              model: string;
              wordKey: string;
              sentence: string;
              result: LookupResult;
              overwrite: boolean;
            }> = [];
            for (const block of res.blocks || []) {
              const target = byId.get(block.id);
              if (!target) continue;
              const sanitized = sanitizePageBlockAnalysis(block, target.raw);
              cache.set(model, target.raw, sanitized);
              pageErrorsRef.current.delete(target.key);
              const seeds = buildCacheSeedsFromPageAnalysis(target.raw, sanitized);
              for (const s of seeds) {
                batchSeeds.push({
                  model,
                  wordKey: s.wordKey,
                  sentence: s.sentence,
                  result: s.result,
                  overwrite: Boolean(options?.force),
                });
              }
            }
            if (batchSeeds.length > 0) {
              persistentCacheRef.current?.setBatch(batchSeeds);
            }
          } catch (err) {
            if (!options?.silent) {
              const msg = extractErrorMessage(err, '页面预译失败');
              for (const item of chunk) {
                pageErrorsRef.current.set(item.key, msg);
              }
            }
          } finally {
            for (const item of chunk) {
              inFlightPageKeysRef.current.delete(item.key);
            }
            setPageAnalysisTick((t) => t + 1);
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, () => runWorker()),
      );
    },
    [canAutoPreAnalyze, preferences.autoPreAnalyzePage, activeTranslationModel],
  );

  const pageAnalysisContextValue = useMemo(
    () => ({
      getBlockAnalysis,
      requestPageAnalysis,
      isAnalyzingText,
      getAnalysisError,
      canAutoPreAnalyze,
      autoPreAnalyzeEnabled: preferences.autoPreAnalyzePage,
      showInlineGloss: preferences.showInlineGloss,
      onToggleInlineGloss: () =>
        updatePreferences({ showInlineGloss: !preferences.showInlineGloss }),
    }),
    [
      getBlockAnalysis,
      requestPageAnalysis,
      isAnalyzingText,
      getAnalysisError,
      canAutoPreAnalyze,
      preferences.autoPreAnalyzePage,
      preferences.showInlineGloss,
      updatePreferences,
    ],
  );

  const activeNavMeta = navItems.find((item) => item.id === activeTab) ?? navItems[0];
  const isModalOrPopoverBlocking =
    Boolean(activeLookup) || isUpdateModalOpen || isCommandPaletteOpen;

  return (
    <WordLookupBehaviorContext.Provider value={wordLookupBehavior}>
      <PageAnalysisContext.Provider value={pageAnalysisContextValue}>
        <div
          className={`flex bg-[var(--panelo-bg)] text-[var(--panelo-fg)] ${
            lockQuizViewport
              ? 'h-[100dvh] overflow-hidden lg:h-screen'
              : lockDesktopReviewViewport
                ? 'min-h-screen md:h-screen md:overflow-hidden'
                : 'min-h-screen'
          }`}
        >
      {/* 移动端顶部上下文标题栏（进入测验作答时隐藏以留出全屏空间） */}
      {!(activeTab === 'quiz' && isQuizSessionActive) && (
        <header className="fixed inset-x-0 top-0 z-30 border-b border-[var(--panelo-hairline)] bg-[var(--panelo-card)]/95 pt-[env(safe-area-inset-top,0px)] backdrop-blur-md lg:hidden">
          <div className="flex h-12 items-center justify-between px-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <StudyHubLogo size={24} />
              <span className="truncate text-[15px] font-semibold tracking-[-0.01em] text-[var(--panelo-fg)]">
                {activeNavMeta.label}
              </span>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="搜索测验、闪卡与操作"
                onClick={() => setIsCommandPaletteOpen(true)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
              >
                <Search className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="打开同步"
                onClick={() => openSyncModal('lan')}
                className="relative inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
              >
                {isMobileDevice ? <Camera className="h-4 w-4" /> : <Smartphone className="h-4 w-4" />}
                {isMobileDevice &&
                  !loading &&
                  quizzes.length === 0 &&
                  flashcards.length === 0 &&
                  words.length === 0 && (
                    <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[#4062e0] dark:bg-[#7498ff]" />
                  )}
              </button>
              <button
                type="button"
                aria-label={preferences.theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
                onClick={() =>
                  updatePreferences({ theme: preferences.theme === 'dark' ? 'light' : 'dark' })
                }
                className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
              >
                {preferences.theme === 'dark' ? (
                  <Sun className="h-4 w-4" />
                ) : (
                  <Moon className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
        </header>
      )}

      {/* 桌面端左侧可折叠主导航栏（移动端仅保留底部导航，不再弹出左侧抽屉） */}
      <aside
        aria-label="主导航"
        className={`hidden lg:sticky lg:top-0 lg:flex lg:h-screen lg:shrink-0 lg:flex-col lg:transition-[width] lg:duration-300 lg:ease-[cubic-bezier(0.77,0,0.175,1)] ${
          sidebarCollapsed ? 'lg:w-[68px]' : 'lg:w-[228px]'
        }`}
      >
        <div
          className={`flex px-3 ${
            sidebarCollapsed
              ? 'flex-col items-center gap-1.5 py-2.5'
              : 'h-14 items-center justify-between'
          }`}
        >
          {sidebarCollapsed ? (
            <StudyHubLogo size={26} />
          ) : (
            <div className="flex min-w-0 items-center gap-2.5 pl-1">
              <StudyHubLogo size={28} />
              <span className="truncate text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--panelo-fg)]">
                Joel Study Hub
              </span>
            </div>
          )}
          <button
            type="button"
            title={sidebarCollapsed ? '展开导航栏' : '收起导航栏'}
            aria-label={sidebarCollapsed ? '展开导航栏' : '收起导航栏'}
            onClick={toggleSidebarCollapsed}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        <nav className="flex-1 space-y-4 overflow-y-auto px-2.5 py-2">
          <div>
            {!sidebarCollapsed && (
              <p className="px-2.5 pb-1.5 text-[11px] font-medium tracking-wide text-[var(--panelo-fg-muted)]">
                学习空间
              </p>
            )}
            <div className="space-y-0.5">
              {navItems
                .filter((item) => item.id !== 'settings')
                .map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={sidebarCollapsed ? item.label : undefined}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => selectNav(item.id)}
                      className={`flex w-full items-center rounded-[10px] py-2 text-[13.5px] font-medium transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4062e0] ${
                        sidebarCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
                      } ${
                        isActive
                          ? 'bg-[var(--panelo-card)] font-semibold text-[var(--panelo-fg)] shadow-[var(--panelo-shadow-card)]'
                          : 'text-[var(--panelo-fg-muted)] hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon
                          className={`h-4 w-4 shrink-0 ${
                            isActive ? 'text-[#4062e0] dark:text-[#7498ff]' : ''
                          }`}
                        />
                        {!sidebarCollapsed && <span>{item.label}</span>}
                      </span>
                      {!sidebarCollapsed && typeof item.count === 'number' && item.count > 0 && (
                        <span
                          className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                            isActive
                              ? 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg)]'
                              : 'text-[var(--panelo-fg-muted)]'
                          }`}
                        >
                          {item.count}
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
          </div>

          <div>
            {!sidebarCollapsed && (
              <p className="px-2.5 pb-1.5 text-[11px] font-medium tracking-wide text-[var(--panelo-fg-muted)]">
                系统
              </p>
            )}
            <div className="space-y-0.5">
              {navItems
                .filter((item) => item.id === 'settings')
                .map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={sidebarCollapsed ? item.label : undefined}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => selectNav(item.id)}
                      className={`flex w-full items-center rounded-[10px] py-2 text-[13.5px] font-medium transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4062e0] ${
                        sidebarCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
                      } ${
                        isActive
                          ? 'bg-[var(--panelo-card)] font-semibold text-[var(--panelo-fg)] shadow-[var(--panelo-shadow-card)]'
                          : 'text-[var(--panelo-fg-muted)] hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon
                          className={`h-4 w-4 shrink-0 ${
                            isActive ? 'text-[#4062e0] dark:text-[#7498ff]' : ''
                          }`}
                        />
                        {!sidebarCollapsed && <span>{item.label}</span>}
                      </span>
                      {!sidebarCollapsed &&
                        (updateState?.phase === 'available' ||
                          updateState?.phase === 'downloaded' ||
                          updateState?.phase === 'installing') && (
                          <span
                            aria-label="发现新版本"
                            className="h-2 w-2 rounded-full bg-[#4062e0] dark:bg-[#7498ff]"
                          />
                        )}
                    </button>
                  );
                })}
            </div>
          </div>
        </nav>

        {/* 底部查词方式、扫码同步与 Panelo 双态主题切换 */}
        <div className="space-y-1 border-t border-[var(--panelo-hairline)] p-2.5">
          <button
            type="button"
            title={sidebarCollapsed ? '手机扫码同步' : undefined}
            onClick={() => openSyncModal('lan')}
            className={`flex w-full items-center rounded-[10px] py-2 text-[13px] font-medium text-[var(--panelo-fg-secondary)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)] whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4062e0] ${
              sidebarCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
            }`}
          >
            <span className="flex items-center gap-2.5">
              {isMobileDevice ? (
                <Camera className="h-4 w-4 shrink-0 text-[#4062e0] dark:text-[#7498ff]" />
              ) : (
                <Smartphone className="h-4 w-4 shrink-0 text-[#4062e0] dark:text-[#7498ff]" />
              )}
              {!sidebarCollapsed && <span>{isMobileDevice ? '扫码同步电脑' : '手机扫码同步'}</span>}
            </span>
            {!sidebarCollapsed && !isMobileDevice && (
              <span className="inline-flex h-2 w-2 rounded-full bg-emerald-500" title="局域网同步网关常驻运行中" />
            )}
          </button>

          <button
            type="button"
            title="切换鼠标指到自动翻译 / 点击单词显示"
            onClick={() =>
              updatePreferences({
                wordLookupTrigger:
                  preferences.wordLookupTrigger === 'hover' ? 'click' : 'hover',
              })
            }
            className={`flex w-full items-center rounded-[10px] py-2 text-[13px] font-medium text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)] whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4062e0] ${
              sidebarCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
            }`}
          >
            <span className="flex items-center gap-2.5">
              <MousePointerClick className="h-4 w-4 shrink-0" />
              {!sidebarCollapsed && (
                <span>
                  {preferences.wordLookupTrigger === 'hover'
                    ? '查词：指到即译'
                    : '查词：点击显示'}
                </span>
              )}
            </span>
          </button>

          {sidebarCollapsed ? (
            <button
              type="button"
              aria-label={preferences.theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
              onClick={() =>
                updatePreferences({ theme: preferences.theme === 'dark' ? 'light' : 'dark' })
              }
              className="flex w-full items-center justify-center rounded-[10px] py-2 text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
            >
              {preferences.theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          ) : (
            <div className="flex items-center justify-between rounded-[10px] bg-[var(--panelo-subtle)] p-1 ring-1 ring-[var(--panelo-hairline)]">
              <button
                type="button"
                onClick={() => updatePreferences({ theme: 'light' })}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-[7px] py-1 text-xs font-medium transition-all ${
                  preferences.theme === 'light'
                    ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                    : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                }`}
              >
                <Sun className="h-3.5 w-3.5" />
                <span>浅色</span>
              </button>
              <button
                type="button"
                onClick={() => updatePreferences({ theme: 'dark' })}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-[7px] py-1 text-xs font-medium transition-all ${
                  preferences.theme === 'dark'
                    ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                    : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                }`}
              >
                <Moon className="h-3.5 w-3.5" />
                <span>深色</span>
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* 右侧主内容区（桌面端作为 Panelo 圆角悬浮工作表） */}
      <main
        className={`min-w-0 flex-1 ${
          lockQuizViewport
            ? 'flex h-[100dvh] flex-col overflow-hidden px-3 pt-[calc(env(safe-area-inset-top,0px)+0.5rem)] pb-[calc(env(safe-area-inset-bottom,0px)+0.5rem)] sm:px-6 sm:pt-4 sm:pb-4 lg:my-2 lg:me-2 lg:h-[calc(100vh-16px)] lg:rounded-[16px] lg:bg-[var(--panelo-card)] lg:px-6 lg:pt-4 lg:pb-4 lg:shadow-[var(--panelo-shadow-sheet)]'
            : lockDesktopReviewViewport
              ? 'px-3.5 pt-[calc(env(safe-area-inset-top,0px)+3.5rem)] pb-[calc(env(safe-area-inset-bottom,0px)+4.75rem)] sm:px-6 sm:pt-16 md:flex md:h-screen md:flex-col md:overflow-hidden lg:my-2 lg:me-2 lg:h-[calc(100vh-16px)] lg:rounded-[16px] lg:bg-[var(--panelo-card)] lg:p-0 lg:shadow-[var(--panelo-shadow-sheet)]'
              : 'px-3.5 pt-[calc(env(safe-area-inset-top,0px)+3.5rem)] pb-[calc(env(safe-area-inset-bottom,0px)+4.75rem)] sm:px-6 sm:pt-16 lg:my-2 lg:me-2 lg:flex lg:min-h-[calc(100vh-16px)] lg:flex-col lg:rounded-[16px] lg:bg-[var(--panelo-card)] lg:p-0 lg:shadow-[var(--panelo-shadow-sheet)]'
        }`}
      >
        {/* 桌面端 52px 轻量化工作顶栏（非专注刷题时显示） */}
        {!lockQuizViewport && (
          <div className="hidden h-[52px] shrink-0 items-center justify-between border-b border-[var(--panelo-hairline)] px-6 lg:flex">
            <div className="flex items-center gap-2 text-[13px]">
              <span className="font-medium text-[var(--panelo-fg-muted)]">Joel Study Hub</span>
              <span className="text-[var(--panelo-fg-muted)]">/</span>
              <span className="font-semibold text-[var(--panelo-fg)]">{activeNavMeta.label}</span>
              {typeof activeNavMeta.count === 'number' && activeNavMeta.count > 0 && (
                <span className="rounded-md bg-[var(--panelo-subtle)] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--panelo-fg-muted)]">
                  {activeNavMeta.count}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setIsCommandPaletteOpen(true)}
                className="inline-flex h-8 w-64 items-center justify-between rounded-[10px] bg-[var(--panelo-subtle)] px-2.5 text-xs text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-hairline)] transition-colors hover:text-[var(--panelo-fg)]"
              >
                <span className="flex items-center gap-1.5 truncate">
                  <Search className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">搜索测验、闪卡或跳转…</span>
                </span>
                <kbd className="rounded bg-[var(--panelo-card)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-border)]">
                  Ctrl K
                </kbd>
              </button>
              <button
                type="button"
                onClick={() => openSyncModal('lan')}
                className="panelo-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-[10px] px-2.5 text-xs font-medium"
              >
                <Smartphone className="h-3.5 w-3.5 text-[#4062e0] dark:text-[#7498ff]" />
                <span>同步</span>
              </button>
            </div>
          </div>
        )}

        <div
          className={
            lockQuizViewport
              ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
              : lockDesktopReviewViewport
                ? 'md:flex md:min-h-0 md:flex-1 md:flex-col md:overflow-hidden lg:px-7 lg:py-4'
                : 'lg:flex-1 lg:px-8 lg:py-6'
          }
        >
        {isMobileDevice &&
          !loading &&
          quizzes.length === 0 &&
          flashcards.length === 0 &&
          words.length === 0 && (
            <div className="mx-auto mb-5 flex max-w-5xl flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-100">
              <div className="min-w-0 flex-1">
                <div className="font-semibold">手机端暂无学习资料</div>
                <div className="text-xs text-blue-700 dark:text-blue-300">
                  可直接导入电脑导出的 <span className="font-mono">.studyhub.gz</span> 同步包，或连接同一 Wi-Fi 扫码同步全部测验、闪卡与单词库。
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => openSyncModal('file')}
                  className="rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 dark:bg-blue-500"
                >
                  导入同步包
                </button>
                <button
                  type="button"
                  onClick={() => openSyncModal('lan')}
                  className="rounded-lg border border-blue-300 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50 dark:border-blue-700 dark:bg-slate-900 dark:text-blue-300"
                >
                  扫码同步
                </button>
              </div>
            </div>
          )}
        {liveBanner && (
          <div
            role="status"
            className={`mx-auto flex max-w-5xl shrink-0 items-center justify-between rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/50 dark:text-blue-200 ${
              lockQuizViewport || lockDesktopReviewViewport ? 'mb-2.5' : 'mb-6'
            }`}
          >
            <span>{liveBanner}</span>
            <button
              type="button"
              onClick={() => setLiveBanner('')}
              aria-label="关闭同步通知"
              className="ml-4 text-blue-600 hover:text-blue-900 dark:text-blue-300"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {loadError && (
          <div
            role="alert"
            className={`mx-auto flex max-w-5xl shrink-0 items-center justify-between gap-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-200 ${
              lockQuizViewport || lockDesktopReviewViewport ? 'mb-2.5' : 'mb-6'
            }`}
          >
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="shrink-0 rounded-md bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700"
            >
              重试
            </button>
          </div>
        )}

        {loading ? (
          <div className="mx-auto max-w-4xl space-y-4">
            <div className="h-8 w-48 animate-pulse rounded-lg bg-slate-200 dark:bg-slate-800" />
            <div className="h-32 w-full animate-pulse rounded-xl bg-slate-200 dark:bg-slate-800" />
            <div className="h-32 w-full animate-pulse rounded-xl bg-slate-200 dark:bg-slate-800" />
          </div>
        ) : (
          <>
            {activeTab === 'quiz' && (
              <QuizView
                quizzes={quizzes}
                results={results}
                quizProgress={quizProgress.entries}
                vocabLookupMap={vocabLookupMap}
                fontScale={preferences.fontScale}
                wordLookupTrigger={preferences.wordLookupTrigger}
                quizSafeAnswerMode={preferences.quizSafeAnswerMode}
                quizAutoAdvance={preferences.quizAutoAdvance}
                quizShuffleQuestions={preferences.quizShuffleQuestions}
                quizShuffleOptions={preferences.quizShuffleOptions}
                quizLayoutMode={preferences.quizLayoutMode}
                quizShowPhraseUnderline={preferences.quizShowPhraseUnderline}
                quizShowVocabHighlight={preferences.quizShowVocabHighlight}
                isCompactViewport={isCompactViewport}
                onActiveQuizSessionChange={setIsQuizSessionActive}
                onUpdatePreferences={updatePreferences}
                isPopoverOpen={isModalOrPopoverBlocking}
                externalLaunchQuiz={commandQuizRequest}
                onWordClick={handleWordClickStable}
                onSaveResult={handleSaveResult}
                onUpdateQuizProgress={handleUpdateQuizProgress}
                onOpenGrammarNode={handleOpenGrammarNode}
                onBatchAddLookedUpWords={handleBatchAddLookedUpWords}
                onReviewSubsetWords={handleReviewSubsetWords}
              />
            )}

            {activeTab === 'flashcards' && (
              <FlashcardsView
                decks={flashcards}
                vocabLookupMap={vocabLookupMap}
                fontScale={preferences.fontScale}
                isPopoverOpen={isModalOrPopoverBlocking}
                externalLaunchDeck={commandDeckRequest}
                onWordClick={handleWordClickStable}
                onOpenGrammarNode={handleOpenGrammarNode}
              />
            )}

            {activeTab === 'speaking' && (
              <SpeakingLabView
                speakingBank={speakingBank}
                words={words}
                vocabLookupMap={vocabLookupMap}
                fontScale={preferences.fontScale}
                speechAccent={preferences.speechAccent}
                speechRate={preferences.speechRate}
                speechEngine={preferences.speechEngine}
                canUseAiCoach={canAutoPreAnalyze}
                translationConfigured={Boolean(translationStatus?.configured)}
                isPopoverOpen={isModalOrPopoverBlocking}
                externalLaunchNode={commandGrammarNodeRequest}
                onSaveSpeakingBank={handleSaveSpeakingBank}
                onCoachSpeaking={(input) => studyhubApi.coachSpeaking(input)}
                onGenerateDrills={(input) => studyhubApi.generateSpeakingDrills(input)}
                onCheckGrammarSentence={(input) => studyhubApi.checkGrammarSentence(input)}
                onGenerateGrammarDrills={(input) => studyhubApi.generateGrammarDrills(input)}
                onLockViewportChange={setIsSpeakingViewportLocked}
                onWordClick={handleWordClickStable}
              />
            )}

            {activeTab === 'vocab' && (
              <VocabView
                words={words}
                vocabLookupMap={vocabLookupMap}
                knownSubjects={knownSubjects}
                translationConfigured={Boolean(translationStatus?.configured)}
                translationModel={translationStatus?.model}
                autoTranslatingWordId={autoTranslatingWordId}
                speechAccent={preferences.speechAccent}
                speechRate={preferences.speechRate}
                speechEngine={preferences.speechEngine}
                onWordClick={handleWordClickStable}
                onLookupAndTranslate={handleLookupAndTranslate}
                onAddVocab={handleAddVocab}
                onUpdateWord={handleUpdateWord}
                onDeleteWord={handleDeleteWord}
              />
            )}

            {activeTab === 'review' && (
              <ReviewView
                words={words}
                vocabLookupMap={vocabLookupMap}
                fontScale={preferences.fontScale}
                speechAccent={preferences.speechAccent}
                speechRate={preferences.speechRate}
                speechEngine={preferences.speechEngine}
                isPopoverOpen={isModalOrPopoverBlocking}
                canGenerateSynonymCard={canAutoPreAnalyze}
                translationConfigured={Boolean(translationStatus?.configured)}
                dueGrammarCount={dueGrammarCount}
                externalSubsetReview={subsetReviewRequest}
                onGenerateSynonymCard={handleGenerateSynonymCard}
                onRecordReview={handleRecordReview}
                onMarkWordStatus={(id, status) => handleUpdateWord(id, { status })}
                onWordClick={handleWordClickStable}
                onNavigateVocab={() => selectNav('vocab')}
                onOpenGrammarNode={handleOpenGrammarNode}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsView
                status={folderStatus}
                translationStatus={translationStatus}
                results={results}
                preferences={preferences}
                isDesktopClient={studyhubApi.isDesktopClient()}
                isMobile={isMobileDevice}
                updateState={updateState}
                onOpenSyncModal={openSyncModal}
                onCheckForUpdates={async () => {
                  const next = await studyhubApi.checkForUpdates();
                  setUpdateState(next);
                }}
                onDownloadUpdate={async () => {
                  const next = await studyhubApi.downloadUpdate();
                  setUpdateState(next);
                }}
                onQuitAndInstall={() => studyhubApi.quitAndInstall()}
                onOpenReleasesPage={() => studyhubApi.openReleasesPage()}
                onOpenUpdateDownloadUrl={() => studyhubApi.openUpdateDownloadUrl()}
                onUpdatePreferences={updatePreferences}
                onChangeDataDir={handleChangeDataDir}
                onPickDataDir={async () => {
                  const res = await studyhubApi.pickDataDir();
                  if (!res.canceled && res.status) {
                    setFolderStatus(res.status);
                    resetClientCacheState();
                    await refreshAll();
                  }
                }}
                onOpenDataDir={() => studyhubApi.openDataDir()}
                onImportInbox={handleImportInbox}
                onImportDictCsv={handleImportDictCsv}
                onSaveTranslationConfig={handleSaveTranslationConfig}
                onSelectTranslationProfile={handleSelectTranslationProfile}
                onDeleteTranslationProfile={handleDeleteTranslationProfile}
                onFetchTranslationModels={handleFetchTranslationModels}
                onTestTranslate={(payload) => studyhubApi.translateWord(payload)}
              />
            )}
          </>
        )}
        </div>
      </main>

      {/* 全局划词朗读/翻译浮动工具条 */}
      <SelectionToolbar
        speechAccent={preferences.speechAccent}
        speechRate={preferences.speechRate}
        speechEngine={preferences.speechEngine}
        onTranslateSelection={handleWordClickStable}
      />

      {/* 全局查词翻译悬浮卡片 */}
      <WordLookupPopover
        lookup={activeLookup}
        existingEntry={existingPopoverEntry}
        vocabLookupMap={vocabLookupMap}
        translationConfigured={Boolean(translationStatus?.configured)}
        translationModel={translationStatus?.model}
        speechAccent={preferences.speechAccent}
        speechRate={preferences.speechRate}
        speechEngine={preferences.speechEngine}
        onToggleAccent={() => {
          const nextAccent = preferences.speechAccent === 'en-GB' ? 'en-US' : 'en-GB';
          const lockedAccent = getAccentForNeuralVoice(preferences.speechNeuralVoice);
          if (
            preferences.speechEngine === 'edge_neural' &&
            lockedAccent &&
            lockedAccent !== nextAccent
          ) {
            updatePreferences({ speechAccent: nextAccent, speechNeuralVoice: '' });
          } else {
            updatePreferences({ speechAccent: nextAccent });
          }
        }}
        onRequestApiTranslate={handleRequestApiTranslate}
        onSelectSynonym={(synonym) => {
          if (!activeLookup) return;
          void handleWordClick({
            surface: synonym,
            sentence: activeLookup.sentence,
            anchorRect: activeLookup.anchorRect,
            source: activeLookup.source,
            subject: activeLookup.subject,
            trigger: 'click',
          });
        }}
        onLookupPhraseWord={(word) => {
          if (!activeLookup) return;
          const fallbackOrigin: OriginPhraseContext | undefined =
            activeLookup.originPhrase ??
            (activeLookup.result && extractPhraseWords(activeLookup.result.word).length >= 2
              ? {
                  text: activeLookup.result.word,
                  surface: activeLookup.result.surface || activeLookup.result.word,
                  words: extractPhraseWords(activeLookup.result.word),
                }
              : undefined);
          void handleWordClick({
            surface: word,
            sentence: activeLookup.sentence,
            anchorRect: activeLookup.anchorRect,
            glossary: activeLookup.glossary,
            blockAnalysis: activeLookup.blockAnalysis,
            blockText: activeLookup.blockText,
            originPhrase: fallbackOrigin,
            source: activeLookup.source,
            subject: activeLookup.subject,
            trigger: 'click',
          });
        }}
        onReturnOriginPhrase={() => {
          if (!activeLookup?.originPhrase) return;
          const origin = activeLookup.originPhrase;
          void handleWordClick({
            surface: origin.surface,
            matchedGlossaryKey: origin.glossaryKey,
            matchedPhraseKey: origin.phraseKey,
            sentence: activeLookup.sentence,
            anchorRect: activeLookup.anchorRect,
            glossary: activeLookup.glossary,
            blockAnalysis: activeLookup.blockAnalysis,
            blockText: activeLookup.blockText,
            originPhrase: origin,
            source: activeLookup.source,
            subject: activeLookup.subject,
            trigger: 'click',
          });
        }}
        onAddVocab={handleAddVocab}
        onUpdateExistingMeaning={(id, meaningZh) =>
          handleUpdateWord(id, { meaning_zh: meaningZh })
        }
        onToggleWordStatus={(id, status) => handleUpdateWord(id, { status })}
        onClose={() => {
          cancelHoverClose();
          setActiveLookup(null);
        }}
        onMouseEnter={cancelHoverClose}
        onMouseLeave={scheduleHoverClose}
      />

      {/* 强制更新弹窗（无关闭按钮、无遮罩点击关闭；下载校验后自动重启，失败时仅提供强制重启按钮） */}
      {isUpdateModalOpen && updateState && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="studyhub-update-modal-title"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md space-y-5 rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-[#131C31]">
            <div className="flex items-start gap-3.5">
              <div
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-white ${
                  updateState.phase === 'downloading'
                    ? 'bg-blue-600 dark:bg-blue-500'
                    : 'bg-emerald-600 dark:bg-emerald-500'
                }`}
              >
                {updateState.phase === 'downloading' ? (
                  <Download className="h-5 w-5" />
                ) : updateState.phase === 'installing' || updateRestartBusy ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <RotateCw className="h-5 w-5" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <h2
                  id="studyhub-update-modal-title"
                  className="text-lg font-bold text-slate-900 dark:text-slate-50"
                >
                  {updateState.phase === 'downloading'
                    ? `正在更新至 v${updateState.latestVersion ?? ''}`
                    : updateState.phase === 'installing'
                      ? `正在自动重启并安装 v${updateState.latestVersion ?? ''}`
                      : `更新已就绪 (v${updateState.latestVersion ?? ''})`}
                </h2>
                <p className="mt-1 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  {updateState.phase === 'downloading'
                    ? '下载并完成 SHA-256 校验后将自动重启安装，无需额外点击，请稍候…'
                    : updateState.phase === 'installing'
                      ? '安装包已通过 SHA-256 校验，程序即将自动关闭并重新启动…'
                      : updateState.message ||
                        '安装包已准备就绪，请点击下方按钮立即重启并完成更新。'}
                </p>
              </div>
            </div>

            {updateState.phase === 'downloading' && (
              <div className="space-y-2">
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    className="h-full rounded-full bg-blue-600 transition-[width] duration-200 dark:bg-blue-500"
                    style={{
                      width: `${Math.min(100, Math.max(0, updateState.percent ?? 0))}%`,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  <span>
                    {updateState.percent ?? 0}%
                    {typeof updateState.transferred === 'number' &&
                      typeof updateState.total === 'number' &&
                      updateState.total > 0 && (
                        <>
                          {' · '}
                          {(updateState.transferred / (1024 * 1024)).toFixed(1)} /{' '}
                          {(updateState.total / (1024 * 1024)).toFixed(1)} MB
                        </>
                      )}
                  </span>
                  {typeof updateState.bytesPerSecond === 'number' &&
                    updateState.bytesPerSecond > 0 && (
                      <span>{(updateState.bytesPerSecond / (1024 * 1024)).toFixed(2)} MB/s</span>
                    )}
                </div>
              </div>
            )}

            {updateState.phase === 'installing' && (
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-emerald-100 dark:bg-emerald-950/60">
                <div className="h-full w-full rounded-full bg-emerald-600 dark:bg-emerald-500" />
              </div>
            )}

            {updateState.phase === 'downloaded' && (
              <div className="space-y-3">
                {updateRestartError && (
                  <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
                    {updateRestartError}
                  </p>
                )}
                <button
                  type="button"
                  disabled={updateRestartBusy}
                  onClick={() => {
                    setUpdateRestartError('');
                    setUpdateRestartBusy(true);
                    void studyhubApi
                      .quitAndInstall()
                      .then((res) => {
                        if (!res.ok) {
                          setUpdateRestartBusy(false);
                          setUpdateRestartError(res.error || '重启失败，请重试');
                        }
                      })
                      .catch((err) => {
                        setUpdateRestartBusy(false);
                        setUpdateRestartError(extractErrorMessage(err, '重启失败，请重试'));
                      });
                  }}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-60 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                >
                  {updateRestartBusy ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                  ) : (
                    <RotateCw className="h-4 w-4 shrink-0" />
                  )}
                  <span>
                    {updateRestartBusy
                      ? '正在重启并安装…'
                      : `立即重启并安装 v${updateState.latestVersion ?? ''}`}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {/* 移动端底部导航栏（做题时隐藏以留出全屏作答空间） */}
      {!(activeTab === 'quiz' && isQuizSessionActive) && (
        <nav
          aria-label="移动端底部导航"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--panelo-hairline)] bg-[var(--panelo-card)]/95 px-2 pt-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+0.375rem)] backdrop-blur-md lg:hidden"
        >
          <div className="flex items-center justify-around gap-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => selectNav(item.id)}
                  className={`relative flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-[10px] py-1.5 text-[11px] transition-colors ${
                    isActive
                      ? 'bg-[var(--panelo-subtle)] font-semibold text-[var(--panelo-fg)]'
                      : 'font-medium text-[var(--panelo-fg-muted)]'
                  }`}
                >
                  <span className="relative">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        isActive ? 'text-[#4062e0] dark:text-[#7498ff]' : ''
                      }`}
                    />
                    {((item.id === 'review' && dueReviewCount > 0) ||
                      (item.id === 'speaking' && dueGrammarCount > 0)) && (
                      <span className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-[#4062e0] dark:bg-[#7498ff]" />
                    )}
                  </span>
                  <span className="truncate">{item.mobileLabel || item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      {/* 全局快捷跳转命令面板 */}
      <PaneloCommandPalette
        open={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        quizzes={quizzes}
        flashcards={flashcards}
        words={words}
        grammarNodes={GRAMMAR_NODES}
        theme={preferences.theme}
        onSelectTab={(tab) => selectNav(tab)}
        onSelectQuiz={(quizId) => {
          selectNav('quiz');
          setCommandQuizRequest({ quizId, seq: Date.now() });
        }}
        onSelectFlashcardDeck={(deckId) => {
          selectNav('flashcards');
          setCommandDeckRequest({ deckId, seq: Date.now() });
        }}
        onSelectGrammarNode={handleOpenGrammarNode}
        onOpenSync={() => openSyncModal('lan')}
        onToggleTheme={() =>
          updatePreferences({ theme: preferences.theme === 'dark' ? 'light' : 'dark' })
        }
      />

      {/* 电脑 ↔ 手机局域网扫码同步弹窗 */}
      <SyncModal
        open={isSyncModalOpen}
        isMobile={isMobileDevice}
        initialTab={syncModalTab}
        preferences={preferences}
        onClose={() => setIsSyncModalOpen(false)}
        onSyncSuccess={(report: SyncExchangeReport) => {
          if (report.preferencesJson) {
            setPreferences((prev) =>
              mergeSyncedPreferences(prev, report.preferencesJson, isMobileDevice),
            );
          }
          setLiveBanner(report.summary);
          void refreshAll();
        }}
      />

      </div>
      </PageAnalysisContext.Provider>
    </WordLookupBehaviorContext.Provider>
  );
}
