use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VocabReview {
    pub next_review: String,
    pub interval_days: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SynonymCardSentenceItem {
    #[serde(default)]
    pub word: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form_in_sentence: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phonetic: Option<String>,
    #[serde(default)]
    pub sentence_en: String,
    #[serde(default)]
    pub nuance_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_target: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VocabSynonymCardCache {
    #[serde(default)]
    pub shared_meaning_zh: String,
    #[serde(default)]
    pub shared_sentence_zh: String,
    #[serde(default)]
    pub items: Vec<SynonymCardSentenceItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub generated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VocabAiCache {
    #[serde(default)]
    pub meaning_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternatives: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub synonyms: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example_en: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phonetic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pos: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub cached_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synonym_card: Option<VocabSynonymCardCache>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VocabEntry {
    pub id: String,
    pub word: String,
    #[serde(default)]
    pub meaning_zh: String,
    #[serde(default)]
    pub phonetic: String,
    #[serde(default)]
    pub pos: String,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default = "default_status_learning")]
    pub status: String,
    #[serde(default)]
    pub added_at: String,
    #[serde(default)]
    pub learned_at: Option<String>,
    #[serde(default = "default_lookup_count")]
    pub lookup_count: u64,
    pub review: VocabReview,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_cache: Option<VocabAiCache>,
}

fn default_status_learning() -> String {
    "learning".to_string()
}

fn default_lookup_count() -> u64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VocabFile {
    #[serde(default = "default_vocab_version")]
    pub version: u32,
    #[serde(default)]
    pub words: Vec<VocabEntry>,
}

fn default_vocab_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddVocabInput {
    pub word: String,
    #[serde(default)]
    pub meaning_zh: String,
    #[serde(default)]
    pub phonetic: Option<String>,
    #[serde(default)]
    pub pos: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub ai_cache: Option<VocabAiCache>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateVocabPatch {
    #[serde(default)]
    pub word: Option<String>,
    #[serde(default)]
    pub meaning_zh: Option<String>,
    #[serde(default)]
    pub phonetic: Option<String>,
    #[serde(default)]
    pub pos: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub ai_cache: Option<VocabAiCache>,
    #[serde(default)]
    pub clear_ai_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VocabInboxItem {
    pub word: String,
    #[serde(default)]
    pub meaning_zh: Option<String>,
    #[serde(default)]
    pub phonetic: Option<String>,
    #[serde(default)]
    pub pos: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VocabInboxFile {
    #[serde(default)]
    pub words: Vec<VocabInboxItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddVocabResponse {
    pub entry: VocabEntry,
    pub is_new: bool,
    pub vocab: VocabFile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportInboxResponse {
    pub added_count: usize,
    pub vocab: VocabFile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportMarkdownResponse {
    pub markdown: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizQuestion {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "type", default)]
    pub question_type: String,
    #[serde(default)]
    pub stem: String,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default)]
    pub correct_index: usize,
    #[serde(default)]
    pub explanation_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizFile {
    pub quiz_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default = "default_pass_rate")]
    pub pass_rate: f64,
    #[serde(default)]
    pub glossary: HashMap<String, String>,
    #[serde(default)]
    pub questions: Vec<QuizQuestion>,
    #[serde(rename = "_filename", default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

fn default_pass_rate() -> f64 {
    80.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizzesResponse {
    pub quizzes: Vec<QuizFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlashcardItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub front: String,
    #[serde(default)]
    pub back: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlashcardDeckFile {
    pub deck_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub glossary: HashMap<String, String>,
    #[serde(default)]
    pub cards: Vec<FlashcardItem>,
    #[serde(rename = "_filename", default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlashcardsResponse {
    pub decks: Vec<FlashcardDeckFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportQuizResponse {
    pub quiz: QuizFile,
    pub quizzes: Vec<QuizFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizAnswerRecord {
    pub id: String,
    pub chosen_index: i32,
    pub correct: bool,
    pub used_hint: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuizResultFile {
    pub quiz_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub finished_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<u64>,
    #[serde(default)]
    pub score: usize,
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub percent: f64,
    #[serde(default)]
    pub answers: Vec<QuizAnswerRecord>,
    #[serde(default)]
    pub words_looked_up: Vec<String>,
    #[serde(rename = "_filename", default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResultsResponse {
    pub results: Vec<QuizResultFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveResultResponse {
    pub result: QuizResultFile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcdictRecord {
    pub word: String,
    #[serde(default)]
    pub phonetic: String,
    #[serde(default)]
    pub pos: String,
    #[serde(default)]
    pub translation: String,
    #[serde(default)]
    pub exchange: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LookupOptionsInput {
    #[serde(default)]
    pub glossary: Option<HashMap<String, String>>,
    #[serde(default)]
    pub matched_glossary_key: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LookupResult {
    pub word: String,
    pub surface: String,
    pub phonetic: String,
    pub pos: String,
    pub meaning_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example_en: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternatives: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub synonyms: Vec<String>,
    #[serde(rename = "glossaryNote", default, skip_serializing_if = "Option::is_none")]
    pub glossary_note: Option<String>,
    pub source: String,
    #[serde(rename = "lemmaNote", skip_serializing_if = "Option::is_none")]
    pub lemma_note: Option<String>,
    #[serde(rename = "correctedFrom", default, skip_serializing_if = "Option::is_none")]
    pub corrected_from: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggestions: Vec<String>,
    pub found: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TranslationAlias {
    pub surface: String,
    pub word: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationProfileSummary {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub endpoint_host: String,
    pub model: String,
    pub has_api_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_preview: Option<String>,
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationApiStatus {
    pub configured: bool,
    pub base_url: String,
    pub model: String,
    pub endpoint_host: String,
    pub has_api_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub profiles: Vec<TranslationProfileSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTranslationConfigInput {
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub profile_name: Option<String>,
    #[serde(default)]
    pub create_new: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FetchModelsInput {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchModelsResult {
    pub models: Vec<String>,
    pub count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslateWordInput {
    pub surface: String,
    #[serde(default)]
    pub sentence: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenerateSynonymCardInput {
    pub word: String,
    #[serde(default)]
    pub meaning_zh: Option<String>,
    #[serde(default)]
    pub pos: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub existing_synonyms: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageAnalysisBlockInput {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyzePageInput {
    pub blocks: Vec<PageAnalysisBlockInput>,
    #[serde(default)]
    pub subject: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PagePhraseAnnotation {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub meaning_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phonetic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pos: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternatives: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub synonyms: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PageWordAnnotation {
    #[serde(default)]
    pub surface: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lemma: Option<String>,
    #[serde(default)]
    pub meaning_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phonetic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pos: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternatives: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub synonyms: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SentenceSkeletonChunk {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub role: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SentenceSkeleton {
    #[serde(default)]
    pub chunks: Vec<SentenceSkeletonChunk>,
    #[serde(default)]
    pub core_en: String,
    #[serde(default)]
    pub pattern_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grammar_node_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PageBlockAnalysis {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub translation_zh: String,
    #[serde(default)]
    pub phrases: Vec<PagePhraseAnnotation>,
    #[serde(default)]
    pub words: Vec<PageWordAnnotation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skeleton: Option<SentenceSkeleton>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AnalyzePageResult {
    #[serde(default)]
    pub blocks: Vec<PageBlockAnalysis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsAudioInput {
    pub text: String,
    #[serde(default)]
    pub accent: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub voice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsAudioResult {
    pub mime: String,
    pub audio_base64: String,
    pub cached: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatus {
    pub data_dir: String,
    pub default_windows_dir: String,
    pub platform: String,
    pub vocab_count: usize,
    pub learning_count: usize,
    pub learned_count: usize,
    pub quiz_count: usize,
    pub flashcard_deck_count: usize,
    pub result_count: usize,
    pub ecdict_entries_count: usize,
    pub has_external_ecdict: bool,
    pub export_exists: bool,
    pub export_path: String,
    pub last_synced_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickDataDirResponse {
    pub canceled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<FolderStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActionResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageChangeEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateState {
    pub current_version: String,
    pub is_packaged: bool,
    pub is_portable: bool,
    pub supported: bool,
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transferred: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_per_second: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
}

// ==================== Desktop ↔ Mobile LAN QR Sync Models ====================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceIp {
    pub name: String,
    pub ip: String,
    pub recommended: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StartSyncServerInput {
    #[serde(default)]
    pub include_translation_config: Option<bool>,
    #[serde(default)]
    pub preferences_json: Option<serde_json::Value>,
    #[serde(default)]
    pub rotate_credentials: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPeerHint {
    pub base_url: String,
    #[serde(default)]
    pub candidate_urls: Vec<String>,
    pub pair_code: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncServerInfo {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub pair_code: String,
    pub primary_ip: String,
    pub candidate_ips: Vec<NetworkInterfaceIp>,
    pub sync_url: String,
    pub include_translation_config: bool,
    pub synced_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_client_sync_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSyncPeerInput {
    pub url: String,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub pair_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPeerInfo {
    pub device_name: String,
    pub app_version: String,
    pub platform: String,
    pub quiz_count: usize,
    pub flashcard_count: usize,
    pub vocab_count: usize,
    pub result_count: usize,
    pub dict_file_count: usize,
    pub has_translation_cache: bool,
    pub has_page_analysis_cache: bool,
    pub include_translation_config: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncWithPeerInput {
    pub url: String,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub pair_code: Option<String>,
    pub mode: String,
    #[serde(default)]
    pub preferences_json: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncExchangeReport {
    pub mode: String,
    pub peer_device: String,
    pub quizzes_count: usize,
    pub flashcards_count: usize,
    pub vocab_count: usize,
    pub results_count: usize,
    pub dict_files_synced: usize,
    pub translation_cache_entries: usize,
    pub page_analysis_entries: usize,
    pub translation_config_synced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferences_json: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_peer_hint: Option<SyncPeerHint>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExportSyncPackageInput {
    #[serde(default)]
    pub include_translation_config: Option<bool>,
    #[serde(default)]
    pub preferences_json: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSyncPackageFileResult {
    pub canceled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub filename: String,
    pub size_bytes: usize,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSyncPackageBytesResult {
    pub filename: String,
    pub base64: String,
    pub size_bytes: usize,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSyncPackageInput {
    pub base64: String,
    pub mode: String,
}

// ==================== B2 句构与口语工坊（Speaking Lab） ====================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpeakingCoachInput {
    pub domain: String,
    #[serde(default)]
    pub situation_zh: String,
    pub user_text: String,
    #[serde(default)]
    pub framework: Option<String>,
    #[serde(default)]
    pub target_words: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GrammarFixItem {
    #[serde(default)]
    pub original: String,
    #[serde(default)]
    pub fixed: String,
    #[serde(default)]
    pub reason_zh: String,
    #[serde(default)]
    pub category: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExtractedB2Pattern {
    #[serde(default)]
    pub template_en: String,
    #[serde(default)]
    pub meaning_zh: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub casual_en: String,
    #[serde(default)]
    pub business_en: String,
    #[serde(default)]
    pub grammar_note_zh: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SpeakingCoachEvaluation {
    #[serde(default)]
    pub overall_level: String,
    #[serde(default)]
    pub score: u32,
    #[serde(default)]
    pub summary_zh: String,
    #[serde(default)]
    pub grammar_fixes: Vec<GrammarFixItem>,
    #[serde(default)]
    pub minimal_fix_en: String,
    #[serde(default)]
    pub b2_casual_en: String,
    #[serde(default)]
    pub b2_business_en: String,
    #[serde(default)]
    pub extracted_pattern: ExtractedB2Pattern,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub evaluated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GenerateSpeakingDrillsInput {
    #[serde(default)]
    pub pillar: Option<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub target_words: Option<Vec<String>>,
    #[serde(default)]
    pub count: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SpeakingChunkDrillDto {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub pillar: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub intent_zh: String,
    #[serde(default)]
    pub b1_pitfall_en: String,
    #[serde(default)]
    pub target_chunks: Vec<String>,
    #[serde(default)]
    pub trap_chunks: Vec<String>,
    #[serde(default)]
    pub casual_en: String,
    #[serde(default)]
    pub business_en: String,
    #[serde(default)]
    pub pattern_template: String,
    #[serde(default)]
    pub grammar_tip_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GenerateSpeakingDrillsResult {
    #[serde(default)]
    pub drills: Vec<SpeakingChunkDrillDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

// ==================== 英语语法结构路线（Grammar Path） ====================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckGrammarSentenceInput {
    pub node_id: String,
    pub node_title: String,
    pub rule_formula: String,
    pub target_zh: String,
    pub reference_en: String,
    pub user_sentence: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CheckGrammarSentenceResult {
    #[serde(default)]
    pub is_correct: bool,
    #[serde(default)]
    pub verdict_zh: String,
    #[serde(default)]
    pub corrected_en: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight_fix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GenerateGrammarDrillsInput {
    pub node_id: String,
    pub node_title: String,
    pub rule_formula: String,
    #[serde(default)]
    pub target_words: Option<Vec<String>>,
    #[serde(default)]
    pub context_examples: Option<Vec<String>>,
    #[serde(default)]
    pub count: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GrammarExerciseDto {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub prompt_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentence_en: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_options: Option<Vec<String>>,
    #[serde(default)]
    pub explanation_zh: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GenerateGrammarDrillsResult {
    #[serde(default)]
    pub exercises: Vec<GrammarExerciseDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}
