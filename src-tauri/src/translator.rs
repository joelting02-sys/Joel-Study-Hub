use crate::dictionary::clean_token;
use crate::models::{
    AnalyzePageInput, AnalyzePageResult, CheckGrammarSentenceInput, CheckGrammarSentenceResult,
    ExtractedB2Pattern, FetchModelsInput, FetchModelsResult, GenerateGrammarDrillsInput,
    GenerateGrammarDrillsResult, GenerateSpeakingDrillsInput, GenerateSpeakingDrillsResult,
    GenerateSynonymCardInput, GrammarExerciseDto, GrammarFixItem, LookupResult,
    PageAnalysisBlockInput, PageBlockAnalysis, PagePhraseAnnotation, PageWordAnnotation,
    SaveTranslationConfigInput, SentenceSkeleton, SentenceSkeletonChunk, SpeakingChunkDrillDto,
    SpeakingCoachEvaluation, SpeakingCoachInput,
    SynonymCardSentenceItem, TranslateWordInput, TranslationApiStatus, TranslationProfileSummary,
    VocabSynonymCardCache,
};
use crate::storage::atomic_write_file;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const REQUEST_TIMEOUT_SECS: u64 = 20;
static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    if let Some(client) = SHARED_HTTP_CLIENT.get() {
        return Ok(client);
    }
    let built = reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .pool_max_idle_per_host(4)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let _ = SHARED_HTTP_CLIENT.set(built);
    SHARED_HTTP_CLIENT
        .get()
        .ok_or_else(|| "初始化 HTTP 客户端失败".to_string())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredTranslationProfile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredTranslationConfig {
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_profile_id: Option<String>,
    #[serde(default)]
    profiles: Vec<StoredTranslationProfile>,
}

#[derive(Debug, Clone)]
struct ResolvedConfig {
    base_url: String,
    api_key: String,
    model: String,
    reasoning_effort: Option<String>,
}

fn normalize_reasoning_effort(raw: Option<&str>) -> String {
    match raw.map(str::trim).unwrap_or("").to_lowercase().as_str() {
        "omit" | "none" | "low" | "medium" | "high" | "auto" => {
            raw.unwrap().trim().to_lowercase()
        }
        _ => "auto".to_string(),
    }
}

fn parse_dotenv_file(path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(raw) = fs::read_to_string(path) else {
        return map;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim().to_string();
            let val = v
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim()
                .to_string();
            if !key.is_empty() && !val.is_empty() {
                map.insert(key, val);
            }
        }
    }
    map
}

fn read_env_var(key: &str, data_dir: Option<&Path>) -> String {
    if let Ok(val) = std::env::var(key) {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(dir) = data_dir {
        let dotenv_map = parse_dotenv_file(&dir.join(".env"));
        if let Some(val) = dotenv_map.get(key) {
            return val.clone();
        }
    }
    String::new()
}

fn derive_profile_name(base_url: &str, model: &str) -> String {
    let trimmed_model = model.trim();
    if !trimmed_model.is_empty() {
        return trimmed_model.to_string();
    }
    if let Ok(parsed) = Url::parse(base_url.trim()) {
        if let Some(host) = parsed.host_str() {
            return match parsed.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            };
        }
    }
    "默认配置".to_string()
}

fn normalize_stored_config(mut cfg: StoredTranslationConfig) -> StoredTranslationConfig {
    if cfg.profiles.is_empty()
        && (!cfg.base_url.trim().is_empty()
            || !cfg.api_key.trim().is_empty()
            || !cfg.model.trim().is_empty())
    {
        let name = derive_profile_name(&cfg.base_url, &cfg.model);
        cfg.profiles.push(StoredTranslationProfile {
            id: "default".to_string(),
            name,
            base_url: cfg.base_url.trim().to_string(),
            api_key: cfg.api_key.trim().to_string(),
            model: cfg.model.trim().to_string(),
            reasoning_effort: Some(normalize_reasoning_effort(cfg.reasoning_effort.as_deref())),
        });
        cfg.active_profile_id = Some("default".to_string());
    }

    for (idx, p) in cfg.profiles.iter_mut().enumerate() {
        if p.id.trim().is_empty() {
            p.id = format!("profile_{}", idx + 1);
        }
        p.base_url = p.base_url.trim().to_string();
        p.api_key = p.api_key.trim().to_string();
        p.model = p.model.trim().to_string();
        p.reasoning_effort = Some(normalize_reasoning_effort(p.reasoning_effort.as_deref()));
        if p.name.trim().is_empty() {
            p.name = derive_profile_name(&p.base_url, &p.model);
        } else {
            p.name = p.name.trim().to_string();
        }
    }

    if cfg.profiles.is_empty() {
        cfg.active_profile_id = None;
        cfg.base_url.clear();
        cfg.api_key.clear();
        cfg.model.clear();
        cfg.reasoning_effort = None;
    } else {
        let active_idx = cfg
            .active_profile_id
            .as_deref()
            .and_then(|aid| cfg.profiles.iter().position(|p| p.id == aid))
            .unwrap_or(0);
        let active = cfg.profiles[active_idx].clone();
        cfg.active_profile_id = Some(active.id);
        cfg.base_url = active.base_url;
        cfg.api_key = active.api_key;
        cfg.model = active.model;
        cfg.reasoning_effort = active.reasoning_effort;
    }

    cfg
}

fn read_stored_config(config_path: &Path) -> StoredTranslationConfig {
    let Ok(raw) = fs::read_to_string(config_path) else {
        return StoredTranslationConfig::default();
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return StoredTranslationConfig::default();
    };
    let parsed = root
        .get("translation")
        .and_then(|v| serde_json::from_value::<StoredTranslationConfig>(v.clone()).ok())
        .unwrap_or_default();
    normalize_stored_config(parsed)
}

fn write_stored_config(config_path: &Path, stored: &StoredTranslationConfig) -> Result<(), String> {
    let mut root_obj = fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let stored_val =
        serde_json::to_value(stored).map_err(|e| format!("序列化翻译配置失败: {e}"))?;
    root_obj.insert("translation".to_string(), stored_val);
    let json = serde_json::to_string_pretty(&Value::Object(root_obj))
        .map_err(|e| format!("序列化配置文件失败: {e}"))?;
    atomic_write_file(config_path, &json)
}

pub(crate) fn export_translation_config_value(config_path: &Path) -> Option<Value> {
    let stored = read_stored_config(config_path);
    if stored.profiles.is_empty() && stored.base_url.trim().is_empty() && stored.api_key.trim().is_empty() {
        return None;
    }
    serde_json::to_value(&stored).ok()
}

pub(crate) fn import_translation_config_value(
    config_path: &Path,
    val: &Value,
) -> Result<(), String> {
    let parsed: StoredTranslationConfig =
        serde_json::from_value(val.clone()).map_err(|e| format!("解析同步翻译配置失败: {e}"))?;
    let normalized = normalize_stored_config(parsed);
    write_stored_config(config_path, &normalized)
}

fn summarize_profile(profile: &StoredTranslationProfile) -> TranslationProfileSummary {
    let raw_base = profile.base_url.trim();
    let model = profile.model.trim().to_string();
    let (base_url, endpoint_host, configured) = if raw_base.is_empty() {
        (String::new(), String::new(), false)
    } else if let Ok(parsed) = validate_translation_endpoint(raw_base) {
        let host = match parsed.port() {
            Some(port) => format!("{}:{port}", parsed.host_str().unwrap_or("")),
            None => parsed.host_str().unwrap_or("").to_string(),
        };
        let norm = normalize_base_url(&parsed);
        let ok = !norm.is_empty() && !model.is_empty();
        (norm, host, ok)
    } else {
        (raw_base.to_string(), String::new(), false)
    };

    TranslationProfileSummary {
        id: profile.id.clone(),
        name: if profile.name.trim().is_empty() {
            derive_profile_name(&base_url, &model)
        } else {
            profile.name.clone()
        },
        base_url,
        endpoint_host,
        model,
        has_api_key: !profile.api_key.trim().is_empty(),
        api_key_preview: mask_api_key(&profile.api_key),
        configured,
        reasoning_effort: Some(normalize_reasoning_effort(profile.reasoning_effort.as_deref())),
    }
}

fn mask_api_key(key: &str) -> Option<String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        Some("****".to_string())
    } else {
        let head: String = chars.iter().take(4).collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        Some(format!("{head}****{tail}"))
    }
}

fn is_restricted_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // 允许 127.0.0.0/8 本地回环地址（用于 Magpie / Ollama 等本机大模型网关），屏蔽 0.0.0.0 与内网/云元数据网段
    o[0] == 0
        || o[0] == 10
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 100 && (64..=127).contains(&o[1]))
}

fn is_restricted_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() {
        return true;
    }
    if ip.is_loopback() {
        return false;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_restricted_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80
}

pub fn validate_translation_endpoint(raw_url: &str) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("请填写 Base URL（例如 https://ark.cn-beijing.volces.com/api/v3 或 http://127.0.0.1:3425/v1）".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Base URL 格式无效，请以 https:// 或 http:// 开头".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("Base URL 仅支持 https:// 或 http:// 协议".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Base URL 不允许内嵌凭据".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Base URL 缺少有效主机名".to_string())?
        .trim_matches(|c| c == '[' || c == ']')
        .to_lowercase();

    if matches!(
        host.as_str(),
        "metadata.google.internal" | "metadata" | "instance-data"
    ) || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return Err("出于安全限制，接口地址不允许指向局域网广播主机或云元数据服务".to_string());
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        let restricted = match ip {
            IpAddr::V4(v4) => is_restricted_ipv4(v4),
            IpAddr::V6(v6) => is_restricted_ipv6(v6),
        };
        if restricted {
            return Err("出于安全限制，接口地址不允许指向内网私网或云元数据 IP 地址".to_string());
        }
    }

    Ok(parsed)
}

fn normalize_base_url(parsed: &Url) -> String {
    let mut cloned = parsed.clone();
    let mut clean_path = cloned.path().trim_end_matches('/').to_string();
    for suffix in ["/chat/completions", "/responses", "/models"] {
        if clean_path.to_lowercase().ends_with(suffix) {
            let new_len = clean_path.len() - suffix.len();
            clean_path.truncate(new_len);
            clean_path = clean_path.trim_end_matches('/').to_string();
        }
    }
    cloned.set_path(&clean_path);
    cloned.set_query(None);
    cloned.set_fragment(None);
    cloned.to_string().trim_end_matches('/').to_string()
}

fn build_api_url(base_url: &str, suffix: &str) -> String {
    format!(
        "{}/{}",
        base_url.trim_end_matches('/'),
        suffix.trim_start_matches('/')
    )
}

pub fn save_translation_config(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: SaveTranslationConfigInput,
) -> Result<TranslationApiStatus, String> {
    let raw_base_url = input.base_url.trim();
    let model = input.model.trim().to_string();
    let mut stored = read_stored_config(config_path);

    let normalized_base_url = if raw_base_url.is_empty() {
        String::new()
    } else {
        let parsed = validate_translation_endpoint(raw_base_url)?;
        normalize_base_url(&parsed)
    };

    let custom_name = input
        .profile_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if input.create_new {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mut new_id = format!("p_{nanos}");
        while stored.profiles.iter().any(|p| p.id == new_id) {
            new_id.push('x');
        }
        let next_key = if input.clear_api_key {
            String::new()
        } else {
            input
                .api_key
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .to_string()
        };
        let name = custom_name.unwrap_or_else(|| derive_profile_name(&normalized_base_url, &model));
        let effort = normalize_reasoning_effort(input.reasoning_effort.as_deref());
        stored.profiles.push(StoredTranslationProfile {
            id: new_id.clone(),
            name,
            base_url: normalized_base_url,
            api_key: next_key,
            model,
            reasoning_effort: Some(effort),
        });
        stored.active_profile_id = Some(new_id);
    } else {
        let target_id = input
            .profile_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| stored.active_profile_id.clone())
            .unwrap_or_else(|| "default".to_string());

        if let Some(existing) = stored.profiles.iter_mut().find(|p| p.id == target_id) {
            let next_key = if input.clear_api_key {
                String::new()
            } else if let Some(new_key) = input.api_key {
                let trimmed = new_key.trim();
                if trimmed.is_empty() {
                    existing.api_key.clone()
                } else {
                    trimmed.to_string()
                }
            } else {
                existing.api_key.clone()
            };
            existing.base_url = normalized_base_url.clone();
            existing.api_key = next_key;
            existing.model = model.clone();
            if let Some(raw_effort) = input.reasoning_effort.as_deref() {
                existing.reasoning_effort = Some(normalize_reasoning_effort(Some(raw_effort)));
            }
            if let Some(name) = custom_name {
                existing.name = name;
            } else if existing.name.trim().is_empty() {
                existing.name = derive_profile_name(&normalized_base_url, &model);
            }
        } else {
            let next_key = if input.clear_api_key {
                String::new()
            } else {
                input
                    .api_key
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string()
            };
            let name =
                custom_name.unwrap_or_else(|| derive_profile_name(&normalized_base_url, &model));
            let effort = normalize_reasoning_effort(input.reasoning_effort.as_deref());
            stored.profiles.push(StoredTranslationProfile {
                id: target_id.clone(),
                name,
                base_url: normalized_base_url,
                api_key: next_key,
                model,
                reasoning_effort: Some(effort),
            });
        }
        stored.active_profile_id = Some(target_id);
    }

    let normalized = normalize_stored_config(stored);
    write_stored_config(config_path, &normalized)?;
    Ok(get_translation_status(config_path, data_dir))
}

pub fn select_translation_profile(
    config_path: &Path,
    data_dir: Option<&Path>,
    profile_id: &str,
) -> Result<TranslationApiStatus, String> {
    let target_id = profile_id.trim();
    let mut stored = read_stored_config(config_path);
    if !stored.profiles.iter().any(|p| p.id == target_id) {
        return Err("未找到指定的模型配置".to_string());
    }
    stored.active_profile_id = Some(target_id.to_string());
    let normalized = normalize_stored_config(stored);
    write_stored_config(config_path, &normalized)?;
    Ok(get_translation_status(config_path, data_dir))
}

pub fn delete_translation_profile(
    config_path: &Path,
    data_dir: Option<&Path>,
    profile_id: &str,
) -> Result<TranslationApiStatus, String> {
    let target_id = profile_id.trim();
    let mut stored = read_stored_config(config_path);
    let before = stored.profiles.len();
    stored.profiles.retain(|p| p.id != target_id);
    if stored.profiles.len() == before {
        return Err("未找到指定的模型配置".to_string());
    }
    if stored.active_profile_id.as_deref() == Some(target_id) {
        stored.active_profile_id = stored.profiles.first().map(|p| p.id.clone());
    }
    let normalized = normalize_stored_config(stored);
    write_stored_config(config_path, &normalized)?;
    Ok(get_translation_status(config_path, data_dir))
}

fn resolve_config(
    config_path: &Path,
    data_dir: Option<&Path>,
) -> (Option<ResolvedConfig>, TranslationApiStatus) {
    let stored = read_stored_config(config_path);
    let profiles: Vec<TranslationProfileSummary> =
        stored.profiles.iter().map(summarize_profile).collect();
    let active_profile_id = stored.active_profile_id.clone();
    let reasoning_effort = normalize_reasoning_effort(stored.reasoning_effort.as_deref());

    let env_base_url = read_env_var("TRANSLATE_API_BASE_URL", data_dir);
    let has_usable_env_base = env_base_url.to_lowercase().starts_with("http://")
        || env_base_url.to_lowercase().starts_with("https://");

    let raw_base_url = if !stored.base_url.trim().is_empty() {
        stored.base_url.trim().to_string()
    } else if has_usable_env_base {
        env_base_url
    } else {
        String::new()
    };
    let api_key = if !stored.api_key.trim().is_empty() {
        stored.api_key.trim().to_string()
    } else if has_usable_env_base {
        read_env_var("TRANSLATE_API_KEY", data_dir)
    } else {
        String::new()
    };
    let model = if !stored.model.trim().is_empty() {
        stored.model.trim().to_string()
    } else if has_usable_env_base {
        read_env_var("TRANSLATE_API_MODEL", data_dir)
    } else {
        String::new()
    };

    if raw_base_url.is_empty() {
        return (
            None,
            TranslationApiStatus {
                configured: false,
                base_url: String::new(),
                model,
                endpoint_host: String::new(),
                has_api_key: !api_key.is_empty(),
                api_key_preview: mask_api_key(&api_key),
                error: None,
                active_profile_id,
                profiles,
                reasoning_effort: Some(reasoning_effort),
            },
        );
    }

    match validate_translation_endpoint(&raw_base_url) {
        Err(err) => (
            None,
            TranslationApiStatus {
                configured: false,
                base_url: raw_base_url,
                model,
                endpoint_host: String::new(),
                has_api_key: !api_key.is_empty(),
                api_key_preview: mask_api_key(&api_key),
                error: Some(err),
                active_profile_id,
                profiles,
                reasoning_effort: Some(reasoning_effort),
            },
        ),
        Ok(parsed) => {
            let endpoint_host = match parsed.port() {
                Some(port) => format!("{}:{port}", parsed.host_str().unwrap_or("")),
                None => parsed.host_str().unwrap_or("").to_string(),
            };
            let normalized = normalize_base_url(&parsed);
            let configured = !normalized.is_empty() && !model.is_empty();
            (
                Some(ResolvedConfig {
                    base_url: normalized.clone(),
                    api_key: api_key.clone(),
                    model: model.clone(),
                    reasoning_effort: Some(reasoning_effort.clone()),
                }),
                TranslationApiStatus {
                    configured,
                    base_url: normalized,
                    model,
                    endpoint_host,
                    has_api_key: !api_key.is_empty(),
                    api_key_preview: mask_api_key(&api_key),
                    error: None,
                    active_profile_id,
                    profiles,
                    reasoning_effort: Some(reasoning_effort),
                },
            )
        }
    }
}

pub fn get_translation_status(
    config_path: &Path,
    data_dir: Option<&Path>,
) -> TranslationApiStatus {
    resolve_config(config_path, data_dir).1
}

pub fn parse_models_list_payload(payload: &Value) -> Vec<String> {
    let mut ids = BTreeSet::new();
    let collect = |arr: &[Value], set: &mut BTreeSet<String>| {
        for item in arr {
            if let Some(s) = item.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    set.insert(trimmed.to_string());
                }
            } else if let Some(obj) = item.as_object() {
                let candidate = obj
                    .get("id")
                    .or_else(|| obj.get("name"))
                    .or_else(|| obj.get("model"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !candidate.is_empty() {
                    set.insert(candidate.to_string());
                }
            }
        }
    };

    if let Some(arr) = payload.as_array() {
        collect(arr, &mut ids);
    } else if let Some(obj) = payload.as_object() {
        if let Some(arr) = obj.get("data").and_then(|v| v.as_array()) {
            collect(arr, &mut ids);
        }
        if let Some(arr) = obj.get("models").and_then(|v| v.as_array()) {
            collect(arr, &mut ids);
        }
    }

    ids.into_iter().collect()
}

pub async fn fetch_available_models(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: FetchModelsInput,
) -> Result<FetchModelsResult, String> {
    let (saved_cfg, _) = resolve_config(config_path, data_dir);
    let stored = read_stored_config(config_path);
    let target_profile = input
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|pid| stored.profiles.iter().find(|p| p.id == pid));

    let raw_base_url = input
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| target_profile.map(|p| p.base_url.clone()).filter(|s| !s.is_empty()))
        .or_else(|| saved_cfg.as_ref().map(|c| c.base_url.clone()))
        .unwrap_or_default();

    let api_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| target_profile.map(|p| p.api_key.clone()).filter(|s| !s.is_empty()))
        .or_else(|| saved_cfg.as_ref().map(|c| c.api_key.clone()))
        .unwrap_or_default();

    let parsed = validate_translation_endpoint(&raw_base_url)?;
    let is_volces = parsed
        .host_str()
        .map(|h| h.to_lowercase().contains("volces.com"))
        .unwrap_or(false);
    let normalized = normalize_base_url(&parsed);
    let models_url = build_api_url(&normalized, "models");

    let client = shared_http_client()?;

    let mut req = client.get(&models_url).header("Accept", "application/json");
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {api_key}"));
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("侦测模型列表失败: {e}"))?;

    let status_code = resp.status();
    let raw_text = resp
        .text()
        .await
        .map_err(|e| format!("读取模型列表响应失败: {e}"))?;

    if !status_code.is_success() {
        if is_volces {
            return Ok(FetchModelsResult {
                models: vec!["doubao-seed-translation-250915".to_string()],
                count: 1,
                note: Some(format!(
                    "火山方舟 /models 返回 HTTP {}，已提供豆包翻译默认模型 ID，也可直接输入你在控制台创建的模型/接入点 ID（如 ep-xxxx）。",
                    status_code.as_u16()
                )),
            });
        }
        let snippet: String = raw_text.chars().take(180).collect();
        return Err(format!(
            "侦测模型列表失败（HTTP {}）{}",
            status_code.as_u16(),
            if snippet.is_empty() {
                String::new()
            } else {
                format!(": {snippet}")
            }
        ));
    }

    let payload = serde_json::from_str::<Value>(&raw_text)
        .map_err(|_| "模型列表响应不是有效的 JSON 格式".to_string())?;
    let models = parse_models_list_payload(&payload);
    if models.is_empty() {
        let fallback = if is_volces {
            vec!["doubao-seed-translation-250915".to_string()]
        } else {
            Vec::new()
        };
        let count = fallback.len();
        return Ok(FetchModelsResult {
            models: fallback,
            count,
            note: Some("该接口未返回模型列表，可直接手动输入模型 ID。".to_string()),
        });
    }

    let count = models.len();
    Ok(FetchModelsResult {
        models,
        count,
        note: None,
    })
}

fn strip_markdown_fences(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest)
            .trim_start();
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn extract_first_json_object(raw: &str) -> Option<serde_json::Map<String, Value>> {
    let cleaned = strip_markdown_fences(raw);
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&cleaned) {
        return Some(map);
    }
    let start = cleaned.find('{')?;
    let end = cleaned.rfind('}')?;
    if end > start {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&cleaned[start..=end]) {
            return Some(map);
        }
    }
    None
}

fn read_json_string_literal(s: &str, start: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    if bytes.get(start).copied() != Some(b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if b == b'\\' {
            escaped = true;
            i += 1;
            continue;
        }
        if b == b'"' {
            let slice = &s[start..=i];
            if let Ok(parsed) = serde_json::from_str::<String>(slice) {
                return Some((parsed, i + 1));
            }
            return None;
        }
        i += 1;
    }
    None
}

fn read_json_string_array(s: &str, start: usize) -> Option<(Vec<Value>, usize)> {
    let bytes = s.as_bytes();
    if bytes.get(start).copied() != Some(b'[') {
        return None;
    }
    let mut i = start + 1;
    let mut in_str = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
        } else if b == b'"' {
            in_str = true;
        } else if b == b']' {
            let slice = &s[start..=i];
            if let Ok(items) = serde_json::from_str::<Vec<String>>(slice) {
                return Some((items.into_iter().map(Value::String).collect(), i + 1));
            }
            return None;
        }
        i += 1;
    }
    None
}

fn extract_partial_json_object(raw: &str) -> Option<serde_json::Map<String, Value>> {
    let cleaned = strip_markdown_fences(raw);
    let start = cleaned.find('{')?;
    let mut map = serde_json::Map::new();
    let bytes = cleaned.as_bytes();
    let mut i = start + 1;

    while i < bytes.len() {
        while i < bytes.len()
            && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}')
        {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let Some((key, after_key)) = read_json_string_literal(&cleaned, i) else {
            break;
        };
        i = after_key;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            break;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'"' {
            if let Some((val, after_val)) = read_json_string_literal(&cleaned, i) {
                map.insert(key, Value::String(val));
                i = after_val;
            } else {
                break;
            }
        } else if bytes[i] == b'[' {
            if let Some((arr, after_arr)) = read_json_string_array(&cleaned, i) {
                map.insert(key, Value::Array(arr));
                i = after_arr;
            } else {
                break;
            }
        } else {
            break;
        }
    }

    if map.is_empty() {
        None
    } else {
        Some(map)
    }
}

fn looks_like_json_fragment(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.contains("\"word\"")
        || trimmed.contains("\"meaning_zh\"")
        || trimmed.contains("\"phonetic\"")
        || trimmed.contains("\"context_zh\"")
        || trimmed.contains("\"plain_zh\"")
}

pub fn is_chat_response_incomplete(payload: &Value) -> bool {
    let Some(first) = payload
        .get("choices")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
    else {
        return false;
    };
    if first
        .get("finish_reason")
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("length"))
        .unwrap_or(false)
    {
        return true;
    }
    let content = first
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .or_else(|| first.get("text").and_then(|t| t.as_str()))
        .unwrap_or("")
        .trim();
    if content.is_empty() {
        return true;
    }
    extract_first_json_object(content).is_none()
}

fn pick_str(map: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for k in keys {
        if let Some(val) = map.get(*k).and_then(|v| v.as_str()) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn push_unique_str(
    out: &mut Vec<String>,
    raw: &str,
    excluded: &[String],
    limit: usize,
) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let lower = trimmed.to_lowercase();
    if excluded.iter().any(|e| e == &lower) {
        return;
    }
    if !out.iter().any(|existing| existing.to_lowercase() == lower) && out.len() < limit {
        out.push(trimmed.to_string());
    }
}

fn pick_str_list(
    map: &serde_json::Map<String, Value>,
    keys: &[&str],
    exclude_values: &[&str],
    limit: usize,
) -> Vec<String> {
    let excluded: Vec<String> = exclude_values
        .iter()
        .map(|v| v.trim().to_lowercase())
        .filter(|v| !v.is_empty())
        .collect();
    let mut out: Vec<String> = Vec::new();

    for k in keys {
        if let Some(val) = map.get(*k) {
            if let Some(arr) = val.as_array() {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        push_unique_str(&mut out, s, &excluded, limit);
                    }
                }
                if !out.is_empty() {
                    return out;
                }
            } else if let Some(s) = val.as_str() {
                for part in s.split(|c: char| matches!(c, '；' | ';' | '，' | ',')) {
                    push_unique_str(&mut out, part, &excluded, limit);
                }
                if !out.is_empty() {
                    return out;
                }
            }
        }
    }
    out
}

fn extract_text_from_responses_api(map: &serde_json::Map<String, Value>) -> String {
    if let Some(s) = map.get("output_text").and_then(|v| v.as_str()) {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(output) = map.get("output").and_then(|v| v.as_array()) {
        let mut parts = Vec::new();
        for item in output {
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                if !t.trim().is_empty() {
                    parts.push(t.trim().to_string());
                }
            }
            if let Some(content) = item.get("content").and_then(|v| v.as_array()) {
                for block in content {
                    if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                        if !t.trim().is_empty() {
                            parts.push(t.trim().to_string());
                        }
                    }
                }
            }
        }
        if !parts.is_empty() {
            return parts.join(" ");
        }
    }
    String::new()
}

fn is_morphological_inflection(surface: &str, lemma: &str) -> bool {
    let trim_token = |raw: &str| -> String {
        raw.trim()
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '\'')
            .to_ascii_lowercase()
    };
    let s = trim_token(surface);
    let w = trim_token(lemma);
    if s.is_empty() || w.is_empty() || s == w || s.contains(' ') || w.contains(' ') {
        return false;
    }

    if s == format!("{w}s")
        || s == format!("{w}es")
        || s == format!("{w}'s")
        || s == format!("{w}s'")
        || s == format!("{w}d")
        || s == format!("{w}ed")
        || s == format!("{w}ing")
        || s == format!("{w}r")
        || s == format!("{w}er")
        || s == format!("{w}st")
        || s == format!("{w}est")
    {
        return true;
    }

    if w.len() >= 3 {
        if let Some(stem) = w.strip_suffix('e') {
            if s == format!("{stem}ing")
                || s == format!("{stem}ed")
                || s == format!("{stem}er")
                || s == format!("{stem}est")
            {
                return true;
            }
        }
    }

    if w.len() >= 2 {
        if let Some(stem) = w.strip_suffix('y') {
            if s == format!("{stem}ies")
                || s == format!("{stem}ied")
                || s == format!("{stem}ier")
                || s == format!("{stem}iest")
            {
                return true;
            }
        }
    }

    if w.len() >= 3 {
        if let Some(stem) = w.strip_suffix("ie") {
            if s == format!("{stem}ying") {
                return true;
            }
        }
    }

    if w.len() >= 2 {
        if let Some(stem) = w.strip_suffix('f') {
            if s == format!("{stem}ves") {
                return true;
            }
        }
    }

    if w.len() >= 3 {
        if let Some(stem) = w.strip_suffix("fe") {
            if s == format!("{stem}ves") {
                return true;
            }
        }
    }

    if w.ends_with("ic") && (s == format!("{w}ked") || s == format!("{w}king")) {
        return true;
    }

    if w.len() >= 3 {
        if let Some(last) = w.chars().last() {
            if matches!(
                last,
                'b' | 'c' | 'd' | 'f' | 'g' | 'h' | 'j' | 'k' | 'l' | 'm' | 'n' | 'p' | 'q' | 'r' | 's' | 't' | 'v' | 'w' | 'x' | 'z'
            ) && (s == format!("{w}{last}ed")
                || s == format!("{w}{last}ing")
                || s == format!("{w}{last}er")
                || s == format!("{w}{last}est"))
            {
                return true;
            }
        }
    }

    false
}

pub fn parse_translation_payload(
    payload: &Value,
    fallback_surface: &str,
) -> Result<LookupResult, String> {
    let cleaned_surface = {
        let c = clean_token(fallback_surface);
        if c.is_empty() {
            fallback_surface.trim().to_string()
        } else {
            c
        }
    };

    let mut obj: Option<serde_json::Map<String, Value>> = None;
    let mut plain_fallback = String::new();

    if let Some(s) = payload.as_str() {
        obj = extract_first_json_object(s).or_else(|| extract_partial_json_object(s));
        plain_fallback = strip_markdown_fences(s);
    } else if let Some(map) = payload.as_object() {
        if let Some(choices) = map.get("choices").and_then(|v| v.as_array()) {
            if let Some(first) = choices.first() {
                let content = first
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_str())
                    .or_else(|| first.get("text").and_then(|t| t.as_str()))
                    .unwrap_or("");
                if !content.is_empty() {
                    obj = extract_first_json_object(content)
                        .or_else(|| extract_partial_json_object(content));
                    plain_fallback = strip_markdown_fences(content);
                }
            }
        } else if map.contains_key("output") || map.contains_key("output_text") {
            let text = extract_text_from_responses_api(map);
            if !text.is_empty() {
                obj = extract_first_json_object(&text)
                    .or_else(|| extract_partial_json_object(&text));
                plain_fallback = strip_markdown_fences(&text);
            }
        } else if let Some(data_obj) = map.get("data").and_then(|v| v.as_object()) {
            obj = Some(data_obj.clone());
        } else {
            obj = Some(map.clone());
        }
    }

    let mut word = cleaned_surface.clone();
    let mut corrected_from = String::new();
    let mut phonetic = String::new();
    let mut pos = String::new();
    let mut context_zh = String::new();
    let mut example_en = String::new();
    let mut meaning_zh = String::new();
    let mut plain_zh = String::new();
    let mut alternatives: Vec<String> = Vec::new();
    let mut synonyms: Vec<String> = Vec::new();

    if let Some(map) = obj {
        let w = pick_str(&map, &["word", "lemma", "base_form"]);
        if !w.is_empty() {
            word = w;
        }
        corrected_from = pick_str(
            &map,
            &[
                "corrected_from",
                "correctedFrom",
                "typo_from",
                "typoFrom",
                "original_typo",
            ],
        );
        if corrected_from.eq_ignore_ascii_case(&word)
            || is_morphological_inflection(&corrected_from, &word)
        {
            corrected_from.clear();
        }
        phonetic = pick_str(&map, &["phonetic", "ipa"])
            .trim_matches('/')
            .to_string();
        pos = pick_str(&map, &["pos", "part_of_speech", "partOfSpeech"]);
        context_zh = pick_str(
            &map,
            &[
                "context_zh",
                "contextZh",
                "contextual_meaning",
                "context_meaning",
            ],
        );
        example_en = pick_str(
            &map,
            &[
                "example_en",
                "exampleEn",
                "example_sentence",
                "exampleSentence",
                "example",
            ],
        );
        meaning_zh = pick_str(
            &map,
            &[
                "meaning_zh",
                "translation",
                "translated_text",
                "translatedText",
                "meaning",
                "result",
                "text",
            ],
        );
        plain_zh = pick_str(
            &map,
            &[
                "plain_zh",
                "plainZh",
                "simple_zh",
                "colloquial_zh",
                "explanation_zh",
                "explanation",
            ],
        );
        alternatives = pick_str_list(
            &map,
            &[
                "alternatives",
                "chinese_synonyms",
                "other_meanings",
                "cn_synonyms",
                "translations",
            ],
            &[&meaning_zh, &context_zh],
            6,
        );
        synonyms = pick_str_list(
            &map,
            &[
                "synonyms",
                "english_synonyms",
                "similar_words",
                "related_words",
            ],
            &[&word, &cleaned_surface],
            6,
        );
    }

    if meaning_zh.is_empty() && !plain_fallback.is_empty() && !looks_like_json_fragment(&plain_fallback)
    {
        meaning_zh = plain_fallback
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(200)
            .collect();
    }

    if meaning_zh.is_empty() {
        if looks_like_json_fragment(&plain_fallback) {
            return Err("翻译接口返回的内容被截断或不完整，请重试".to_string());
        }
        return Err("翻译接口返回内容为空，无法解析中文释义".to_string());
    }

    let lemma_note = if word.to_lowercase() != cleaned_surface.to_lowercase() {
        Some(format!("{cleaned_surface} → {word}"))
    } else {
        None
    };

    Ok(LookupResult {
        word,
        surface: cleaned_surface,
        phonetic,
        pos,
        meaning_zh,
        context_zh: if context_zh.is_empty() {
            None
        } else {
            Some(context_zh)
        },
        example_en: if example_en.is_empty() {
            None
        } else {
            Some(example_en)
        },
        plain_zh: if plain_zh.is_empty() {
            None
        } else {
            Some(plain_zh)
        },
        alternatives,
        synonyms,
        source: "api".to_string(),
        lemma_note,
        corrected_from: if corrected_from.is_empty() {
            None
        } else {
            Some(corrected_from)
        },
        found: true,
        ..Default::default()
    })
}

fn is_dedicated_translation_model(model: &str) -> bool {
    let lower = model.trim().to_lowercase();
    lower.contains("doubao-seed-translation")
        || lower.contains("seed-translation")
        || lower.contains("doubao-translate")
        || lower.contains("volcengine-translate")
        || lower.contains("microsoft-translator")
        || lower.ends_with("-translate")
        || lower.ends_with("-translator")
        || lower.ends_with("/translate")
}

pub fn supports_custom_temperature(model: &str) -> bool {
    let lower = model.trim().to_lowercase();
    if lower.is_empty() {
        return true;
    }
    if lower.contains("subq") || lower.contains("gpt-5") {
        return false;
    }
    let last_segment = lower.rsplit('/').next().unwrap_or(&lower);
    if last_segment.starts_with("o1")
        || last_segment.starts_with("o3")
        || last_segment.starts_with("o4")
    {
        return false;
    }
    true
}

pub fn pick_fast_reasoning_effort(model: &str) -> Option<&'static str> {
    let lower = model.trim().to_lowercase();
    if lower.is_empty()
        || is_dedicated_translation_model(&lower)
        || lower.contains("hy4flash")
        || lower.contains("subq")
    {
        return None;
    }
    if lower.contains("deepseek") && !lower.contains("-max") {
        return Some("none");
    }
    if lower.contains("gpt-5") {
        return Some("none");
    }
    if lower.contains("minimax")
        || lower.contains("gemini")
        || lower.contains("deepseek-v4.1-flash-max")
        || lower.contains("claude")
        || lower.contains("gpt-6")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
    {
        return Some("low");
    }
    None
}

pub fn resolve_reasoning_effort(model: &str, setting: Option<&str>) -> Option<&'static str> {
    match setting.map(str::trim).unwrap_or("auto").to_lowercase().as_str() {
        "omit" => None,
        "none" => Some("none"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        _ => pick_fast_reasoning_effort(model),
    }
}

pub async fn translate_word_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: TranslateWordInput,
) -> Result<LookupResult, String> {
    let surface: String = input.surface.trim().chars().take(240).collect();
    if surface.is_empty() {
        return Err("缺少待翻译的英文单词或短语".to_string());
    }
    let sentence: String = input
        .sentence
        .unwrap_or_default()
        .trim()
        .chars()
        .take(1000)
        .collect();
    let subject: String = input
        .subject
        .unwrap_or_default()
        .trim()
        .chars()
        .take(80)
        .collect();

    let (config_opt, status) = resolve_config(config_path, data_dir);
    let config = config_opt
        .filter(|c| !c.model.is_empty())
        .ok_or_else(|| {
            status.error.unwrap_or_else(|| {
                "尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型"
                    .to_string()
            })
        })?;

    let cleaned_word = {
        let c = clean_token(&surface);
        if c.is_empty() {
            surface.clone()
        } else {
            c
        }
    };

    let client = shared_http_client()?;

    let dedicated_translator = is_dedicated_translation_model(&config.model);

    // 1. 专用翻译模型（doubao-seed-translation-* / Magpie doubao-translate/* 等）优先走 /responses + translation_options
    if dedicated_translator {
        let responses_url = build_api_url(&config.base_url, "responses");
        let resp_body = json!({
            "model": config.model,
            "input": [{
                "role": "user",
                "content": [{
                    "type": "input_text",
                    "text": cleaned_word,
                    "translation_options": {
                        "source_language": "en",
                        "target_language": "zh"
                    }
                }]
            }]
        });
        let mut req = client
            .post(&responses_url)
            .header("Content-Type", "application/json")
            .json(&resp_body);
        if !config.api_key.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", config.api_key));
        }
        if let Ok(resp) = req.send().await {
            let code = resp.status();
            let raw_text = resp.text().await.unwrap_or_default();
            if code.is_success() {
                let payload = serde_json::from_str::<Value>(&raw_text).unwrap_or(Value::String(raw_text));
                return parse_translation_payload(&payload, &surface);
            }
            if code.as_u16() == 401 || code.as_u16() == 403 {
                return Err(format!("翻译接口鉴权失败（HTTP {}），请检查 API Key 是否正确", code.as_u16()));
            }
        }
    }

    // 2. 标准 OpenAI 兼容 /chat/completions（启用连接复用 + 精简词典提示词 + 自动适配 temperature 与思维链）
    let chat_url = build_api_url(&config.base_url, "chat/completions");
    let reasoning_effort = if dedicated_translator {
        None
    } else {
        resolve_reasoning_effort(&config.model, config.reasoning_effort.as_deref())
    };
    let short_sentence: String = sentence.chars().take(240).collect();

    let build_chat_body =
        |with_temperature: bool, with_reasoning_control: bool, max_tokens_override: Option<u32>| -> Value {
            if dedicated_translator {
                return json!({
                    "model": config.model,
                    "messages": [{
                        "role": "user",
                        "content": cleaned_word
                    }]
                });
            }
            let mut user_parts = Vec::new();
            if short_sentence.is_empty() {
                user_parts.push(format!("{cleaned_word} | 无原句，请生成1句简洁英文例句"));
            } else {
                user_parts.push(format!("{cleaned_word} | 句: {short_sentence}"));
            }
            if !subject.is_empty() {
                user_parts.push(format!("课: {subject}"));
            }
            let mut obj = serde_json::Map::new();
            obj.insert("model".to_string(), json!(config.model));
            if with_temperature {
                obj.insert("temperature".to_string(), json!(0.1));
            }
            obj.insert(
                "messages".to_string(),
                json!([
                    {
                        "role": "system",
                        "content": "英汉学习词典。先检查拼写：仅在明显拼写错误时在word纠错并在corrected_from填原错词；正常的复数/三单/时态/分词/比较级等词形变化（如uses/used/using/companies/went）不是拼写错误，corrected_from必须留空。若用户提供原句(句:)，example_en留空，context_zh必须给出该原句的完整自然中文翻译。若未提供原句，在example_en生成1句简洁英文例句(<=15词)并在context_zh给出该例句的完整中文翻译。只返回完整合法单行JSON：{\"word\":\"正确词原形或短语\",\"corrected_from\":\"\",\"phonetic\":\"音标(无斜杠)\",\"pos\":\"词性\",\"example_en\":\"\",\"context_zh\":\"原句或例句的完整中文翻译\",\"meaning_zh\":\"2-3个最常用核心中文义项，；分隔\",\"plain_zh\":\"<=15字超直白口语大白话，像朋友聊天一样秒懂，禁止写'指……的过程/一种……的行为'等词典腔\",\"alternatives\":[\"2个直观中文说法(必填)\"],\"synonyms\":[\"2个常用英文同义词或近义短语(必填，短语给近义短语如 warehouse staff)\"]}"
                    },
                    {
                        "role": "user",
                        "content": user_parts.join(" | ")
                    }
                ]),
            );
            if with_reasoning_control {
                if let Some(effort) = reasoning_effort {
                    obj.insert("reasoning_effort".to_string(), json!(effort));
                    let limit = max_tokens_override.unwrap_or_else(|| match effort {
                        "none" => 800,
                        "low" => 1600,
                        _ => 2400,
                    });
                    obj.insert("max_tokens".to_string(), json!(limit));
                } else if let Some(limit) = max_tokens_override {
                    obj.insert("max_tokens".to_string(), json!(limit));
                }
            } else if let Some(limit) = max_tokens_override {
                obj.insert("max_tokens".to_string(), json!(limit));
            }
            Value::Object(obj)
        };

    let send_chat = |body: Value| {
        let mut req = client
            .post(&chat_url)
            .header("Content-Type", "application/json")
            .json(&body);
        if !config.api_key.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", config.api_key));
        }
        req.send()
    };

    let mut use_temperature = !dedicated_translator && supports_custom_temperature(&config.model);
    let mut use_reasoning_control = reasoning_effort.is_some();
    let resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
        .await
        .map_err(|e| format!("调用翻译接口失败: {e}"))?;

    let mut status_code = resp.status();
    let mut raw_text = resp
        .text()
        .await
        .map_err(|e| format!("读取翻译接口响应失败: {e}"))?;

    if !status_code.is_success()
        && matches!(status_code.as_u16(), 400 | 422)
        && (use_temperature || use_reasoning_control)
    {
        let err_lower = raw_text.to_lowercase();
        let mentions_temp = err_lower.contains("temperature");
        let mentions_effort = err_lower.contains("reasoning") || err_lower.contains("effort");
        if mentions_temp {
            use_temperature = false;
        }
        if mentions_effort {
            use_reasoning_control = false;
        }
        if !mentions_temp && !mentions_effort {
            use_temperature = false;
            use_reasoning_control = false;
        }
        let retry_resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
            .await
            .map_err(|e| format!("调用翻译接口失败: {e}"))?;
        status_code = retry_resp.status();
        raw_text = retry_resp
            .text()
            .await
            .map_err(|e| format!("读取翻译接口响应失败: {e}"))?;
    }

    if !status_code.is_success() {
        let snippet: String = raw_text.chars().take(240).collect();
        return Err(format!("翻译接口返回 HTTP {}: {}", status_code.as_u16(), snippet));
    }

    let payload = serde_json::from_str::<Value>(&raw_text).unwrap_or(Value::String(raw_text));
    if !dedicated_translator && is_chat_response_incomplete(&payload) {
        if let Ok(mut retry_resp) =
            send_chat(build_chat_body(use_temperature, use_reasoning_control, Some(2400))).await
        {
            if !retry_resp.status().is_success()
                && (use_temperature || use_reasoning_control)
                && matches!(retry_resp.status().as_u16(), 400 | 422)
            {
                if let Ok(fallback_retry) = send_chat(build_chat_body(false, false, Some(2400))).await {
                    retry_resp = fallback_retry;
                }
            }
            if retry_resp.status().is_success() {
                let retry_raw = retry_resp.text().await.unwrap_or_default();
                let retry_payload =
                    serde_json::from_str::<Value>(&retry_raw).unwrap_or(Value::String(retry_raw));
                if let Ok(parsed) = parse_translation_payload(&retry_payload, &surface) {
                    return Ok(parsed);
                }
            }
        }
    }

    parse_translation_payload(&payload, &surface)
}

fn normalize_analysis_cmp(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.trim().chars() {
        let mapped = match ch {
            '’' | '‘' => '\'',
            '–' | '—' => '-',
            c if c.is_whitespace() => ' ',
            c => c,
        };
        if mapped == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            for lc in mapped.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn normalize_phrase_cmp(raw: &str) -> String {
    let mut norm = normalize_analysis_cmp(raw);
    if let Some(stripped) = norm.strip_suffix("'s") {
        norm = stripped.to_string();
    } else if let Some(stripped) = norm.strip_suffix('\'') {
        norm = stripped.to_string();
    }
    norm.trim().to_string()
}

fn phrase_matches_source_text(phrase: &str, source_text: &str) -> bool {
    let norm_phrase = normalize_phrase_cmp(phrase);
    if norm_phrase.is_empty() || !norm_phrase.contains(' ') {
        return false;
    }
    let word_count = norm_phrase.split_whitespace().count();
    if !(2..=6).contains(&word_count) {
        return false;
    }
    let norm_source = normalize_analysis_cmp(source_text);
    let mut search_from = 0;
    while let Some(rel_idx) = norm_source[search_from..].find(&norm_phrase) {
        let start = search_from + rel_idx;
        let end = start + norm_phrase.len();
        let before_ok = norm_source[..start]
            .chars()
            .next_back()
            .map(|c| !c.is_ascii_alphanumeric())
            .unwrap_or(true);
        if before_ok {
            let tail = &norm_source[end..];
            let suffix_len = if tail.starts_with("'s") {
                2
            } else if tail.starts_with("es") {
                2
            } else if tail.starts_with('\'') || tail.starts_with('s') {
                1
            } else {
                0
            };
            let after_ok = tail[suffix_len..]
                .chars()
                .next()
                .map(|c| !c.is_ascii_alphanumeric())
                .unwrap_or(true);
            if after_ok {
                return true;
            }
        }
        search_from = start + 1;
        while search_from < norm_source.len() && !norm_source.is_char_boundary(search_from) {
            search_from += 1;
        }
    }
    false
}

const ULTRA_TRIVIAL_STOP_WORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "by", "for", "as", "is", "am",
    "are", "was", "were", "be", "it", "its", "he", "him", "his", "she", "her", "we", "us", "our",
    "you", "your", "they", "them", "their", "my", "me", "this", "that", "these", "those",
];

pub fn extract_block_target_words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_alphabetic() {
            let start = i;
            i += 1;
            while i < chars.len()
                && (chars[i].is_ascii_alphanumeric()
                    || matches!(chars[i], '\'' | '’' | '-'))
            {
                i += 1;
            }
            let raw: String = chars[start..i].iter().collect();
            let cleaned = clean_token(&raw);
            let ascii_letters = cleaned.chars().filter(|c| c.is_ascii_alphabetic()).count();
            if ascii_letters >= 2 {
                let lower = cleaned.to_lowercase();
                if !ULTRA_TRIVIAL_STOP_WORDS.contains(&lower.as_str()) && seen.insert(lower) {
                    out.push(cleaned);
                    if out.len() >= 48 {
                        break;
                    }
                }
            }
        } else {
            i += 1;
        }
    }
    out
}

fn has_analyzable_english(text: &str) -> bool {
    let mut streak = 0usize;
    for ch in text.chars() {
        if ch.is_ascii_alphabetic() {
            streak += 1;
            if streak >= 2 {
                return true;
            }
        } else {
            streak = 0;
        }
    }
    false
}

fn extract_json_object_from_payload(payload: &Value) -> Option<serde_json::Map<String, Value>> {
    if let Some(s) = payload.as_str() {
        return extract_first_json_object(s);
    }
    let map = payload.as_object()?;
    if let Some(choices) = map.get("choices").and_then(|v| v.as_array()) {
        if let Some(first) = choices.first() {
            let content = first
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .or_else(|| first.get("text").and_then(|t| t.as_str()))
                .unwrap_or("");
            if !content.is_empty() {
                return extract_first_json_object(content);
            }
        }
    } else if map.contains_key("output") || map.contains_key("output_text") {
        let text = extract_text_from_responses_api(map);
        if !text.is_empty() {
            return extract_first_json_object(&text);
        }
    } else if map.contains_key("blocks") || map.contains_key("items") {
        return Some(map.clone());
    }
    None
}

fn is_conjunction_merged_phrase(phrase: &str) -> bool {
    let norm = phrase
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    if norm.is_empty() {
        return false;
    }
    let has_conj = norm.split_whitespace().any(|tok| {
        let cleaned = tok.trim_matches(|c: char| !c.is_ascii_alphanumeric());
        cleaned == "and" || cleaned == "or"
    });
    if !has_conj {
        return false;
    }
    !matches!(
        norm.as_str(),
        "research and development"
            | "mergers and acquisitions"
            | "profit and loss"
            | "supply and demand"
            | "terms and conditions"
            | "trial and error"
            | "goods and services"
            | "pros and cons"
            | "cause and effect"
            | "assets and liabilities"
            | "income and expenditure"
            | "health and safety"
            | "rules and regulations"
            | "hardware and software"
            | "research and innovation"
            | "sales and marketing"
            | "risk and return"
    )
}

fn parse_sentence_skeleton(raw: &Value) -> Option<SentenceSkeleton> {
    let rec = raw.as_object()?;
    let raw_chunks = rec
        .get("chunks")
        .or_else(|| rec.get("c"))
        .and_then(|v| v.as_array())?;

    let mut chunks = Vec::new();
    for item in raw_chunks {
        let Some(cmap) = item.as_object() else {
            continue;
        };
        let text = pick_str(cmap, &["text", "t"])
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() || looks_like_json_fragment(&text) {
            continue;
        }
        let raw_role = pick_str(cmap, &["role", "r"]).to_lowercase();
        let role = match raw_role.as_str() {
            "subject" | "verb" | "object" | "modifier" | "connector" | "aux" => raw_role,
            _ => "modifier".to_string(),
        };
        chunks.push(SentenceSkeletonChunk { text, role });
    }
    if chunks.is_empty() {
        return None;
    }

    let core_raw = pick_str(rec, &["core_en", "coreEn", "core"])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let core_en = if !core_raw.is_empty() && !looks_like_json_fragment(&core_raw) {
        core_raw
    } else {
        let non_mod = chunks
            .iter()
            .filter(|c| c.role != "modifier")
            .map(|c| c.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        if !non_mod.is_empty() {
            non_mod
        } else {
            chunks
                .iter()
                .map(|c| c.text.as_str())
                .collect::<Vec<_>>()
                .join(" ")
        }
    };

    let pattern_raw = pick_str(rec, &["pattern_zh", "patternZh", "pattern"]);
    let pattern_zh = if !pattern_raw.is_empty() && !looks_like_json_fragment(&pattern_raw) {
        pattern_raw
    } else {
        "主谓宾核心骨架（S + V + O）".to_string()
    };

    let node_raw = pick_str(
        rec,
        &["grammar_node_id", "grammarNodeId", "node_id", "nodeId"],
    );
    let grammar_node_id = if !node_raw.is_empty()
        && node_raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        Some(node_raw)
    } else {
        None
    };

    Some(SentenceSkeleton {
        chunks,
        core_en,
        pattern_zh,
        grammar_node_id,
    })
}

pub fn parse_page_analysis_payload(
    payload: &Value,
    input_blocks: &[PageAnalysisBlockInput],
    model: Option<String>,
) -> Result<AnalyzePageResult, String> {
    let obj = extract_json_object_from_payload(payload)
        .ok_or_else(|| "页面预译返回格式无效，无法解析 JSON".to_string())?;
    let raw_blocks = obj
        .get("blocks")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "页面预译缺少 blocks 字段".to_string())?;

    let input_by_id: HashMap<&str, &str> = input_blocks
        .iter()
        .map(|b| (b.id.as_str(), b.text.as_str()))
        .collect();

    let mut parsed_blocks = Vec::new();
    for (idx, item) in raw_blocks.iter().enumerate() {
        let Some(bmap) = item.as_object() else {
            continue;
        };
        let mut id = pick_str(bmap, &["id"]);
        if id.is_empty() {
            if let Some(fallback) = input_blocks.get(idx) {
                id = fallback.id.clone();
            }
        }
        let Some(source_text) = input_by_id.get(id.as_str()).copied() else {
            continue;
        };

        let raw_zh = pick_str(bmap, &["zh", "translation_zh", "translation", "context_zh"]);
        let translation_zh = if looks_like_json_fragment(&raw_zh) {
            String::new()
        } else {
            raw_zh
        };

        let mut seen_phrases = BTreeSet::new();
        let mut phrases = Vec::new();
        if let Some(arr) = bmap.get("phrases").and_then(|v| v.as_array()) {
            for p_item in arr {
                let Some(pmap) = p_item.as_object() else {
                    continue;
                };
                let text = pick_str(pmap, &["t", "text", "phrase", "surface"])
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                let meaning = pick_str(pmap, &["m", "meaning_zh", "meaning", "zh"]);
                if text.is_empty() || meaning.is_empty() || looks_like_json_fragment(&meaning) {
                    continue;
                }
                if is_conjunction_merged_phrase(&text) {
                    continue;
                }
                if !phrase_matches_source_text(&text, source_text) {
                    continue;
                }
                let cmp_key = normalize_phrase_cmp(&text);
                if !seen_phrases.insert(cmp_key) {
                    continue;
                }
                let phonetic = pick_str(pmap, &["ph", "phonetic", "ipa"])
                    .trim_matches('/')
                    .trim()
                    .to_string();
                let pos = pick_str(pmap, &["pos"]);
                let plain = pick_str(pmap, &["p", "plain_zh", "plain"]);
                let alternatives: Vec<String> = pick_str_list(
                    pmap,
                    &["a", "alternatives", "chinese_synonyms", "other_meanings"],
                    &[meaning.as_str(), translation_zh.as_str()],
                    4,
                )
                .into_iter()
                .filter(|s| !looks_like_json_fragment(s))
                .collect();
                let synonyms: Vec<String> = pick_str_list(
                    pmap,
                    &["syn", "synonyms", "english_synonyms", "similar_words"],
                    &[text.as_str()],
                    4,
                )
                .into_iter()
                .filter(|s| !looks_like_json_fragment(s))
                .collect();
                phrases.push(PagePhraseAnnotation {
                    text,
                    meaning_zh: meaning,
                    phonetic: if phonetic.is_empty() || looks_like_json_fragment(&phonetic) {
                        None
                    } else {
                        Some(phonetic)
                    },
                    pos: if pos.is_empty() { None } else { Some(pos) },
                    plain_zh: if plain.is_empty() || looks_like_json_fragment(&plain) {
                        None
                    } else {
                        Some(plain)
                    },
                    alternatives,
                    synonyms,
                });
            }
        }

        let mut seen_words = BTreeSet::new();
        let mut words = Vec::new();
        if let Some(arr) = bmap.get("words").and_then(|v| v.as_array()) {
            for w_item in arr {
                let Some(wmap) = w_item.as_object() else {
                    continue;
                };
                let surface = pick_str(wmap, &["s", "surface", "word", "t", "text"]);
                let meaning = pick_str(wmap, &["m", "meaning_zh", "meaning", "zh"]);
                if surface.is_empty() || meaning.is_empty() || looks_like_json_fragment(&meaning) {
                    continue;
                }
                let cleaned_key = {
                    let c = clean_token(&surface);
                    if c.is_empty() {
                        surface.to_lowercase()
                    } else {
                        c.to_lowercase()
                    }
                };
                if cleaned_key.is_empty() || !seen_words.insert(cleaned_key) {
                    continue;
                }
                let lemma = pick_str(wmap, &["w", "lemma", "base_form"]);
                let phonetic = pick_str(wmap, &["ph", "phonetic", "ipa"])
                    .trim_matches('/')
                    .trim()
                    .to_string();
                let pos = pick_str(wmap, &["pos"]);
                let plain = pick_str(wmap, &["p", "plain_zh", "plain"]);
                let alternatives: Vec<String> = pick_str_list(
                    wmap,
                    &["a", "alternatives", "chinese_synonyms", "other_meanings"],
                    &[meaning.as_str(), translation_zh.as_str()],
                    4,
                )
                .into_iter()
                .filter(|s| !looks_like_json_fragment(s))
                .collect();
                let synonyms: Vec<String> = pick_str_list(
                    wmap,
                    &["syn", "synonyms", "english_synonyms", "similar_words"],
                    &[surface.as_str(), lemma.as_str()],
                    4,
                )
                .into_iter()
                .filter(|s| !looks_like_json_fragment(s))
                .collect();
                words.push(PageWordAnnotation {
                    surface,
                    lemma: if lemma.is_empty() { None } else { Some(lemma) },
                    meaning_zh: meaning,
                    phonetic: if phonetic.is_empty() || looks_like_json_fragment(&phonetic) {
                        None
                    } else {
                        Some(phonetic)
                    },
                    pos: if pos.is_empty() { None } else { Some(pos) },
                    plain_zh: if plain.is_empty() || looks_like_json_fragment(&plain) {
                        None
                    } else {
                        Some(plain)
                    },
                    alternatives,
                    synonyms,
                });
            }
        }

        let skeleton = bmap
            .get("skeleton")
            .or_else(|| bmap.get("sk"))
            .and_then(parse_sentence_skeleton);

        parsed_blocks.push(PageBlockAnalysis {
            id,
            translation_zh,
            phrases,
            words,
            skeleton,
        });
    }

    Ok(AnalyzePageResult {
        blocks: parsed_blocks,
        model,
    })
}

pub async fn analyze_page_text_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: AnalyzePageInput,
) -> Result<AnalyzePageResult, String> {
    let (config_opt, status) = resolve_config(config_path, data_dir);
    let config = config_opt
        .filter(|c| !c.model.is_empty())
        .ok_or_else(|| {
            status.error.unwrap_or_else(|| {
                "尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型"
                    .to_string()
            })
        })?;

    if is_dedicated_translation_model(&config.model) {
        return Err(
            "当前为纯直译模型，不支持整页词组识别与逐词预译；请在设置改选通用对话模型（如 deepseek-v4.1-flash）"
                .to_string(),
        );
    }

    let blocks: Vec<PageAnalysisBlockInput> = input
        .blocks
        .into_iter()
        .take(16)
        .filter_map(|b| {
            let id = b.id.trim().to_string();
            let text: String = b.text.trim().chars().take(1200).collect();
            if id.is_empty() || !has_analyzable_english(&text) {
                None
            } else {
                Some(PageAnalysisBlockInput { id, text })
            }
        })
        .collect();

    if blocks.is_empty() {
        return Ok(AnalyzePageResult {
            blocks: Vec::new(),
            model: Some(config.model),
        });
    }

    let subject: String = input
        .subject
        .unwrap_or_default()
        .trim()
        .chars()
        .take(80)
        .collect();

    let client = shared_http_client()?;
    let chat_url = build_api_url(&config.base_url, "chat/completions");
    let reasoning_effort =
        resolve_reasoning_effort(&config.model, config.reasoning_effort.as_deref());

    let enriched_blocks: Vec<Value> = blocks
        .iter()
        .map(|b| {
            json!({
                "id": b.id,
                "text": b.text,
                "target_words": extract_block_target_words(&b.text),
            })
        })
        .collect();

    let user_payload = json!({
        "subject": subject,
        "blocks": enriched_blocks
    })
    .to_string();

    let system_prompt = "英语学习深度语境分析器。对每个输入英文 block 返回：1) 整句自然中文译文(zh)；2) 应合并划线一起查义的多词名词短语/专有名词/术语(phrases)；3) 该 block 的 target_words 列表中每一个词的完整词典级释义(words，一个都不能漏，包括短语内部的每个单词)；4) 若该 block 含>=8个英文词的完整句子，可选返回句子主干拆骨(skeleton)。严格规则：1) phrases.t 必须逐字取自原文(2-6词)，如 \"Porter's Five Forces\"、\"warehouse employees\"、\"order shipping\"；不要把普通动词短语整句划在一起；不要把用 and/or 并列连接的两个独立概念合并成同一短语（如 \"Leasing and Hire Purchase\" 应拆开，只保留 \"Hire Purchase\"，仅 \"Research and Development\" 等固定成对术语除外）。2) words 必须 100% 覆盖 target_words 中的每一个词（s 填原文词形，w 填词原形）。3) phrases 和 words 的每一条都必须完整填写全部字段，严禁留空：ph 填音标(无斜杠)，pos 填词性，m 填2-3个最常用核心中文义项(；分隔，第1个最贴合本句)，p 填<=15字超直白口语大白话(禁止词典腔)，a 填2个不同中文说法数组(必填非空)，syn 填2个常用英文同义词或近义表达数组(必填非空，多词短语给近义短语如 warehouse staff、fulfillment workers)。4) 可选 skeleton.chunks 每块标注 role(subject|aux|verb|object|modifier|connector)，core_en 为主干核心句，pattern_zh <=14字，grammar_node_id 填匹配语法节点(如 g4_postmod/g4_participle_adv/g4_academic_contrast/g4_relative_clauses/g4_adverbial_clauses/g1_svo_core)。5) 只返回严格合法单行JSON：{\"blocks\":[{\"id\":\"...\",\"zh\":\"整句纯中文自然译文\",\"phrases\":[{\"t\":\"原短语\",\"ph\":\"音标\",\"pos\":\"n./短语\",\"m\":\"义项1；义项2\",\"p\":\"超直白大白话\",\"a\":[\"中文说法1\",\"中文说法2\"],\"syn\":[\"english synonym 1\",\"english synonym 2\"]}],\"words\":[{\"s\":\"原文词\",\"w\":\"原形\",\"ph\":\"音标\",\"pos\":\"n./v./adj.\",\"m\":\"义项1；义项2\",\"p\":\"超直白大白话\",\"a\":[\"中文说法1\",\"中文说法2\"],\"syn\":[\"synonym1\",\"synonym2\"]}],\"skeleton\":{\"chunks\":[{\"text\":\"...\",\"role\":\"subject\"}],\"core_en\":\"...\",\"pattern_zh\":\"...\",\"grammar_node_id\":\"g4_postmod\"}}]}";

    let build_chat_body =
        |with_temperature: bool, with_reasoning_control: bool, max_tokens_override: Option<u32>| -> Value {
            let mut obj = serde_json::Map::new();
            obj.insert("model".to_string(), json!(config.model));
            if with_temperature {
                obj.insert("temperature".to_string(), json!(0.1));
            }
            obj.insert(
                "messages".to_string(),
                json!([
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": user_payload }
                ]),
            );
            if with_reasoning_control {
                if let Some(effort) = reasoning_effort {
                    obj.insert("reasoning_effort".to_string(), json!(effort));
                    let limit = max_tokens_override.unwrap_or_else(|| match effort {
                        "none" => 6000,
                        "low" => 6500,
                        _ => 8192,
                    });
                    obj.insert("max_tokens".to_string(), json!(limit));
                } else {
                    obj.insert("max_tokens".to_string(), json!(max_tokens_override.unwrap_or(6500)));
                }
            } else {
                obj.insert("max_tokens".to_string(), json!(max_tokens_override.unwrap_or(6500)));
            }
            Value::Object(obj)
        };

    let send_chat = |body: Value| {
        let mut req = client
            .post(&chat_url)
            .timeout(Duration::from_secs(55))
            .header("Content-Type", "application/json")
            .json(&body);
        if !config.api_key.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", config.api_key));
        }
        req.send()
    };

    let mut use_temperature = supports_custom_temperature(&config.model);
    let mut use_reasoning_control = reasoning_effort.is_some();
    let resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
        .await
        .map_err(|e| format!("调用页面预译接口失败: {e}"))?;

    let mut status_code = resp.status();
    let mut raw_text = resp
        .text()
        .await
        .map_err(|e| format!("读取页面预译响应失败: {e}"))?;

    if !status_code.is_success()
        && matches!(status_code.as_u16(), 400 | 422)
        && (use_temperature || use_reasoning_control)
    {
        let err_lower = raw_text.to_lowercase();
        let mentions_temp = err_lower.contains("temperature");
        let mentions_effort = err_lower.contains("reasoning") || err_lower.contains("effort");
        if mentions_temp {
            use_temperature = false;
        }
        if mentions_effort {
            use_reasoning_control = false;
        }
        if !mentions_temp && !mentions_effort {
            use_temperature = false;
            use_reasoning_control = false;
        }
        let retry_resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
            .await
            .map_err(|e| format!("调用页面预译接口失败: {e}"))?;
        status_code = retry_resp.status();
        raw_text = retry_resp
            .text()
            .await
            .map_err(|e| format!("读取页面预译响应失败: {e}"))?;
    }

    if !status_code.is_success() {
        let snippet: String = raw_text.chars().take(240).collect();
        return Err(format!("页面预译接口返回 HTTP {}: {}", status_code.as_u16(), snippet));
    }

    let payload = serde_json::from_str::<Value>(&raw_text).unwrap_or(Value::String(raw_text));
    if is_chat_response_incomplete(&payload) {
        if let Ok(mut retry_resp) =
            send_chat(build_chat_body(use_temperature, use_reasoning_control, Some(8192))).await
        {
            if !retry_resp.status().is_success()
                && (use_temperature || use_reasoning_control)
                && matches!(retry_resp.status().as_u16(), 400 | 422)
            {
                if let Ok(fallback_retry) = send_chat(build_chat_body(false, false, Some(8192))).await {
                    retry_resp = fallback_retry;
                }
            }
            if retry_resp.status().is_success() {
                let retry_raw = retry_resp.text().await.unwrap_or_default();
                let retry_payload =
                    serde_json::from_str::<Value>(&retry_raw).unwrap_or(Value::String(retry_raw));
                if let Ok(parsed) =
                    parse_page_analysis_payload(&retry_payload, &blocks, Some(config.model.clone()))
                {
                    return Ok(parsed);
                }
            }
        }
    }

    parse_page_analysis_payload(&payload, &blocks, Some(config.model))
}

const SYNONYM_CARD_SYSTEM_PROMPT: &str = "英语同义词同句对比卡片生成器。给定目标英文词/短语(word)、释义(meaning_zh)、词性(pos)、可选原句(context)、科目(subject)与参考同义词(existing_synonyms)，挑选 2 个在该语境下最地道、可直接替换的英文同义词或近义表达，连同主词共组成严格 3 行对比卡片。严格要求：1) 三行 sentence_en 必须使用【完全相同的英文句子框架】，只在同一个语法位置替换这 3 个词（允许因元音变化微调 a/an 或匹配时态/单复数，把句中实际词形填入 form_in_sentence）。2) 优先参考或精简用户提供的 context（若过长则精简到 10-18 个英文词），确保每行句长简短精炼（8-18 个英文词），适合单屏对比阅读。3) 第 1 项必须是目标主词本身（is_target=true），第 2、3 项为 2 个不同且真正可互换的同义词（is_target=false）。4) shared_meaning_zh 填三词共同核心中文释义（<=14字）；shared_sentence_zh 填共享句子的自然中文译文（<=28字）；每项 nuance_zh 填该词中文义及细微语体/搭配差别（<=18字），phonetic 填音标（无斜杠）。5) 只返回严格合法单行JSON：{\"shared_meaning_zh\":\"...\",\"shared_sentence_zh\":\"...\",\"items\":[{\"word\":\"...\",\"form_in_sentence\":\"...\",\"phonetic\":\"...\",\"sentence_en\":\"...\",\"nuance_zh\":\"...\",\"is_target\":true},{\"word\":\"...\",\"form_in_sentence\":\"...\",\"phonetic\":\"...\",\"sentence_en\":\"...\",\"nuance_zh\":\"...\",\"is_target\":false},{\"word\":\"...\",\"form_in_sentence\":\"...\",\"phonetic\":\"...\",\"sentence_en\":\"...\",\"nuance_zh\":\"...\",\"is_target\":false}]}";

pub fn parse_synonym_card_payload(
    payload: &Value,
    target_word: &str,
    model: Option<String>,
) -> Result<VocabSynonymCardCache, String> {
    let obj = extract_json_object_from_payload(payload)
        .ok_or_else(|| "同义词对比卡返回格式无效，无法解析 JSON".to_string())?;
    let raw_items = obj
        .get("items")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "同义词对比卡缺少 items 字段".to_string())?;

    let target_lower = target_word.trim().to_lowercase();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut parsed: Vec<SynonymCardSentenceItem> = Vec::new();

    for raw in raw_items {
        let Some(map) = raw.as_object() else {
            continue;
        };
        let word = pick_str(map, &["word", "term", "synonym"]);
        let sentence_en = pick_str(map, &["sentence_en", "sentenceEn", "sentence"]);
        if word.is_empty()
            || sentence_en.is_empty()
            || looks_like_json_fragment(&word)
            || looks_like_json_fragment(&sentence_en)
        {
            continue;
        }
        let lower = word.to_lowercase();
        if !seen.insert(lower.clone()) {
            continue;
        }

        let form_in_sentence = pick_str(map, &["form_in_sentence", "formInSentence", "surface"]);
        let phonetic = pick_str(map, &["phonetic", "ipa"])
            .trim_matches('/')
            .trim()
            .to_string();
        let nuance_raw = pick_str(map, &["nuance_zh", "nuanceZh", "meaning_zh", "meaning"]);
        let nuance_zh = if looks_like_json_fragment(&nuance_raw) {
            String::new()
        } else {
            nuance_raw
        };
        let flagged_target = lower == target_lower
            || map.get("is_target").and_then(|v| v.as_bool()).unwrap_or(false)
            || map.get("isTarget").and_then(|v| v.as_bool()).unwrap_or(false);

        parsed.push(SynonymCardSentenceItem {
            word,
            form_in_sentence: if form_in_sentence.is_empty() {
                None
            } else {
                Some(form_in_sentence)
            },
            phonetic: if phonetic.is_empty() || looks_like_json_fragment(&phonetic) {
                None
            } else {
                Some(phonetic)
            },
            sentence_en,
            nuance_zh,
            is_target: Some(flagged_target),
        });
    }

    if parsed.len() < 2 {
        return Err("同义词对比卡有效词条不足，请重试".to_string());
    }

    let target_idx = parsed
        .iter()
        .position(|i| i.word.eq_ignore_ascii_case(&target_lower))
        .or_else(|| parsed.iter().position(|i| i.is_target == Some(true)))
        .unwrap_or(0);

    let mut ordered = Vec::with_capacity(3);
    let mut primary = parsed[target_idx].clone();
    primary.is_target = Some(true);
    ordered.push(primary);
    for (idx, item) in parsed.iter().enumerate() {
        if idx == target_idx {
            continue;
        }
        let mut cloned = item.clone();
        cloned.is_target = Some(false);
        ordered.push(cloned);
        if ordered.len() >= 3 {
            break;
        }
    }

    let shared_meaning_raw = pick_str(&obj, &["shared_meaning_zh", "sharedMeaningZh", "meaning_zh"]);
    let shared_sentence_raw = pick_str(
        &obj,
        &[
            "shared_sentence_zh",
            "sharedSentenceZh",
            "sentence_zh",
            "translation_zh",
        ],
    );
    let shared_meaning_zh =
        if !shared_meaning_raw.is_empty() && !looks_like_json_fragment(&shared_meaning_raw) {
            shared_meaning_raw
        } else {
            ordered[0].nuance_zh.clone()
        };
    let shared_sentence_zh =
        if !shared_sentence_raw.is_empty() && !looks_like_json_fragment(&shared_sentence_raw) {
            shared_sentence_raw
        } else {
            String::new()
        };

    Ok(VocabSynonymCardCache {
        shared_meaning_zh,
        shared_sentence_zh,
        items: ordered,
        model,
        generated_at: chrono::Utc::now().to_rfc3339(),
    })
}

pub async fn generate_synonym_card_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: GenerateSynonymCardInput,
) -> Result<VocabSynonymCardCache, String> {
    let (config_opt, status) = resolve_config(config_path, data_dir);
    let config = config_opt
        .filter(|c| !c.model.is_empty())
        .ok_or_else(|| {
            status.error.unwrap_or_else(|| {
                "尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型"
                    .to_string()
            })
        })?;

    if is_dedicated_translation_model(&config.model) {
        return Err(
            "当前为纯直译模型，不支持生成三行同句同义词对比卡；请在设置改选通用对话模型（如 deepseek-v4.1-flash）"
                .to_string(),
        );
    }

    let clean_word = input.word.trim().to_string();
    if clean_word.is_empty() {
        return Err("缺少待生成同义词卡的目标单词".to_string());
    }

    let client = shared_http_client()?;
    let chat_url = build_api_url(&config.base_url, "chat/completions");
    let reasoning_effort =
        resolve_reasoning_effort(&config.model, config.reasoning_effort.as_deref());

    let user_payload = json!({
        "word": clean_word,
        "meaning_zh": input.meaning_zh.unwrap_or_default().trim().chars().take(120).collect::<String>(),
        "pos": input.pos.unwrap_or_default().trim().chars().take(32).collect::<String>(),
        "context": input.context.unwrap_or_default().trim().chars().take(400).collect::<String>(),
        "subject": input.subject.unwrap_or_default().trim().chars().take(80).collect::<String>(),
        "existing_synonyms": input.existing_synonyms.unwrap_or_default().into_iter().take(4).collect::<Vec<_>>(),
    })
    .to_string();

    let build_chat_body =
        |with_temperature: bool, with_reasoning_control: bool, max_tokens_override: Option<u32>| -> Value {
            let mut obj = serde_json::Map::new();
            obj.insert("model".to_string(), json!(config.model));
            if with_temperature {
                obj.insert("temperature".to_string(), json!(0.2));
            }
            obj.insert(
                "messages".to_string(),
                json!([
                    { "role": "system", "content": SYNONYM_CARD_SYSTEM_PROMPT },
                    { "role": "user", "content": user_payload }
                ]),
            );
            let default_limit = if with_reasoning_control
                && matches!(reasoning_effort, Some(e) if e != "none")
            {
                2400
            } else {
                1600
            };
            if with_reasoning_control {
                if let Some(effort) = reasoning_effort {
                    obj.insert("reasoning_effort".to_string(), json!(effort));
                }
            }
            obj.insert(
                "max_tokens".to_string(),
                json!(max_tokens_override.unwrap_or(default_limit)),
            );
            Value::Object(obj)
        };

    let send_chat = |body: Value| {
        let mut req = client
            .post(&chat_url)
            .timeout(Duration::from_secs(45))
            .header("Content-Type", "application/json")
            .json(&body);
        if !config.api_key.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", config.api_key));
        }
        req.send()
    };

    let mut use_temperature = supports_custom_temperature(&config.model);
    let mut use_reasoning_control = reasoning_effort.is_some();
    let resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
        .await
        .map_err(|e| format!("调用同义词卡生成接口失败: {e}"))?;

    let mut status_code = resp.status();
    let mut raw_text = resp
        .text()
        .await
        .map_err(|e| format!("读取同义词卡生成响应失败: {e}"))?;

    if !status_code.is_success()
        && matches!(status_code.as_u16(), 400 | 422)
        && (use_temperature || use_reasoning_control)
    {
        let err_lower = raw_text.to_lowercase();
        let mentions_temp = err_lower.contains("temperature");
        let mentions_effort = err_lower.contains("reasoning") || err_lower.contains("effort");
        if mentions_temp {
            use_temperature = false;
        }
        if mentions_effort {
            use_reasoning_control = false;
        }
        if !mentions_temp && !mentions_effort {
            use_temperature = false;
            use_reasoning_control = false;
        }
        let retry_resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
            .await
            .map_err(|e| format!("调用同义词卡生成接口失败: {e}"))?;
        status_code = retry_resp.status();
        raw_text = retry_resp
            .text()
            .await
            .map_err(|e| format!("读取同义词卡生成响应失败: {e}"))?;
    }

    if !status_code.is_success() {
        let snippet: String = raw_text.chars().take(240).collect();
        return Err(format!(
            "同义词卡生成接口返回 HTTP {}: {}",
            status_code.as_u16(),
            snippet
        ));
    }

    let payload = serde_json::from_str::<Value>(&raw_text).unwrap_or(Value::String(raw_text));
    if is_chat_response_incomplete(&payload) {
        if let Ok(mut retry_resp) =
            send_chat(build_chat_body(use_temperature, use_reasoning_control, Some(2600))).await
        {
            if !retry_resp.status().is_success()
                && (use_temperature || use_reasoning_control)
                && matches!(retry_resp.status().as_u16(), 400 | 422)
            {
                if let Ok(fallback_retry) = send_chat(build_chat_body(false, false, Some(2600))).await {
                    retry_resp = fallback_retry;
                }
            }
            if retry_resp.status().is_success() {
                let retry_raw = retry_resp.text().await.unwrap_or_default();
                let retry_payload =
                    serde_json::from_str::<Value>(&retry_raw).unwrap_or(Value::String(retry_raw));
                if let Ok(parsed) =
                    parse_synonym_card_payload(&retry_payload, &clean_word, Some(config.model.clone()))
                {
                    return Ok(parsed);
                }
            }
        }
    }

    parse_synonym_card_payload(&payload, &clean_word, Some(config.model))
}

const SPEAKING_COACH_SYSTEM_PROMPT: &str = "CEFR B1→B2 英语口语与语法结构教练（专注解决马来西亚/华语背景学习者常见断层）。给定沟通场景(domain: daily/college/business)、中文情境(situation_zh)、学习者英文原话(user_text)、可选逻辑框架(framework)和目标词(target_words)，完成诊断并给出结构化升级。重点排查：1) 中文无主语直译漏掉形式主语 it 或动名词主语 V-ing；2) 单数可数名词裸奔缺 a/the 及 do/got 万能动词误用；3) \"then we...\" 流水账未压缩成 before/by/instead of + V-ing；4) \"Although/While... but...\" 重复连词；5) 语气过硬缺少 could/would/I'd suggest 缓冲。只返回严格合法单行JSON：{\"overall_level\":\"B1|B1+|B2|B2+\",\"score\":0-100,\"summary_zh\":\"<=45字中文总评(先肯定思路再点最关键结构卡点)\",\"grammar_fixes\":[{\"original\":\"出错片段\",\"fixed\":\"正确改法\",\"reason_zh\":\"<=28字简明原因\",\"category\":\"主语骨架|冠词搭配|动词压缩|从句连接|语域缓冲\"}],\"minimal_fix_en\":\"保留原意仅修语法漏洞的正确英文\",\"b2_casual_en\":\"地道B2日常口语版(1-3句)\",\"b2_business_en\":\"得体B2商务/课堂汇报版(1-3句)\",\"extracted_pattern\":{\"template_en\":\"可复用B2句型骨架如 While [A], [B]\",\"meaning_zh\":\"<=22字中文意图\",\"category\":\"句架分类(4-8字)\",\"casual_en\":\"日常例句\",\"business_en\":\"商务例句\",\"grammar_note_zh\":\"<=28字语法避坑点\"}}";

const SPEAKING_DRILLS_SYSTEM_PROMPT: &str = "CEFR B2 句骨拼装闯关题生成器。根据指定语法靶点(pillar)、场景(domain: daily/college/business)与可选目标生词(target_words)，生成严格 count 道中译英句骨拼装题，专门训练 B1→B2 句子结构化能力。严格要求：1) target_chunks 拆成 4 到 5 个自然语块，按顺序用空格拼接即是一句语法完全正确的地道 B2 英文；2) trap_chunks 提供 2 个典型马来西亚/中式 B1 错法干扰语块（必须与 target_chunks 无任何文本重复）；3) casual_en 和 business_en 分别给出同原意日常版与商务版。只返回严格合法单行JSON：{\"drills\":[{\"pillar\":\"it_gerund_subject|collocation_articles|compact_participle|concession_framing|polite_hedging|clause_causality\",\"domain\":\"daily|college|business\",\"intent_zh\":\"<=26字中文意图\",\"b1_pitfall_en\":\"典型B1错句\",\"target_chunks\":[\"...\",\"...\",\"...\",\"...\"],\"trap_chunks\":[\"...\",\"...\"],\"casual_en\":\"...\",\"business_en\":\"...\",\"pattern_template\":\"...\",\"grammar_tip_zh\":\"<=30字语法点拨\"}]}";

pub fn parse_speaking_coach_payload(
    payload: &Value,
    fallback_user_text: &str,
    model: Option<String>,
) -> Result<SpeakingCoachEvaluation, String> {
    let mut obj = extract_json_object_from_payload(payload);
    if obj.is_none() {
        if let Some(map) = payload.as_object() {
            if map.contains_key("minimal_fix_en") || map.contains_key("b2_business_en") {
                obj = Some(map.clone());
            }
        }
    }
    let obj = obj.ok_or_else(|| "AI 口语语法批改返回格式无效，无法解析 JSON".to_string())?;

    let overall_level = {
        let s = pick_str(&obj, &["overall_level", "overallLevel", "cefr_level"]);
        if s.is_empty() {
            "B1+".to_string()
        } else {
            s
        }
    };
    let score = obj
        .get("score")
        .and_then(|v| v.as_f64())
        .map(|n| n.round().clamp(0.0, 100.0) as u32)
        .unwrap_or(72);
    let summary_zh = {
        let s = pick_str(&obj, &["summary_zh", "summaryZh", "summary"]);
        if s.is_empty() {
            "已完成语法与句法结构诊断。".to_string()
        } else {
            s
        }
    };
    let minimal_fix_en = {
        let s = pick_str(&obj, &["minimal_fix_en", "minimalFixEn"]);
        if s.is_empty() {
            fallback_user_text.trim().to_string()
        } else {
            s
        }
    };
    let b2_casual_en = {
        let s = pick_str(&obj, &["b2_casual_en", "b2CasualEn"]);
        if s.is_empty() {
            minimal_fix_en.clone()
        } else {
            s
        }
    };
    let b2_business_en = {
        let s = pick_str(&obj, &["b2_business_en", "b2BusinessEn"]);
        if s.is_empty() {
            b2_casual_en.clone()
        } else {
            s
        }
    };

    let mut grammar_fixes = Vec::new();
    if let Some(arr) = obj.get("grammar_fixes").and_then(|v| v.as_array()) {
        for raw in arr {
            let Some(map) = raw.as_object() else {
                continue;
            };
            let original = pick_str(map, &["original", "wrong", "before"]);
            let fixed = pick_str(map, &["fixed", "corrected", "after"]);
            let reason_zh = pick_str(map, &["reason_zh", "reasonZh", "reason"]);
            let category = pick_str(map, &["category", "type"]);
            if fixed.is_empty() && reason_zh.is_empty() {
                continue;
            }
            grammar_fixes.push(GrammarFixItem {
                original: if original.is_empty() {
                    "(缺失成分)".to_string()
                } else {
                    original
                },
                fixed: if fixed.is_empty() {
                    minimal_fix_en.clone()
                } else {
                    fixed
                },
                reason_zh: if reason_zh.is_empty() {
                    "建议按 B2 结构补齐语法成分。".to_string()
                } else {
                    reason_zh
                },
                category: if category.is_empty() {
                    "句法结构".to_string()
                } else {
                    category
                },
            });
            if grammar_fixes.len() >= 6 {
                break;
            }
        }
    }

    let pat_map = obj
        .get("extracted_pattern")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let template_en = {
        let s = pick_str(&pat_map, &["template_en", "templateEn", "template"]);
        if s.is_empty() {
            b2_business_en.clone()
        } else {
            s
        }
    };
    let meaning_zh = {
        let s = pick_str(&pat_map, &["meaning_zh", "meaningZh"]);
        if s.is_empty() {
            "B2 核心表达句架".to_string()
        } else {
            s
        }
    };
    let category = {
        let s = pick_str(&pat_map, &["category", "type"]);
        if s.is_empty() {
            "B2 句法骨架".to_string()
        } else {
            s
        }
    };
    let pat_casual = {
        let s = pick_str(&pat_map, &["casual_en", "casualEn"]);
        if s.is_empty() {
            b2_casual_en.clone()
        } else {
            s
        }
    };
    let pat_business = {
        let s = pick_str(&pat_map, &["business_en", "businessEn"]);
        if s.is_empty() {
            b2_business_en.clone()
        } else {
            s
        }
    };
    let grammar_note_zh = {
        let s = pick_str(&pat_map, &["grammar_note_zh", "grammarNoteZh"]);
        if !s.is_empty() {
            s
        } else if let Some(first_fix) = grammar_fixes.first() {
            first_fix.reason_zh.clone()
        } else {
            "注意补齐主语、冠词与介词搭配。".to_string()
        }
    };

    Ok(SpeakingCoachEvaluation {
        overall_level,
        score,
        summary_zh,
        grammar_fixes,
        minimal_fix_en,
        b2_casual_en,
        b2_business_en,
        extracted_pattern: ExtractedB2Pattern {
            template_en,
            meaning_zh,
            category,
            casual_en: pat_casual,
            business_en: pat_business,
            grammar_note_zh,
        },
        model,
        evaluated_at: chrono::Utc::now().to_rfc3339(),
    })
}

pub fn parse_speaking_drills_payload(
    payload: &Value,
    default_pillar: &str,
    default_domain: &str,
    model: Option<String>,
) -> Result<GenerateSpeakingDrillsResult, String> {
    let mut obj = extract_json_object_from_payload(payload);
    if obj.is_none() {
        if let Some(map) = payload.as_object() {
            if map.get("drills").and_then(|v| v.as_array()).is_some() {
                obj = Some(map.clone());
            }
        }
    }
    let obj = obj.ok_or_else(|| "AI 句骨闯关题返回格式无效，无法解析 JSON".to_string())?;
    let raw_drills = obj
        .get("drills")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "AI 句骨闯关题缺少 drills 数组".to_string())?;

    let valid_pillars = [
        "it_gerund_subject",
        "collocation_articles",
        "compact_participle",
        "concession_framing",
        "polite_hedging",
        "clause_causality",
    ];
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    let mut drills = Vec::new();
    for (idx, raw) in raw_drills.iter().enumerate() {
        let Some(map) = raw.as_object() else {
            continue;
        };
        let intent_zh = pick_str(map, &["intent_zh", "intentZh", "intent"]);
        let target_chunks: Vec<String> = map
            .get("target_chunks")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        if intent_zh.is_empty() || target_chunks.len() < 3 {
            continue;
        }

        let target_keys: BTreeSet<String> =
            target_chunks.iter().map(|t| t.to_lowercase()).collect();
        let trap_chunks: Vec<String> = map
            .get("trap_chunks")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty() && !target_keys.contains(&s.to_lowercase()))
                    .take(3)
                    .collect()
            })
            .unwrap_or_default();

        let raw_pillar = pick_str(map, &["pillar"]);
        let pillar = if valid_pillars.contains(&raw_pillar.as_str()) {
            raw_pillar
        } else {
            default_pillar.to_string()
        };
        let raw_domain = pick_str(map, &["domain"]);
        let domain = match raw_domain.as_str() {
            "daily" | "college" | "business" => raw_domain,
            _ => default_domain.to_string(),
        };
        let joined = target_chunks.join(" ");
        let casual_en = {
            let s = pick_str(map, &["casual_en", "casualEn"]);
            if s.is_empty() {
                joined.clone()
            } else {
                s
            }
        };
        let business_en = {
            let s = pick_str(map, &["business_en", "businessEn"]);
            if s.is_empty() {
                joined.clone()
            } else {
                s
            }
        };
        let pattern_template = {
            let s = pick_str(map, &["pattern_template", "patternTemplate"]);
            if s.is_empty() {
                joined
            } else {
                s
            }
        };
        let grammar_tip_zh = {
            let s = pick_str(map, &["grammar_tip_zh", "grammarTipZh"]);
            if s.is_empty() {
                "注意 B2 主干与语块连接。".to_string()
            } else {
                s
            }
        };

        drills.push(SpeakingChunkDrillDto {
            id: format!("ai-drill-{now_ms}-{}", idx + 1),
            pillar,
            domain,
            intent_zh,
            b1_pitfall_en: pick_str(map, &["b1_pitfall_en", "b1PitfallEn"]),
            target_chunks,
            trap_chunks,
            casual_en,
            business_en,
            pattern_template,
            grammar_tip_zh,
            custom: Some(true),
        });
    }

    if drills.is_empty() {
        return Err("AI 未生成有效的句骨闯关题，请重试".to_string());
    }

    Ok(GenerateSpeakingDrillsResult { drills, model })
}

async fn call_configured_chat_json(
    config_path: &Path,
    data_dir: Option<&Path>,
    system_prompt: &str,
    user_payload: String,
    error_label: &str,
) -> Result<(Value, String), String> {
    let (config_opt, status) = resolve_config(config_path, data_dir);
    let config = config_opt
        .filter(|c| !c.model.is_empty())
        .ok_or_else(|| {
            status.error.unwrap_or_else(|| {
                "尚未完成翻译模型配置，请在「设置 → 翻译模型」填写 Base URL、API Key 并选择模型"
                    .to_string()
            })
        })?;

    if is_dedicated_translation_model(&config.model) {
        return Err(format!(
            "当前为纯直译模型，不支持{error_label}；请在设置改选通用对话模型（如 deepseek-v4.1-flash）"
        ));
    }

    let client = shared_http_client()?;
    let chat_url = build_api_url(&config.base_url, "chat/completions");
    let reasoning_effort =
        resolve_reasoning_effort(&config.model, config.reasoning_effort.as_deref());

    let build_chat_body =
        |with_temperature: bool, with_reasoning_control: bool, max_tokens_override: Option<u32>| -> Value {
            let mut obj = serde_json::Map::new();
            obj.insert("model".to_string(), json!(config.model));
            if with_temperature {
                obj.insert("temperature".to_string(), json!(0.25));
            }
            obj.insert(
                "messages".to_string(),
                json!([
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": user_payload }
                ]),
            );
            let default_limit = if with_reasoning_control
                && matches!(reasoning_effort, Some(e) if e != "none")
            {
                2800
            } else {
                2000
            };
            if with_reasoning_control {
                if let Some(effort) = reasoning_effort {
                    obj.insert("reasoning_effort".to_string(), json!(effort));
                }
            }
            obj.insert(
                "max_tokens".to_string(),
                json!(max_tokens_override.unwrap_or(default_limit)),
            );
            Value::Object(obj)
        };

    let send_chat = |body: Value| {
        let mut req = client
            .post(&chat_url)
            .timeout(Duration::from_secs(55))
            .header("Content-Type", "application/json")
            .json(&body);
        if !config.api_key.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", config.api_key));
        }
        req.send()
    };

    let mut use_temperature = supports_custom_temperature(&config.model);
    let mut use_reasoning_control = reasoning_effort.is_some();
    let resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
        .await
        .map_err(|e| format!("调用{error_label}接口失败: {e}"))?;

    let mut status_code = resp.status();
    let mut raw_text = resp
        .text()
        .await
        .map_err(|e| format!("读取{error_label}响应失败: {e}"))?;

    if !status_code.is_success()
        && matches!(status_code.as_u16(), 400 | 422)
        && (use_temperature || use_reasoning_control)
    {
        let err_lower = raw_text.to_lowercase();
        let mentions_temp = err_lower.contains("temperature");
        let mentions_effort = err_lower.contains("reasoning") || err_lower.contains("effort");
        if mentions_temp {
            use_temperature = false;
        }
        if mentions_effort {
            use_reasoning_control = false;
        }
        if !mentions_temp && !mentions_effort {
            use_temperature = false;
            use_reasoning_control = false;
        }
        let retry_resp = send_chat(build_chat_body(use_temperature, use_reasoning_control, None))
            .await
            .map_err(|e| format!("调用{error_label}接口失败: {e}"))?;
        status_code = retry_resp.status();
        raw_text = retry_resp
            .text()
            .await
            .map_err(|e| format!("读取{error_label}响应失败: {e}"))?;
    }

    if !status_code.is_success() {
        let snippet: String = raw_text.chars().take(240).collect();
        return Err(format!(
            "{error_label}接口返回 HTTP {}: {}",
            status_code.as_u16(),
            snippet
        ));
    }

    let payload = serde_json::from_str::<Value>(&raw_text).unwrap_or(Value::String(raw_text));
    if is_chat_response_incomplete(&payload) {
        if let Ok(mut retry_resp) =
            send_chat(build_chat_body(use_temperature, use_reasoning_control, Some(3400))).await
        {
            if !retry_resp.status().is_success()
                && (use_temperature || use_reasoning_control)
                && matches!(retry_resp.status().as_u16(), 400 | 422)
            {
                if let Ok(fallback_retry) = send_chat(build_chat_body(false, false, Some(3400))).await {
                    retry_resp = fallback_retry;
                }
            }
            if retry_resp.status().is_success() {
                let retry_raw = retry_resp.text().await.unwrap_or_default();
                let retry_payload =
                    serde_json::from_str::<Value>(&retry_raw).unwrap_or(Value::String(retry_raw));
                return Ok((retry_payload, config.model));
            }
        }
    }

    Ok((payload, config.model))
}

pub async fn coach_speaking_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: SpeakingCoachInput,
) -> Result<SpeakingCoachEvaluation, String> {
    let clean_text: String = input.user_text.trim().chars().take(1500).collect();
    if clean_text.is_empty() {
        return Err("请先输入或说出你的英文句子".to_string());
    }
    let user_payload = json!({
        "domain": if input.domain.trim().is_empty() { "business" } else { input.domain.trim() },
        "situation_zh": input.situation_zh.trim().chars().take(300).collect::<String>(),
        "user_text": clean_text,
        "framework": input.framework,
        "target_words": input.target_words.unwrap_or_default().into_iter().take(5).collect::<Vec<_>>(),
    })
    .to_string();

    let (payload, model) = call_configured_chat_json(
        config_path,
        data_dir,
        SPEAKING_COACH_SYSTEM_PROMPT,
        user_payload,
        "AI 口语语法批改",
    )
    .await?;
    parse_speaking_coach_payload(&payload, &clean_text, Some(model))
}

pub async fn generate_speaking_drills_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: GenerateSpeakingDrillsInput,
) -> Result<GenerateSpeakingDrillsResult, String> {
    let default_pillar = input
        .pillar
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("it_gerund_subject")
        .to_string();
    let default_domain = input
        .domain
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("business")
        .to_string();
    let count = input.count.unwrap_or(3).clamp(1, 5);

    let user_payload = json!({
        "pillar": default_pillar,
        "domain": default_domain,
        "target_words": input.target_words.unwrap_or_default().into_iter().take(5).collect::<Vec<_>>(),
        "count": count,
    })
    .to_string();

    let (payload, model) = call_configured_chat_json(
        config_path,
        data_dir,
        SPEAKING_DRILLS_SYSTEM_PROMPT,
        user_payload,
        "AI 句骨闯关生成",
    )
    .await?;
    parse_speaking_drills_payload(&payload, &default_pillar, &default_domain, Some(model))
}

const GRAMMAR_CHECK_SYSTEM_PROMPT: &str = "英语语法结构短句批改教练。给定目标语法点(node_title)、语法公式(rule_formula)、中文意图(target_zh)、参考例句(reference_en)与学习者英文造句(user_sentence)。重点核查学习者是否用对了目标语法结构以及核心主谓/冠词/时态错误（语义等价的合理用词应算正确）。只返回严格合法单行JSON：{\"is_correct\":true/false,\"verdict_zh\":\"<=38字精炼中文结论(先点明是否过关及关键语法点)\",\"corrected_en\":\"最自然的正确英文句\",\"highlight_fix\":\"只填最核心改动片段，无改动留空\"}";

const GRAMMAR_DRILLS_SYSTEM_PROMPT: &str = "英语语法微练习生成器。根据指定语法节点(node_title)、语法公式(rule_formula)、可选生词(target_words)与可选真实课程例句(context_examples)，生成严格 count 道高频语法微练习（混合 choice、fill、spot_fix 三种题型）。若提供了 context_examples，请优先围绕这些真实语境句式与词汇改编出题，强化实战迁移。严格要求：1) choice 题的 sentence_en 必须含 ___，options 为 4 个不重复选项且必须包含 answer；2) fill 题的 sentence_en 必须含 ___，answers 为可接受答案数组（>=1项），base_hint 给简短提示；3) spot_fix 题将整句拆成 3-4 个 segments，error_index 为出错段索引（0开始），fix_options 包含 3 个修改选项且必须包含 answer 且 answer 不能等于 segments[error_index]。只返回严格合法单行JSON：{\"exercises\":[{\"type\":\"choice\",\"prompt_zh\":\"...\",\"sentence_en\":\"... ___ ...\",\"options\":[\"...\",\"...\",\"...\",\"...\"],\"answer\":\"...\",\"explanation_zh\":\"<=30字\"},{\"type\":\"fill\",\"prompt_zh\":\"...\",\"sentence_en\":\"... ___ ...\",\"base_hint\":\"...\",\"answers\":[\"...\"],\"explanation_zh\":\"<=30字\"},{\"type\":\"spot_fix\",\"prompt_zh\":\"...\",\"segments\":[\"...\",\"...\",\"...\"],\"error_index\":1,\"fix_options\":[\"...\",\"...\",\"...\"],\"answer\":\"...\",\"explanation_zh\":\"<=30字\"}]}";

pub fn parse_grammar_check_payload(
    raw_payload: &Value,
    fallback_ref: &str,
    model: Option<String>,
) -> Result<CheckGrammarSentenceResult, String> {
    let mut obj = extract_json_object_from_payload(raw_payload);
    if obj.is_none() {
        if let Some(map) = raw_payload.as_object() {
            if map.contains_key("verdict_zh") || map.contains_key("corrected_en") {
                obj = Some(map.clone());
            }
        }
    }
    let Some(map) = obj else {
        return Err("AI 语法造句批改返回格式无效，无法解析 JSON".to_string());
    };

    let is_correct = map
        .get("is_correct")
        .or_else(|| map.get("isCorrect"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let verdict_zh = {
        let s = pick_str(&map, &["verdict_zh", "verdictZh", "verdict"]);
        if s.is_empty() {
            if is_correct {
                "语法结构正确！".to_string()
            } else {
                "语法结构有小偏差，可对照修改版看看。".to_string()
            }
        } else {
            s
        }
    };
    let corrected_en = {
        let s = pick_str(&map, &["corrected_en", "correctedEn", "corrected"]);
        if s.is_empty() {
            fallback_ref.trim().to_string()
        } else {
            s
        }
    };
    let highlight_fix = {
        let s = pick_str(&map, &["highlight_fix", "highlightFix"]);
        if s.is_empty() { None } else { Some(s) }
    };

    Ok(CheckGrammarSentenceResult {
        is_correct,
        verdict_zh,
        corrected_en,
        highlight_fix,
        model,
    })
}

pub fn parse_grammar_drills_payload(
    raw_payload: &Value,
    node_id: &str,
    model: Option<String>,
) -> Result<GenerateGrammarDrillsResult, String> {
    let mut obj = extract_json_object_from_payload(raw_payload);
    if obj.is_none() {
        if let Some(map) = raw_payload.as_object() {
            if map.get("exercises").and_then(|v| v.as_array()).is_some() {
                obj = Some(map.clone());
            }
        }
    }
    let Some(map) = obj else {
        return Err("AI 语法加练题返回格式无效，无法解析 JSON".to_string());
    };
    let Some(raw_arr) = map.get("exercises").and_then(|v| v.as_array()) else {
        return Err("AI 语法加练题缺少 exercises 数组".to_string());
    };

    let now_stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut exercises: Vec<GrammarExerciseDto> = Vec::new();

    for (idx, raw) in raw_arr.iter().enumerate() {
        let Some(item) = raw.as_object() else {
            continue;
        };
        let kind = pick_str(item, &["type", "kind"]);
        let prompt_zh = pick_str(item, &["prompt_zh", "promptZh", "prompt"]);
        if prompt_zh.is_empty() {
            continue;
        }
        let explanation_zh = {
            let s = pick_str(item, &["explanation_zh", "explanationZh", "explanation"]);
            if s.is_empty() {
                "注意目标语法结构。".to_string()
            } else {
                s
            }
        };
        let id = format!("ai-g-{node_id}-{now_stamp}-{}", idx + 1);

        match kind.as_str() {
            "choice" => {
                let sentence_en = pick_str(item, &["sentence_en", "sentenceEn"]);
                let answer = pick_str(item, &["answer"]);
                let mut options: Vec<String> = Vec::new();
                if let Some(arr) = item.get("options").and_then(|v| v.as_array()) {
                    for v in arr {
                        if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            if !options.iter().any(|o| o == s) {
                                options.push(s.to_string());
                            }
                        }
                    }
                }
                if !sentence_en.contains("___")
                    || answer.is_empty()
                    || options.len() < 2
                    || !options.iter().any(|o| o == &answer)
                {
                    continue;
                }
                exercises.push(GrammarExerciseDto {
                    id,
                    kind: "choice".to_string(),
                    prompt_zh,
                    sentence_en: Some(sentence_en),
                    options: Some(options),
                    answer: Some(answer),
                    explanation_zh,
                    custom: Some(true),
                    ..Default::default()
                });
            }
            "fill" => {
                let sentence_en = pick_str(item, &["sentence_en", "sentenceEn"]);
                let base_hint = pick_str(item, &["base_hint", "baseHint"]);
                let answers: Vec<String> = item
                    .get("answers")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::trim))
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                if !sentence_en.contains("___") || answers.is_empty() {
                    continue;
                }
                exercises.push(GrammarExerciseDto {
                    id,
                    kind: "fill".to_string(),
                    prompt_zh,
                    sentence_en: Some(sentence_en),
                    base_hint: if base_hint.is_empty() { None } else { Some(base_hint) },
                    answers: Some(answers),
                    explanation_zh,
                    custom: Some(true),
                    ..Default::default()
                });
            }
            "spot_fix" => {
                let segments: Vec<String> = item
                    .get("segments")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::trim))
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let err_idx = item
                    .get("error_index")
                    .or_else(|| item.get("errorIndex"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
                let answer = pick_str(item, &["answer"]);
                let mut fix_options: Vec<String> = Vec::new();
                if let Some(arr) = item
                    .get("fix_options")
                    .or_else(|| item.get("fixOptions"))
                    .and_then(|v| v.as_array())
                {
                    for v in arr {
                        if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            if !fix_options.iter().any(|o| o == s) {
                                fix_options.push(s.to_string());
                            }
                        }
                    }
                }
                let Some(idx_val) = err_idx else {
                    continue;
                };
                if segments.len() < 2
                    || idx_val >= segments.len()
                    || answer.is_empty()
                    || segments[idx_val] == answer
                    || !fix_options.iter().any(|o| o == &answer)
                {
                    continue;
                }
                exercises.push(GrammarExerciseDto {
                    id,
                    kind: "spot_fix".to_string(),
                    prompt_zh,
                    segments: Some(segments),
                    error_index: Some(idx_val),
                    fix_options: Some(fix_options),
                    answer: Some(answer),
                    explanation_zh,
                    custom: Some(true),
                    ..Default::default()
                });
            }
            _ => {}
        }
    }

    if exercises.is_empty() {
        return Err("AI 未生成有效的语法微练习，请重试".to_string());
    }

    Ok(GenerateGrammarDrillsResult { exercises, model })
}

pub async fn check_grammar_sentence_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: CheckGrammarSentenceInput,
) -> Result<CheckGrammarSentenceResult, String> {
    let clean_user: String = input.user_sentence.trim().chars().take(600).collect();
    if clean_user.is_empty() {
        return Err("请先输入你的英文造句".to_string());
    }
    let user_payload = json!({
        "node_title": input.node_title.trim().chars().take(100).collect::<String>(),
        "rule_formula": input.rule_formula.trim().chars().take(200).collect::<String>(),
        "target_zh": input.target_zh.trim().chars().take(200).collect::<String>(),
        "reference_en": input.reference_en.trim().chars().take(300).collect::<String>(),
        "user_sentence": clean_user,
    })
    .to_string();
    let (payload, model) = call_configured_chat_json(
        config_path,
        data_dir,
        GRAMMAR_CHECK_SYSTEM_PROMPT,
        user_payload,
        "AI 语法造句批改",
    )
    .await?;
    let fallback = if input.reference_en.trim().is_empty() {
        clean_user
    } else {
        input.reference_en
    };
    parse_grammar_check_payload(&payload, &fallback, Some(model))
}

pub async fn generate_grammar_drills_with_api(
    config_path: &Path,
    data_dir: Option<&Path>,
    input: GenerateGrammarDrillsInput,
) -> Result<GenerateGrammarDrillsResult, String> {
    let node_id = if input.node_id.trim().is_empty() {
        "g1_svo_core".to_string()
    } else {
        input.node_id.trim().to_string()
    };
    let count = input.count.unwrap_or(3).clamp(1, 5);
    let context_examples: Vec<String> = input
        .context_examples
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().chars().take(240).collect::<String>())
        .filter(|s| !s.is_empty())
        .take(4)
        .collect();
    let mut payload_obj = serde_json::Map::new();
    payload_obj.insert("node_id".to_string(), json!(node_id));
    payload_obj.insert(
        "node_title".to_string(),
        json!(input.node_title.trim().chars().take(100).collect::<String>()),
    );
    payload_obj.insert(
        "rule_formula".to_string(),
        json!(input.rule_formula.trim().chars().take(200).collect::<String>()),
    );
    payload_obj.insert(
        "target_words".to_string(),
        json!(input.target_words.unwrap_or_default().into_iter().take(5).collect::<Vec<_>>()),
    );
    if !context_examples.is_empty() {
        payload_obj.insert("context_examples".to_string(), json!(context_examples));
    }
    payload_obj.insert("count".to_string(), json!(count));
    let user_payload = Value::Object(payload_obj).to_string();
    let (payload, model) = call_configured_chat_json(
        config_path,
        data_dir,
        GRAMMAR_DRILLS_SYSTEM_PROMPT,
        user_payload,
        "AI 语法加练生成",
    )
    .await?;
    parse_grammar_drills_payload(&payload, &node_id, Some(model))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_blocks_private_or_metadata_hosts() {
        assert!(validate_translation_endpoint("https://ark.cn-beijing.volces.com/api/v3").is_ok());
        assert!(validate_translation_endpoint("http://127.0.0.1:3425/v1").is_ok());
        assert!(validate_translation_endpoint("http://localhost:11434/v1").is_ok());
        assert!(validate_translation_endpoint("http://[::1]:3425/v1").is_ok());

        assert!(validate_translation_endpoint("http://169.254.169.254/latest").is_err());
        assert!(validate_translation_endpoint("http://10.0.0.5/v1").is_err());
        assert!(validate_translation_endpoint("http://192.168.1.5/v1").is_err());
        assert!(validate_translation_endpoint("http://metadata.google.internal/v1").is_err());
        assert!(validate_translation_endpoint("file:///etc/passwd").is_err());

        assert!(is_dedicated_translation_model("doubao-seed-translation-250915"));
        assert!(is_dedicated_translation_model("doubao-translate/doubao-ai"));
        assert!(is_dedicated_translation_model("doubao-translate/volcengine-translate"));
        assert!(is_dedicated_translation_model("doubao-translate/microsoft-translator"));
        assert!(!is_dedicated_translation_model("auto/deepseek-v4.1-flash"));

        assert_eq!(pick_fast_reasoning_effort("auto/deepseek-v4.1-flash"), Some("none"));
        assert_eq!(pick_fast_reasoning_effort("workbuddy-ai/deepseek-v4.1-flash-sg"), Some("none"));
        assert_eq!(pick_fast_reasoning_effort("auto/minimax-m3.1-flash"), Some("low"));
        assert_eq!(pick_fast_reasoning_effort("auto/hy4flash-free"), None);
        assert_eq!(pick_fast_reasoning_effort("doubao-translate/doubao-ai"), None);
    }

    #[test]
    fn parses_models_and_doubao_responses_payload() {
        let models_json = json!({
            "data": [
                { "id": "doubao-seed-translation-250915" },
                { "id": "doubao-1-5-pro-32k" }
            ]
        });
        let models = parse_models_list_payload(&models_json);
        assert_eq!(
            models,
            vec![
                "doubao-1-5-pro-32k".to_string(),
                "doubao-seed-translation-250915".to_string()
            ]
        );

        let doubao_resp = json!({
            "output": [{
                "type": "message",
                "content": [{
                    "type": "output_text",
                    "text": "摊销"
                }]
            }]
        });
        let res = parse_translation_payload(&doubao_resp, "amortization").unwrap();
        assert_eq!(res.meaning_zh, "摊销");
        assert_eq!(res.source, "api");

        let rich_chat_resp = json!({
            "choices": [{
                "message": {
                    "content": "{\"word\":\"stakeholder\",\"corrected_from\":\"stakholder\",\"phonetic\":\"ˈsteɪkhəʊldə(r)\",\"pos\":\"n.\",\"context_zh\":\"企业利益相关方\",\"meaning_zh\":\"利益相关者；干系人\",\"plain_zh\":\"跟企业或项目有利害关系的人（如股东、员工、客户）\",\"alternatives\":[\"股东\",\"利益方\",\"相关方\",\"企业利益相关方\"],\"synonyms\":[\"shareholder\",\"interested party\",\"stakeholder\"]}"
                }
            }]
        });
        let rich = parse_translation_payload(&rich_chat_resp, "stakholder").unwrap();
        assert_eq!(rich.word, "stakeholder");
        assert_eq!(rich.corrected_from.as_deref(), Some("stakholder"));
        assert_eq!(rich.context_zh.as_deref(), Some("企业利益相关方"));
        assert_eq!(
            rich.plain_zh.as_deref(),
            Some("跟企业或项目有利害关系的人（如股东、员工、客户）")
        );
        assert_eq!(rich.alternatives, vec!["股东", "利益方", "相关方"]);
        assert_eq!(rich.synonyms, vec!["shareholder", "interested party"]);

        for (surface, lemma) in [
            ("uses", "use"),
            ("using", "use"),
            ("studies", "study"),
            ("running", "run"),
        ] {
            let inflected_resp = json!({
                "choices": [{
                    "message": {
                        "content": json!({
                            "word": lemma,
                            "corrected_from": surface,
                            "meaning_zh": "释义"
                        }).to_string()
                    }
                }]
            });
            let inflected = parse_translation_payload(&inflected_resp, surface).unwrap();
            assert_eq!(inflected.corrected_from, None);
            assert_eq!(
                inflected.lemma_note.as_deref(),
                Some(format!("{surface} → {lemma}").as_str())
            );
        }

        let salvaged_resp = json!({
            "choices": [{
                "finish_reason": "length",
                "message": {
                    "content": "{\"word\":\"business activity\",\"corrected_from\":\"\",\"phonetic\":\"'bɪznəs æk'tɪvəti\",\"pos\":\"名词短语\",\"example_en\":\"\",\"context_zh\":\"主营业务活动\",\"meaning_zh\":\"商业活动；业务经营；业务范围\",\"p"
                }
            }]
        });
        assert!(is_chat_response_incomplete(&salvaged_resp));
        let salvaged = parse_translation_payload(&salvaged_resp, "business activity").unwrap();
        assert_eq!(salvaged.word, "business activity");
        assert_eq!(salvaged.phonetic, "'bɪznəs æk'tɪvəti");
        assert_eq!(salvaged.pos, "名词短语");
        assert_eq!(salvaged.context_zh.as_deref(), Some("主营业务活动"));
        assert_eq!(salvaged.meaning_zh, "商业活动；业务经营；业务范围");
        assert!(!salvaged.meaning_zh.contains('{'));

        let broken_resp = json!({
            "choices": [{
                "finish_reason": "length",
                "message": {
                    "content": "{\"word\":\"business activity\",\"phonetic\":\"'bɪznəs"
                }
            }]
        });
        assert!(is_chat_response_incomplete(&broken_resp));
        assert!(parse_translation_payload(&broken_resp, "business activity").is_err());
    }

    #[test]
    fn multi_profile_migration_switch_edit_and_delete() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("studyhub-config.json");

        // Legacy single config auto-migrates to profiles[0] ("default")
        fs::write(
            &cfg_path,
            r#"{"translation":{"baseUrl":"https://ark.cn-beijing.volces.com/api/v3","apiKey":"ark-12345678","model":"doubao-seed-translation-250915"}}"#,
        )
        .unwrap();
        let migrated = get_translation_status(&cfg_path, None);
        assert_eq!(migrated.profiles.len(), 1);
        assert_eq!(migrated.active_profile_id.as_deref(), Some("default"));
        assert_eq!(migrated.api_key_preview.as_deref(), Some("ark-****5678"));

        // Create second profile with different Base URL and Key
        let created = save_translation_config(
            &cfg_path,
            None,
            SaveTranslationConfigInput {
                base_url: "http://127.0.0.1:3425/v1".to_string(),
                api_key: Some("magpie-secret-9999".to_string()),
                clear_api_key: false,
                model: "auto/deepseek-v4.1-flash".to_string(),
                profile_id: None,
                profile_name: Some("本地 Magpie".to_string()),
                create_new: true,
                reasoning_effort: Some("omit".to_string()),
            },
        )
        .unwrap();
        assert_eq!(created.profiles.len(), 2);
        let magpie_id = created.active_profile_id.clone().unwrap();
        assert_eq!(created.model, "auto/deepseek-v4.1-flash");
        assert_eq!(created.api_key_preview.as_deref(), Some("magp****9999"));
        assert_eq!(created.reasoning_effort.as_deref(), Some("omit"));

        // Switch back to default profile
        let switched = select_translation_profile(&cfg_path, None, "default").unwrap();
        assert_eq!(switched.active_profile_id.as_deref(), Some("default"));
        assert_eq!(switched.model, "doubao-seed-translation-250915");
        assert_eq!(switched.api_key_preview.as_deref(), Some("ark-****5678"));
        assert_eq!(switched.reasoning_effort.as_deref(), Some("auto"));

        // Edit default without resending apiKey preserves its key
        let edited = save_translation_config(
            &cfg_path,
            None,
            SaveTranslationConfigInput {
                base_url: "https://ark.cn-beijing.volces.com/api/v3".to_string(),
                api_key: None,
                clear_api_key: false,
                model: "doubao-pro".to_string(),
                profile_id: Some("default".to_string()),
                profile_name: Some("豆包直译".to_string()),
                create_new: false,
                reasoning_effort: None,
            },
        )
        .unwrap();
        assert_eq!(edited.model, "doubao-pro");
        assert_eq!(edited.api_key_preview.as_deref(), Some("ark-****5678"));

        // Delete active profile falls back to remaining profile
        let after_del = delete_translation_profile(&cfg_path, None, "default").unwrap();
        assert_eq!(after_del.profiles.len(), 1);
        assert_eq!(after_del.active_profile_id.as_deref(), Some(magpie_id.as_str()));
        assert_eq!(after_del.model, "auto/deepseek-v4.1-flash");
        assert_eq!(after_del.reasoning_effort.as_deref(), Some("omit"));
    }

    #[test]
    fn subq_temperature_and_reasoning_effort_resolution() {
        assert!(!supports_custom_temperature("subq/subq-savant-1.4"));
        assert!(!supports_custom_temperature("openai/o3-mini"));
        assert!(!supports_custom_temperature("gpt-5-mini"));
        assert!(supports_custom_temperature("auto/deepseek-v4.1-flash"));

        assert_eq!(resolve_reasoning_effort("subq/subq-savant-1.4", Some("auto")), None);
        assert_eq!(resolve_reasoning_effort("auto/deepseek-v4.1-flash", Some("auto")), Some("none"));
        assert_eq!(resolve_reasoning_effort("auto/deepseek-v4.1-flash", Some("omit")), None);
        assert_eq!(resolve_reasoning_effort("subq/subq-savant-1.4", Some("low")), Some("low"));
    }

    #[test]
    fn parses_page_analysis_and_rejects_hallucinated_or_overlong_phrases() {
        let input_blocks = vec![PageAnalysisBlockInput {
            id: "b0".to_string(),
            text: "Which of Porter's Five Forces is this initiative primarily designed to address?".to_string(),
        }];
        let payload = json!({
            "choices": [{
                "message": {
                    "content": "```json\n{\"blocks\":[{\"id\":\"b0\",\"zh\":\"这项举措主要针对波特五力中的哪一项？\",\"phrases\":[{\"t\":\"Porter's Five Forces\",\"ph\":\"ˈpɔːrtərz faɪv ˈfɔːrsɪz\",\"m\":\"波特五力模型；五力分析框架\",\"pos\":\"术语\",\"p\":\"行业竞争五要素\",\"a\":[\"波特五力\",\"行业五力模型\"],\"syn\":[\"five forces framework\",\"industry structure analysis\"]}],\"words\":[{\"s\":\"initiative\",\"w\":\"initiative\",\"ph\":\"ɪˈnɪʃətɪv\",\"m\":\"举措；方案\",\"pos\":\"n.\",\"p\":\"新点子\",\"a\":[\"行动方案\",\"新举措\"],\"syn\":[\"measure\",\"program\"]}]}]}\n```"
                }
            }]
        });
        let parsed = parse_page_analysis_payload(
            &payload,
            &input_blocks,
            Some("auto/deepseek-v4.1-flash".to_string()),
        )
        .unwrap();
        assert_eq!(parsed.blocks.len(), 1);
        assert_eq!(parsed.blocks[0].phrases.len(), 1);
        assert_eq!(parsed.blocks[0].phrases[0].text, "Porter's Five Forces");
        assert_eq!(
            parsed.blocks[0].phrases[0].phonetic.as_deref(),
            Some("ˈpɔːrtərz faɪv ˈfɔːrsɪz")
        );
        assert_eq!(
            parsed.blocks[0].phrases[0].alternatives,
            vec!["波特五力", "行业五力模型"]
        );
        assert_eq!(
            parsed.blocks[0].phrases[0].synonyms,
            vec!["five forces framework", "industry structure analysis"]
        );
        assert_eq!(parsed.blocks[0].words.len(), 1);
        assert_eq!(parsed.blocks[0].words[0].surface, "initiative");
        assert_eq!(parsed.blocks[0].words[0].phonetic.as_deref(), Some("ɪˈnɪʃətɪv"));
        assert_eq!(parsed.blocks[0].words[0].synonyms, vec!["measure", "program"]);
    }

    #[test]
    fn extracts_block_target_words_preserving_content_and_skipping_trivial_glue() {
        let words = extract_block_target_words(
            "Within the Value Chain Model, warehouse employees handle order shipping and Porter's Five Forces.",
        );
        assert!(words.contains(&"Within".to_string()));
        assert!(words.contains(&"warehouse".to_string()));
        assert!(words.contains(&"employees".to_string()));
        assert!(words.contains(&"order".to_string()));
        assert!(words.contains(&"shipping".to_string()));
        assert!(words.contains(&"Porter".to_string()));
        assert!(!words.iter().any(|w| w.eq_ignore_ascii_case("the")));
        assert!(!words.iter().any(|w| w.eq_ignore_ascii_case("and")));
    }

    #[test]
    fn rejects_conjunction_merged_phrases_while_keeping_fixed_pairs() {
        let input_blocks = vec![PageAnalysisBlockInput {
            id: "b0".to_string(),
            text: "Compare Leasing and Hire Purchase in Research and Development.".to_string(),
        }];
        let payload = json!({
            "choices": [{
                "message": {
                    "content": "{\"blocks\":[{\"id\":\"b0\",\"zh\":\"比较研发中的租赁和租购。\",\"phrases\":[{\"t\":\"Leasing and Hire Purchase\",\"m\":\"租赁和租购\"},{\"t\":\"Hire Purchase\",\"m\":\"租购\"},{\"t\":\"Research and Development\",\"m\":\"研发\"}],\"words\":[]}]}"
                }
            }]
        });
        let parsed = parse_page_analysis_payload(&payload, &input_blocks, None).unwrap();
        let kept: Vec<&str> = parsed.blocks[0]
            .phrases
            .iter()
            .map(|p| p.text.as_str())
            .collect();
        assert_eq!(kept, vec!["Hire Purchase", "Research and Development"]);
    }

    #[test]
    fn parses_synonym_card_payload_and_orders_target_first() {
        let payload = json!({
            "choices": [{
                "message": {
                    "content": "{\"shared_meaning_zh\":\"缓解、减轻\",\"shared_sentence_zh\":\"新措施将缓解供应链压力。\",\"items\":[{\"word\":\"alleviate\",\"form_in_sentence\":\"alleviate\",\"phonetic\":\"/əˈliːvieɪt/\",\"sentence_en\":\"The new measure will alleviate supply chain pressure.\",\"nuance_zh\":\"减轻痛苦或负担\",\"is_target\":false},{\"word\":\"mitigate\",\"form_in_sentence\":\"mitigate\",\"phonetic\":\"/ˈmɪtɪɡeɪt/\",\"sentence_en\":\"The new measure will mitigate supply chain pressure.\",\"nuance_zh\":\"缓解负面风险（最正式）\",\"is_target\":true},{\"word\":\"mitigate\",\"sentence_en\":\"dup\",\"nuance_zh\":\"dup\"},{\"word\":\"ease\",\"form_in_sentence\":\"ease\",\"phonetic\":\"iːz\",\"sentence_en\":\"The new measure will ease supply chain pressure.\",\"nuance_zh\":\"使紧张局势缓和\",\"is_target\":false}]}"
                }
            }]
        });
        let parsed =
            parse_synonym_card_payload(&payload, "mitigate", Some("deepseek-chat".to_string()))
                .unwrap();
        assert_eq!(parsed.shared_meaning_zh, "缓解、减轻");
        assert_eq!(parsed.items.len(), 3);
        assert_eq!(parsed.items[0].word, "mitigate");
        assert_eq!(parsed.items[0].is_target, Some(true));
        assert_eq!(parsed.items[0].phonetic.as_deref(), Some("ˈmɪtɪɡeɪt"));
        assert_eq!(parsed.items[1].word, "alleviate");
        assert_eq!(parsed.items[1].is_target, Some(false));
        assert_eq!(parsed.items[2].word, "ease");
    }

    #[test]
    fn parses_speaking_coach_and_drills_payloads() {
        let coach_payload = json!({
            "choices": [{
                "message": {
                    "content": "{\"overall_level\":\"B1+\",\"score\":74,\"summary_zh\":\"逻辑清晰，但漏了形式主语和冠词。\",\"grammar_fixes\":[{\"original\":\"and is too early\",\"fixed\":\"and it's too early\",\"reason_zh\":\"不可省略形式主语 it\",\"category\":\"主语骨架\"}],\"minimal_fix_en\":\"Currently, the data is not enough, and it's too early to make a decision.\",\"b2_casual_en\":\"We don't have enough data yet, so it's too early to make a call.\",\"b2_business_en\":\"Right now, the data isn't sufficient to draw a firm conclusion.\",\"extracted_pattern\":{\"template_en\":\"It's too early to [V] before [V-ing].\",\"meaning_zh\":\"在……之前下结论太早\",\"category\":\"形式主语\",\"casual_en\":\"It's too early to decide.\",\"business_en\":\"It's premature to commit.\",\"grammar_note_zh\":\"before 后接 V-ing\"}}"
                }
            }]
        });
        let eval = parse_speaking_coach_payload(
            &coach_payload,
            "Currently, data not enough",
            Some("deepseek-chat".to_string()),
        )
        .unwrap();
        assert_eq!(eval.overall_level, "B1+");
        assert_eq!(eval.score, 74);
        assert_eq!(eval.grammar_fixes.len(), 1);
        assert_eq!(eval.grammar_fixes[0].fixed, "and it's too early");
        assert_eq!(
            eval.extracted_pattern.template_en,
            "It's too early to [V] before [V-ing]."
        );

        let drills_payload = json!({
            "choices": [{
                "message": {
                    "content": "{\"drills\":[{\"pillar\":\"it_gerund_subject\",\"domain\":\"business\",\"intent_zh\":\"现在下结论太早了\",\"b1_pitfall_en\":\"Is too early\",\"target_chunks\":[\"Right now,\",\"it's too early\",\"to draw\",\"a firm conclusion.\"],\"trap_chunks\":[\"is too early\",\"to draw\",\"to do decision\"],\"casual_en\":\"Too early to call.\",\"business_en\":\"Right now, it's too early to draw a firm conclusion.\",\"pattern_template\":\"It's too early to [V].\",\"grammar_tip_zh\":\"别漏掉 it\"}]}"
                }
            }]
        });
        let drills_res = parse_speaking_drills_payload(
            &drills_payload,
            "it_gerund_subject",
            "business",
            Some("deepseek-chat".to_string()),
        )
        .unwrap();
        assert_eq!(drills_res.drills.len(), 1);
        assert_eq!(drills_res.drills[0].trap_chunks, vec!["is too early", "to do decision"]);

        let grammar_check_payload = json!({
            "choices": [{
                "message": {
                    "content": "{\"is_correct\":false,\"verdict_zh\":\"agree 是实义动词，不加 am\",\"corrected_en\":\"I do not agree with your plan.\",\"highlight_fix\":\"do not agree\"}"
                }
            }]
        });
        let g_check = parse_grammar_check_payload(
            &grammar_check_payload,
            "I do not agree.",
            Some("deepseek-chat".to_string()),
        )
        .unwrap();
        assert!(!g_check.is_correct);
        assert_eq!(g_check.corrected_en, "I do not agree with your plan.");

        let grammar_drills_payload = json!({
            "choices": [{
                "message": {
                    "content": json!({
                        "exercises": [
                            {
                                "type": "choice",
                                "prompt_zh": "选词",
                                "sentence_en": "She ___ agree.",
                                "options": ["doesn't", "is not"],
                                "answer": "doesn't",
                                "explanation_zh": "实义动词否定用 doesn't"
                            },
                            {
                                "type": "choice",
                                "prompt_zh": "无效题",
                                "sentence_en": "Missing blank",
                                "options": ["a", "b"],
                                "answer": "a",
                                "explanation_zh": "invalid"
                            }
                        ]
                    }).to_string()
                }
            }]
        });
        let g_drills = parse_grammar_drills_payload(
            &grammar_drills_payload,
            "g1_be_vs_do",
            Some("deepseek-chat".to_string()),
        )
        .unwrap();
        assert_eq!(g_drills.exercises.len(), 1);
        assert_eq!(g_drills.exercises[0].kind, "choice");

        let skeleton_payload = json!({
            "choices": [{
                "message": {
                    "content": json!({
                        "blocks": [{
                            "id": "b0",
                            "zh": "公司扩大产线，从而降低单位成本。",
                            "phrases": [],
                            "words": [],
                            "skeleton": {
                                "chunks": [
                                    {"text": "The company", "role": "subject"},
                                    {"text": "expands output", "role": "verb"},
                                    {"text": "reducing unit costs.", "role": "modifier"}
                                ],
                                "core_en": "The company expands output.",
                                "pattern_zh": "分词结果状语",
                                "grammar_node_id": "g4_participle_adv"
                            }
                        }]
                    }).to_string()
                }
            }]
        });
        let sk_blocks = vec![PageAnalysisBlockInput {
            id: "b0".to_string(),
            text: "The company expands output, reducing unit costs.".to_string(),
        }];
        let sk_parsed = parse_page_analysis_payload(&skeleton_payload, &sk_blocks, None).unwrap();
        let sk = sk_parsed.blocks[0].skeleton.as_ref().unwrap();
        assert_eq!(sk.chunks.len(), 3);
        assert_eq!(sk.grammar_node_id.as_deref(), Some("g4_participle_adv"));

        let drill_input: GenerateGrammarDrillsInput = serde_json::from_value(json!({
            "node_id": "g4_participle_adv",
            "node_title": "分词状语",
            "rule_formula": "Main clause, V-ing",
            "context_examples": ["The company expands output, reducing unit costs."]
        }))
        .unwrap();
        assert_eq!(
            drill_input.context_examples,
            Some(vec!["The company expands output, reducing unit costs.".to_string()])
        );
    }
}
