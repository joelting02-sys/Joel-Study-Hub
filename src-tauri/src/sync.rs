use crate::models::{
    NetworkInterfaceIp, ProbeSyncPeerInput, StartSyncServerInput, StorageChangeEvent,
    SyncExchangeReport, SyncPeerHint, SyncPeerInfo, SyncServerInfo, SyncWithPeerInput, VocabEntry,
    VocabFile,
};
use crate::storage::StudyHubStorage;
use crate::translator::{export_translation_config_value, import_translation_config_value};
use crate::vocab::normalize_word_key;
use chrono::Utc;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFileItem {
    pub filename: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default)]
    pub modified_ms: u64,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub unchanged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBundle {
    pub protocol_version: u32,
    pub device_name: String,
    pub app_version: String,
    pub platform: String,
    pub generated_at: String,
    #[serde(default)]
    pub quizzes: Vec<SyncFileItem>,
    #[serde(default)]
    pub flashcards: Vec<SyncFileItem>,
    #[serde(default)]
    pub results: Vec<SyncFileItem>,
    #[serde(default)]
    pub dict_files: Vec<SyncFileItem>,
    pub vocab: VocabFile,
    pub quiz_progress: Value,
    pub translation_cache: Value,
    pub page_analysis_cache: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaking_bank: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation_config: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferences: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_peer_hint: Option<SyncPeerHint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncExchangeRequest {
    mode: String,
    #[serde(default)]
    known_dict_hashes: HashMap<String, String>,
    bundle: SyncBundle,
}

#[derive(Debug, Clone, Default)]
pub struct SyncApplyStats {
    pub quizzes_count: usize,
    pub flashcards_count: usize,
    pub vocab_count: usize,
    pub results_count: usize,
    pub dict_files_synced: usize,
    pub translation_cache_entries: usize,
    pub page_analysis_entries: usize,
    pub translation_config_synced: bool,
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn gzip_compress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(bytes)
        .map_err(|e| format!("压缩同步数据失败: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("完成压缩同步数据失败: {e}"))
}

pub fn gzip_decompress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(bytes);
    let mut out = Vec::new();
    decoder
        .read_to_end(&mut out)
        .map_err(|e| format!("解压同步数据失败: {e}"))?;
    Ok(out)
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if cleaned.len() % 4 != 0 {
        return Err("无效的 Base64 数据长度".to_string());
    }

    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for (idx, chunk) in cleaned.chunks_exact(4).enumerate() {
        let is_last = idx == cleaned.len() / 4 - 1;
        let a = val(chunk[0]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 && !pad3) || ((pad2 || pad3) && !is_last) {
            return Err("无效的 Base64 填充".to_string());
        }
        let c = if pad2 {
            0
        } else {
            val(chunk[2]).ok_or_else(|| "Base64 包含非法字符".to_string())?
        };
        let d = if pad3 {
            0
        } else {
            val(chunk[3]).ok_or_else(|| "Base64 包含非法字符".to_string())?
        };

        out.push((a << 2) | (b >> 4));
        if !pad2 {
            out.push((b << 4) | (c >> 2));
        }
        if !pad3 {
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

pub fn build_sync_package_gz(
    storage: &StudyHubStorage,
    app_version: &str,
    include_translation_config: bool,
    preferences_json: Option<Value>,
) -> Result<(String, Vec<u8>, String), String> {
    let bundle = build_local_bundle(
        storage,
        app_version,
        None,
        include_translation_config,
        preferences_json,
    );
    let summary = format!(
        "含 {} 套测验、{} 套闪卡、{} 个生词、{} 条成绩{}",
        bundle.quizzes.len(),
        bundle.flashcards.len(),
        bundle.vocab.words.len(),
        bundle.results.len(),
        if bundle.translation_config.is_some() {
            "及 AI 翻译配置"
        } else {
            ""
        }
    );
    let json_bytes =
        serde_json::to_vec(&bundle).map_err(|e| format!("序列化同步包失败: {e}"))?;
    let gz_bytes = gzip_compress(&json_bytes)?;
    let filename = format!("StudyHub-Sync-{}.studyhub.gz", Utc::now().format("%Y%m%d-%H%M"));
    Ok((filename, gz_bytes, summary))
}

pub fn import_sync_package_bytes(
    app: Option<&AppHandle>,
    storage: &Arc<Mutex<StudyHubStorage>>,
    raw_bytes: &[u8],
    mode_input: &str,
) -> Result<SyncExchangeReport, String> {
    const MAX_PACKAGE_BYTES: usize = 120 * 1024 * 1024;
    if raw_bytes.is_empty() {
        return Err("同步包文件为空".to_string());
    }
    if raw_bytes.len() > MAX_PACKAGE_BYTES {
        return Err("同步包文件过大（超过 120 MB）".to_string());
    }

    let json_bytes = if raw_bytes.len() >= 2 && raw_bytes[0] == 0x1f && raw_bytes[1] == 0x8b {
        gzip_decompress(raw_bytes)?
    } else {
        raw_bytes.to_vec()
    };

    let bundle: SyncBundle = serde_json::from_slice(&json_bytes).map_err(|_| {
        "所选文件不是有效的 StudyHub 同步包（请确认选择的是 .studyhub.gz 文件）".to_string()
    })?;

    let mode = if mode_input.trim() == "pull_only" {
        "pull_only".to_string()
    } else {
        "merge".to_string()
    };

    let stats = {
        let mut guard = storage.lock().unwrap();
        apply_sync_bundle(&mut guard, &bundle, &mode, true)?
    };

    let summary = format!(
        "已同步 {} 套测验、{} 套闪卡、{} 个生词、{} 条成绩{}",
        stats.quizzes_count,
        stats.flashcards_count,
        stats.vocab_count,
        stats.results_count,
        if stats.translation_config_synced {
            "（含 AI 翻译配置）"
        } else {
            ""
        }
    );

    if let Some(handle) = app {
        let _ = handle.emit(
            "studyhub:event",
            StorageChangeEvent {
                event_type: "sync_completed".to_string(),
                message: Some(summary.clone()),
                added_count: None,
            },
        );
    }

    Ok(SyncExchangeReport {
        mode,
        peer_device: bundle.device_name,
        quizzes_count: stats.quizzes_count,
        flashcards_count: stats.flashcards_count,
        vocab_count: stats.vocab_count,
        results_count: stats.results_count,
        dict_files_synced: stats.dict_files_synced,
        translation_cache_entries: stats.translation_cache_entries,
        page_analysis_entries: stats.page_analysis_entries,
        translation_config_synced: stats.translation_config_synced,
        preferences_json: bundle.preferences,
        sync_peer_hint: bundle.sync_peer_hint,
        summary,
    })
}

fn device_display_name() -> String {
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(name) = std::env::var("HOSTNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    match std::env::consts::OS {
        "android" => "Android 手机".to_string(),
        "windows" => "Windows 电脑".to_string(),
        other => format!("StudyHub ({other})"),
    }
}

fn collect_sync_files(
    storage: &StudyHubStorage,
    subdir: &str,
    exts: &[&str],
    known_hashes: Option<&HashMap<String, String>>,
) -> Vec<SyncFileItem> {
    storage
        .list_raw_subdir_files(subdir, exts)
        .into_iter()
        .map(|(filename, content, modified_ms)| {
            let hash = sha256_hex(&content);
            let unchanged = known_hashes
                .and_then(|map| map.get(&filename))
                .map(|known| known.eq_ignore_ascii_case(&hash))
                .unwrap_or(false);
            SyncFileItem {
                filename,
                content: if unchanged { None } else { Some(content) },
                modified_ms,
                sha256: hash,
                unchanged,
            }
        })
        .collect()
}

pub fn local_dict_hashes(storage: &StudyHubStorage) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for (name, content, _) in storage.list_raw_subdir_files("dict", &[".csv", ".json"]) {
        map.insert(name, sha256_hex(&content));
    }
    map
}

fn format_http_host_url(ip: &str, port: u16) -> String {
    let trimmed = ip.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("http://[{trimmed}]:{port}")
    } else {
        format!("http://{trimmed}:{port}")
    }
}

pub fn load_or_create_sync_credentials(config_path: &std::path::Path, rotate: bool) -> (String, String) {
    let mut root: Value = std::fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));

    if !rotate {
        if let Some(gw) = root.get("syncGateway").and_then(|v| v.as_object()) {
            let tok = gw
                .get("token")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let code = gw
                .get("pairCode")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !tok.is_empty() && code.len() == 6 && code.chars().all(|c| c.is_ascii_digit()) {
                return (tok.to_string(), code.to_string());
            }
        }
    }

    let token = Uuid::new_v4().simple().to_string();
    let raw_num = u32::from_le_bytes(
        Uuid::new_v4().as_bytes()[0..4]
            .try_into()
            .unwrap_or([1, 2, 3, 4]),
    );
    let pair_code = format!("{:06}", raw_num % 1_000_000);

    if let Some(obj) = root.as_object_mut() {
        obj.insert(
            "syncGateway".to_string(),
            json!({
                "token": token,
                "pairCode": pair_code,
                "updatedAt": Utc::now().to_rfc3339(),
            }),
        );
        if let Ok(serialized) = serde_json::to_string_pretty(&root) {
            let _ = crate::storage::atomic_write_file(config_path, &serialized);
        }
    }

    (token, pair_code)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn build_desktop_peer_hint(config_path: &std::path::Path, port: u16) -> Option<SyncPeerHint> {
    let (token, pair_code) = load_or_create_sync_credentials(config_path, false);
    let ips = desktop_server::discover_lan_ips();
    let candidate_urls: Vec<String> = ips
        .iter()
        .map(|item| format_http_host_url(&item.ip, port))
        .collect();
    let base_url = candidate_urls
        .first()
        .cloned()
        .unwrap_or_else(|| format!("http://127.0.0.1:{port}"));
    Some(SyncPeerHint {
        base_url,
        candidate_urls,
        pair_code,
        token,
    })
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn build_desktop_peer_hint(_config_path: &std::path::Path, _port: u16) -> Option<SyncPeerHint> {
    None
}

pub fn build_local_bundle(
    storage: &StudyHubStorage,
    app_version: &str,
    known_dict_hashes: Option<&HashMap<String, String>>,
    include_translation_config: bool,
    preferences: Option<Value>,
) -> SyncBundle {
    let quizzes = collect_sync_files(storage, "quizzes", &[".json"], None);
    let flashcards = collect_sync_files(storage, "flashcards", &[".json"], None);
    let results = collect_sync_files(storage, "results", &[".json"], None);
    let dict_files = collect_sync_files(storage, "dict", &[".csv", ".json"], known_dict_hashes);
    let vocab = storage.read_vocab_file();
    let quiz_progress = storage.read_quiz_progress();
    let translation_cache = storage.read_translation_cache();
    let page_analysis_cache = storage.read_page_analysis_cache();
    let speaking_bank = Some(storage.read_speaking_bank());
    let translation_config = if include_translation_config {
        export_translation_config_value(storage.config_path())
    } else {
        None
    };
    let sync_peer_hint = build_desktop_peer_hint(storage.config_path(), 47821);

    SyncBundle {
        protocol_version: 1,
        device_name: device_display_name(),
        app_version: app_version.to_string(),
        platform: std::env::consts::OS.to_string(),
        generated_at: Utc::now().to_rfc3339(),
        quizzes,
        flashcards,
        results,
        dict_files,
        vocab,
        quiz_progress,
        translation_cache,
        page_analysis_cache,
        speaking_bank,
        translation_config,
        preferences,
        sync_peer_hint,
    }
}

fn entry_richness_score(val: &Value) -> usize {
    serde_json::to_string(val).map(|s| s.len()).unwrap_or(0)
}

fn normalize_speaking_key(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub fn merge_speaking_bank_values(local: &Value, remote: &Value) -> Value {
    let mut pattern_order: Vec<String> = Vec::new();
    let mut pattern_map: HashMap<String, Value> = HashMap::new();

    for source in [local, remote] {
        if let Some(arr) = source.get("patterns").and_then(|v| v.as_array()) {
            for item in arr {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let tpl = obj
                    .get("template_en")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                let key = if !tpl.is_empty() {
                    normalize_speaking_key(tpl)
                } else if !id.is_empty() {
                    id.to_string()
                } else {
                    continue;
                };

                if let Some(prev) = pattern_map.get(&key).and_then(|v| v.as_object()) {
                    let mut merged = prev.clone();
                    let prev_count = prev.get("practice_count").and_then(|v| v.as_u64()).unwrap_or(1);
                    let next_count = obj.get("practice_count").and_then(|v| v.as_u64()).unwrap_or(1);
                    merged.insert("practice_count".to_string(), json!(prev_count.max(next_count)));

                    let prev_status = prev.get("status").and_then(|v| v.as_str()).unwrap_or("learning");
                    let next_status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("learning");
                    if prev_status == "mastered" || next_status == "mastered" {
                        merged.insert("status".to_string(), json!("mastered"));
                        if merged
                            .get("mastered_at")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .is_empty()
                        {
                            if let Some(m_at) = obj.get("mastered_at").cloned() {
                                merged.insert("mastered_at".to_string(), m_at);
                            }
                        }
                    }

                    let prev_next = prev
                        .get("review")
                        .and_then(|r| r.get("next_review"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let next_next = obj
                        .get("review")
                        .and_then(|r| r.get("next_review"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if next_next > prev_next {
                        if let Some(rev) = obj.get("review").cloned() {
                            merged.insert("review".to_string(), rev);
                        }
                    }
                    pattern_map.insert(key, Value::Object(merged));
                } else {
                    pattern_order.push(key.clone());
                    pattern_map.insert(key, item.clone());
                }
            }
        }
    }

    let mut drill_order: Vec<String> = Vec::new();
    let mut drill_map: HashMap<String, Value> = HashMap::new();
    for source in [local, remote] {
        if let Some(arr) = source.get("custom_drills").and_then(|v| v.as_array()) {
            for item in arr {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let intent = obj
                    .get("intent_zh")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                let key = if !intent.is_empty() {
                    normalize_speaking_key(intent)
                } else if !id.is_empty() {
                    id.to_string()
                } else {
                    continue;
                };
                if !drill_map.contains_key(&key) {
                    drill_order.push(key.clone());
                    drill_map.insert(key, item.clone());
                }
            }
        }
    }

    let mut history_map: HashMap<String, Value> = HashMap::new();
    for source in [local, remote] {
        if let Some(arr) = source.get("history").and_then(|v| v.as_array()) {
            for item in arr {
                let Some(id) = item.get("id").and_then(|v| v.as_str()).map(str::trim) else {
                    continue;
                };
                if !id.is_empty() && !history_map.contains_key(id) {
                    history_map.insert(id.to_string(), item.clone());
                }
            }
        }
    }
    let mut history: Vec<Value> = history_map.into_values().collect();
    history.sort_by(|a, b| {
        let ca = a.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        let cb = b.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        cb.cmp(ca)
    });
    history.truncate(50);

    let mut grammar_progress = serde_json::Map::new();
    let status_rank = |status: &str| -> u8 {
        match status {
            "mastered" => 2,
            "learning" => 1,
            _ => 0,
        }
    };
    for source in [local, remote] {
        if let Some(obj) = source.get("grammar_progress").and_then(|v| v.as_object()) {
            for (node_id, raw_prog) in obj {
                let Some(next_obj) = raw_prog.as_object() else {
                    continue;
                };
                if let Some(prev_obj) = grammar_progress.get(node_id).and_then(|v| v.as_object()) {
                    let mut merged = prev_obj.clone();
                    let prev_attempts = prev_obj.get("attempts").and_then(|v| v.as_u64()).unwrap_or(0);
                    let next_attempts = next_obj.get("attempts").and_then(|v| v.as_u64()).unwrap_or(0);
                    merged.insert("attempts".to_string(), json!(prev_attempts.max(next_attempts)));

                    let prev_best = prev_obj.get("best_score").and_then(|v| v.as_u64()).unwrap_or(0);
                    let next_best = next_obj.get("best_score").and_then(|v| v.as_u64()).unwrap_or(0);
                    merged.insert("best_score".to_string(), json!(prev_best.max(next_best)));

                    let prev_status = prev_obj.get("status").and_then(|v| v.as_str()).unwrap_or("not_started");
                    let next_status = next_obj.get("status").and_then(|v| v.as_str()).unwrap_or("not_started");
                    let chosen_status = if status_rank(next_status) >= status_rank(prev_status) {
                        next_status
                    } else {
                        prev_status
                    };
                    merged.insert("status".to_string(), json!(chosen_status));
                    if chosen_status == "mastered" {
                        if merged
                            .get("mastered_at")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .is_empty()
                        {
                            if let Some(m_at) = next_obj.get("mastered_at").cloned() {
                                merged.insert("mastered_at".to_string(), m_at);
                            }
                        }
                    } else {
                        merged.insert("mastered_at".to_string(), Value::Null);
                    }

                    let prev_practiced = prev_obj.get("last_practiced_at").and_then(|v| v.as_str()).unwrap_or("");
                    let next_practiced = next_obj.get("last_practiced_at").and_then(|v| v.as_str()).unwrap_or("");
                    if next_practiced >= prev_practiced {
                        if let Some(ls) = next_obj.get("last_score").cloned() {
                            merged.insert("last_score".to_string(), ls);
                        }
                        if let Some(missed) = next_obj.get("missed_exercise_ids").cloned() {
                            merged.insert("missed_exercise_ids".to_string(), missed);
                        }
                        if let Some(lp) = next_obj.get("last_practiced_at").cloned() {
                            merged.insert("last_practiced_at".to_string(), lp);
                        }
                    }

                    let prev_next = prev_obj
                        .get("review")
                        .and_then(|r| r.get("next_review"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let next_next = next_obj
                        .get("review")
                        .and_then(|r| r.get("next_review"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if next_next > prev_next {
                        if let Some(rev) = next_obj.get("review").cloned() {
                            merged.insert("review".to_string(), rev);
                        }
                    }
                    grammar_progress.insert(node_id.clone(), Value::Object(merged));
                } else {
                    grammar_progress.insert(node_id.clone(), raw_prog.clone());
                }
            }
        }
    }

    let mut custom_grammar_drills = serde_json::Map::new();
    for source in [local, remote] {
        if let Some(obj) = source.get("custom_grammar_drills").and_then(|v| v.as_object()) {
            for (node_id, raw_arr) in obj {
                let Some(arr) = raw_arr.as_array() else {
                    continue;
                };
                let bucket = custom_grammar_drills
                    .entry(node_id.clone())
                    .or_insert_with(|| Value::Array(Vec::new()));
                let Some(vec_ref) = bucket.as_array_mut() else {
                    continue;
                };
                for item in arr {
                    if vec_ref.len() >= 15 {
                        break;
                    }
                    let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let prompt = item.get("prompt_zh").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let sent = item.get("sentence_en").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let dup = vec_ref.iter().any(|existing| {
                        let e_id = existing.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let e_prompt = existing.get("prompt_zh").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let e_sent = existing.get("sentence_en").and_then(|v| v.as_str()).unwrap_or("").trim();
                        (!id.is_empty() && id == e_id)
                            || (!prompt.is_empty() && prompt == e_prompt && sent == e_sent)
                    });
                    if !dup {
                        vec_ref.push(item.clone());
                    }
                }
            }
        }
    }

    json!({
        "version": 1,
        "patterns": pattern_order.into_iter().filter_map(|k| pattern_map.remove(&k)).collect::<Vec<_>>(),
        "custom_drills": drill_order.into_iter().filter_map(|k| drill_map.remove(&k)).take(80).collect::<Vec<_>>(),
        "history": history,
        "grammar_progress": Value::Object(grammar_progress),
        "custom_grammar_drills": Value::Object(custom_grammar_drills),
    })
}

fn merge_single_vocab_entry(local: &VocabEntry, remote: &VocabEntry) -> VocabEntry {
    let mut merged = local.clone();
    merged.lookup_count = local.lookup_count.max(remote.lookup_count);

    let local_cached_at = local
        .ai_cache
        .as_ref()
        .map(|c| c.cached_at.as_str())
        .unwrap_or("");
    let remote_cached_at = remote
        .ai_cache
        .as_ref()
        .map(|c| c.cached_at.as_str())
        .unwrap_or("");

    if remote_cached_at > local_cached_at {
        if let Some(rc) = &remote.ai_cache {
            merged.ai_cache = Some(rc.clone());
        }
        if !remote.meaning_zh.trim().is_empty() {
            merged.meaning_zh = remote.meaning_zh.clone();
        }
    } else if merged.ai_cache.is_none() && remote.ai_cache.is_some() {
        merged.ai_cache = remote.ai_cache.clone();
    }

    let local_syn_card = local.ai_cache.as_ref().and_then(|c| c.synonym_card.as_ref());
    let remote_syn_card = remote.ai_cache.as_ref().and_then(|c| c.synonym_card.as_ref());
    let chosen_syn_card = match (local_syn_card, remote_syn_card) {
        (Some(lc), Some(rc)) => {
            if rc.generated_at > lc.generated_at {
                Some(rc.clone())
            } else {
                Some(lc.clone())
            }
        }
        (Some(lc), None) => Some(lc.clone()),
        (None, Some(rc)) => Some(rc.clone()),
        (None, None) => None,
    };
    if let Some(card) = chosen_syn_card {
        if let Some(cache) = merged.ai_cache.as_mut() {
            cache.synonym_card = Some(card);
        }
    }

    if merged.meaning_zh.trim().is_empty()
        || (remote.meaning_zh.trim().len() > merged.meaning_zh.trim().len()
            && local_cached_at == remote_cached_at)
    {
        if !remote.meaning_zh.trim().is_empty() {
            merged.meaning_zh = remote.meaning_zh.clone();
        }
    }
    if merged.phonetic.trim().is_empty() && !remote.phonetic.trim().is_empty() {
        merged.phonetic = remote.phonetic.clone();
    }
    if merged.pos.trim().is_empty() && !remote.pos.trim().is_empty() {
        merged.pos = remote.pos.clone();
    }
    if merged.context.trim().is_empty() && !remote.context.trim().is_empty() {
        merged.context = remote.context.clone();
    }
    if merged.source.trim().is_empty() && !remote.source.trim().is_empty() {
        merged.source = remote.source.clone();
    }
    if (merged.subject.trim().is_empty() || merged.subject == "未分类")
        && !remote.subject.trim().is_empty()
        && remote.subject != "未分类"
    {
        merged.subject = remote.subject.clone();
    }

    if !remote.added_at.is_empty()
        && (merged.added_at.is_empty() || remote.added_at < merged.added_at)
    {
        merged.added_at = remote.added_at.clone();
    }

    match (local.status.as_str(), remote.status.as_str()) {
        ("learned", "learned") => {
            merged.status = "learned".to_string();
            let l_at = local.learned_at.as_deref().unwrap_or("");
            let r_at = remote.learned_at.as_deref().unwrap_or("");
            if r_at > l_at {
                merged.learned_at = remote.learned_at.clone();
            }
        }
        ("learned", _) => {
            let l_at = local.learned_at.as_deref().unwrap_or("");
            if !remote.added_at.is_empty() && l_at < remote.added_at.as_str() {
                merged.status = remote.status.clone();
                merged.learned_at = remote.learned_at.clone();
            }
        }
        (_, "learned") => {
            let r_at = remote.learned_at.as_deref().unwrap_or("");
            if local.added_at.is_empty() || r_at >= local.added_at.as_str() {
                merged.status = "learned".to_string();
                merged.learned_at = remote.learned_at.clone();
            }
        }
        _ => {}
    }

    if remote.review.interval_days > local.review.interval_days
        || (remote.review.interval_days == local.review.interval_days
            && remote.review.next_review > local.review.next_review)
    {
        merged.review = remote.review.clone();
    }

    merged
}

pub fn merge_vocab_files(local: &VocabFile, remote: &VocabFile) -> VocabFile {
    let mut by_key: HashMap<String, usize> = HashMap::new();
    let mut words: Vec<VocabEntry> = Vec::with_capacity(local.words.len() + remote.words.len());

    for entry in &local.words {
        let key = normalize_word_key(&entry.word);
        if key.is_empty() {
            continue;
        }
        if let Some(&idx) = by_key.get(&key) {
            words[idx] = merge_single_vocab_entry(&words[idx], entry);
        } else {
            by_key.insert(key, words.len());
            words.push(entry.clone());
        }
    }

    for entry in &remote.words {
        let key = normalize_word_key(&entry.word);
        if key.is_empty() {
            continue;
        }
        if let Some(&idx) = by_key.get(&key) {
            words[idx] = merge_single_vocab_entry(&words[idx], entry);
        } else {
            by_key.insert(key, words.len());
            words.push(entry.clone());
        }
    }

    VocabFile { version: 1, words }
}

pub fn merge_quiz_progress_values(local: &Value, remote: &Value) -> Value {
    let mut merged = Map::new();
    if let Some(entries) = local.get("entries").and_then(|v| v.as_object()) {
        for (k, v) in entries {
            merged.insert(k.clone(), v.clone());
        }
    }
    if let Some(entries) = remote.get("entries").and_then(|v| v.as_object()) {
        for (k, r_val) in entries {
            match merged.get(k) {
                Some(l_val) => {
                    let l_ts = l_val
                        .get("updated_at")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let r_ts = r_val
                        .get("updated_at")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if r_ts > l_ts {
                        merged.insert(k.clone(), r_val.clone());
                    }
                }
                None => {
                    merged.insert(k.clone(), r_val.clone());
                }
            }
        }
    }
    json!({
        "version": 1,
        "entries": Value::Object(merged),
    })
}

pub fn merge_cache_map(local: &Value, remote: &Value, version: u64) -> Value {
    let mut merged = Map::new();
    if let Some(entries) = local.get("entries").and_then(|v| v.as_object()) {
        for (k, v) in entries {
            merged.insert(k.clone(), v.clone());
        }
    }
    if let Some(entries) = remote.get("entries").and_then(|v| v.as_object()) {
        for (k, r_val) in entries {
            match merged.get(k) {
                Some(l_val) => {
                    let l_ts = l_val
                        .get("cachedAt")
                        .or_else(|| l_val.get("cached_at"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let r_ts = r_val
                        .get("cachedAt")
                        .or_else(|| r_val.get("cached_at"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if r_ts > l_ts
                        || (r_ts == l_ts && entry_richness_score(r_val) > entry_richness_score(l_val))
                    {
                        merged.insert(k.clone(), r_val.clone());
                    }
                }
                None => {
                    merged.insert(k.clone(), r_val.clone());
                }
            }
        }
    }
    json!({
        "version": version,
        "entries": Value::Object(merged),
    })
}

fn count_entries(val: &Value) -> usize {
    val.get("entries")
        .and_then(|v| v.as_object())
        .map(|m| m.len())
        .unwrap_or(0)
}

pub fn apply_sync_bundle(
    storage: &mut StudyHubStorage,
    bundle: &SyncBundle,
    mode: &str,
    apply_translation_config: bool,
) -> Result<SyncApplyStats, String> {
    let overwrite = mode == "pull_only";
    let mut stats = SyncApplyStats::default();

    // 1. Quizzes
    let local_quizzes: HashMap<String, (String, u64)> = storage
        .list_raw_subdir_files("quizzes", &[".json"])
        .into_iter()
        .map(|(n, c, m)| (n, (sha256_hex(&c), m)))
        .collect();
    let mut keep_quizzes = HashSet::new();
    for item in &bundle.quizzes {
        keep_quizzes.insert(item.filename.clone());
        let Some(content) = item.content.as_deref() else {
            continue;
        };
        let should_write = if overwrite {
            local_quizzes
                .get(&item.filename)
                .map(|(h, _)| h != &item.sha256)
                .unwrap_or(true)
        } else {
            match local_quizzes.get(&item.filename) {
                None => true,
                Some((local_hash, local_ms)) => {
                    local_hash != &item.sha256 && item.modified_ms >= *local_ms
                }
            }
        };
        if should_write {
            storage.write_raw_subdir_file("quizzes", &item.filename, content, ".json")?;
        }
    }
    if overwrite {
        storage.remove_missing_subdir_files("quizzes", &keep_quizzes, &[".json"]);
    }
    stats.quizzes_count = storage.list_quizzes().len();

    // 2. Flashcards
    let local_flashcards: HashMap<String, (String, u64)> = storage
        .list_raw_subdir_files("flashcards", &[".json"])
        .into_iter()
        .map(|(n, c, m)| (n, (sha256_hex(&c), m)))
        .collect();
    let mut keep_flashcards = HashSet::new();
    for item in &bundle.flashcards {
        keep_flashcards.insert(item.filename.clone());
        let Some(content) = item.content.as_deref() else {
            continue;
        };
        let should_write = if overwrite {
            local_flashcards
                .get(&item.filename)
                .map(|(h, _)| h != &item.sha256)
                .unwrap_or(true)
        } else {
            match local_flashcards.get(&item.filename) {
                None => true,
                Some((local_hash, local_ms)) => {
                    local_hash != &item.sha256 && item.modified_ms >= *local_ms
                }
            }
        };
        if should_write {
            storage.write_raw_subdir_file("flashcards", &item.filename, content, ".json")?;
        }
    }
    if overwrite {
        storage.remove_missing_subdir_files("flashcards", &keep_flashcards, &[".json"]);
    }
    stats.flashcards_count = storage.list_flashcards().len();

    // 3. Results (union on merge, replace on pull_only)
    let local_results: HashMap<String, String> = storage
        .list_raw_subdir_files("results", &[".json"])
        .into_iter()
        .map(|(n, c, _)| (n, sha256_hex(&c)))
        .collect();
    let mut keep_results = HashSet::new();
    for item in &bundle.results {
        keep_results.insert(item.filename.clone());
        let Some(content) = item.content.as_deref() else {
            continue;
        };
        let should_write = match local_results.get(&item.filename) {
            None => true,
            Some(local_hash) => overwrite && local_hash != &item.sha256,
        };
        if should_write {
            storage.write_raw_subdir_file("results", &item.filename, content, ".json")?;
        }
    }
    if overwrite {
        storage.remove_missing_subdir_files("results", &keep_results, &[".json"]);
    }
    stats.results_count = storage.list_results().len();

    // 4. Dictionary files (skip unchanged files where content == None)
    let local_dicts = local_dict_hashes(storage);
    let mut keep_dicts = HashSet::new();
    let mut dict_changed = false;
    for item in &bundle.dict_files {
        keep_dicts.insert(item.filename.clone());
        if item.unchanged {
            continue;
        }
        let Some(content) = item.content.as_deref() else {
            continue;
        };
        let same_hash = local_dicts
            .get(&item.filename)
            .map(|h| h.eq_ignore_ascii_case(&item.sha256))
            .unwrap_or(false);
        if !same_hash {
            let ext = if item.filename.to_lowercase().ends_with(".json") {
                ".json"
            } else {
                ".csv"
            };
            storage.write_raw_subdir_file("dict", &item.filename, content, ext)?;
            dict_changed = true;
            stats.dict_files_synced += 1;
        }
    }
    if overwrite {
        let before = local_dicts.len();
        storage.remove_missing_subdir_files("dict", &keep_dicts, &[".csv", ".json"]);
        if local_dict_hashes(storage).len() != before {
            dict_changed = true;
        }
    }
    if dict_changed {
        storage.load_external_dictionary();
    }

    // 5. Vocab
    let next_vocab = if overwrite {
        VocabFile {
            version: 1,
            words: bundle.vocab.words.clone(),
        }
    } else {
        let local_vocab = storage.read_vocab_file();
        merge_vocab_files(&local_vocab, &bundle.vocab)
    };
    stats.vocab_count = next_vocab.words.len();
    storage.write_vocab_file_public(&next_vocab)?;

    // 6. Quiz progress
    let next_progress = if overwrite {
        bundle.quiz_progress.clone()
    } else {
        let local_progress = storage.read_quiz_progress();
        merge_quiz_progress_values(&local_progress, &bundle.quiz_progress)
    };
    storage.write_quiz_progress(&next_progress)?;

    // 7. Translation cache
    let next_trans_cache = if overwrite {
        bundle.translation_cache.clone()
    } else {
        let local_cache = storage.read_translation_cache();
        merge_cache_map(&local_cache, &bundle.translation_cache, 4)
    };
    stats.translation_cache_entries = count_entries(&next_trans_cache);
    storage.write_translation_cache(&next_trans_cache)?;

    // 8. Page analysis cache
    let next_page_cache = if overwrite {
        bundle.page_analysis_cache.clone()
    } else {
        let local_page = storage.read_page_analysis_cache();
        merge_cache_map(&local_page, &bundle.page_analysis_cache, 1)
    };
    stats.page_analysis_entries = count_entries(&next_page_cache);
    storage.write_page_analysis_cache(&next_page_cache)?;

    // 8.5. Speaking bank
    if let Some(remote_speaking) = &bundle.speaking_bank {
        let next_speaking = if overwrite {
            remote_speaking.clone()
        } else {
            let local_speaking = storage.read_speaking_bank();
            merge_speaking_bank_values(&local_speaking, remote_speaking)
        };
        storage.write_speaking_bank(&next_speaking)?;
    }

    // 9. Optional AI translation API config
    if apply_translation_config {
        if let Some(cfg_val) = &bundle.translation_config {
            import_translation_config_value(storage.config_path(), cfg_val)?;
            stats.translation_config_synced = true;
        }
    }

    storage.touch_synced();
    Ok(stats)
}

pub fn parse_sync_target(
    raw_url: &str,
    opt_token: Option<&str>,
    opt_code: Option<&str>,
) -> Result<(String, String), String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("请输入或扫描电脑端的同步地址".to_string());
    }
    let has_scheme = trimmed.contains("://");
    if has_scheme && !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("仅支持 http:// 或 https:// 局域网同步地址".to_string());
    }
    let with_scheme = if has_scheme {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).map_err(|_| "同步地址格式无效".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("仅支持 http:// 或 https:// 局域网同步地址".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "同步地址缺少 IP 或主机名".to_string())?;
    let base_url = match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };

    let mut auth_secret = String::new();
    for (k, v) in parsed.query_pairs() {
        if (k == "token" || k == "code") && !v.trim().is_empty() {
            auth_secret = v.trim().to_string();
            break;
        }
    }
    if auth_secret.is_empty() {
        if let Some(tok) = opt_token.map(str::trim).filter(|s| !s.is_empty()) {
            auth_secret = tok.to_string();
        } else if let Some(code) = opt_code.map(str::trim).filter(|s| !s.is_empty()) {
            auth_secret = code.to_string();
        }
    }
    if auth_secret.is_empty() {
        return Err("缺少配对码或同步令牌".to_string());
    }
    Ok((base_url, auth_secret))
}

fn classify_connect_error_detail(detail: &str, is_timeout: bool, context: &str) -> String {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("connection refused") || lower.contains("os error 111") {
        return format!(
            "电脑端拒绝连接（端口可能已变更或电脑端同步窗口已关闭，请核对电脑端当前地址与端口）: {detail}"
        );
    }
    if is_timeout
        || lower.contains("timed out")
        || lower.contains("no route")
        || lower.contains("os error 110")
        || lower.contains("os error 113")
        || lower.contains("host is unreachable")
    {
        return format!(
            "连接电脑端超时（请排查：①先关闭手机 VPN/代理；②确认手机和电脑连同一 Wi-Fi 频段；③若路由器开启了 AP 隔离，可改用手机开热点让电脑连接后再同步）: {detail}"
        );
    }
    format!("{context}（请确认同一 Wi-Fi、关闭手机 VPN/代理且电脑防火墙放行）: {detail}")
}

fn format_sync_connect_error(err: &reqwest::Error, context: &str) -> String {
    use std::error::Error;
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(src) = cur {
        let s = src.to_string();
        if !s.is_empty() && !parts.last().map(|p| p == &s).unwrap_or(false) {
            parts.push(s);
        }
        cur = src.source();
    }
    let detail = parts.join(" -> ");
    classify_connect_error_detail(&detail, err.is_timeout(), context)
}

fn build_sync_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| format!("初始化同步网络客户端失败: {e}"))
}

pub async fn probe_sync_peer_impl(input: ProbeSyncPeerInput) -> Result<SyncPeerInfo, String> {
    let (base_url, secret) = parse_sync_target(
        &input.url,
        input.token.as_deref(),
        input.pair_code.as_deref(),
    )?;
    let client = build_sync_http_client(12)?;
    let resp = client
        .get(format!("{base_url}/api/sync/ping"))
        .header("X-Sync-Token", &secret)
        .send()
        .await
        .map_err(|e| format_sync_connect_error(&e, "无法连接电脑端"))?;
    if resp.status().as_u16() == 401 {
        return Err("配对码或同步令牌不正确，请重新扫码或核对电脑端配对码".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!("电脑端返回错误 HTTP {}", resp.status().as_u16()));
    }
    resp.json::<SyncPeerInfo>()
        .await
        .map_err(|e| format!("解析电脑端信息失败: {e}"))
}

pub async fn sync_with_peer_impl(
    app: Option<&AppHandle>,
    storage: &Arc<Mutex<StudyHubStorage>>,
    app_version: &str,
    input: SyncWithPeerInput,
) -> Result<SyncExchangeReport, String> {
    let (base_url, secret) = parse_sync_target(
        &input.url,
        input.token.as_deref(),
        input.pair_code.as_deref(),
    )?;
    let mode = if input.mode.trim() == "pull_only" {
        "pull_only".to_string()
    } else {
        "merge".to_string()
    };

    let (known_dict_hashes, local_bundle) = {
        let guard = storage.lock().unwrap();
        let hashes = local_dict_hashes(&guard);
        let bundle = if mode == "pull_only" {
            SyncBundle {
                protocol_version: 1,
                device_name: device_display_name(),
                app_version: app_version.to_string(),
                platform: std::env::consts::OS.to_string(),
                generated_at: Utc::now().to_rfc3339(),
                quizzes: Vec::new(),
                flashcards: Vec::new(),
                results: Vec::new(),
                dict_files: Vec::new(),
                vocab: VocabFile {
                    version: 1,
                    words: Vec::new(),
                },
                quiz_progress: json!({ "version": 1, "entries": {} }),
                translation_cache: json!({ "version": 4, "entries": {} }),
                page_analysis_cache: json!({ "version": 1, "entries": {} }),
                speaking_bank: None,
                translation_config: None,
                preferences: input.preferences_json.clone(),
                sync_peer_hint: None,
            }
        } else {
            build_local_bundle(
                &guard,
                app_version,
                None,
                false,
                input.preferences_json.clone(),
            )
        };
        (hashes, bundle)
    };

    let req_payload = SyncExchangeRequest {
        mode: mode.clone(),
        known_dict_hashes,
        bundle: local_bundle,
    };
    let req_json = serde_json::to_vec(&req_payload)
        .map_err(|e| format!("序列化本地同步包失败: {e}"))?;
    let req_gz = gzip_compress(&req_json)?;

    let client = build_sync_http_client(45)?;
    let resp = client
        .post(format!("{base_url}/api/sync/exchange"))
        .header("X-Sync-Token", &secret)
        .header("Content-Type", "application/json")
        .header("Content-Encoding", "gzip")
        .header("Accept-Encoding", "gzip")
        .body(req_gz)
        .send()
        .await
        .map_err(|e| format_sync_connect_error(&e, "同步传输失败"))?;

    if resp.status().as_u16() == 401 {
        return Err("配对码或同步令牌已失效，请在电脑端重新打开扫码窗口".to_string());
    }
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let err_txt = resp.text().await.unwrap_or_default();
        return Err(format!("电脑端同步失败 (HTTP {code}): {err_txt}"));
    }

    let is_gzip = resp
        .headers()
        .get(reqwest::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_lowercase().contains("gzip"))
        .unwrap_or(false);
    let raw_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取电脑端同步包失败: {e}"))?;
    let json_bytes = if is_gzip {
        gzip_decompress(&raw_bytes)?
    } else {
        raw_bytes.to_vec()
    };
    let remote_bundle: SyncBundle = serde_json::from_slice(&json_bytes)
        .map_err(|e| format!("解析电脑端同步包失败: {e}"))?;

    let stats = {
        let mut guard = storage.lock().unwrap();
        apply_sync_bundle(&mut guard, &remote_bundle, &mode, true)?
    };

    let summary = format!(
        "已同步 {} 套测验、{} 套闪卡、{} 个生词、{} 条成绩{}",
        stats.quizzes_count,
        stats.flashcards_count,
        stats.vocab_count,
        stats.results_count,
        if stats.translation_config_synced {
            "（含 AI 翻译配置）"
        } else {
            ""
        }
    );

    if let Some(handle) = app {
        let _ = handle.emit(
            "studyhub:event",
            StorageChangeEvent {
                event_type: "sync_completed".to_string(),
                message: Some(summary.clone()),
                added_count: None,
            },
        );
    }

    Ok(SyncExchangeReport {
        mode,
        peer_device: remote_bundle.device_name,
        quizzes_count: stats.quizzes_count,
        flashcards_count: stats.flashcards_count,
        vocab_count: stats.vocab_count,
        results_count: stats.results_count,
        dict_files_synced: stats.dict_files_synced,
        translation_cache_entries: stats.translation_cache_entries,
        page_analysis_entries: stats.page_analysis_entries,
        translation_config_synced: stats.translation_config_synced,
        preferences_json: remote_bundle.preferences,
        sync_peer_hint: remote_bundle.sync_peer_hint,
        summary,
    })
}

// ==================== Desktop On-Demand LAN Sync Server ====================

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop_server {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, UdpSocket};
    use std::sync::atomic::{AtomicBool, Ordering};
    use tiny_http::{Header, Method, Response, Server, StatusCode};

    const DEFAULT_SYNC_PORT: u16 = 47821;
    const RELEASE_LATEST_URL: &str =
        "https://github.com/joelting02-sys/Joel-Study-Hub/releases/latest";

    fn detect_default_route_ipv4() -> Option<Ipv4Addr> {
        let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
        sock.connect("8.8.8.8:80").ok()?;
        match sock.local_addr().ok()?.ip() {
            IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_link_local() => Some(v4),
            _ => None,
        }
    }

    fn is_private_lan_v4(ip: Ipv4Addr) -> bool {
        let o = ip.octets();
        o[0] == 192 && o[1] == 168
            || o[0] == 10
            || (o[0] == 172 && (16..=31).contains(&o[1]))
    }

    fn is_tailscale_cgnat_v4(ip: Ipv4Addr) -> bool {
        let o = ip.octets();
        o[0] == 100 && (64..=127).contains(&o[1])
    }

    pub fn discover_lan_ips() -> Vec<NetworkInterfaceIp> {
        let default_ip = detect_default_route_ipv4();
        let mut seen = HashSet::new();
        let mut items: Vec<(u8, NetworkInterfaceIp)> = Vec::new();

        if let Ok(ifas) = local_ip_address::list_afinet_netifas() {
            for (name, ip) in ifas {
                match ip {
                    IpAddr::V4(v4) => {
                        if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
                            continue;
                        }
                        let ip_str = v4.to_string();
                        if !seen.insert(ip_str.clone()) {
                            continue;
                        }
                        let is_default = default_ip == Some(v4);
                        let lower_name = name.to_lowercase();
                        let is_tailscale =
                            lower_name.contains("tailscale") || is_tailscale_cgnat_v4(v4);
                        let is_virtual = lower_name.contains("vethernet")
                            || lower_name.contains("vmware")
                            || lower_name.contains("virtualbox")
                            || lower_name.contains("hyper-v")
                            || lower_name.contains("wsl")
                            || lower_name.contains("docker")
                            || lower_name.contains("zerotier")
                            || lower_name.contains("clash")
                            || lower_name.contains("tun");
                        let rank = if is_default {
                            0
                        } else if is_tailscale {
                            1
                        } else if !is_virtual && is_private_lan_v4(v4) {
                            1
                        } else if is_private_lan_v4(v4) {
                            2
                        } else {
                            3
                        };
                        items.push((
                            rank,
                            NetworkInterfaceIp {
                                name,
                                ip: ip_str,
                                recommended: is_default,
                            },
                        ));
                    }
                    IpAddr::V6(v6) => {
                        let segs = v6.segments();
                        let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
                        let is_teredo = segs[0] == 0x2001 && segs[1] == 0x0000;
                        if v6.is_loopback()
                            || v6.is_unspecified()
                            || v6.is_multicast()
                            || is_link_local
                            || is_teredo
                        {
                            continue;
                        }
                        let ip_str = v6.to_string();
                        if !seen.insert(ip_str.clone()) {
                            continue;
                        }
                        items.push((
                            3,
                            NetworkInterfaceIp {
                                name: format!("{name} (IPv6)"),
                                ip: ip_str,
                                recommended: false,
                            },
                        ));
                    }
                }
            }
        }

        if let Some(def) = default_ip {
            let def_str = def.to_string();
            if seen.insert(def_str.clone()) {
                items.push((
                    0,
                    NetworkInterfaceIp {
                        name: "默认局域网".to_string(),
                        ip: def_str,
                        recommended: true,
                    },
                ));
            }
        }

        items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.ip.cmp(&b.1.ip)));
        let mut out: Vec<NetworkInterfaceIp> = items.into_iter().map(|(_, x)| x).collect();
        let has_recommended = out.iter().any(|x| x.recommended);
        if !has_recommended {
            if let Some(first) = out.first_mut() {
                first.recommended = true;
            }
        }
        out
    }

    fn bind_dual_stack_server(port: u16) -> Result<Server, String> {
        let try_v6 = (|| -> Result<Server, String> {
            let sock = socket2::Socket::new(
                socket2::Domain::IPV6,
                socket2::Type::STREAM,
                Some(socket2::Protocol::TCP),
            )
            .map_err(|e| e.to_string())?;
            sock.set_only_v6(false).map_err(|e| e.to_string())?;
            let _ = sock.set_reuse_address(true);
            let addr = std::net::SocketAddrV6::new(std::net::Ipv6Addr::UNSPECIFIED, port, 0, 0);
            sock.bind(&socket2::SockAddr::from(addr))
                .map_err(|e| e.to_string())?;
            sock.listen(128).map_err(|e| e.to_string())?;
            let listener: std::net::TcpListener = sock.into();
            Server::from_listener(listener, None).map_err(|e| e.to_string())
        })();

        match try_v6 {
            Ok(srv) => Ok(srv),
            Err(_) => Server::http(format!("0.0.0.0:{port}")).map_err(|e| e.to_string()),
        }
    }

    struct ActiveSyncServer {
        server: Arc<Server>,
        stop_flag: Arc<AtomicBool>,
        worker_handle: Option<std::thread::JoinHandle<()>>,
        info: SyncServerInfo,
        include_translation_config: bool,
        preferences_json: Option<Value>,
    }

    pub struct SyncServerManager {
        active: Mutex<Option<ActiveSyncServer>>,
    }

    impl SyncServerManager {
        pub fn new() -> Self {
            Self {
                active: Mutex::new(None),
            }
        }

        pub fn get_status(&self) -> SyncServerInfo {
            let guard = self.active.lock().unwrap();
            match &*guard {
                Some(s) => s.info.clone(),
                None => SyncServerInfo::default(),
            }
        }

        pub fn update_options(&self, input: StartSyncServerInput) -> SyncServerInfo {
            let mut guard = self.active.lock().unwrap();
            if let Some(s) = guard.as_mut() {
                if let Some(inc) = input.include_translation_config {
                    s.include_translation_config = inc;
                    s.info.include_translation_config = inc;
                }
                if input.preferences_json.is_some() {
                    s.preferences_json = input.preferences_json;
                }
                return s.info.clone();
            }
            SyncServerInfo::default()
        }

        pub fn stop(&self, app: Option<&AppHandle>) -> SyncServerInfo {
            let taken = {
                let mut guard = self.active.lock().unwrap();
                guard.take()
            };
            if let Some(mut s) = taken {
                let port = s.info.port;
                s.stop_flag.store(true, Ordering::SeqCst);
                s.server.unblock();
                let worker = s.worker_handle.take();
                drop(s);
                if let Some(handle) = worker {
                    let _ = handle.join();
                }
                // Wake tiny_http's internal accept() thread so it immediately releases the OS socket
                let _ = std::net::TcpStream::connect_timeout(
                    &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
                    Duration::from_millis(120),
                );
                let _ = std::net::TcpStream::connect_timeout(
                    &std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port)),
                    Duration::from_millis(120),
                );
            }
            let info = SyncServerInfo::default();
            if let Some(handle) = app {
                let _ = handle.emit("studyhub:sync-status", &info);
            }
            info
        }

        pub fn start(
            self: &Arc<Self>,
            app: Option<AppHandle>,
            storage: Arc<Mutex<StudyHubStorage>>,
            app_version: String,
            input: StartSyncServerInput,
        ) -> Result<SyncServerInfo, String> {
            let rotate = input.rotate_credentials.unwrap_or(false);
            if rotate {
                self.stop(app.as_ref());
            } else {
                let mut guard = self.active.lock().unwrap();
                if let Some(existing) = guard.as_mut() {
                    if let Some(inc) = input.include_translation_config {
                        existing.include_translation_config = inc;
                        existing.info.include_translation_config = inc;
                    }
                    if input.preferences_json.is_some() {
                        existing.preferences_json = input.preferences_json;
                    }
                    return Ok(existing.info.clone());
                }
            }

            let candidate_ips = discover_lan_ips();
            let primary_ip = candidate_ips
                .first()
                .map(|x| x.ip.clone())
                .unwrap_or_else(|| "127.0.0.1".to_string());

            let server = Arc::new(
                bind_dual_stack_server(DEFAULT_SYNC_PORT)
                    .or_else(|_| bind_dual_stack_server(0))
                    .map_err(|e| format!("启动局域网同步服务失败: {e}"))?,
            );
            let port = server
                .server_addr()
                .to_ip()
                .map(|a| a.port())
                .ok_or_else(|| "无法获取同步服务端口".to_string())?;

            let (token, pair_code) = {
                let guard = storage.lock().unwrap();
                load_or_create_sync_credentials(guard.config_path(), rotate)
            };
            let include_translation_config = input.include_translation_config.unwrap_or(true);
            let sync_url = format!("{}/sync?token={token}", format_http_host_url(&primary_ip, port));

            let info = SyncServerInfo {
                running: true,
                port,
                token: token.clone(),
                pair_code: pair_code.clone(),
                primary_ip,
                candidate_ips,
                sync_url,
                include_translation_config,
                synced_count: 0,
                last_client_sync_at: None,
                last_summary: None,
            };

            let stop_flag = Arc::new(AtomicBool::new(false));
            let manager_ref = Arc::clone(self);
            let server_ref = Arc::clone(&server);
            let stop_ref = Arc::clone(&stop_flag);
            let app_clone = app.clone();

            let worker_handle = std::thread::spawn(move || {
                while !stop_ref.load(Ordering::SeqCst) {
                    match server_ref.recv_timeout(Duration::from_millis(500)) {
                        Ok(Some(req)) => {
                            handle_http_request(
                                req,
                                &manager_ref,
                                &storage,
                                &app_version,
                                app_clone.as_ref(),
                            );
                        }
                        Ok(None) => continue,
                        Err(_) => break,
                    }
                }
                let mut guard = manager_ref.active.lock().unwrap();
                if guard
                    .as_ref()
                    .map(|a| Arc::ptr_eq(&a.server, &server_ref))
                    .unwrap_or(false)
                {
                    *guard = None;
                    if let Some(handle) = &app_clone {
                        let _ = handle.emit("studyhub:sync-status", SyncServerInfo::default());
                    }
                }
            });

            {
                let mut guard = self.active.lock().unwrap();
                *guard = Some(ActiveSyncServer {
                    server: Arc::clone(&server),
                    stop_flag: Arc::clone(&stop_flag),
                    worker_handle: Some(worker_handle),
                    info: info.clone(),
                    include_translation_config,
                    preferences_json: input.preferences_json,
                });
            }

            if let Some(handle) = &app {
                let _ = handle.emit("studyhub:sync-status", &info);
            }

            Ok(info)
        }
    }

    fn header_value(req: &tiny_http::Request, name: &str) -> Option<String> {
        req.headers()
            .iter()
            .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
            .map(|h| h.value.as_str().to_string())
    }

    fn extract_query_param(url: &str, key: &str) -> Option<String> {
        let (_, query) = url.split_once('?')?;
        for pair in query.split('&') {
            let (k, v) = pair.split_once('=')?;
            if k == key && !v.trim().is_empty() {
                return Some(v.trim().to_string());
            }
        }
        None
    }

    fn is_authorized(req: &tiny_http::Request, token: &str, pair_code: &str) -> bool {
        let bearer = header_value(req, "Authorization").and_then(|v| {
            let trimmed = v.trim();
            trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
                .map(|s| s.trim().to_string())
        });
        let candidate = header_value(req, "X-Sync-Token")
            .or(bearer)
            .or_else(|| extract_query_param(req.url(), "token"))
            .or_else(|| extract_query_param(req.url(), "code"));
        match candidate {
            Some(c) => {
                let trimmed = c.trim();
                !trimmed.is_empty() && (trimmed == token || trimmed == pair_code)
            }
            None => false,
        }
    }

    fn apply_cors_headers<R: std::io::Read>(resp: &mut Response<R>) {
        if let Ok(h) = Header::from_bytes("Access-Control-Allow-Origin", "*") {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes("Access-Control-Allow-Methods", "GET, POST, OPTIONS") {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes(
            "Access-Control-Allow-Headers",
            "X-Sync-Token, Authorization, Content-Type, Content-Encoding, Accept-Encoding",
        ) {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes("Access-Control-Allow-Private-Network", "true") {
            resp.add_header(h);
        }
    }

    fn json_response(status: u16, body: Vec<u8>, gzipped: bool) -> Response<std::io::Cursor<Vec<u8>>> {
        let mut resp = Response::from_data(body).with_status_code(StatusCode(status));
        if let Ok(h) = Header::from_bytes("Content-Type", "application/json; charset=utf-8") {
            resp.add_header(h);
        }
        if gzipped {
            if let Ok(h) = Header::from_bytes("Content-Encoding", "gzip") {
                resp.add_header(h);
            }
        }
        apply_cors_headers(&mut resp);
        resp
    }

    fn count_subdir_files_fast(data_dir: &std::path::Path, subdir: &str, exts: &[&str]) -> usize {
        let Ok(entries) = std::fs::read_dir(data_dir.join(subdir)) else {
            return 0;
        };
        entries
            .flatten()
            .filter(|entry| {
                let path = entry.path();
                if !path.is_file() {
                    return false;
                }
                let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
                exts.iter().any(|ext| lower.ends_with(ext))
            })
            .count()
    }

    fn cache_file_has_entries_fast(
        path: &std::path::Path,
        fallback: impl FnOnce() -> Value,
    ) -> bool {
        if let Ok(meta) = std::fs::metadata(path) {
            // Empty cache skeleton JSON (`{"version":4,"entries":{}}`) is ~26 bytes
            if meta.len() > 40 {
                return true;
            }
        }
        count_entries(&fallback()) > 0
    }

    fn handle_http_request(
        mut req: tiny_http::Request,
        manager: &Arc<SyncServerManager>,
        storage: &Arc<Mutex<StudyHubStorage>>,
        app_version: &str,
        app: Option<&AppHandle>,
    ) {
        if req.method() == &Method::Options {
            let mut resp = Response::empty(StatusCode(204));
            apply_cors_headers(&mut resp);
            if let Ok(h) = Header::from_bytes("Access-Control-Max-Age", "86400") {
                resp.add_header(h);
            }
            let _ = req.respond(resp);
            return;
        }

        let path = req.url().split('?').next().unwrap_or("/");
        let (token, pair_code, include_cfg, prefs, port, primary_ip) = {
            let guard = manager.active.lock().unwrap();
            let Some(active) = &*guard else {
                let _ = req.respond(json_response(
                    503,
                    br#"{"error":"sync server stopped"}"#.to_vec(),
                    false,
                ));
                return;
            };
            (
                active.info.token.clone(),
                active.info.pair_code.clone(),
                active.include_translation_config,
                active.preferences_json.clone(),
                active.info.port,
                active.info.primary_ip.clone(),
            )
        };

        if !is_authorized(&req, &token, &pair_code) {
            let _ = req.respond(json_response(
                401,
                br#"{"error":"unauthorized"}"#.to_vec(),
                false,
            ));
            return;
        }

        if req.method() == &Method::Get && path == "/sync" {
            let status = storage.lock().unwrap().get_status();
            let package_href = format!("/api/sync/package?token={token}");
            let html = format!(
                r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Joel Study Hub 手机同步</title>
<style>
body{{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:20px}}
.card{{max-width:460px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:20px;box-shadow:0 4px 20px rgba(15,23,42,.06)}}
h1{{font-size:20px;margin:0 0 8px}}
.muted{{color:#475569;font-size:14px;line-height:1.6}}
.tip{{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;border-radius:10px;padding:10px 12px;font-size:13px;line-height:1.5;margin-top:10px}}
.box{{background:#f1f5f9;border-radius:12px;padding:12px 14px;margin:14px 0;font-family:ui-monospace,monospace;font-size:15px}}
.btn{{display:block;text-align:center;background:#2563eb;color:#fff;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:600;margin-top:12px}}
.btn-secondary{{display:block;text-align:center;background:#fff;color:#1e293b;border:1px solid #cbd5e1;text-decoration:none;padding:11px 16px;border-radius:12px;font-weight:600;margin-top:10px}}
</style>
</head>
<body>
<div class="card">
<h1>Joel Study Hub 手机同步</h1>
<p class="muted">请打开手机上的 <strong>StudyHub App → 扫码同步</strong> 扫描电脑端二维码；如果 App 内连接超时，也可直接点击下方按钮通过 Wi-Fi 下载同步包再导入。</p>
<div class="tip">看到此页面说明手机与电脑 Wi-Fi 局域网已畅通。下载后打开手机 StudyHub → 同步 → 文件包同步 → 选择该文件即可导入。</div>
<a class="btn" href="{package_href}">通过 Wi-Fi 直接下载同步包 (.studyhub.gz)</a>
<div class="box">
<div>电脑地址：{primary_ip}:{port}</div>
<div>配对码：<strong>{pair_code}</strong></div>
<div>资料统计：{quiz_count} 测验 · {fc_count} 闪卡 · {vocab_count} 生词</div>
</div>
<a class="btn-secondary" href="{RELEASE_LATEST_URL}">下载最新 Android 手机版 (.apk)</a>
</div>
</body>
</html>"#,
                quiz_count = status.quiz_count,
                fc_count = status.flashcard_deck_count,
                vocab_count = status.vocab_count,
            );
            let mut resp = Response::from_string(html).with_status_code(StatusCode(200));
            if let Ok(h) = Header::from_bytes("Content-Type", "text/html; charset=utf-8") {
                resp.add_header(h);
            }
            apply_cors_headers(&mut resp);
            let _ = req.respond(resp);
            return;
        }

        if req.method() == &Method::Get && path == "/api/sync/ping" {
            let guard = storage.lock().unwrap();
            let status = guard.get_status();
            let dict_count = count_subdir_files_fast(guard.data_dir(), "dict", &[".csv", ".json"]);
            let has_tc = cache_file_has_entries_fast(&guard.translation_cache_path(), || {
                guard.read_translation_cache()
            });
            let has_pa = cache_file_has_entries_fast(&guard.page_analysis_cache_path(), || {
                guard.read_page_analysis_cache()
            });
            drop(guard);

            let peer = SyncPeerInfo {
                device_name: device_display_name(),
                app_version: app_version.to_string(),
                platform: std::env::consts::OS.to_string(),
                quiz_count: status.quiz_count,
                flashcard_count: status.flashcard_deck_count,
                vocab_count: status.vocab_count,
                result_count: status.result_count,
                dict_file_count: dict_count,
                has_translation_cache: has_tc,
                has_page_analysis_cache: has_pa,
                include_translation_config: include_cfg,
            };
            let body = serde_json::to_vec(&peer).unwrap_or_else(|_| b"{}".to_vec());
            let _ = req.respond(json_response(200, body, false));
            return;
        }

        if req.method() == &Method::Get && path == "/api/sync/package" {
            let pkg = {
                let guard = storage.lock().unwrap();
                build_sync_package_gz(&guard, app_version, include_cfg, prefs)
            };
            match pkg {
                Ok((filename, gz_bytes, _summary)) => {
                    let mut resp =
                        Response::from_data(gz_bytes).with_status_code(StatusCode(200));
                    if let Ok(h) = Header::from_bytes("Content-Type", "application/gzip") {
                        resp.add_header(h);
                    }
                    if let Ok(h) = Header::from_bytes(
                        "Content-Disposition",
                        format!("attachment; filename=\"{filename}\""),
                    ) {
                        resp.add_header(h);
                    }
                    if let Ok(h) = Header::from_bytes("Cache-Control", "no-store") {
                        resp.add_header(h);
                    }
                    apply_cors_headers(&mut resp);
                    let _ = req.respond(resp);
                }
                Err(err) => {
                    let _ = req.respond(json_response(
                        500,
                        json!({ "error": err }).to_string().into_bytes(),
                        false,
                    ));
                }
            }
            return;
        }

        if req.method() == &Method::Post && path == "/api/sync/exchange-package" {
            let mode = extract_query_param(req.url(), "mode")
                .map(|m| if m.trim() == "pull_only" { "pull_only" } else { "merge" })
                .unwrap_or("merge");
            let mut raw_body = Vec::new();
            if let Err(err) = req.as_reader().read_to_end(&mut raw_body) {
                let _ = req.respond(json_response(
                    400,
                    json!({ "error": format!("读取请求体失败: {err}") }).to_string().into_bytes(),
                    false,
                ));
                return;
            }

            let mut peer_name = "Android 手机".to_string();
            let pkg = {
                let mut guard = storage.lock().unwrap();
                if mode != "pull_only" && !raw_body.is_empty() {
                    let json_bytes = if raw_body.len() >= 2 && raw_body[0] == 0x1f && raw_body[1] == 0x8b {
                        match gzip_decompress(&raw_body) {
                            Ok(b) => b,
                            Err(err) => {
                                let _ = req.respond(json_response(
                                    400,
                                    json!({ "error": err }).to_string().into_bytes(),
                                    false,
                                ));
                                return;
                            }
                        }
                    } else {
                        raw_body
                    };
                    let incoming_bundle: SyncBundle = match serde_json::from_slice(&json_bytes) {
                        Ok(b) => b,
                        Err(err) => {
                            let _ = req.respond(json_response(
                                400,
                                json!({ "error": format!("无效的同步包格式: {err}") }).to_string().into_bytes(),
                                false,
                            ));
                            return;
                        }
                    };
                    peer_name = incoming_bundle.device_name.clone();
                    if let Err(err) = apply_sync_bundle(&mut guard, &incoming_bundle, "merge", false) {
                        let _ = req.respond(json_response(
                            500,
                            json!({ "error": err }).to_string().into_bytes(),
                            false,
                        ));
                        return;
                    }
                }
                build_sync_package_gz(&guard, app_version, include_cfg, prefs)
            };

            match pkg {
                Ok((filename, gz_bytes, pkg_summary)) => {
                    let summary = format!("已与 {peer_name} 完成同步（{pkg_summary}）");
                    let updated_info = {
                        let mut guard = manager.active.lock().unwrap();
                        if let Some(active) = guard.as_mut() {
                            active.info.synced_count += 1;
                            active.info.last_client_sync_at = Some(Utc::now().to_rfc3339());
                            active.info.last_summary = Some(summary.clone());
                            Some(active.info.clone())
                        } else {
                            None
                        }
                    };
                    if let Some(handle) = app {
                        if let Some(info) = updated_info {
                            let _ = handle.emit("studyhub:sync-status", &info);
                        }
                        let _ = handle.emit(
                            "studyhub:event",
                            StorageChangeEvent {
                                event_type: "sync_completed".to_string(),
                                message: Some(summary),
                                added_count: None,
                            },
                        );
                    }
                    let mut resp = Response::from_data(gz_bytes).with_status_code(StatusCode(200));
                    if let Ok(h) = Header::from_bytes("Content-Type", "application/gzip") {
                        resp.add_header(h);
                    }
                    if let Ok(h) = Header::from_bytes(
                        "Content-Disposition",
                        format!("attachment; filename=\"{filename}\""),
                    ) {
                        resp.add_header(h);
                    }
                    if let Ok(h) = Header::from_bytes("Cache-Control", "no-store") {
                        resp.add_header(h);
                    }
                    apply_cors_headers(&mut resp);
                    let _ = req.respond(resp);
                }
                Err(err) => {
                    let _ = req.respond(json_response(
                        500,
                        json!({ "error": err }).to_string().into_bytes(),
                        false,
                    ));
                }
            }
            return;
        }

        if req.method() == &Method::Post && path == "/api/sync/exchange" {
            let is_req_gzip = header_value(&req, "Content-Encoding")
                .map(|s| s.to_lowercase().contains("gzip"))
                .unwrap_or(false);
            let accept_gzip = header_value(&req, "Accept-Encoding")
                .map(|s| s.to_lowercase().contains("gzip"))
                .unwrap_or(false);

            let mut raw_body = Vec::new();
            if let Err(err) = req.as_reader().read_to_end(&mut raw_body) {
                let _ = req.respond(json_response(
                    400,
                    format!(r#"{{"error":"读取请求体失败: {err}"}}"#).into_bytes(),
                    false,
                ));
                return;
            }
            let json_bytes = if is_req_gzip {
                match gzip_decompress(&raw_body) {
                    Ok(b) => b,
                    Err(err) => {
                        let _ = req.respond(json_response(
                            400,
                            format!(r#"{{"error":"{err}"}}"#).into_bytes(),
                            false,
                        ));
                        return;
                    }
                }
            } else {
                raw_body
            };

            let exchange_req: SyncExchangeRequest = match serde_json::from_slice(&json_bytes) {
                Ok(v) => v,
                Err(err) => {
                    let _ = req.respond(json_response(
                        400,
                        format!(r#"{{"error":"无效的同步请求格式: {err}"}}"#).into_bytes(),
                        false,
                    ));
                    return;
                }
            };

            let (post_merge_bundle, summary) = {
                let mut guard = storage.lock().unwrap();
                if exchange_req.mode != "pull_only" {
                    if let Err(err) =
                        apply_sync_bundle(&mut guard, &exchange_req.bundle, "merge", false)
                    {
                        let _ = req.respond(json_response(
                            500,
                            format!(r#"{{"error":"{err}"}}"#).into_bytes(),
                            false,
                        ));
                        return;
                    }
                }
                let out_bundle = build_local_bundle(
                    &guard,
                    app_version,
                    Some(&exchange_req.known_dict_hashes),
                    include_cfg,
                    prefs,
                );
                let summary = format!(
                    "已与 {} 完成同步（{} 测验 · {} 闪卡 · {} 生词 · {} 成绩）",
                    exchange_req.bundle.device_name,
                    out_bundle.quizzes.len(),
                    out_bundle.flashcards.len(),
                    out_bundle.vocab.words.len(),
                    out_bundle.results.len(),
                );
                (out_bundle, summary)
            };

            let mut out_bytes = match serde_json::to_vec(&post_merge_bundle) {
                Ok(b) => b,
                Err(err) => {
                    let _ = req.respond(json_response(
                        500,
                        format!(r#"{{"error":"序列化同步响应失败: {err}"}}"#).into_bytes(),
                        false,
                    ));
                    return;
                }
            };
            let mut resp_gzipped = false;
            if accept_gzip {
                if let Ok(gz) = gzip_compress(&out_bytes) {
                    out_bytes = gz;
                    resp_gzipped = true;
                }
            }

            let updated_info = {
                let mut guard = manager.active.lock().unwrap();
                if let Some(active) = guard.as_mut() {
                    active.info.synced_count += 1;
                    active.info.last_client_sync_at = Some(Utc::now().to_rfc3339());
                    active.info.last_summary = Some(summary.clone());
                    Some(active.info.clone())
                } else {
                    None
                }
            };

            if let Some(handle) = app {
                if let Some(info) = updated_info {
                    let _ = handle.emit("studyhub:sync-status", &info);
                }
                let _ = handle.emit(
                    "studyhub:event",
                    StorageChangeEvent {
                        event_type: "sync_completed".to_string(),
                        message: Some(summary),
                        added_count: None,
                    },
                );
            }

            let _ = req.respond(json_response(200, out_bytes, resp_gzipped));
            return;
        }

        let _ = req.respond(json_response(
            404,
            br#"{"error":"not found"}"#.to_vec(),
            false,
        ));
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
mod desktop_server {
    use super::*;

    pub struct SyncServerManager;

    impl SyncServerManager {
        pub fn new() -> Self {
            Self
        }

        pub fn get_status(&self) -> SyncServerInfo {
            SyncServerInfo::default()
        }

        pub fn update_options(&self, _input: StartSyncServerInput) -> SyncServerInfo {
            SyncServerInfo::default()
        }

        pub fn stop(&self, _app: Option<&AppHandle>) -> SyncServerInfo {
            SyncServerInfo::default()
        }

        pub fn start(
            self: &Arc<Self>,
            _app: Option<AppHandle>,
            _storage: Arc<Mutex<StudyHubStorage>>,
            _app_version: String,
            _input: StartSyncServerInput,
        ) -> Result<SyncServerInfo, String> {
            Err("仅桌面端支持开启局域网扫码同步服务，手机端请使用「扫码同步」连接电脑".to_string())
        }
    }
}

pub use desktop_server::SyncServerManager;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{QuizQuestion, VocabAiCache, VocabReview};
    use tempfile::tempdir;

    fn sample_vocab_entry(word: &str, meaning: &str, status: &str) -> VocabEntry {
        VocabEntry {
            id: Uuid::new_v4().to_string(),
            word: word.to_string(),
            meaning_zh: meaning.to_string(),
            phonetic: String::new(),
            pos: String::new(),
            context: String::new(),
            source: "quiz".to_string(),
            subject: "ICT".to_string(),
            status: status.to_string(),
            added_at: "2026-12-01T00:00:00Z".to_string(),
            learned_at: None,
            lookup_count: 1,
            review: VocabReview {
                next_review: "2026-12-08".to_string(),
                interval_days: 1,
            },
            ai_cache: None,
        }
    }

    #[test]
    fn merges_vocab_progress_and_caches_preserving_latest() {
        let mut local_w = sample_vocab_entry("Latency", "延迟", "learning");
        local_w.lookup_count = 3;
        local_w.review.interval_days = 3;

        let mut remote_w = sample_vocab_entry("latency", "网络延迟；潜伏期", "learned");
        remote_w.phonetic = "/ˈleɪtənsi/".to_string();
        remote_w.lookup_count = 2;
        remote_w.learned_at = Some("2026-12-07T10:00:00Z".to_string());
        remote_w.ai_cache = Some(VocabAiCache {
            meaning_zh: "网络延迟".to_string(),
            cached_at: "2026-12-07T10:00:00Z".to_string(),
            ..Default::default()
        });

        let extra_remote = sample_vocab_entry("throughput", "吞吐量", "learning");

        let merged_vocab = merge_vocab_files(
            &VocabFile {
                version: 1,
                words: vec![local_w],
            },
            &VocabFile {
                version: 1,
                words: vec![remote_w, extra_remote],
            },
        );
        assert_eq!(merged_vocab.words.len(), 2);
        let lat = merged_vocab
            .words
            .iter()
            .find(|w| w.word.eq_ignore_ascii_case("latency"))
            .unwrap();
        assert_eq!(lat.lookup_count, 3);
        assert_eq!(lat.status, "learned");
        assert_eq!(lat.phonetic, "/ˈleɪtənsi/");
        assert_eq!(lat.review.interval_days, 3);

        let p_local = json!({
            "version": 1,
            "entries": {
                "q1": { "quiz_id": "q1", "current_index": 2, "updated_at": "2026-12-07T08:00:00Z" }
            }
        });
        let p_remote = json!({
            "version": 1,
            "entries": {
                "q1": { "quiz_id": "q1", "current_index": 5, "updated_at": "2026-12-07T09:00:00Z" },
                "q2": { "quiz_id": "q2", "current_index": 1, "updated_at": "2026-12-07T07:00:00Z" }
            }
        });
        let p_merged = merge_quiz_progress_values(&p_local, &p_remote);
        assert_eq!(p_merged["entries"]["q1"]["current_index"], 5);
        assert_eq!(p_merged["entries"]["q2"]["current_index"], 1);

        let c_local = json!({
            "version": 4,
            "entries": {
                "k1": { "word": "a", "meaning_zh": "甲", "cachedAt": "2026-12-07T08:00:00Z" }
            }
        });
        let c_remote = json!({
            "version": 4,
            "entries": {
                "k1": { "word": "a", "meaning_zh": "甲（新）", "cachedAt": "2026-12-07T10:00:00Z" },
                "k2": { "word": "b", "meaning_zh": "乙" }
            }
        });
        let c_merged = merge_cache_map(&c_local, &c_remote, 4);
        assert_eq!(c_merged["entries"]["k1"]["meaning_zh"], "甲（新）");
        assert_eq!(c_merged["entries"]["k2"]["meaning_zh"], "乙");
    }

    #[test]
    fn parses_qr_urls_and_manual_targets() {
        let (base, sec) = parse_sync_target("http://192.168.1.25:51234/sync?token=abc123", None, None).unwrap();
        assert_eq!(base, "http://192.168.1.25:51234");
        assert_eq!(sec, "abc123");

        let (base2, sec2) = parse_sync_target("192.168.1.25:51234", None, Some("654321")).unwrap();
        assert_eq!(base2, "http://192.168.1.25:51234");
        assert_eq!(sec2, "654321");

        assert!(parse_sync_target("ftp://192.168.1.25:51234", None, Some("123456")).is_err());
        assert!(parse_sync_target("192.168.1.25:51234", None, None).is_err());
    }

    #[test]
    fn classifies_sync_connect_errors_with_clear_chinese_diagnostics() {
        let refused = classify_connect_error_detail(
            "error sending request -> Connection refused (os error 111)",
            false,
            "无法连接电脑端",
        );
        assert!(refused.contains("电脑端拒绝连接"));

        let timeout = classify_connect_error_detail(
            "error sending request -> operation timed out",
            true,
            "无法连接电脑端",
        );
        assert!(timeout.contains("连接电脑端超时"));
        assert!(timeout.contains("VPN"));

        let no_route = classify_connect_error_detail(
            "error sending request -> No route to host (os error 113)",
            false,
            "无法连接电脑端",
        );
        assert!(no_route.contains("连接电脑端超时"));

        let generic = classify_connect_error_detail(
            "error sending request -> cleartext HTTP traffic not permitted",
            false,
            "无法连接电脑端",
        );
        assert!(generic.contains("无法连接电脑端（请确认同一 Wi-Fi"));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    static TEST_SERVER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn end_to_end_http_two_way_sync_and_overwrite_work() {
        let _test_guard = TEST_SERVER_LOCK.lock().unwrap();
        let pc_tmp = tempdir().unwrap();
        let phone_tmp = tempdir().unwrap();

        let mut pc_store = StudyHubStorage::new_with_dir(
            pc_tmp.path().join("StudyHub"),
            pc_tmp.path().join("config.json"),
        );
        let mut phone_store = StudyHubStorage::new_with_dir(
            phone_tmp.path().join("StudyHub"),
            phone_tmp.path().join("config.json"),
        );

        let quiz = crate::models::QuizFile {
            quiz_id: "ict-sync".to_string(),
            title: "ICT Sync".to_string(),
            subject: "ICT".to_string(),
            pass_rate: 80.0,
            glossary: Default::default(),
            questions: vec![QuizQuestion {
                id: "q1".to_string(),
                question_type: "multiple_choice".to_string(),
                stem: "Which is valid?".to_string(),
                options: vec!["A".to_string(), "B".to_string(), "C".to_string(), "D".to_string()],
                correct_index: 0,
                explanation_zh: "解析".to_string(),
                hint: None,
                source: None,
            }],
            filename: None,
        };
        pc_store.import_quiz("ict-sync.json", quiz).unwrap();
        pc_store
            .save_external_dict_csv("ecdict.csv", "word,phonetic,pos,translation,exchange\ncloud,/klaʊd/,n.,云,\n")
            .unwrap();
        pc_store
            .add_vocab(&crate::models::AddVocabInput {
                word: "bandwidth".to_string(),
                meaning_zh: "带宽".to_string(),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
                ai_cache: None,
            })
            .unwrap();
        import_translation_config_value(
            pc_store.config_path(),
            &json!({
                "baseUrl": "https://api.example.com/v1",
                "apiKey": "sk-test-1234",
                "model": "gpt-4o-mini"
            }),
        )
        .unwrap();

        phone_store
            .add_vocab(&crate::models::AddVocabInput {
                word: "firewall".to_string(),
                meaning_zh: "防火墙".to_string(),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
                ai_cache: None,
            })
            .unwrap();

        let pc_arc = Arc::new(Mutex::new(pc_store));
        let phone_arc = Arc::new(Mutex::new(phone_store));
        let mgr = Arc::new(SyncServerManager::new());

        let server_info = mgr
            .start(
                None,
                Arc::clone(&pc_arc),
                "1.6.0".to_string(),
                StartSyncServerInput {
                    include_translation_config: Some(true),
                    preferences_json: Some(json!({ "theme": "dark" })),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(server_info.running);

        let local_url = format!(
            "http://127.0.0.1:{}/sync?token={}",
            server_info.port, server_info.token
        );

        tauri::async_runtime::block_on(async {
            // Unauthorized check
            let bad = probe_sync_peer_impl(ProbeSyncPeerInput {
                url: format!("http://127.0.0.1:{}", server_info.port),
                token: None,
                pair_code: Some("000000".to_string()),
            })
            .await;
            if server_info.pair_code != "000000" {
                assert!(bad.is_err());
            }

            let peer = probe_sync_peer_impl(ProbeSyncPeerInput {
                url: local_url.clone(),
                token: None,
                pair_code: None,
            })
            .await
            .unwrap();
            assert_eq!(peer.quiz_count, 1);
            assert_eq!(peer.vocab_count, 1);

            let report = sync_with_peer_impl(
                None,
                &phone_arc,
                "1.6.0",
                SyncWithPeerInput {
                    url: local_url.clone(),
                    token: None,
                    pair_code: None,
                    mode: "merge".to_string(),
                    preferences_json: None,
                },
            )
            .await
            .unwrap();
            assert_eq!(report.quizzes_count, 1);
            assert_eq!(report.vocab_count, 2);
            assert_eq!(report.dict_files_synced, 1);
            assert!(report.translation_config_synced);
            assert_eq!(report.preferences_json.unwrap()["theme"], "dark");

            // Second sync skips unchanged dictionary file
            let report2 = sync_with_peer_impl(
                None,
                &phone_arc,
                "1.6.0",
                SyncWithPeerInput {
                    url: local_url.clone(),
                    token: None,
                    pair_code: None,
                    mode: "merge".to_string(),
                    preferences_json: None,
                },
            )
            .await
            .unwrap();
            assert_eq!(report2.dict_files_synced, 0);
        });

        // Both PC and Phone now have both words (bandwidth + firewall)
        assert_eq!(pc_arc.lock().unwrap().read_vocab_file().words.len(), 2);
        assert_eq!(phone_arc.lock().unwrap().read_vocab_file().words.len(), 2);

        mgr.stop(None);
        assert!(!mgr.get_status().running);
    }

    #[test]
    fn sync_package_base64_export_import_roundtrip() {
        let pc_tmp = tempdir().unwrap();
        let phone_tmp = tempdir().unwrap();

        let mut pc_store = StudyHubStorage::new_with_dir(
            pc_tmp.path().join("StudyHub"),
            pc_tmp.path().join("config.json"),
        );
        let phone_store = StudyHubStorage::new_with_dir(
            phone_tmp.path().join("StudyHub"),
            phone_tmp.path().join("config.json"),
        );

        pc_store
            .add_vocab(&crate::models::AddVocabInput {
                word: "packet".to_string(),
                meaning_zh: "数据包".to_string(),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
                ai_cache: None,
            })
            .unwrap();
        import_translation_config_value(
            pc_store.config_path(),
            &json!({
                "baseUrl": "https://api.example.com/v1",
                "apiKey": "sk-pkg-test",
                "model": "gpt-4o-mini"
            }),
        )
        .unwrap();

        let (filename, gz_bytes, summary) = build_sync_package_gz(
            &pc_store,
            "1.6.3",
            true,
            Some(json!({ "theme": "dark" })),
        )
        .unwrap();
        assert!(filename.ends_with(".studyhub.gz"));
        assert!(summary.contains("1 个生词"));

        let b64 = crate::tts::encode_base64(&gz_bytes);
        let decoded = decode_base64(&format!("  {b64}\n")).unwrap();
        assert_eq!(decoded, gz_bytes);

        let phone_arc = Arc::new(Mutex::new(phone_store));
        let report = import_sync_package_bytes(None, &phone_arc, &decoded, "merge").unwrap();
        assert_eq!(report.vocab_count, 1);
        assert!(report.translation_config_synced);
        assert_eq!(report.preferences_json.unwrap()["theme"], "dark");

        // Invalid payload must return a friendly error
        assert!(import_sync_package_bytes(None, &phone_arc, b"not-a-package", "merge").is_err());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn stop_releases_listening_port_without_zombie_socket() {
        let _test_guard = TEST_SERVER_LOCK.lock().unwrap();
        let tmp = tempdir().unwrap();
        let store = Arc::new(Mutex::new(StudyHubStorage::new_with_dir(
            tmp.path().join("StudyHub"),
            tmp.path().join("config.json"),
        )));
        let mgr = Arc::new(SyncServerManager::new());

        let info = mgr
            .start(None, Arc::clone(&store), "1.6.3".to_string(), StartSyncServerInput::default())
            .unwrap();
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
        assert!(std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok());

        mgr.stop(None);
        assert!(!mgr.get_status().running);

        // tiny_http's internal accept thread drops the TcpListener right after waking up
        let mut released = false;
        for _ in 0..20 {
            if std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_err() {
                released = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(released, "SyncServerManager::stop must release OS listening port promptly");

        // Starting again cleanly binds without leaking a dead socket
        let info2 = mgr
            .start(None, Arc::clone(&store), "1.6.3".to_string(), StartSyncServerInput::default())
            .unwrap();
        assert!(info2.running);
        mgr.stop(None);
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn server_ping_and_package_download_roundtrip() {
        let _test_guard = TEST_SERVER_LOCK.lock().unwrap();
        let pc_tmp = tempdir().unwrap();
        let phone_tmp = tempdir().unwrap();

        let mut pc_store = StudyHubStorage::new_with_dir(
            pc_tmp.path().join("StudyHub"),
            pc_tmp.path().join("config.json"),
        );
        pc_store
            .add_vocab(&crate::models::AddVocabInput {
                word: "bandwidth".to_string(),
                meaning_zh: "带宽".to_string(),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
                ai_cache: None,
            })
            .unwrap();
        let pc_arc = Arc::new(Mutex::new(pc_store));
        let phone_arc = Arc::new(Mutex::new(StudyHubStorage::new_with_dir(
            phone_tmp.path().join("StudyHub"),
            phone_tmp.path().join("config.json"),
        )));

        let mgr = Arc::new(SyncServerManager::new());
        let info = mgr
            .start(
                None,
                Arc::clone(&pc_arc),
                "1.6.4".to_string(),
                StartSyncServerInput {
                    include_translation_config: Some(false),
                    preferences_json: Some(json!({ "theme": "light" })),
                    ..Default::default()
                },
            )
            .unwrap();

        let (peer, pkg_bytes) = tauri::async_runtime::block_on(async {
            let client = build_sync_http_client(10).unwrap();
            let base = format!("http://127.0.0.1:{}", info.port);
            let ping_resp = client
                .get(format!("{base}/api/sync/ping"))
                .header("X-Sync-Token", &info.token)
                .send()
                .await
                .unwrap();
            assert_eq!(ping_resp.status().as_u16(), 200);
            let peer = ping_resp.json::<SyncPeerInfo>().await.unwrap();

            let pkg_resp = client
                .get(format!("{base}/api/sync/package?token={}", info.token))
                .send()
                .await
                .unwrap();
            assert_eq!(pkg_resp.status().as_u16(), 200);
            let bytes = pkg_resp.bytes().await.unwrap().to_vec();
            (peer, bytes)
        });

        assert_eq!(peer.vocab_count, 1);
        assert!(pkg_bytes.len() >= 2 && pkg_bytes[0] == 0x1f && pkg_bytes[1] == 0x8b);

        let report =
            import_sync_package_bytes(None, &phone_arc, &pkg_bytes, "merge").unwrap();
        assert_eq!(report.vocab_count, 1);

        mgr.stop(None);
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn exchange_package_cors_and_persistent_credentials() {
        let _test_guard = TEST_SERVER_LOCK.lock().unwrap();
        let pc_tmp = tempdir().unwrap();
        let phone_tmp = tempdir().unwrap();

        let mut pc_store = StudyHubStorage::new_with_dir(
            pc_tmp.path().join("StudyHub"),
            pc_tmp.path().join("config.json"),
        );
        pc_store
            .add_vocab(&crate::models::AddVocabInput {
                word: "gateway".to_string(),
                meaning_zh: "网关".to_string(),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
                ai_cache: None,
            })
            .unwrap();
        let mut phone_store = StudyHubStorage::new_with_dir(
            phone_tmp.path().join("StudyHub"),
            phone_tmp.path().join("config.json"),
        );
        phone_store
            .add_vocab(&crate::models::AddVocabInput {
                word: "handover".to_string(),
                meaning_zh: "切换".to_string(),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
                ai_cache: None,
            })
            .unwrap();

        let (_, mobile_gz, _) = build_sync_package_gz(&phone_store, "1.7.0", false, None).unwrap();
        let pc_arc = Arc::new(Mutex::new(pc_store));
        let phone_arc = Arc::new(Mutex::new(phone_store));

        let mgr = Arc::new(SyncServerManager::new());
        let info1 = mgr
            .start(None, Arc::clone(&pc_arc), "1.7.0".to_string(), StartSyncServerInput::default())
            .unwrap();

        let (opt_status, cors_origin, resp_gz) = tauri::async_runtime::block_on(async {
            let client = build_sync_http_client(10).unwrap();
            let base = format!("http://127.0.0.1:{}", info1.port);
            let opt = client
                .request(reqwest::Method::OPTIONS, format!("{base}/api/sync/exchange-package"))
                .send()
                .await
                .unwrap();
            let origin = opt
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let post = client
                .post(format!("{base}/api/sync/exchange-package?mode=merge"))
                .header("Authorization", format!("Bearer {}", info1.pair_code))
                .body(mobile_gz)
                .send()
                .await
                .unwrap();
            assert_eq!(post.status().as_u16(), 200);
            let bytes = post.bytes().await.unwrap().to_vec();
            (opt.status().as_u16(), origin, bytes)
        });

        assert_eq!(opt_status, 204);
        assert_eq!(cors_origin, "*");

        let report = import_sync_package_bytes(None, &phone_arc, &resp_gz, "merge").unwrap();
        assert_eq!(report.vocab_count, 2);
        assert!(report.sync_peer_hint.is_some());

        // Restarting server without rotate preserves persistent token & pair_code
        mgr.stop(None);
        let info2 = mgr
            .start(None, Arc::clone(&pc_arc), "1.7.0".to_string(), StartSyncServerInput::default())
            .unwrap();
        assert_eq!(info2.token, info1.token);
        assert_eq!(info2.pair_code, info1.pair_code);

        // Rotating creates new credentials
        let info3 = mgr
            .start(
                None,
                Arc::clone(&pc_arc),
                "1.7.0".to_string(),
                StartSyncServerInput {
                    rotate_credentials: Some(true),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_ne!(info3.token, info1.token);
        mgr.stop(None);
    }

    #[test]
    fn merge_single_vocab_entry_preserves_synonym_card() {
        let base_review = crate::models::VocabReview {
            next_review: "2026-12-10".to_string(),
            interval_days: 1,
        };
        let card = crate::models::VocabSynonymCardCache {
            shared_meaning_zh: "缓解、减轻".to_string(),
            shared_sentence_zh: "新政策将缓解供应链压力。".to_string(),
            items: vec![
                crate::models::SynonymCardSentenceItem {
                    word: "mitigate".to_string(),
                    form_in_sentence: Some("mitigate".to_string()),
                    phonetic: Some("ˈmɪtɪɡeɪt".to_string()),
                    sentence_en: "The new policy will mitigate supply chain pressure.".to_string(),
                    nuance_zh: "缓解负面影响（最正式）".to_string(),
                    is_target: Some(true),
                },
                crate::models::SynonymCardSentenceItem {
                    word: "alleviate".to_string(),
                    form_in_sentence: Some("alleviate".to_string()),
                    phonetic: Some("əˈliːvieɪt".to_string()),
                    sentence_en: "The new policy will alleviate supply chain pressure.".to_string(),
                    nuance_zh: "减轻痛苦或压力".to_string(),
                    is_target: Some(false),
                },
            ],
            model: Some("test-model".to_string()),
            generated_at: "2026-12-10T01:00:00Z".to_string(),
        };
        let local = VocabEntry {
            id: "1".to_string(),
            word: "mitigate".to_string(),
            meaning_zh: "缓解".to_string(),
            phonetic: "ˈmɪtɪɡeɪt".to_string(),
            pos: "v.".to_string(),
            context: String::new(),
            source: "BO".to_string(),
            subject: "BO".to_string(),
            status: "learning".to_string(),
            added_at: "2026-12-01T00:00:00Z".to_string(),
            learned_at: None,
            lookup_count: 1,
            review: base_review.clone(),
            ai_cache: Some(crate::models::VocabAiCache {
                meaning_zh: "缓解".to_string(),
                cached_at: "2026-12-09T00:00:00Z".to_string(),
                synonym_card: Some(card.clone()),
                ..Default::default()
            }),
        };
        let remote = VocabEntry {
            id: "2".to_string(),
            word: "mitigate".to_string(),
            meaning_zh: "缓解、缓和".to_string(),
            phonetic: "ˈmɪtɪɡeɪt".to_string(),
            pos: "v.".to_string(),
            context: String::new(),
            source: "BO".to_string(),
            subject: "BO".to_string(),
            status: "learning".to_string(),
            added_at: "2026-12-01T00:00:00Z".to_string(),
            learned_at: None,
            lookup_count: 2,
            review: base_review,
            ai_cache: Some(crate::models::VocabAiCache {
                meaning_zh: "缓解、缓和".to_string(),
                cached_at: "2026-12-10T02:00:00Z".to_string(),
                synonym_card: None,
                ..Default::default()
            }),
        };

        let merged = merge_single_vocab_entry(&local, &remote);
        let merged_card = merged
            .ai_cache
            .as_ref()
            .and_then(|c| c.synonym_card.as_ref())
            .expect("synonym_card should be preserved across newer remote ai_cache");
        assert_eq!(merged_card.items.len(), 2);
        assert_eq!(merged_card.shared_meaning_zh, "缓解、减轻");
    }

    #[test]
    fn merge_speaking_bank_values_deduplicates_patterns_and_keeps_mastered() {
        let local = json!({
            "version": 1,
            "patterns": [
                {
                    "id": "p1",
                    "template_en": "It's too early to [draw a conclusion].",
                    "status": "learning",
                    "practice_count": 1,
                    "review": { "next_review": "2026-12-11", "interval_days": 1 }
                }
            ],
            "custom_drills": [],
            "history": [{ "id": "h1", "created_at": "2026-12-11T01:00:00Z", "user_text": "hello" }]
        });
        let remote = json!({
            "version": 1,
            "patterns": [
                {
                    "id": "p2",
                    "template_en": "It's too early to [draw a conclusion].",
                    "status": "mastered",
                    "practice_count": 4,
                    "mastered_at": "2026-12-11T02:00:00Z",
                    "review": { "next_review": "2026-12-26", "interval_days": 15 }
                }
            ],
            "custom_drills": [{ "id": "d1", "intent_zh": "测试意图" }],
            "history": [{ "id": "h2", "created_at": "2026-12-11T03:00:00Z", "user_text": "world" }]
        });

        let merged = merge_speaking_bank_values(&local, &remote);
        let patterns = merged["patterns"].as_array().unwrap();
        assert_eq!(patterns.len(), 1);
        assert_eq!(patterns[0]["status"], "mastered");
        assert_eq!(patterns[0]["practice_count"], 4);
        assert_eq!(merged["custom_drills"].as_array().unwrap().len(), 1);
        assert_eq!(merged["history"].as_array().unwrap().len(), 2);
        assert_eq!(merged["history"][0]["id"], "h2");
    }

    #[test]
    fn merge_speaking_bank_values_merges_grammar_progress_and_custom_drills() {
        let local = json!({
            "version": 1,
            "patterns": [],
            "custom_drills": [],
            "history": [],
            "grammar_progress": {
                "g1_be_vs_do": {
                    "node_id": "g1_be_vs_do",
                    "status": "learning",
                    "attempts": 1,
                    "best_score": 80,
                    "last_score": 80,
                    "missed_exercise_ids": ["g1_bd_3"],
                    "last_practiced_at": "2026-12-11T01:00:00Z",
                    "mastered_at": null,
                    "review": { "next_review": "2026-12-12", "interval_days": 1 }
                }
            },
            "custom_grammar_drills": {
                "g1_be_vs_do": [{ "id": "cg1", "type": "choice", "prompt_zh": "P1", "sentence_en": "A ___ B." }]
            }
        });
        let remote = json!({
            "version": 1,
            "patterns": [],
            "custom_drills": [],
            "history": [],
            "grammar_progress": {
                "g1_be_vs_do": {
                    "node_id": "g1_be_vs_do",
                    "status": "mastered",
                    "attempts": 4,
                    "best_score": 100,
                    "last_score": 100,
                    "missed_exercise_ids": [],
                    "last_practiced_at": "2026-12-11T05:00:00Z",
                    "mastered_at": "2026-12-11T05:00:00Z",
                    "review": { "next_review": "2026-12-27", "interval_days": 15 }
                }
            },
            "custom_grammar_drills": {
                "g1_be_vs_do": [
                    { "id": "cg1", "type": "choice", "prompt_zh": "P1", "sentence_en": "A ___ B." },
                    { "id": "cg2", "type": "fill", "prompt_zh": "P2", "sentence_en": "C ___ D." }
                ]
            }
        });

        let merged = merge_speaking_bank_values(&local, &remote);
        let prog = &merged["grammar_progress"]["g1_be_vs_do"];
        assert_eq!(prog["status"], "mastered");
        assert_eq!(prog["attempts"], 4);
        assert_eq!(prog["best_score"], 100);
        assert_eq!(prog["review"]["interval_days"], 15);
        assert_eq!(merged["custom_grammar_drills"]["g1_be_vs_do"].as_array().unwrap().len(), 2);
    }
}
