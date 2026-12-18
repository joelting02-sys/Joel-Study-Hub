/**
 * StudyHub 核心数据结构定义
 * 严格兼容 Joel 的本地 JSON 文件协议（供外部 AI 私教共同读写）
 */

export type SubjectCode = string;

export type VocabStatus = 'learning' | 'learned';

export type ReviewPracticeMode = 'classic' | 'cloze' | 'audio';

export interface VocabReview {
  /** 下次复习日期，格式 YYYY-MM-DD */
  next_review: string;
  /** 当前间隔天数：1 -> 3 -> 7 -> 15 */
  interval_days: number;
}

export interface SynonymCardSentenceItem {
  word: string;
  form_in_sentence?: string;
  phonetic?: string;
  sentence_en: string;
  nuance_zh: string;
  is_target?: boolean;
}

export interface VocabSynonymCardCache {
  shared_meaning_zh: string;
  shared_sentence_zh: string;
  items: SynonymCardSentenceItem[];
  model?: string;
  generated_at: string;
}

export interface GenerateSynonymCardInput {
  word: string;
  meaning_zh?: string;
  pos?: string;
  context?: string;
  subject?: string;
  existing_synonyms?: string[];
}

export interface VocabAiCache {
  meaning_zh: string;
  context_zh?: string;
  plain_zh?: string;
  alternatives?: string[];
  synonyms?: string[];
  example_en?: string;
  phonetic?: string;
  pos?: string;
  model?: string;
  cached_at: string;
  synonym_card?: VocabSynonymCardCache;
}

export interface VocabEntry {
  id: string;
  word: string;
  meaning_zh: string;
  phonetic: string;
  pos: string;
  context: string;
  source: string;
  subject: SubjectCode;
  status: VocabStatus;
  added_at: string;
  learned_at: string | null;
  lookup_count: number;
  review: VocabReview;
  ai_cache?: VocabAiCache;
}

export interface VocabFile {
  version: 1;
  words: VocabEntry[];
}

export interface VocabInboxItem {
  word: string;
  meaning_zh: string;
  phonetic?: string;
  pos?: string;
  context?: string;
  source?: string;
  subject?: string;
}

export interface VocabInboxFile {
  words: VocabInboxItem[];
}

export type QuizQuestionType = 'multiple_choice' | 'true_false';

export interface QuizQuestion {
  id: string;
  type: QuizQuestionType;
  stem: string;
  options: string[];
  correct_index: number;
  explanation_zh: string;
  hint?: string;
  source?: string;
}

export interface QuizFile {
  quiz_id: string;
  title: string;
  subject: SubjectCode;
  pass_rate: number;
  glossary?: Record<string, string>;
  questions: QuizQuestion[];
  /** 文件名（由服务端加载时补充，方便展示） */
  _filename?: string;
}

export interface FlashcardItem {
  id: string;
  front: string;
  back: string;
  hint?: string;
  source?: string;
}

export interface FlashcardDeckFile {
  deck_id: string;
  title: string;
  subject: SubjectCode;
  glossary?: Record<string, string>;
  cards: FlashcardItem[];
  /** 文件名（由服务端加载时补充，方便展示） */
  _filename?: string;
}

export interface QuizAnswerRecord {
  id: string;
  chosen_index: number;
  correct: boolean;
  used_hint: boolean;
}

export interface QuizResultFile {
  quiz_id: string;
  title: string;
  subject: SubjectCode;
  finished_at: string;
  duration_seconds?: number;
  score: number;
  total: number;
  percent: number;
  answers: QuizAnswerRecord[];
  words_looked_up: string[];
  /** 保存的文件名（仅前端展示用） */
  _filename?: string;
}

export interface QuizProgressAnswer {
  chosen_index: number;
  used_hint: boolean;
}

export interface QuizProgressEntry {
  quiz_id: string;
  current_index: number;
  answers: Record<string, QuizProgressAnswer>;
  revealed_hints: string[];
  words_looked_up: string[];
  started_at: string;
  updated_at: string;
  elapsed_seconds?: number;
  question_order?: string[];
  option_orders?: Record<string, number[]>;
}

export interface QuizProgressFile {
  version: 1;
  entries: Record<string, QuizProgressEntry>;
}

export type LookupSource = 'glossary' | 'acronym' | 'ecdict' | 'api' | 'not_found';

export interface LookupResult {
  /** 查找到的标准词形 / 词组 */
  word: string;
  /** 用户点击的原始词形 */
  surface: string;
  phonetic: string;
  pos: string;
  meaning_zh: string;
  /** 在当前原句中最贴切的中文意思 */
  context_zh?: string;
  /** 未提供原句时由大模型生成的英文例句 */
  example_en?: string;
  /** 更直观的大白话 / 通俗中文解释 */
  plain_zh?: string;
  /** 其他常见中文说法 / 近义译法 */
  alternatives?: string[];
  /** 常见英文同义词或相近表达 */
  synonyms?: string[];
  /** 若调用了 AI 模型扩展释义，同时保留原测验 glossary 术语参考 */
  glossaryNote?: string;
  source: LookupSource;
  /** 词形还原说明，如 "went → go" */
  lemmaNote?: string;
  /** 若自动纠正了拼写错误，记录原错拼词 */
  correctedFrom?: string;
  /** 离线词典未收录时的拼写相似建议 */
  suggestions?: string[];
  found: boolean;
}

export type TranslationMode = 'auto_fallback' | 'always_api' | 'manual';

export type ReasoningEffortSetting = 'auto' | 'omit' | 'none' | 'low' | 'medium' | 'high';

export interface TranslationProfileSummary {
  id: string;
  name: string;
  baseUrl: string;
  endpointHost: string;
  model: string;
  hasApiKey: boolean;
  apiKeyPreview?: string;
  configured: boolean;
  reasoningEffort?: ReasoningEffortSetting;
}

export interface TranslationApiStatus {
  configured: boolean;
  baseUrl: string;
  model: string;
  endpointHost: string;
  hasApiKey: boolean;
  apiKeyPreview?: string;
  error?: string;
  activeProfileId?: string;
  profiles?: TranslationProfileSummary[];
  reasoningEffort?: ReasoningEffortSetting;
}

export interface SaveTranslationConfigInput {
  baseUrl: string;
  /** 留空表示保持当前已保存的 API Key；传 clearApiKey=true 可清除 */
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  profileId?: string;
  profileName?: string;
  createNew?: boolean;
  reasoningEffort?: ReasoningEffortSetting;
}

export interface FetchModelsInput {
  baseUrl?: string;
  apiKey?: string;
  profileId?: string;
}

export interface FetchModelsResult {
  models: string[];
  count: number;
  note?: string;
}

export interface TranslateWordInput {
  surface: string;
  sentence?: string;
  subject?: string;
}

export interface PageAnalysisBlockInput {
  id: string;
  text: string;
}

export interface AnalyzePageInput {
  blocks: PageAnalysisBlockInput[];
  subject?: string;
}

export interface PagePhraseAnnotation {
  text: string;
  meaning_zh: string;
  phonetic?: string;
  pos?: string;
  plain_zh?: string;
  alternatives?: string[];
  synonyms?: string[];
}

export interface PageWordAnnotation {
  surface: string;
  lemma?: string;
  meaning_zh: string;
  phonetic?: string;
  pos?: string;
  plain_zh?: string;
  alternatives?: string[];
  synonyms?: string[];
}

export interface SentenceSkeletonChunk {
  text: string;
  role: GrammarSlotRole;
}

export interface SentenceSkeleton {
  chunks: SentenceSkeletonChunk[];
  core_en: string;
  pattern_zh: string;
  grammar_node_id?: string;
}

export interface PageBlockAnalysis {
  id: string;
  translation_zh: string;
  phrases: PagePhraseAnnotation[];
  words: PageWordAnnotation[];
  skeleton?: SentenceSkeleton;
}

export interface AnalyzePageResult {
  blocks: PageBlockAnalysis[];
  model?: string;
}

export interface EcdictRecord {
  word: string;
  phonetic: string;
  pos: string;
  translation: string;
  /** ECDICT exchange 字段，如 "p:went/d:gone/i:going/3:goes" */
  exchange?: string;
}

export type FontScale = 'normal' | 'large' | 'xlarge';

export type QuizLayoutMode = 'narrow' | 'default' | 'wide' | 'fill';

export type WordLookupTrigger = 'hover' | 'click';

export type SpeechAccent = 'en-US' | 'en-GB';
export type SpeechRate = 0.75 | 0.85 | 1 | 1.15;
export type SpeechEngine = 'edge_neural' | 'youdao' | 'offline_only';
export type TtsProvider = 'edge' | 'youdao';

export interface TtsAudioInput {
  text: string;
  accent?: SpeechAccent;
  provider?: TtsProvider;
  voice?: string;
}

export interface TtsAudioResult {
  mime: string;
  audioBase64: string;
  cached: boolean;
}

export interface AppPreferences {
  theme: 'light' | 'dark';
  fontScale: FontScale;
  translationMode: TranslationMode;
  autoAddTranslatedVocab: boolean;
  wordLookupTrigger: WordLookupTrigger;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  speechVoiceName?: string;
  speechNeuralVoice?: string;
  quizSafeAnswerMode: boolean;
  quizAutoAdvance: boolean;
  quizShuffleQuestions: boolean;
  quizShuffleOptions: boolean;
  quizLayoutMode: QuizLayoutMode;
  autoPreAnalyzePage: boolean;
  showInlineGloss: boolean;
  quizShowPhraseUnderline: boolean;
  quizShowVocabHighlight: boolean;
}

export interface FolderStatus {
  dataDir: string;
  defaultWindowsDir: string;
  platform: string;
  vocabCount: number;
  learningCount: number;
  learnedCount: number;
  quizCount: number;
  flashcardDeckCount?: number;
  resultCount: number;
  ecdictEntriesCount: number;
  hasExternalEcdict: boolean;
  exportExists: boolean;
  exportPath: string;
  lastSyncedAt: string;
}

export type UpdatePhase =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error';

export interface AppUpdateState {
  currentVersion: string;
  isPackaged: boolean;
  isPortable: boolean;
  supported: boolean;
  phase: UpdatePhase;
  latestVersion?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  message?: string;
  repoUrl?: string;
  downloadUrl?: string;
}

export interface NetworkInterfaceIp {
  name: string;
  ip: string;
  recommended: boolean;
}

export interface StartSyncServerInput {
  includeTranslationConfig?: boolean;
  preferencesJson?: AppPreferences;
  rotateCredentials?: boolean;
}

export interface SyncPeerHint {
  baseUrl: string;
  candidateUrls: string[];
  pairCode: string;
  token: string;
}

export interface SyncServerInfo {
  running: boolean;
  port: number;
  token: string;
  pairCode: string;
  primaryIp: string;
  candidateIps: NetworkInterfaceIp[];
  syncUrl: string;
  includeTranslationConfig: boolean;
  syncedCount: number;
  lastClientSyncAt?: string;
  lastSummary?: string;
}

export interface ProbeSyncPeerInput {
  url: string;
  token?: string;
  pairCode?: string;
}

export interface SyncPeerInfo {
  deviceName: string;
  appVersion: string;
  platform: string;
  quizCount: number;
  flashcardCount: number;
  vocabCount: number;
  resultCount: number;
  dictFileCount: number;
  hasTranslationCache: boolean;
  hasPageAnalysisCache: boolean;
  includeTranslationConfig: boolean;
}

export type SyncMode = 'merge' | 'pull_only';

export interface SyncWithPeerInput {
  url: string;
  token?: string;
  pairCode?: string;
  mode: SyncMode;
  preferencesJson?: AppPreferences;
}

export interface SyncExchangeReport {
  mode: string;
  peerDevice: string;
  quizzesCount: number;
  flashcardsCount: number;
  vocabCount: number;
  resultsCount: number;
  dictFilesSynced: number;
  translationCacheEntries: number;
  pageAnalysisEntries: number;
  translationConfigSynced: boolean;
  preferencesJson?: Partial<AppPreferences>;
  syncPeerHint?: SyncPeerHint | null;
  summary: string;
}

export interface ExportSyncPackageInput {
  includeTranslationConfig?: boolean;
  preferencesJson?: AppPreferences;
}

export interface ExportSyncPackageFileResult {
  canceled: boolean;
  path?: string;
  filename: string;
  sizeBytes: number;
  summary: string;
}

export interface ExportSyncPackageBytesResult {
  filename: string;
  base64: string;
  sizeBytes: number;
  summary: string;
}

export interface ImportSyncPackageInput {
  base64: string;
  mode: SyncMode;
}

// ==================== B2 句构与口语工坊（Speaking Lab） ====================

export type SpeakingDomain = 'daily' | 'college' | 'business';

export type B2GrammarPillarId =
  | 'it_gerund_subject'
  | 'collocation_articles'
  | 'compact_participle'
  | 'concession_framing'
  | 'polite_hedging'
  | 'clause_causality';

export type SpeakingFrameworkId = 'prep' | 'what_so_what' | 'ack_bridge';

export interface SpeakingChunkDrill {
  id: string;
  pillar: B2GrammarPillarId;
  domain: SpeakingDomain;
  intent_zh: string;
  b1_pitfall_en: string;
  target_chunks: string[];
  trap_chunks: string[];
  casual_en: string;
  business_en: string;
  pattern_template: string;
  grammar_tip_zh: string;
  custom?: boolean;
}

export interface SpeakingScenarioPrompt {
  id: string;
  domain: SpeakingDomain;
  title_zh: string;
  situation_zh: string;
  recommended_framework: SpeakingFrameworkId;
  starter_slots: string[];
  grammar_focus_zh: string;
  sample_b2_en: string;
}

export interface GrammarFixItem {
  original: string;
  fixed: string;
  reason_zh: string;
  category: string;
}

export interface ExtractedB2Pattern {
  template_en: string;
  meaning_zh: string;
  category: string;
  casual_en: string;
  business_en: string;
  grammar_note_zh: string;
}

export interface SpeakingCoachInput {
  domain: SpeakingDomain;
  situation_zh: string;
  user_text: string;
  framework?: SpeakingFrameworkId;
  target_words?: string[];
}

export interface SpeakingCoachEvaluation {
  overall_level: string;
  score: number;
  summary_zh: string;
  grammar_fixes: GrammarFixItem[];
  minimal_fix_en: string;
  b2_casual_en: string;
  b2_business_en: string;
  extracted_pattern: ExtractedB2Pattern;
  model?: string;
  evaluated_at: string;
}

export interface GenerateSpeakingDrillsInput {
  pillar?: B2GrammarPillarId;
  domain?: SpeakingDomain;
  target_words?: string[];
  count?: number;
}

export interface GenerateSpeakingDrillsResult {
  drills: SpeakingChunkDrill[];
  model?: string;
}

export type SpeakingPatternStatus = 'learning' | 'mastered';

export interface SpeakingPatternEntry {
  id: string;
  template_en: string;
  meaning_zh: string;
  category: string;
  casual_en: string;
  business_en: string;
  grammar_note_zh: string;
  status: SpeakingPatternStatus;
  practice_count: number;
  added_at: string;
  mastered_at: string | null;
  review: VocabReview;
}

export interface SpeakingAttemptRecord {
  id: string;
  domain: SpeakingDomain;
  situation_zh: string;
  user_text: string;
  duration_seconds?: number;
  evaluation: SpeakingCoachEvaluation;
  created_at: string;
}

export type GrammarStageId =
  | 'stage1_foundation'
  | 'stage2_verbs'
  | 'stage3_expansion'
  | 'stage4_clauses';

export type GrammarSlotRole =
  | 'subject'
  | 'verb'
  | 'object'
  | 'modifier'
  | 'connector'
  | 'aux';

export interface GrammarFormulaSlot {
  label: string;
  role: GrammarSlotRole;
  hint?: string;
}

export interface GrammarContrastRow {
  kind: 'core' | 'shift' | 'pitfall';
  badge: string;
  sentence_en: string;
  wrong_en?: string;
  highlight: string;
  note_zh: string;
}

export interface GrammarChoiceExercise {
  id: string;
  type: 'choice';
  prompt_zh: string;
  sentence_en: string;
  options: string[];
  answer: string;
  explanation_zh: string;
  custom?: boolean;
}

export interface GrammarFillExercise {
  id: string;
  type: 'fill';
  prompt_zh: string;
  sentence_en: string;
  base_hint?: string;
  answers: string[];
  explanation_zh: string;
  custom?: boolean;
}

export interface GrammarSpotFixExercise {
  id: string;
  type: 'spot_fix';
  prompt_zh: string;
  segments: string[];
  error_index: number;
  fix_options: string[];
  answer: string;
  explanation_zh: string;
  custom?: boolean;
}

export interface GrammarComposeExercise {
  id: string;
  type: 'compose';
  prompt_zh: string;
  formula_hint: string;
  starter_hint?: string;
  reference_en: string;
  alt_references?: string[];
  required_keywords?: string[];
  explanation_zh: string;
  custom?: boolean;
}

export type GrammarExercise =
  | GrammarChoiceExercise
  | GrammarFillExercise
  | GrammarSpotFixExercise
  | GrammarComposeExercise;

export interface GrammarStageMeta {
  id: GrammarStageId;
  order: number;
  title_zh: string;
  subtitle_zh: string;
  badge_en: string;
}

export interface GrammarLessonNode {
  id: string;
  stage: GrammarStageId;
  order: number;
  title_zh: string;
  subtitle_en: string;
  one_liner_zh: string;
  formula_slots: GrammarFormulaSlot[];
  contrast_rows: [GrammarContrastRow, GrammarContrastRow, GrammarContrastRow];
  exercises: GrammarExercise[];
}

export type GrammarNodeStatus = 'not_started' | 'learning' | 'mastered';

export interface GrammarNodeProgress {
  node_id: string;
  status: GrammarNodeStatus;
  attempts: number;
  best_score: number;
  last_score: number;
  missed_exercise_ids: string[];
  last_practiced_at: string;
  mastered_at: string | null;
  review: VocabReview;
}

export interface CheckGrammarSentenceInput {
  node_id: string;
  node_title: string;
  rule_formula: string;
  target_zh: string;
  reference_en: string;
  user_sentence: string;
}

export interface CheckGrammarSentenceResult {
  is_correct: boolean;
  verdict_zh: string;
  corrected_en: string;
  highlight_fix?: string;
  model?: string;
}

export interface GenerateGrammarDrillsInput {
  node_id: string;
  node_title: string;
  rule_formula: string;
  target_words?: string[];
  context_examples?: string[];
  count?: number;
}

export interface GenerateGrammarDrillsResult {
  exercises: GrammarExercise[];
  model?: string;
}

export interface SpeakingBankFile {
  version: 1;
  patterns: SpeakingPatternEntry[];
  custom_drills: SpeakingChunkDrill[];
  history: SpeakingAttemptRecord[];
  grammar_progress?: Record<string, GrammarNodeProgress>;
  custom_grammar_drills?: Record<string, GrammarExercise[]>;
}
