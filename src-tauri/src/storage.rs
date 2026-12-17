use crate::dictionary::{
    build_dictionary_index, load_builtin_records, lookup_word, DictionaryIndex,
};
use crate::models::{
    AddVocabInput, AddVocabResponse, EcdictRecord, FlashcardDeckFile, FolderStatus,
    LookupOptionsInput, LookupResult, QuizFile, QuizResultFile, StorageChangeEvent,
    TranslationAlias, UpdateVocabPatch, VocabEntry, VocabFile, VocabInboxFile, VocabInboxItem,
};
use crate::vocab::{
    add_or_increment_vocab, calculate_next_review, export_vocab_to_markdown, format_today_ymd,
    mark_word_status, merge_inbox_words, normalize_subject, normalize_word_key,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const AGENT_GUIDE_CONTENT: &str = include_str!("../../AGENT_GUIDE.md");
const TRANSLATION_CACHE_VERSION: u64 = 4;
const TRANSLATION_CACHE_MAX_ENTRIES: usize = 1_000_000;
const PAGE_ANALYSIS_CACHE_VERSION: u64 = 1;
const PAGE_ANALYSIS_CACHE_MAX_ENTRIES: usize = 200_000;

struct CacheIndex {
    version: u64,
    max_entries: usize,
    loaded: bool,
    seq: u64,
    entries: HashMap<String, (u64, serde_json::Value)>,
}

impl CacheIndex {
    fn new(version: u64, max_entries: usize) -> Self {
        Self {
            version,
            max_entries,
            loaded: false,
            seq: 0,
            entries: HashMap::new(),
        }
    }

    fn reset(&mut self) {
        self.loaded = false;
        self.seq = 0;
        self.entries.clear();
    }
}

fn is_corrupted_translation_text(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.contains("\"word\":")
        || trimmed.contains("\"meaning_zh\":")
        || trimmed.contains("\"phonetic\":")
        || trimmed.contains("\"context_zh\":")
        || trimmed.contains("\"plain_zh\":")
}

fn is_valid_translation_cache_entry(val: &serde_json::Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    for field in ["meaning_zh", "context_zh", "plain_zh"] {
        if let Some(s) = obj.get(field).and_then(|v| v.as_str()) {
            if is_corrupted_translation_text(s) {
                return false;
            }
        }
    }
    true
}

fn is_valid_page_analysis_cache_entry(val: &serde_json::Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if let Some(t) = obj.get("translation_zh").and_then(|v| v.as_str()) {
        if is_corrupted_translation_text(t) {
            return false;
        }
    }
    if let Some(phrases) = obj.get("phrases").and_then(|v| v.as_array()) {
        for p in phrases {
            for field in ["meaning_zh", "plain_zh"] {
                if let Some(s) = p.get(field).and_then(|v| v.as_str()) {
                    if is_corrupted_translation_text(s) {
                        return false;
                    }
                }
            }
        }
    }
    if let Some(words) = obj.get("words").and_then(|v| v.as_array()) {
        for w in words {
            for field in ["meaning_zh", "plain_zh"] {
                if let Some(s) = w.get(field).and_then(|v| v.as_str()) {
                    if is_corrupted_translation_text(s) {
                        return false;
                    }
                }
            }
        }
    }
    true
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedConfig {
    data_dir: String,
}

/// 原子写入：先写入同目录 .tmp. 临时文件，再 rename 覆盖目标文件
pub fn atomic_write_file(target_path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp_name = format!("{file_name}.tmp.{}.{nanos}", std::process::id());
    let tmp_path = target_path.with_file_name(tmp_name);

    fs::write(&tmp_path, content.as_bytes()).map_err(|e| format!("写入临时文件失败: {e}"))?;
    if let Err(err) = fs::rename(&tmp_path, target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("原子替换文件失败: {err}"));
    }
    Ok(())
}

fn sanitize_filename(raw: &str, fallback: &str, required_ext: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let base = if cleaned.trim_matches('_').is_empty() {
        fallback.to_string()
    } else {
        cleaned
    };
    if base.to_lowercase().ends_with(required_ext) {
        base
    } else {
        format!("{base}{required_ext}")
    }
}

pub struct StudyHubStorage {
    data_dir: PathBuf,
    config_path: PathBuf,
    dict_index: DictionaryIndex,
    has_external_ecdict: bool,
    last_synced_at: String,
    translation_cache_index: Mutex<CacheIndex>,
    page_analysis_cache_index: Mutex<CacheIndex>,
}

impl StudyHubStorage {
    pub fn new() -> Self {
        Self::new_with_app_paths(None, None)
    }

    pub fn new_with_app_paths(
        app_data_dir: Option<PathBuf>,
        app_config_dir: Option<PathBuf>,
    ) -> Self {
        let config_path = Self::resolve_config_path_with(app_config_dir);
        let data_dir = Self::resolve_initial_data_dir(&config_path, app_data_dir);
        let mut storage = Self {
            data_dir,
            config_path,
            dict_index: build_dictionary_index(load_builtin_records()),
            has_external_ecdict: false,
            last_synced_at: Utc::now().to_rfc3339(),
            translation_cache_index: Mutex::new(CacheIndex::new(
                TRANSLATION_CACHE_VERSION,
                TRANSLATION_CACHE_MAX_ENTRIES,
            )),
            page_analysis_cache_index: Mutex::new(CacheIndex::new(
                PAGE_ANALYSIS_CACHE_VERSION,
                PAGE_ANALYSIS_CACHE_MAX_ENTRIES,
            )),
        };
        storage.initialize_data_dir();
        storage.load_external_dictionary();
        storage
    }

    #[cfg(test)]
    pub fn new_with_dir(data_dir: PathBuf, config_path: PathBuf) -> Self {
        let mut storage = Self {
            data_dir,
            config_path,
            dict_index: build_dictionary_index(load_builtin_records()),
            has_external_ecdict: false,
            last_synced_at: Utc::now().to_rfc3339(),
            translation_cache_index: Mutex::new(CacheIndex::new(
                TRANSLATION_CACHE_VERSION,
                TRANSLATION_CACHE_MAX_ENTRIES,
            )),
            page_analysis_cache_index: Mutex::new(CacheIndex::new(
                PAGE_ANALYSIS_CACHE_VERSION,
                PAGE_ANALYSIS_CACHE_MAX_ENTRIES,
            )),
        };
        storage.initialize_data_dir();
        storage.load_external_dictionary();
        storage
    }

    #[cfg(test)]
    pub fn set_cache_limits_for_test(&self, translation_max: usize, page_analysis_max: usize) {
        self.translation_cache_index.lock().unwrap().max_entries = translation_max;
        self.page_analysis_cache_index.lock().unwrap().max_entries = page_analysis_max;
    }

    fn reset_cache_indexes(&self) {
        self.translation_cache_index.lock().unwrap().reset();
        self.page_analysis_cache_index.lock().unwrap().reset();
    }

    fn resolve_config_path_with(app_config_dir: Option<PathBuf>) -> PathBuf {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            if let Some(cfg) = app_config_dir {
                return cfg.join("studyhub-config.json");
            }
        }
        let _ = app_config_dir;
        if let Some(cfg) = dirs::config_dir() {
            return cfg.join("StudyHub").join("studyhub-config.json");
        }
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("studyhub-config.json")
    }

    pub fn default_windows_dir() -> String {
        if let Some(doc_dir) = dirs::document_dir() {
            return doc_dir.join("StudyHub").to_string_lossy().to_string();
        }
        if let Some(home) = dirs::home_dir() {
            return home
                .join("Documents")
                .join("StudyHub")
                .to_string_lossy()
                .to_string();
        }
        r"C:\Users\joelt\Documents\StudyHub".to_string()
    }

    fn resolve_initial_data_dir(config_path: &Path, app_data_dir: Option<PathBuf>) -> PathBuf {
        if let Ok(raw) = fs::read_to_string(config_path) {
            if let Ok(cfg) = serde_json::from_str::<SavedConfig>(&raw) {
                let trimmed = cfg.data_dir.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed);
                }
            }
        }
        if let Ok(env_dir) = std::env::var("STUDYHUB_DATA_DIR") {
            if !env_dir.trim().is_empty() {
                return PathBuf::from(env_dir.trim());
            }
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            if let Some(dir) = app_data_dir {
                return dir.join("StudyHub");
            }
        }
        let _ = app_data_dir;
        PathBuf::from(Self::default_windows_dir())
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    pub fn watch_dirs(&self) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        (
            self.data_dir.join("quizzes"),
            self.data_dir.join("flashcards"),
            self.data_dir.join("vocab_inbox"),
            self.data_dir.join("dict"),
        )
    }

    pub fn touch_synced(&mut self) {
        self.last_synced_at = Utc::now().to_rfc3339();
    }

    fn initialize_data_dir(&mut self) {
        let subdirs = ["vocab_inbox", "quizzes", "flashcards", "results", "dict", "exports"];
        let _ = fs::create_dir_all(&self.data_dir);
        for sub in subdirs {
            let _ = fs::create_dir_all(self.data_dir.join(sub));
        }

        let vocab_path = self.data_dir.join("vocab.json");
        if !vocab_path.exists() {
            let _ = self.write_vocab_file(&VocabFile {
                version: 1,
                words: Vec::new(),
            });
        } else {
            let export_path = self.data_dir.join("exports").join("单词库.md");
            if !export_path.exists() {
                let current = self.read_vocab_file();
                let _ = self.export_markdown(Some(&current.words));
            }
        }

        let guide_path = self.data_dir.join("AGENT_GUIDE.md");
        if !guide_path.exists() {
            let _ = atomic_write_file(&guide_path, AGENT_GUIDE_CONTENT);
        }

        self.process_all_inbox_files();
    }

    pub fn set_data_dir(&mut self, new_dir: &str) -> Result<FolderStatus, String> {
        let trimmed = new_dir.trim();
        if trimmed.is_empty() {
            return Err("数据目录路径不能为空".to_string());
        }
        let target = PathBuf::from(trimmed);
        fs::create_dir_all(&target).map_err(|e| format!("无法创建目标目录: {e}"))?;
        let canonical = fs::canonicalize(&target).unwrap_or(target);
        // 去掉 Windows 扩展路径前缀 \\?\，保持路径整洁可读
        let clean_str = canonical
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .to_string();
        self.data_dir = PathBuf::from(&clean_str);
        self.reset_cache_indexes();

        let mut root_obj = fs::read_to_string(&self.config_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        root_obj.insert("dataDir".to_string(), serde_json::Value::String(clean_str));
        if let Ok(json) = serde_json::to_string_pretty(&serde_json::Value::Object(root_obj)) {
            let _ = atomic_write_file(&self.config_path, &json);
        }

        self.initialize_data_dir();
        self.load_external_dictionary();
        self.touch_synced();
        Ok(self.get_status())
    }

    pub fn load_external_dictionary(&mut self) {
        let dict_dir = self.data_dir.join("dict");
        let mut records = load_builtin_records();
        let mut loaded_external = false;

        if let Ok(entries) = fs::read_dir(&dict_dir) {
            let mut json_file: Option<PathBuf> = None;
            let mut csv_file: Option<PathBuf> = None;
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let lower = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if lower.contains(".tmp.") {
                    continue;
                }
                if json_file.is_none() && lower.ends_with(".json") {
                    json_file = Some(path);
                } else if csv_file.is_none() && lower.ends_with(".csv") {
                    csv_file = Some(path);
                }
            }

            if let Some(jf) = json_file {
                if let Ok(raw) = fs::read_to_string(&jf) {
                    if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
                        for item in arr {
                            if let Some(word) = item.get("word").and_then(|v| v.as_str()) {
                                let translation = item
                                    .get("translation")
                                    .or_else(|| item.get("meaning_zh"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                records.push(EcdictRecord {
                                    word: word.to_string(),
                                    phonetic: item
                                        .get("phonetic")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    pos: item
                                        .get("pos")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    translation,
                                    exchange: item
                                        .get("exchange")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                });
                            }
                        }
                        loaded_external = true;
                    }
                }
            }

            if let Some(cf) = csv_file {
                if let Ok(mut rdr) = csv::ReaderBuilder::new().flexible(true).from_path(&cf) {
                    let lower_headers: Vec<String> = rdr
                        .headers()
                        .ok()
                        .map(|headers| headers.iter().map(|h| h.trim().to_lowercase()).collect())
                        .unwrap_or_default();

                    let word_idx = lower_headers.iter().position(|h| h == "word");
                    let phonetic_idx = lower_headers.iter().position(|h| h == "phonetic");
                    let trans_idx = lower_headers.iter().position(|h| h == "translation");
                    let pos_idx = lower_headers.iter().position(|h| h == "pos");
                    let exchange_idx = lower_headers.iter().position(|h| h == "exchange");

                    if let (Some(wi), Some(ti)) = (word_idx, trans_idx) {
                        for result in rdr.records().flatten() {
                            let word = result.get(wi).unwrap_or("").trim();
                            let translation = result.get(ti).unwrap_or("").trim();
                            if word.is_empty() || translation.is_empty() {
                                continue;
                            }
                            records.push(EcdictRecord {
                                word: word.to_string(),
                                phonetic: phonetic_idx
                                    .and_then(|i| result.get(i))
                                    .unwrap_or("")
                                    .trim()
                                    .to_string(),
                                pos: pos_idx
                                    .and_then(|i| result.get(i))
                                    .unwrap_or("")
                                    .trim()
                                    .to_string(),
                                translation: translation.to_string(),
                                exchange: exchange_idx
                                    .and_then(|i| result.get(i))
                                    .unwrap_or("")
                                    .trim()
                                    .to_string(),
                            });
                        }
                        loaded_external = true;
                    }
                }
            }
        }

        self.dict_index = build_dictionary_index(records);
        self.has_external_ecdict = loaded_external;
        self.touch_synced();
    }

    pub fn save_external_dict_csv(
        &mut self,
        filename: &str,
        csv_content: &str,
    ) -> Result<(FolderStatus, StorageChangeEvent), String> {
        let final_name = sanitize_filename(filename, "ecdict.csv", ".csv");
        atomic_write_file(&self.data_dir.join("dict").join(&final_name), csv_content)?;
        self.load_external_dictionary();
        let evt = StorageChangeEvent {
            event_type: "dict_updated".to_string(),
            message: Some(format!("已导入离线词典 {final_name}")),
            added_count: None,
        };
        Ok((self.get_status(), evt))
    }

    pub fn lookup(&self, surface: &str, options: &LookupOptionsInput) -> LookupResult {
        lookup_word(surface, options, &self.dict_index)
    }

    // ==================== Vocab 读写 ====================

    pub fn read_vocab_file(&self) -> VocabFile {
        let vocab_path = self.data_dir.join("vocab.json");
        if let Ok(raw) = fs::read_to_string(&vocab_path) {
            if let Ok(parsed) = serde_json::from_str::<VocabFile>(&raw) {
                return VocabFile {
                    version: 1,
                    words: parsed.words,
                };
            }
        }
        VocabFile {
            version: 1,
            words: Vec::new(),
        }
    }

    fn write_vocab_file(&self, vocab: &VocabFile) -> Result<(), String> {
        let json = serde_json::to_string_pretty(vocab)
            .map_err(|e| format!("序列化 vocab.json 失败: {e}"))?;
        atomic_write_file(&self.data_dir.join("vocab.json"), &json)?;
        self.export_markdown(Some(&vocab.words))?;
        Ok(())
    }

    pub fn export_markdown(&self, words: Option<&[VocabEntry]>) -> Result<(String, String), String> {
        let owned;
        let slice = match words {
            Some(w) => w,
            None => {
                owned = self.read_vocab_file().words;
                &owned
            }
        };
        let md = export_vocab_to_markdown(slice);
        let export_path = self.data_dir.join("exports").join("单词库.md");
        atomic_write_file(&export_path, &md)?;
        Ok((md, export_path.to_string_lossy().to_string()))
    }

    pub fn add_vocab(&mut self, input: &AddVocabInput) -> Result<AddVocabResponse, String> {
        let current = self.read_vocab_file();
        let today = format_today_ymd();
        let now_iso = Utc::now().to_rfc3339();
        let (words, entry, is_new) = add_or_increment_vocab(current.words, input, &today, &now_iso);
        let updated = VocabFile { version: 1, words };
        self.write_vocab_file(&updated)?;
        self.touch_synced();
        Ok(AddVocabResponse {
            entry,
            is_new,
            vocab: updated,
        })
    }

    pub fn update_vocab(
        &mut self,
        id: &str,
        patch: &UpdateVocabPatch,
    ) -> Result<VocabFile, String> {
        let mut current = self.read_vocab_file();
        if let Some(raw_word) = &patch.word {
            let trimmed = raw_word.trim();
            if trimmed.is_empty() {
                return Err("英文单词不能为空".to_string());
            }
            let new_key = normalize_word_key(trimmed);
            if current
                .words
                .iter()
                .any(|w| w.id != id && normalize_word_key(&w.word) == new_key)
            {
                return Err(format!("单词库中已存在「{trimmed}」"));
            }
        }
        if let Some(status) = patch.status.as_deref() {
            mark_word_status(&mut current.words, id, status);
        }
        for w in current.words.iter_mut() {
            if w.id == id {
                if let Some(word) = &patch.word {
                    w.word = word.trim().to_string();
                }
                if let Some(m) = &patch.meaning_zh {
                    w.meaning_zh = m.trim().to_string();
                }
                if let Some(p) = &patch.phonetic {
                    w.phonetic = p.trim().to_string();
                }
                if let Some(pos) = &patch.pos {
                    w.pos = pos.trim().to_string();
                }
                if let Some(s) = &patch.subject {
                    w.subject = normalize_subject(Some(s));
                }
                if let Some(c) = &patch.context {
                    w.context = c.trim().to_string();
                }
                if patch.clear_ai_cache {
                    w.ai_cache = None;
                } else if let Some(cache) = &patch.ai_cache {
                    let mut next_cache = cache.clone();
                    if patch.word.is_none() && next_cache.synonym_card.is_none() {
                        next_cache.synonym_card =
                            w.ai_cache.as_ref().and_then(|c| c.synonym_card.clone());
                    }
                    w.ai_cache = Some(next_cache);
                }
            }
        }
        self.write_vocab_file(&current)?;
        self.touch_synced();
        Ok(current)
    }

    pub fn delete_vocab(&mut self, id: &str) -> Result<VocabFile, String> {
        let mut current = self.read_vocab_file();
        current.words.retain(|w| w.id != id);
        self.write_vocab_file(&current)?;
        self.touch_synced();
        Ok(current)
    }

    pub fn record_review(&mut self, id: &str, remembered: bool) -> Result<VocabFile, String> {
        let mut current = self.read_vocab_file();
        let today = format_today_ymd();
        for w in current.words.iter_mut() {
            if w.id == id {
                w.review = calculate_next_review(w.review.interval_days, remembered, &today);
            }
        }
        self.write_vocab_file(&current)?;
        self.touch_synced();
        Ok(current)
    }

    // ==================== vocab_inbox 合并 ====================

    fn process_all_inbox_files(&mut self) {
        let inbox_dir = self.data_dir.join("vocab_inbox");
        let Ok(entries) = fs::read_dir(&inbox_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase();
            if path.is_file() && name.ends_with(".json") && !name.contains(".tmp.") {
                let _ = self.process_single_inbox_file(&path);
            }
        }
    }

    pub fn process_single_inbox_file(&mut self, file_path: &Path) -> Option<StorageChangeEvent> {
        if !file_path.exists() {
            return None;
        }
        let raw = fs::read_to_string(file_path).ok()?;
        let inbox_words: Vec<VocabInboxItem> =
            if let Ok(file) = serde_json::from_str::<VocabInboxFile>(&raw) {
                file.words
            } else if let Ok(arr) = serde_json::from_str::<Vec<VocabInboxItem>>(&raw) {
                arr
            } else {
                return None;
            };

        let current = self.read_vocab_file();
        let today = format_today_ymd();
        let now_iso = Utc::now().to_rfc3339();
        let (merged_words, added_count) =
            merge_inbox_words(current.words, &inbox_words, &today, &now_iso);
        if added_count > 0 {
            let _ = self.write_vocab_file(&VocabFile {
                version: 1,
                words: merged_words,
            });
        }
        let _ = fs::remove_file(file_path);
        self.touch_synced();
        Some(StorageChangeEvent {
            event_type: "inbox_merged".to_string(),
            message: Some(format!("已从 vocab_inbox 合并 {added_count} 个新单词")),
            added_count: Some(added_count),
        })
    }

    pub fn drop_inbox_file(
        &mut self,
        filename: &str,
        content: &VocabInboxFile,
    ) -> Result<(usize, VocabFile, Option<StorageChangeEvent>), String> {
        let final_name = sanitize_filename(filename, "inbox.json", ".json");
        let file_path = self.data_dir.join("vocab_inbox").join(&final_name);
        let json = serde_json::to_string_pretty(content)
            .map_err(|e| format!("序列化 vocab_inbox 失败: {e}"))?;
        atomic_write_file(&file_path, &json)?;
        let evt = self.process_single_inbox_file(&file_path);
        let added = evt.as_ref().and_then(|e| e.added_count).unwrap_or(0);
        Ok((added, self.read_vocab_file(), evt))
    }

    // ==================== Quizzes & Results ====================

    fn normalize_quiz(mut raw: QuizFile, filename: String) -> QuizFile {
        if raw.title.trim().is_empty() {
            raw.title = raw.quiz_id.clone();
        }
        raw.subject = normalize_subject(Some(&raw.subject));
        if raw.pass_rate <= 0.0 || raw.pass_rate > 100.0 {
            raw.pass_rate = 80.0;
        }
        for (idx, q) in raw.questions.iter_mut().enumerate() {
            if q.id.trim().is_empty() {
                q.id = format!("q{}", idx + 1);
            }
            if q.options.is_empty() {
                q.options = vec!["True".to_string(), "False".to_string()];
            }
            if q.question_type != "true_false" && q.question_type != "multiple_choice" {
                q.question_type = if q.options.len() == 2 {
                    "true_false".to_string()
                } else {
                    "multiple_choice".to_string()
                };
            }
        }
        raw.filename = Some(filename);
        raw
    }

    pub fn list_quizzes(&self) -> Vec<QuizFile> {
        let quizzes_dir = self.data_dir.join("quizzes");
        let Ok(entries) = fs::read_dir(&quizzes_dir) else {
            return Vec::new();
        };

        let mut files: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if !p.is_file() {
                    return None;
                }
                let name = p.file_name()?.to_str()?.to_string();
                let lower = name.to_lowercase();
                if lower.ends_with(".json") && !lower.contains(".tmp.") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        files.sort();

        let mut quizzes = Vec::new();
        for f in files {
            if let Ok(raw) = fs::read_to_string(quizzes_dir.join(&f)) {
                if let Ok(parsed) = serde_json::from_str::<QuizFile>(&raw) {
                    if !parsed.quiz_id.is_empty() && !parsed.questions.is_empty() {
                        quizzes.push(Self::normalize_quiz(parsed, f));
                    }
                }
            }
        }
        quizzes
    }

    fn normalize_flashcard_deck(mut raw: FlashcardDeckFile, filename: String) -> FlashcardDeckFile {
        if raw.title.trim().is_empty() {
            raw.title = raw.deck_id.clone();
        }
        raw.subject = normalize_subject(Some(&raw.subject));
        raw.cards
            .retain(|c| !c.front.trim().is_empty() && !c.back.trim().is_empty());
        for (idx, c) in raw.cards.iter_mut().enumerate() {
            if c.id.trim().is_empty() {
                c.id = format!("c{}", idx + 1);
            }
        }
        raw.filename = Some(filename);
        raw
    }

    pub fn list_flashcards(&self) -> Vec<FlashcardDeckFile> {
        let flashcards_dir = self.data_dir.join("flashcards");
        let Ok(entries) = fs::read_dir(&flashcards_dir) else {
            return Vec::new();
        };

        let mut files: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if !p.is_file() {
                    return None;
                }
                let name = p.file_name()?.to_str()?.to_string();
                let lower = name.to_lowercase();
                if lower.ends_with(".json") && !lower.contains(".tmp.") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        files.sort();

        let mut decks = Vec::new();
        for f in files {
            if let Ok(raw) = fs::read_to_string(flashcards_dir.join(&f)) {
                if let Ok(parsed) = serde_json::from_str::<FlashcardDeckFile>(&raw) {
                    if !parsed.deck_id.is_empty() && !parsed.cards.is_empty() {
                        let normalized = Self::normalize_flashcard_deck(parsed, f);
                        if !normalized.cards.is_empty() {
                            decks.push(normalized);
                        }
                    }
                }
            }
        }
        decks
    }

    pub fn import_quiz(
        &mut self,
        filename: &str,
        quiz: QuizFile,
    ) -> Result<(QuizFile, Vec<QuizFile>, StorageChangeEvent), String> {
        if quiz.quiz_id.trim().is_empty() || quiz.questions.is_empty() {
            return Err("测验 JSON 格式无效：需要包含 quiz_id 和非空的 questions 数组".to_string());
        }
        let fallback = format!("{}.json", quiz.quiz_id);
        let final_name = sanitize_filename(filename, &fallback, ".json");
        let normalized = Self::normalize_quiz(quiz, final_name.clone());
        let mut clean = normalized.clone();
        clean.filename = None;
        let json = serde_json::to_string_pretty(&clean)
            .map_err(|e| format!("序列化测验失败: {e}"))?;
        atomic_write_file(&self.data_dir.join("quizzes").join(&final_name), &json)?;
        self.touch_synced();
        let evt = StorageChangeEvent {
            event_type: "quizzes_updated".to_string(),
            message: Some(format!("已导入测验：{}", normalized.title)),
            added_count: None,
        };
        Ok((normalized, self.list_quizzes(), evt))
    }

    pub fn save_quiz_result(
        &mut self,
        filename: &str,
        mut result: QuizResultFile,
    ) -> Result<(QuizResultFile, StorageChangeEvent), String> {
        let final_name = sanitize_filename(filename, "result.json", ".json");
        result.filename = None;
        let json = serde_json::to_string_pretty(&result)
            .map_err(|e| format!("序列化测验结果失败: {e}"))?;
        atomic_write_file(&self.data_dir.join("results").join(&final_name), &json)?;
        result.filename = Some(final_name.clone());
        self.touch_synced();
        let evt = StorageChangeEvent {
            event_type: "results_updated".to_string(),
            message: Some(format!("测验结果已保存：{final_name}")),
            added_count: None,
        };
        Ok((result, evt))
    }

    pub fn list_results(&self) -> Vec<QuizResultFile> {
        let results_dir = self.data_dir.join("results");
        let Ok(entries) = fs::read_dir(&results_dir) else {
            return Vec::new();
        };

        let files: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if !p.is_file() {
                    return None;
                }
                let name = p.file_name()?.to_str()?.to_string();
                let lower = name.to_lowercase();
                if lower.ends_with(".json") && !lower.contains(".tmp.") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();

        let mut results = Vec::new();
        for f in files {
            if let Ok(raw) = fs::read_to_string(results_dir.join(&f)) {
                if let Ok(mut parsed) = serde_json::from_str::<QuizResultFile>(&raw) {
                    if !parsed.quiz_id.is_empty() {
                        parsed.filename = Some(f);
                        results.push(parsed);
                    }
                }
            }
        }
        results.sort_by(|a, b| {
            b.finished_at
                .cmp(&a.finished_at)
                .then_with(|| b.filename.cmp(&a.filename))
        });
        results
    }

    pub fn get_status(&self) -> FolderStatus {
        let vocab = self.read_vocab_file();
        let learning_count = vocab.words.iter().filter(|w| w.status == "learning").count();
        let learned_count = vocab.words.iter().filter(|w| w.status == "learned").count();
        let quizzes = self.list_quizzes();
        let flashcards = self.list_flashcards();
        let results = self.list_results();
        let export_path = self.data_dir.join("exports").join("单词库.md");

        FolderStatus {
            data_dir: self.data_dir.to_string_lossy().to_string(),
            default_windows_dir: Self::default_windows_dir(),
            platform: std::env::consts::OS.to_string(),
            vocab_count: vocab.words.len(),
            learning_count,
            learned_count,
            quiz_count: quizzes.len(),
            flashcard_deck_count: flashcards.len(),
            result_count: results.len(),
            ecdict_entries_count: self.dict_index.by_word.len(),
            has_external_ecdict: self.has_external_ecdict,
            export_exists: export_path.exists(),
            export_path: export_path.to_string_lossy().to_string(),
            last_synced_at: self.last_synced_at.clone(),
        }
    }

    fn ensure_cache_loaded(
        index: &mut CacheIndex,
        path: &Path,
        validator: fn(&serde_json::Value) -> bool,
    ) {
        if index.loaded {
            return;
        }
        index.entries.clear();
        index.seq = 0;
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(entries_obj) = parsed.get("entries").and_then(|v| v.as_object()) {
                    for (k, v) in entries_obj {
                        if k.trim().is_empty() || !validator(v) {
                            continue;
                        }
                        index.seq += 1;
                        let seq = index.seq;
                        index.entries.insert(k.clone(), (seq, v.clone()));
                    }
                }
            }
        }
        Self::evict_oldest_if_needed(index);
        index.loaded = true;
    }

    fn evict_oldest_if_needed(index: &mut CacheIndex) -> usize {
        if index.entries.len() <= index.max_entries {
            return 0;
        }
        let excess = index.entries.len() - index.max_entries;
        if excess == 1 {
            if let Some(oldest_key) = index
                .entries
                .iter()
                .min_by_key(|(_, (seq, _))| *seq)
                .map(|(k, _)| k.clone())
            {
                index.entries.remove(&oldest_key);
                return 1;
            }
            return 0;
        }
        let mut ordered: Vec<(u64, String)> = index
            .entries
            .iter()
            .map(|(k, (seq, _))| (*seq, k.clone()))
            .collect();
        ordered.sort_by_key(|(seq, _)| *seq);
        let mut evicted = 0usize;
        for (_, key) in ordered.into_iter().take(excess) {
            if index.entries.remove(&key).is_some() {
                evicted += 1;
            }
        }
        evicted
    }

    fn touch_and_get_entry(index: &mut CacheIndex, key: &str) -> Option<serde_json::Value> {
        let next_seq = index.seq + 1;
        if let Some((seq, val)) = index.entries.get_mut(key) {
            index.seq = next_seq;
            *seq = next_seq;
            Some(val.clone())
        } else {
            None
        }
    }

    fn merge_entries_into_index(
        index: &mut CacheIndex,
        entries: HashMap<String, serde_json::Value>,
        validator: fn(&serde_json::Value) -> bool,
    ) -> (usize, bool) {
        let mut written = 0usize;
        let mut changed = false;
        for (key, val) in entries {
            if key.trim().is_empty() || !validator(&val) {
                continue;
            }
            index.seq += 1;
            let seq = index.seq;
            match index.entries.get_mut(&key) {
                Some((existing_seq, existing_val)) => {
                    *existing_seq = seq;
                    if *existing_val != val {
                        *existing_val = val;
                        changed = true;
                        written += 1;
                    }
                }
                None => {
                    index.entries.insert(key, (seq, val));
                    changed = true;
                    written += 1;
                }
            }
        }
        (written, changed)
    }

    fn replace_cache_index_from_payload(
        index: &mut CacheIndex,
        payload: &serde_json::Value,
        validator: fn(&serde_json::Value) -> bool,
    ) {
        index.entries.clear();
        index.seq = 0;
        if let Some(entries_obj) = payload.get("entries").and_then(|v| v.as_object()) {
            for (k, v) in entries_obj {
                if k.trim().is_empty() || !validator(v) {
                    continue;
                }
                index.seq += 1;
                let seq = index.seq;
                index.entries.insert(k.clone(), (seq, v.clone()));
            }
        }
        Self::evict_oldest_if_needed(index);
        index.loaded = true;
    }

    fn cache_index_to_value(index: &CacheIndex) -> serde_json::Value {
        let mut map = serde_json::Map::with_capacity(index.entries.len());
        for (k, (_, v)) in &index.entries {
            map.insert(k.clone(), v.clone());
        }
        serde_json::json!({
            "version": index.version,
            "entries": serde_json::Value::Object(map)
        })
    }

    fn write_cache_index_to_disk(
        path: &Path,
        index: &CacheIndex,
        err_prefix: &str,
    ) -> Result<(), String> {
        let payload = Self::cache_index_to_value(index);
        let text = serde_json::to_string(&payload).map_err(|e| format!("{err_prefix}: {e}"))?;
        atomic_write_file(path, &text)
    }

    pub fn translation_cache_path(&self) -> PathBuf {
        self.data_dir.join("translation_cache.json")
    }

    pub fn read_translation_cache(&self) -> serde_json::Value {
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_translation_cache_entry);
        Self::cache_index_to_value(&index)
    }

    pub fn write_translation_cache(&self, payload: &serde_json::Value) -> Result<(), String> {
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::replace_cache_index_from_payload(&mut index, payload, is_valid_translation_cache_entry);
        Self::write_cache_index_to_disk(&path, &index, "序列化翻译缓存失败")
    }

    pub fn lookup_translation_cache_keys(
        &self,
        keys: Vec<String>,
    ) -> HashMap<String, serde_json::Value> {
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_translation_cache_entry);
        let mut out = HashMap::new();
        for key in keys {
            if let Some(val) = Self::touch_and_get_entry(&mut index, &key) {
                out.insert(key, val);
            }
        }
        out
    }

    pub fn upsert_translation_cache_entries(
        &self,
        entries: HashMap<String, serde_json::Value>,
    ) -> Result<usize, String> {
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_translation_cache_entry);
        let (written, changed) =
            Self::merge_entries_into_index(&mut index, entries, is_valid_translation_cache_entry);
        let evicted = Self::evict_oldest_if_needed(&mut index);
        if changed || evicted > 0 {
            Self::write_cache_index_to_disk(&path, &index, "序列化翻译缓存失败")?;
        }
        Ok(written)
    }

    pub fn delete_translation_cache_keys(&self, keys: Vec<String>) -> Result<usize, String> {
        if keys.is_empty() {
            return Ok(0);
        }
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_translation_cache_entry);
        let mut removed = 0usize;
        for key in keys {
            if index.entries.remove(&key).is_some() {
                removed += 1;
            }
        }
        if removed > 0 {
            Self::write_cache_index_to_disk(&path, &index, "序列化翻译缓存失败")?;
        }
        Ok(removed)
    }

    pub fn delete_translation_cache_by_word(&self, word_key: String) -> Result<usize, String> {
        let normalized = word_key.trim().to_lowercase();
        if normalized.is_empty() {
            return Ok(0);
        }
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_translation_cache_entry);
        let before = index.entries.len();
        index.entries.retain(|k, _| {
            let parts: Vec<&str> = k.split('|').collect();
            !(parts.len() >= 3 && parts[2] == normalized)
        });
        let removed = before.saturating_sub(index.entries.len());
        if removed > 0 {
            Self::write_cache_index_to_disk(&path, &index, "序列化翻译缓存失败")?;
        }
        Ok(removed)
    }

    pub fn get_translation_cache_aliases(&self) -> Vec<TranslationAlias> {
        let path = self.translation_cache_path();
        let mut index = self.translation_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_translation_cache_entry);
        let mut seen: HashSet<(String, String)> = HashSet::new();
        let mut aliases: Vec<TranslationAlias> = Vec::new();
        for (_, val) in index.entries.values() {
            let Some(surface) = val.get("surface").and_then(|v| v.as_str()).map(str::trim) else {
                continue;
            };
            let Some(word) = val.get("word").and_then(|v| v.as_str()).map(str::trim) else {
                continue;
            };
            if surface.is_empty() || word.is_empty() {
                continue;
            }
            let surface_norm = normalize_word_key(surface);
            let word_norm = normalize_word_key(word);
            if surface_norm.is_empty() || word_norm.is_empty() || surface_norm == word_norm {
                continue;
            }
            if seen.insert((surface_norm, word_norm)) {
                aliases.push(TranslationAlias {
                    surface: surface.to_string(),
                    word: word.to_string(),
                });
            }
        }
        aliases.sort_by(|a, b| {
            a.surface
                .to_lowercase()
                .cmp(&b.surface.to_lowercase())
                .then_with(|| a.word.to_lowercase().cmp(&b.word.to_lowercase()))
        });
        aliases
    }

    pub fn quiz_progress_path(&self) -> PathBuf {
        self.data_dir.join("quiz_progress.json")
    }

    pub fn read_quiz_progress(&self) -> serde_json::Value {
        let path = self.quiz_progress_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if parsed.is_object() {
                    return parsed;
                }
            }
        }
        serde_json::json!({
            "version": 1,
            "entries": {}
        })
    }

    pub fn write_quiz_progress(&self, payload: &serde_json::Value) -> Result<(), String> {
        let path = self.quiz_progress_path();
        let text = serde_json::to_string_pretty(payload)
            .map_err(|e| format!("序列化测验进度失败: {e}"))?;
        atomic_write_file(&path, &text)
    }

    pub fn page_analysis_cache_path(&self) -> PathBuf {
        self.data_dir.join("page_analysis_cache.json")
    }

    pub fn read_page_analysis_cache(&self) -> serde_json::Value {
        let path = self.page_analysis_cache_path();
        let mut index = self.page_analysis_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_page_analysis_cache_entry);
        Self::cache_index_to_value(&index)
    }

    pub fn write_page_analysis_cache(&self, payload: &serde_json::Value) -> Result<(), String> {
        let path = self.page_analysis_cache_path();
        let mut index = self.page_analysis_cache_index.lock().unwrap();
        Self::replace_cache_index_from_payload(&mut index, payload, is_valid_page_analysis_cache_entry);
        Self::write_cache_index_to_disk(&path, &index, "序列化页面预译缓存失败")
    }

    pub fn get_page_analysis_cache_entries(
        &self,
        keys: Vec<String>,
    ) -> HashMap<String, serde_json::Value> {
        let path = self.page_analysis_cache_path();
        let mut index = self.page_analysis_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_page_analysis_cache_entry);
        let mut out = HashMap::new();
        for key in keys {
            if let Some(val) = Self::touch_and_get_entry(&mut index, &key) {
                out.insert(key, val);
            }
        }
        out
    }

    pub fn upsert_page_analysis_cache_entries(
        &self,
        entries: HashMap<String, serde_json::Value>,
    ) -> Result<usize, String> {
        let path = self.page_analysis_cache_path();
        let mut index = self.page_analysis_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_page_analysis_cache_entry);
        let (written, changed) =
            Self::merge_entries_into_index(&mut index, entries, is_valid_page_analysis_cache_entry);
        let evicted = Self::evict_oldest_if_needed(&mut index);
        if changed || evicted > 0 {
            Self::write_cache_index_to_disk(&path, &index, "序列化页面预译缓存失败")?;
        }
        Ok(written)
    }

    pub fn delete_page_analysis_cache_entry(&self, key: String) -> Result<bool, String> {
        if key.trim().is_empty() {
            return Ok(false);
        }
        let path = self.page_analysis_cache_path();
        let mut index = self.page_analysis_cache_index.lock().unwrap();
        Self::ensure_cache_loaded(&mut index, &path, is_valid_page_analysis_cache_entry);
        let removed = index.entries.remove(&key).is_some();
        if removed {
            Self::write_cache_index_to_disk(&path, &index, "序列化页面预译缓存失败")?;
        }
        Ok(removed)
    }

    pub fn speaking_bank_path(&self) -> PathBuf {
        self.data_dir.join("speaking_bank.json")
    }

    pub fn read_speaking_bank(&self) -> serde_json::Value {
        let path = self.speaking_bank_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if parsed.is_object() {
                    return parsed;
                }
            }
        }
        serde_json::json!({
            "version": 1,
            "patterns": [],
            "custom_drills": [],
            "history": []
        })
    }

    pub fn write_speaking_bank(&self, payload: &serde_json::Value) -> Result<(), String> {
        let path = self.speaking_bank_path();
        let text = serde_json::to_string_pretty(payload)
            .map_err(|e| format!("序列化句构口语库失败: {e}"))?;
        atomic_write_file(&path, &text)
    }

    pub fn write_vocab_file_public(&mut self, vocab: &VocabFile) -> Result<(), String> {
        self.write_vocab_file(vocab)?;
        self.touch_synced();
        Ok(())
    }

    pub fn list_raw_subdir_files(&self, subdir: &str, exts: &[&str]) -> Vec<(String, String, u64)> {
        let dir = self.data_dir.join(subdir);
        let Ok(entries) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()).map(|s| s.to_string()) else {
                continue;
            };
            let lower = name.to_lowercase();
            if lower.contains(".tmp.") || !exts.iter().any(|ext| lower.ends_with(ext)) {
                continue;
            }
            if let Ok(content) = fs::read_to_string(&path) {
                let modified_ms = fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                out.push((name, content, modified_ms));
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    pub fn write_raw_subdir_file(
        &self,
        subdir: &str,
        filename: &str,
        content: &str,
        required_ext: &str,
    ) -> Result<String, String> {
        let final_name = sanitize_filename(filename, "item", required_ext);
        let path = self.data_dir.join(subdir).join(&final_name);
        atomic_write_file(&path, content)?;
        Ok(final_name)
    }

    pub fn remove_missing_subdir_files(
        &self,
        subdir: &str,
        keep_filenames: &std::collections::HashSet<String>,
        exts: &[&str],
    ) {
        let dir = self.data_dir.join(subdir);
        let Ok(entries) = fs::read_dir(&dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let lower = name.to_lowercase();
            if lower.contains(".tmp.") || !exts.iter().any(|ext| lower.ends_with(ext)) {
                continue;
            }
            if !keep_filenames.contains(name) {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::QuizQuestion;
    use tempfile::tempdir;

    #[test]
    fn fresh_data_dir_starts_blank_and_handles_agent_protocol() {
        let tmp = tempdir().unwrap();
        let data_dir = tmp.path().join("StudyHub");
        let cfg_path = tmp.path().join("config.json");

        let mut store = StudyHubStorage::new_with_dir(data_dir.clone(), cfg_path);
        assert_eq!(store.read_vocab_file().words.len(), 0);
        assert_eq!(store.list_quizzes().len(), 0);
        assert_eq!(store.list_results().len(), 0);
        assert!(data_dir.join("AGENT_GUIDE.md").exists());

        // Agent drops a quiz
        let quiz = QuizFile {
            quiz_id: "rust-parity-q1".to_string(),
            title: "Rust Parity Quiz".to_string(),
            subject: "ICT".to_string(),
            pass_rate: 80.0,
            glossary: Default::default(),
            questions: vec![QuizQuestion {
                id: "q1".to_string(),
                question_type: String::new(),
                stem: "Rust storage maintains parity?".to_string(),
                options: vec!["True".to_string(), "False".to_string()],
                correct_index: 0,
                explanation_zh: "完全兼容".to_string(),
                hint: None,
                source: None,
            }],
            filename: None,
        };
        let (saved, list, _) = store.import_quiz("rust-parity-q1.json", quiz).unwrap();
        assert_eq!(saved.questions[0].question_type, "true_false");
        assert_eq!(list.len(), 1);

        // Agent drops inbox batch -> merged & deleted
        let (added, vocab, _) = store
            .drop_inbox_file(
                "batch.json",
                &VocabInboxFile {
                    words: vec![VocabInboxItem {
                        word: "throughput".to_string(),
                        meaning_zh: Some("吞吐量".to_string()),
                        phonetic: None,
                        pos: None,
                        context: None,
                        source: None,
                        subject: Some("ICT".to_string()),
                    }],
                },
            )
            .unwrap();
        assert_eq!(added, 1);
        assert_eq!(vocab.words.len(), 1);
        assert!(!data_dir.join("vocab_inbox").join("batch.json").exists());

        // Agent drops a flashcard deck
        assert_eq!(store.list_flashcards().len(), 0);
        let deck_json = serde_json::json!({
            "deck_id": "rust-fc-1",
            "title": "Rust Flashcards",
            "subject": "Information Systems & Organisations",
            "cards": [
                { "id": "c1", "front": "What is ERP?", "back": "Enterprise Resource Planning" }
            ]
        })
        .to_string();
        atomic_write_file(&data_dir.join("flashcards").join("rust-fc-1.json"), &deck_json).unwrap();
        assert_eq!(store.list_flashcards().len(), 1);
        assert_eq!(store.get_status().flashcard_deck_count, 1);

        // Quiz progress read/write round-trip
        let default_progress = store.read_quiz_progress();
        assert_eq!(default_progress["version"], 1);
        let progress_payload = serde_json::json!({
            "version": 1,
            "entries": {
                "rust-parity-q1": {
                    "quiz_id": "rust-parity-q1",
                    "current_index": 0,
                    "answers": { "q1": { "chosen_index": 0, "used_hint": false } },
                    "revealed_hints": [],
                    "words_looked_up": [],
                    "started_at": "2026-12-06T01:00:00Z",
                    "updated_at": "2026-12-06T01:01:00Z"
                }
            }
        });
        store.write_quiz_progress(&progress_payload).unwrap();
        let loaded_progress = store.read_quiz_progress();
        assert_eq!(loaded_progress["entries"]["rust-parity-q1"]["answers"]["q1"]["chosen_index"], 0);

        // Page analysis cache read/write round-trip
        let default_page_cache = store.read_page_analysis_cache();
        assert_eq!(default_page_cache["version"], 1);
        let page_cache_payload = serde_json::json!({
            "version": 1,
            "entries": {
                "model|abcd1234": {
                    "id": "b0",
                    "translation_zh": "波特五力模型",
                    "phrases": [{ "text": "Porter's Five Forces", "meaning_zh": "波特五力模型" }],
                    "words": []
                }
            }
        });
        store.write_page_analysis_cache(&page_cache_payload).unwrap();
        let loaded_page_cache = store.read_page_analysis_cache();
        assert_eq!(
            loaded_page_cache["entries"]["model|abcd1234"]["phrases"][0]["text"],
            "Porter's Five Forces"
        );

        // Results sorted descending by finished_at across different quiz_ids
        let r_older = QuizResultFile {
            quiz_id: "z-quiz".to_string(),
            title: "Z".to_string(),
            subject: "ICT".to_string(),
            finished_at: "2026-12-06T01:00:00Z".to_string(),
            duration_seconds: None,
            score: 1,
            total: 2,
            percent: 50.0,
            answers: vec![],
            words_looked_up: vec![],
            filename: None,
        };
        let r_newer = QuizResultFile {
            quiz_id: "a-quiz".to_string(),
            title: "A".to_string(),
            subject: "ICT".to_string(),
            finished_at: "2026-12-06T02:00:00Z".to_string(),
            duration_seconds: Some(125),
            score: 2,
            total: 2,
            percent: 100.0,
            answers: vec![],
            words_looked_up: vec![],
            filename: None,
        };
        store.save_quiz_result("z-quiz_20261206_010000.json", r_older).unwrap();
        store.save_quiz_result("a-quiz_20261206_020000.json", r_newer).unwrap();
        let listed_results = store.list_results();
        assert_eq!(listed_results.len(), 2);
        assert_eq!(listed_results[0].quiz_id, "a-quiz");
        assert_eq!(listed_results[0].duration_seconds, Some(125));
        assert_eq!(listed_results[1].quiz_id, "z-quiz");
        assert_eq!(listed_results[1].duration_seconds, None);

        // Speaking bank read/write round-trip
        let default_bank = store.read_speaking_bank();
        assert_eq!(default_bank["version"], 1);
        assert_eq!(default_bank["patterns"].as_array().unwrap().len(), 0);
        let bank_payload = serde_json::json!({
            "version": 1,
            "patterns": [{ "id": "p1", "template_en": "It's too early to [V].", "status": "learning" }],
            "custom_drills": [],
            "history": []
        });
        store.write_speaking_bank(&bank_payload).unwrap();
        let loaded_bank = store.read_speaking_bank();
        assert_eq!(loaded_bank["patterns"][0]["id"], "p1");
    }

    #[test]
    fn incremental_cache_index_filters_corrupt_entries_and_reads_never_write_disk() {
        let tmp = tempdir().unwrap();
        let data_dir = tmp.path().join("StudyHub");
        let cfg_path = tmp.path().join("config.json");
        let store = StudyHubStorage::new_with_dir(data_dir.clone(), cfg_path);

        let trans_path = store.translation_cache_path();
        let raw_pretty = serde_json::to_string_pretty(&serde_json::json!({
            "version": 4,
            "entries": {
                "e|m|good|1111": {
                    "word": "good",
                    "surface": "goods",
                    "meaning_zh": "商品",
                    "source": "api",
                    "found": true
                },
                "e|m|bad1|2222": {
                    "word": "bad1",
                    "surface": "bad1",
                    "meaning_zh": "{\"word\":\"bad1\"",
                    "source": "api",
                    "found": true
                },
                "e|m|bad2|3333": {
                    "word": "bad2",
                    "surface": "bad2",
                    "meaning_zh": "正常",
                    "context_zh": "[broken",
                    "source": "api",
                    "found": true
                },
                "e|m|bad3|4444": {
                    "word": "bad3",
                    "surface": "bad3",
                    "meaning_zh": "正常",
                    "plain_zh": "prefix \"meaning_zh\": x",
                    "source": "api",
                    "found": true
                }
            }
        }))
        .unwrap();
        fs::write(&trans_path, &raw_pretty).unwrap();

        let hits = store.lookup_translation_cache_keys(vec![
            "e|m|good|1111".to_string(),
            "e|m|bad1|2222".to_string(),
            "e|m|bad2|3333".to_string(),
            "e|m|bad3|4444".to_string(),
        ]);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits["e|m|good|1111"]["meaning_zh"], "商品");

        // Reads must never rewrite disk
        assert_eq!(fs::read_to_string(&trans_path).unwrap(), raw_pretty);

        // No-op upsert (same value) must not rewrite disk
        let mut same_map = HashMap::new();
        same_map.insert(
            "e|m|good|1111".to_string(),
            hits["e|m|good|1111"].clone(),
        );
        assert_eq!(store.upsert_translation_cache_entries(same_map).unwrap(), 0);
        assert_eq!(fs::read_to_string(&trans_path).unwrap(), raw_pretty);
    }

    #[test]
    fn incremental_cache_lru_eviction_compact_json_aliases_and_dir_reset() {
        let tmp = tempdir().unwrap();
        let data_dir = tmp.path().join("StudyHubA");
        let data_dir_b = tmp.path().join("StudyHubB");
        let cfg_path = tmp.path().join("config.json");
        let mut store = StudyHubStorage::new_with_dir(data_dir.clone(), cfg_path);
        store.set_cache_limits_for_test(2, 2);

        let mut e1 = HashMap::new();
        e1.insert(
            "e|m|oblige|aaa".to_string(),
            serde_json::json!({
                "word": "oblige",
                "surface": "obligates",
                "meaning_zh": "迫使",
                "source": "api",
                "found": true
            }),
        );
        e1.insert(
            "w|m|oblige".to_string(),
            serde_json::json!({
                "word": "oblige",
                "surface": "oblige",
                "meaning_zh": "迫使",
                "source": "api",
                "found": true
            }),
        );
        assert_eq!(store.upsert_translation_cache_entries(e1).unwrap(), 2);

        // Compact JSON (single line, no pretty indentation)
        let disk_raw = fs::read_to_string(store.translation_cache_path()).unwrap();
        assert!(!disk_raw.contains('\n'));
        assert!(!disk_raw.contains("  "));

        // Touch e|m|oblige|aaa so w|m|oblige becomes LRU oldest
        let looked = store.lookup_translation_cache_keys(vec!["e|m|oblige|aaa".to_string()]);
        assert_eq!(looked.len(), 1);

        // Insert a 3rd entry -> evicts w|m|oblige, keeps e|m|oblige|aaa
        let mut e2 = HashMap::new();
        e2.insert(
            "e|m|margin|bbb".to_string(),
            serde_json::json!({
                "word": "margin",
                "surface": "margins",
                "meaning_zh": "利润率",
                "source": "api",
                "found": true
            }),
        );
        assert_eq!(store.upsert_translation_cache_entries(e2).unwrap(), 1);

        let check = store.lookup_translation_cache_keys(vec![
            "w|m|oblige".to_string(),
            "e|m|oblige|aaa".to_string(),
            "e|m|margin|bbb".to_string(),
        ]);
        assert!(!check.contains_key("w|m|oblige"));
        assert!(check.contains_key("e|m|oblige|aaa"));
        assert!(check.contains_key("e|m|margin|bbb"));

        // Aliases only include surface != word (deduplicated)
        let aliases = store.get_translation_cache_aliases();
        assert_eq!(
            aliases,
            vec![
                TranslationAlias {
                    surface: "margins".to_string(),
                    word: "margin".to_string(),
                },
                TranslationAlias {
                    surface: "obligates".to_string(),
                    word: "oblige".to_string(),
                },
            ]
        );

        // delete_translation_cache_by_word normalizes trim + lowercase; empty returns 0
        assert_eq!(store.delete_translation_cache_by_word("   ".to_string()).unwrap(), 0);
        assert_eq!(store.delete_translation_cache_by_word("  MARGIN ".to_string()).unwrap(), 1);
        assert_eq!(store.delete_translation_cache_keys(vec!["e|m|oblige|aaa".to_string()]).unwrap(), 1);
        assert_eq!(store.delete_translation_cache_keys(vec!["e|m|oblige|aaa".to_string()]).unwrap(), 0);

        // Page analysis incremental + LRU + delete
        let mut p1 = HashMap::new();
        p1.insert(
            "v2|m|111".to_string(),
            serde_json::json!({ "id": "b0", "translation_zh": "第一句", "phrases": [], "words": [] }),
        );
        p1.insert(
            "v2|m|222".to_string(),
            serde_json::json!({ "id": "b1", "translation_zh": "第二句", "phrases": [], "words": [] }),
        );
        assert_eq!(store.upsert_page_analysis_cache_entries(p1).unwrap(), 2);
        let page_disk = fs::read_to_string(store.page_analysis_cache_path()).unwrap();
        assert!(!page_disk.contains('\n'));

        assert_eq!(store.get_page_analysis_cache_entries(vec!["v2|m|111".to_string()]).len(), 1);
        let mut p2 = HashMap::new();
        p2.insert(
            "v2|m|333".to_string(),
            serde_json::json!({ "id": "b2", "translation_zh": "第三句", "phrases": [], "words": [] }),
        );
        assert_eq!(store.upsert_page_analysis_cache_entries(p2).unwrap(), 1);
        let p_check = store.get_page_analysis_cache_entries(vec![
            "v2|m|111".to_string(),
            "v2|m|222".to_string(),
            "v2|m|333".to_string(),
        ]);
        assert!(p_check.contains_key("v2|m|111"));
        assert!(!p_check.contains_key("v2|m|222"));
        assert!(p_check.contains_key("v2|m|333"));

        assert_eq!(store.delete_page_analysis_cache_entry("v2|m|111".to_string()).unwrap(), true);
        assert_eq!(store.delete_page_analysis_cache_entry("v2|m|111".to_string()).unwrap(), false);

        // set_data_dir resets both indexes
        store.set_data_dir(data_dir_b.to_string_lossy().as_ref()).unwrap();
        assert_eq!(
            store.lookup_translation_cache_keys(vec!["e|m|oblige|aaa".to_string()]).len(),
            0
        );
        assert_eq!(
            store.get_page_analysis_cache_entries(vec!["v2|m|333".to_string()]).len(),
            0
        );
    }
}
