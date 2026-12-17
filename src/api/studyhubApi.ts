/**
 * StudyHub 前端数据访问层
 * - 在 Windows Tauri v2 桌面客户端中：100% 走原生 Rust IPC（@tauri-apps/api invoke / listen），零 localhost、零 HTTP 端口
 * - 在云端浏览器预览环境降级时：自动回退到 /api/* 与 SSE，保持在线预览可用
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AnalyzePageInput,
  AnalyzePageResult,
  AppUpdateState,
  CheckGrammarSentenceInput,
  CheckGrammarSentenceResult,
  FetchModelsInput,
  FetchModelsResult,
  FlashcardDeckFile,
  FolderStatus,
  GenerateGrammarDrillsInput,
  GenerateGrammarDrillsResult,
  GenerateSpeakingDrillsInput,
  GenerateSpeakingDrillsResult,
  GenerateSynonymCardInput,
  LookupResult,
  PageBlockAnalysis,
  ProbeSyncPeerInput,
  QuizFile,
  QuizProgressFile,
  QuizResultFile,
  SaveTranslationConfigInput,
  SpeakingBankFile,
  SpeakingCoachEvaluation,
  SpeakingCoachInput,
  StartSyncServerInput,
  SyncExchangeReport,
  SyncPeerInfo,
  SyncServerInfo,
  SyncWithPeerInput,
  TranslateWordInput,
  TranslationApiStatus,
  TtsAudioInput,
  TtsAudioResult,
  VocabAiCache,
  VocabEntry,
  VocabFile,
  VocabStatus,
  VocabSynonymCardCache,
  ExportSyncPackageInput,
  ExportSyncPackageFileResult,
  ExportSyncPackageBytesResult,
  ImportSyncPackageInput,
} from '../types/studyhub';
import { lookupWord as localLookupWord } from '../lib/dictionary';

export interface StudyHubEventPayload {
  type?:
    | 'vocab_updated'
    | 'quizzes_updated'
    | 'flashcards_updated'
    | 'inbox_merged'
    | 'dict_updated'
    | 'results_updated'
    | 'sync_completed';
  message?: string;
  addedCount?: number;
}

export interface TranslationAlias {
  surface: string;
  word: string;
}

function isTauriDesktop(): boolean {
  try {
    return typeof window !== 'undefined' && isTauri();
  } catch {
    return false;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`;
    try {
      const errBody = await res.json();
      if (errBody?.error) msg = errBody.error;
    } catch {
      // 忽略非 JSON 错误体
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const studyhubApi = {
  isDesktopClient(): boolean {
    return isTauriDesktop();
  },

  getStatus(): Promise<FolderStatus> {
    if (isTauriDesktop()) return invoke<FolderStatus>('get_status');
    return requestJson<FolderStatus>('/api/status');
  },

  setDataDir(dataDir: string): Promise<FolderStatus> {
    if (isTauriDesktop()) return invoke<FolderStatus>('set_data_dir', { dataDir });
    return requestJson<FolderStatus>('/api/settings/data-dir', {
      method: 'POST',
      body: JSON.stringify({ dataDir }),
    });
  },

  async pickDataDir(): Promise<{ canceled: boolean; status?: FolderStatus }> {
    if (isTauriDesktop()) {
      return invoke<{ canceled: boolean; status?: FolderStatus }>('pick_data_dir');
    }
    return { canceled: true };
  },

  async openDataDir(): Promise<{ ok: boolean; error?: string }> {
    if (isTauriDesktop()) return invoke<{ ok: boolean; error?: string }>('open_data_dir');
    return { ok: false, error: '仅桌面客户端支持直接打开系统资源管理器' };
  },

  getVocab(): Promise<VocabFile> {
    if (isTauriDesktop()) return invoke<VocabFile>('get_vocab');
    return requestJson<VocabFile>('/api/vocab');
  },

  addVocab(payload: {
    word: string;
    meaning_zh: string;
    phonetic?: string;
    pos?: string;
    context?: string;
    source?: string;
    subject?: string;
    ai_cache?: VocabAiCache;
  }): Promise<{ entry: VocabEntry; isNew: boolean; vocab: VocabFile }> {
    if (isTauriDesktop()) {
      return invoke<{ entry: VocabEntry; isNew: boolean; vocab: VocabFile }>('add_vocab', {
        payload,
      });
    }
    return requestJson('/api/vocab', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateVocab(
    id: string,
    patch: {
      word?: string;
      meaning_zh?: string;
      phonetic?: string;
      pos?: string;
      status?: VocabStatus;
      subject?: string;
      context?: string;
      ai_cache?: VocabAiCache;
      clear_ai_cache?: boolean;
    },
  ): Promise<VocabFile> {
    if (isTauriDesktop()) return invoke<VocabFile>('update_vocab', { id, patch });
    return requestJson<VocabFile>(`/api/vocab/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  deleteVocab(id: string): Promise<VocabFile> {
    if (isTauriDesktop()) return invoke<VocabFile>('delete_vocab', { id });
    return requestJson<VocabFile>(`/api/vocab/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  recordReview(id: string, remembered: boolean): Promise<VocabFile> {
    if (isTauriDesktop()) return invoke<VocabFile>('record_review', { id, remembered });
    return requestJson<VocabFile>(`/api/vocab/review/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ remembered }),
    });
  },

  exportMarkdown(): Promise<{ markdown: string; path: string }> {
    if (isTauriDesktop()) return invoke<{ markdown: string; path: string }>('export_markdown');
    return requestJson('/api/vocab/export-markdown');
  },

  importInbox(
    filename: string,
    data: { words: unknown[] },
  ): Promise<{ addedCount: number; vocab: VocabFile }> {
    if (isTauriDesktop()) {
      return invoke<{ addedCount: number; vocab: VocabFile }>('import_inbox', {
        filename,
        data,
      });
    }
    return requestJson('/api/inbox/import', {
      method: 'POST',
      body: JSON.stringify({ filename, data }),
    });
  },

  getQuizzes(): Promise<{ quizzes: QuizFile[] }> {
    if (isTauriDesktop()) return invoke<{ quizzes: QuizFile[] }>('get_quizzes');
    return requestJson('/api/quizzes');
  },

  getFlashcards(): Promise<{ decks: FlashcardDeckFile[] }> {
    if (isTauriDesktop()) return invoke<{ decks: FlashcardDeckFile[] }>('get_flashcards');
    return requestJson('/api/flashcards');
  },

  importQuiz(filename: string, quiz: QuizFile): Promise<{ quiz: QuizFile; quizzes: QuizFile[] }> {
    if (isTauriDesktop()) {
      return invoke<{ quiz: QuizFile; quizzes: QuizFile[] }>('import_quiz', {
        filename,
        quiz,
      });
    }
    return requestJson('/api/quizzes/import', {
      method: 'POST',
      body: JSON.stringify({ filename, quiz }),
    });
  },

  getResults(): Promise<{ results: QuizResultFile[] }> {
    if (isTauriDesktop()) return invoke<{ results: QuizResultFile[] }>('get_results');
    return requestJson('/api/results');
  },

  saveResult(filename: string, result: QuizResultFile): Promise<{ result: QuizResultFile }> {
    if (isTauriDesktop()) {
      return invoke<{ result: QuizResultFile }>('save_result', { filename, result });
    }
    return requestJson('/api/results', {
      method: 'POST',
      body: JSON.stringify({ filename, result }),
    });
  },

  async lookup(
    surface: string,
    options: { glossary?: Record<string, string>; matchedGlossaryKey?: string } = {},
  ): Promise<LookupResult> {
    if (isTauriDesktop()) {
      return invoke<LookupResult>('lookup_word_cmd', { surface, options });
    }
    try {
      return await requestJson<LookupResult>('/api/dict/lookup', {
        method: 'POST',
        body: JSON.stringify({
          surface,
          glossary: options.glossary,
          matchedGlossaryKey: options.matchedGlossaryKey,
        }),
      });
    } catch {
      return localLookupWord(surface, options);
    }
  },

  importDictCsv(filename: string, content: string): Promise<FolderStatus> {
    if (isTauriDesktop()) {
      return invoke<FolderStatus>('import_dict_csv', { filename, content });
    }
    return requestJson('/api/dict/import-csv', {
      method: 'POST',
      body: JSON.stringify({ filename, content }),
    });
  },

  async getTranslationStatus(): Promise<TranslationApiStatus> {
    if (isTauriDesktop()) {
      return invoke<TranslationApiStatus>('get_translation_status');
    }
    try {
      return await requestJson<TranslationApiStatus>('/api/translate/status');
    } catch {
      return {
        configured: false,
        baseUrl: '',
        model: '',
        endpointHost: '',
        hasApiKey: false,
      };
    }
  },

  saveTranslationConfig(input: SaveTranslationConfigInput): Promise<TranslationApiStatus> {
    if (isTauriDesktop()) {
      return invoke<TranslationApiStatus>('save_translation_config', { input });
    }
    return requestJson<TranslationApiStatus>('/api/translate/config', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  selectTranslationProfile(profileId: string): Promise<TranslationApiStatus> {
    if (isTauriDesktop()) {
      return invoke<TranslationApiStatus>('select_translation_profile', { profileId });
    }
    return requestJson<TranslationApiStatus>('/api/translate/profiles/select', {
      method: 'POST',
      body: JSON.stringify({ profileId }),
    });
  },

  deleteTranslationProfile(profileId: string): Promise<TranslationApiStatus> {
    if (isTauriDesktop()) {
      return invoke<TranslationApiStatus>('delete_translation_profile', { profileId });
    }
    return requestJson<TranslationApiStatus>(
      `/api/translate/profiles/${encodeURIComponent(profileId)}`,
      { method: 'DELETE' },
    );
  },

  fetchTranslationModels(input: FetchModelsInput = {}): Promise<FetchModelsResult> {
    if (isTauriDesktop()) {
      return invoke<FetchModelsResult>('fetch_translation_models', { input });
    }
    return requestJson<FetchModelsResult>('/api/translate/models', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  translateWord(input: TranslateWordInput): Promise<LookupResult> {
    if (isTauriDesktop()) {
      return invoke<LookupResult>('translate_word_cmd', { input });
    }
    return requestJson<LookupResult>('/api/dict/translate', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  analyzePageText(input: AnalyzePageInput): Promise<AnalyzePageResult> {
    if (isTauriDesktop()) {
      return invoke<AnalyzePageResult>('analyze_page_text_cmd', { input });
    }
    return requestJson<AnalyzePageResult>('/api/dict/analyze-page', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  generateSynonymCard(input: GenerateSynonymCardInput): Promise<VocabSynonymCardCache> {
    if (isTauriDesktop()) {
      return invoke<VocabSynonymCardCache>('generate_synonym_card_cmd', { input });
    }
    return requestJson<VocabSynonymCardCache>('/api/dict/synonym-card', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  fetchTtsAudio(input: TtsAudioInput): Promise<TtsAudioResult> {
    if (isTauriDesktop()) {
      return invoke<TtsAudioResult>('fetch_tts_audio', { input });
    }
    return requestJson<TtsAudioResult>('/api/tts', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  getTranslationCache(): Promise<{ version?: number; entries?: Record<string, LookupResult> }> {
    if (isTauriDesktop()) {
      return invoke<{ version?: number; entries?: Record<string, LookupResult> }>('get_translation_cache');
    }
    return requestJson<{ version?: number; entries?: Record<string, LookupResult> }>('/api/translation-cache');
  },

  saveTranslationCache(payload: { version: number; entries: Record<string, LookupResult> }): Promise<{ ok: boolean }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean }>('save_translation_cache', { payload });
    }
    return requestJson<{ ok: boolean }>('/api/translation-cache', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  lookupTranslationCacheKeys(keys: string[]): Promise<Record<string, LookupResult>> {
    if (isTauriDesktop()) {
      if (keys.length === 0) return Promise.resolve({});
      return invoke<Record<string, LookupResult>>('lookup_translation_cache_keys', { keys });
    }
    return Promise.resolve({});
  },

  upsertTranslationCacheEntries(entries: Record<string, LookupResult>): Promise<number> {
    if (isTauriDesktop()) {
      if (Object.keys(entries).length === 0) return Promise.resolve(0);
      return invoke<number>('upsert_translation_cache_entries', { entries });
    }
    return Promise.resolve(0);
  },

  deleteTranslationCacheKeys(keys: string[]): Promise<number> {
    if (isTauriDesktop()) {
      if (keys.length === 0) return Promise.resolve(0);
      return invoke<number>('delete_translation_cache_keys', { keys });
    }
    return Promise.resolve(0);
  },

  deleteTranslationCacheByWord(wordKey: string): Promise<number> {
    if (isTauriDesktop()) {
      if (!wordKey.trim()) return Promise.resolve(0);
      return invoke<number>('delete_translation_cache_by_word', { wordKey });
    }
    return Promise.resolve(0);
  },

  getTranslationCacheAliases(): Promise<TranslationAlias[]> {
    if (isTauriDesktop()) {
      return invoke<TranslationAlias[]>('get_translation_cache_aliases');
    }
    return Promise.resolve([]);
  },

  getQuizProgress(): Promise<QuizProgressFile> {
    if (isTauriDesktop()) {
      return invoke<QuizProgressFile>('get_quiz_progress');
    }
    return requestJson<QuizProgressFile>('/api/quiz-progress');
  },

  saveQuizProgress(payload: QuizProgressFile): Promise<{ ok: boolean }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean }>('save_quiz_progress', { payload });
    }
    return requestJson<{ ok: boolean }>('/api/quiz-progress', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  getPageAnalysisCache(): Promise<{ version?: number; entries?: Record<string, PageBlockAnalysis> }> {
    if (isTauriDesktop()) {
      return invoke<{ version?: number; entries?: Record<string, PageBlockAnalysis> }>('get_page_analysis_cache');
    }
    return requestJson<{ version?: number; entries?: Record<string, PageBlockAnalysis> }>('/api/page-analysis-cache');
  },

  savePageAnalysisCache(payload: { version: number; entries: Record<string, PageBlockAnalysis> }): Promise<{ ok: boolean }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean }>('save_page_analysis_cache', { payload });
    }
    return requestJson<{ ok: boolean }>('/api/page-analysis-cache', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  getPageAnalysisCacheEntries(keys: string[]): Promise<Record<string, PageBlockAnalysis>> {
    if (isTauriDesktop()) {
      if (keys.length === 0) return Promise.resolve({});
      return invoke<Record<string, PageBlockAnalysis>>('get_page_analysis_cache_entries', { keys });
    }
    return Promise.resolve({});
  },

  upsertPageAnalysisCacheEntries(entries: Record<string, PageBlockAnalysis>): Promise<number> {
    if (isTauriDesktop()) {
      if (Object.keys(entries).length === 0) return Promise.resolve(0);
      return invoke<number>('upsert_page_analysis_cache_entries', { entries });
    }
    return Promise.resolve(0);
  },

  deletePageAnalysisCacheEntry(key: string): Promise<boolean> {
    if (isTauriDesktop()) {
      if (!key.trim()) return Promise.resolve(false);
      return invoke<boolean>('delete_page_analysis_cache_entry', { key });
    }
    return Promise.resolve(false);
  },

  getSpeakingBank(): Promise<SpeakingBankFile> {
    if (isTauriDesktop()) {
      return invoke<SpeakingBankFile>('get_speaking_bank');
    }
    return requestJson<SpeakingBankFile>('/api/speaking/bank');
  },

  saveSpeakingBank(payload: SpeakingBankFile): Promise<{ ok: boolean }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean }>('save_speaking_bank', { payload });
    }
    return requestJson<{ ok: boolean }>('/api/speaking/bank', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  coachSpeaking(input: SpeakingCoachInput): Promise<SpeakingCoachEvaluation> {
    if (isTauriDesktop()) {
      return invoke<SpeakingCoachEvaluation>('coach_speaking_cmd', { input });
    }
    return requestJson<SpeakingCoachEvaluation>('/api/speaking/coach', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  generateSpeakingDrills(
    input: GenerateSpeakingDrillsInput = {},
  ): Promise<GenerateSpeakingDrillsResult> {
    if (isTauriDesktop()) {
      return invoke<GenerateSpeakingDrillsResult>('generate_speaking_drills_cmd', { input });
    }
    return requestJson<GenerateSpeakingDrillsResult>('/api/speaking/generate-drills', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  checkGrammarSentence(input: CheckGrammarSentenceInput): Promise<CheckGrammarSentenceResult> {
    if (isTauriDesktop()) {
      return invoke<CheckGrammarSentenceResult>('check_grammar_sentence_cmd', { input });
    }
    return requestJson<CheckGrammarSentenceResult>('/api/grammar/check', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  generateGrammarDrills(input: GenerateGrammarDrillsInput): Promise<GenerateGrammarDrillsResult> {
    if (isTauriDesktop()) {
      return invoke<GenerateGrammarDrillsResult>('generate_grammar_drills_cmd', { input });
    }
    return requestJson<GenerateGrammarDrillsResult>('/api/grammar/drills', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * 实时监听数据文件夹变化：
   * - Tauri v2 桌面客户端使用原生 Rust notify + Tauri Event（零 SSE、零 localhost）
   * - 网页预览模式回退到 SSE (/api/events)
   */
  subscribeEvents(onEvent: (event: StudyHubEventPayload) => void): () => void {
    if (isTauriDesktop()) {
      let disposed = false;
      let unlistenFn: (() => void) | null = null;
      void listen<StudyHubEventPayload>('studyhub:event', (evt) => {
        if (!disposed && evt.payload) {
          onEvent(evt.payload);
        }
      }).then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenFn = fn;
        }
      });
      return () => {
        disposed = true;
        unlistenFn?.();
      };
    }

    if (typeof EventSource === 'undefined') {
      return () => {};
    }
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/events');
      es.onmessage = (evt) => {
        try {
          const data = JSON.parse(evt.data) as StudyHubEventPayload;
          onEvent(data);
        } catch {
          // 忽略心跳帧
        }
      };
    } catch {
      return () => {};
    }
    return () => {
      es?.close();
    };
  },

  async getUpdateState(): Promise<AppUpdateState> {
    if (isTauriDesktop()) return invoke<AppUpdateState>('get_update_state');
    return {
      currentVersion: '1.0.12',
      isPackaged: false,
      isPortable: false,
      supported: false,
      phase: 'unsupported',
      message: '仅 Windows Tauri 安装版客户端（StudyHub-Setup-*.exe）支持应用内直连 GitHub Releases 升级。',
    };
  },

  async checkForUpdates(): Promise<AppUpdateState> {
    if (isTauriDesktop()) return invoke<AppUpdateState>('check_for_updates');
    return this.getUpdateState();
  },

  async downloadUpdate(): Promise<AppUpdateState> {
    if (isTauriDesktop()) return invoke<AppUpdateState>('download_update');
    return this.getUpdateState();
  },

  async quitAndInstall(): Promise<{ ok: boolean; error?: string }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean; error?: string }>('quit_and_install');
    }
    return { ok: false };
  },

  async openReleasesPage(): Promise<{ ok: boolean; error?: string }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean; error?: string }>('open_releases_page');
    }
    return { ok: false, error: '仅桌面客户端支持直接打开外部浏览器' };
  },

  async openUpdateDownloadUrl(): Promise<{ ok: boolean; error?: string }> {
    if (isTauriDesktop()) {
      return invoke<{ ok: boolean; error?: string }>('open_update_download_url');
    }
    return { ok: false, error: '仅客户端支持打开安装包下载链接' };
  },

  async startSyncServer(input: StartSyncServerInput = {}): Promise<SyncServerInfo> {
    if (isTauriDesktop()) {
      return invoke<SyncServerInfo>('start_sync_server', { input });
    }
    throw new Error('仅桌面客户端支持开启局域网扫码同步服务');
  },

  async stopSyncServer(): Promise<SyncServerInfo> {
    if (isTauriDesktop()) {
      return invoke<SyncServerInfo>('stop_sync_server');
    }
    return {
      running: false,
      port: 0,
      token: '',
      pairCode: '',
      primaryIp: '',
      candidateIps: [],
      syncUrl: '',
      includeTranslationConfig: false,
      syncedCount: 0,
    };
  },

  async getSyncServerStatus(): Promise<SyncServerInfo> {
    if (isTauriDesktop()) {
      return invoke<SyncServerInfo>('get_sync_server_status');
    }
    return {
      running: false,
      port: 0,
      token: '',
      pairCode: '',
      primaryIp: '',
      candidateIps: [],
      syncUrl: '',
      includeTranslationConfig: false,
      syncedCount: 0,
    };
  },

  async updateSyncServerOptions(input: StartSyncServerInput): Promise<SyncServerInfo> {
    if (isTauriDesktop()) {
      return invoke<SyncServerInfo>('update_sync_server_options', { input });
    }
    return this.getSyncServerStatus();
  },

  async probeSyncPeer(input: ProbeSyncPeerInput): Promise<SyncPeerInfo> {
    if (isTauriDesktop()) {
      return invoke<SyncPeerInfo>('probe_sync_peer', { input });
    }
    throw new Error('仅客户端支持连接局域网同步');
  },

  async syncWithPeer(input: SyncWithPeerInput): Promise<SyncExchangeReport> {
    if (isTauriDesktop()) {
      return invoke<SyncExchangeReport>('sync_with_peer', { input });
    }
    throw new Error('仅客户端支持局域网双向同步');
  },

  async exportSyncPackageFile(
    input: ExportSyncPackageInput = {},
  ): Promise<ExportSyncPackageFileResult> {
    if (isTauriDesktop()) {
      return invoke<ExportSyncPackageFileResult>('export_sync_package_file', { input });
    }
    throw new Error('仅桌面客户端支持直接保存同步包文件');
  },

  async exportSyncPackageBase64(
    input: ExportSyncPackageInput = {},
  ): Promise<ExportSyncPackageBytesResult> {
    if (isTauriDesktop()) {
      return invoke<ExportSyncPackageBytesResult>('export_sync_package_base64', { input });
    }
    throw new Error('仅客户端支持导出同步包');
  },

  async importSyncPackageBase64(input: ImportSyncPackageInput): Promise<SyncExchangeReport> {
    if (isTauriDesktop()) {
      return invoke<SyncExchangeReport>('import_sync_package_base64', { input });
    }
    throw new Error('仅客户端支持导入同步包');
  },

  subscribeSyncStatus(onStatus: (info: SyncServerInfo) => void): () => void {
    if (isTauriDesktop()) {
      let disposed = false;
      let unlistenFn: (() => void) | null = null;
      void listen<SyncServerInfo>('studyhub:sync-status', (evt) => {
        if (!disposed && evt.payload) {
          onStatus(evt.payload);
        }
      }).then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenFn = fn;
        }
      });
      return () => {
        disposed = true;
        unlistenFn?.();
      };
    }
    return () => {};
  },

  subscribeUpdateStatus(onUpdate: (state: AppUpdateState) => void): () => void {
    if (isTauriDesktop()) {
      let disposed = false;
      let unlistenFn: (() => void) | null = null;
      void listen<AppUpdateState>('studyhub:update-status', (evt) => {
        if (!disposed && evt.payload) {
          onUpdate(evt.payload);
        }
      }).then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenFn = fn;
        }
      });
      return () => {
        disposed = true;
        unlistenFn?.();
      };
    }
    return () => {};
  },
};
