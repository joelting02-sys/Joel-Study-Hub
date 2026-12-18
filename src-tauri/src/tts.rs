use crate::models::{TtsAudioInput, TtsAudioResult};
use edge_tts_rust::{EdgeTtsClient, SpeakOptions, DEFAULT_OUTPUT_FORMAT_MP3};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const TTS_TIMEOUT_SECS: u64 = 6;
const MIN_AUDIO_BYTES: usize = 256;
const MAX_AUDIO_BYTES: usize = 2_000_000;
const DEFAULT_US_EDGE_VOICE: &str = "en-US-JennyNeural";
const DEFAULT_GB_EDGE_VOICE: &str = "en-GB-SoniaNeural";
const BASE64_TABLE: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static TTS_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static EDGE_TTS_CLIENT: OnceLock<EdgeTtsClient> = OnceLock::new();
static CUSTOM_AUDIO_CACHE_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_audio_cache_dir(dir: PathBuf) {
    let _ = CUSTOM_AUDIO_CACHE_DIR.set(dir);
}

fn edge_tts_client() -> Result<&'static EdgeTtsClient, String> {
    if let Some(client) = EDGE_TTS_CLIENT.get() {
        return Ok(client);
    }
    let built = EdgeTtsClient::builder()
        .connect_timeout(Duration::from_secs(5))
        .receive_timeout(Duration::from_secs(8))
        .ws_pool_size(1)
        .ws_idle_ttl(Duration::from_secs(15))
        .ws_warmup(false)
        .default_output_format(DEFAULT_OUTPUT_FORMAT_MP3)
        .build()
        .map_err(|e| format!("初始化微软自然人声客户端失败: {e}"))?;
    let _ = EDGE_TTS_CLIENT.set(built);
    EDGE_TTS_CLIENT
        .get()
        .ok_or_else(|| "初始化微软自然人声客户端失败".to_string())
}

fn tts_http_client() -> Result<&'static reqwest::Client, String> {
    if let Some(client) = TTS_HTTP_CLIENT.get() {
        return Ok(client);
    }
    let built = reqwest::Client::builder()
        .timeout(Duration::from_secs(TTS_TIMEOUT_SECS))
        .pool_max_idle_per_host(2)
        .build()
        .map_err(|e| format!("初始化 TTS 客户端失败: {e}"))?;
    let _ = TTS_HTTP_CLIENT.set(built);
    TTS_HTTP_CLIENT
        .get()
        .ok_or_else(|| "初始化 TTS 客户端失败".to_string())
}

pub fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn normalize_tts_accent(raw: Option<&str>) -> (&'static str, &'static str) {
    match raw.map(|s| s.trim().to_lowercase()).as_deref() {
        Some("en-gb") | Some("uk") => ("en-GB", "1"),
        _ => ("en-US", "2"),
    }
}

pub fn normalize_tts_provider(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.trim().to_lowercase()).as_deref() {
        Some("youdao") => "youdao",
        _ => "edge",
    }
}

pub fn is_valid_edge_voice_name(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    let mut parts = s.splitn(3, '-');
    let Some(lang) = parts.next() else {
        return false;
    };
    let Some(region) = parts.next() else {
        return false;
    };
    let Some(name) = parts.next() else {
        return false;
    };
    lang.len() == 2
        && lang.chars().all(|c| c.is_ascii_lowercase())
        && region.len() == 2
        && region.chars().all(|c| c.is_ascii_uppercase())
        && name.ends_with("Neural")
        && name.len() > "Neural".len()
        && name.chars().all(|c| c.is_ascii_alphanumeric())
}

pub fn resolve_edge_voice(accent_label: &str, requested_voice: Option<&str>) -> String {
    if let Some(v) = requested_voice.map(str::trim) {
        if is_valid_edge_voice_name(v) {
            return v.to_string();
        }
    }
    if accent_label == "en-GB" {
        DEFAULT_GB_EDGE_VOICE.to_string()
    } else {
        DEFAULT_US_EDGE_VOICE.to_string()
    }
}

pub fn make_tts_cache_key(
    provider: &str,
    accent_label: &str,
    edge_voice: &str,
    cleaned: &str,
) -> String {
    if provider == "youdao" {
        format!("{accent_label}|{}", cleaned.to_lowercase())
    } else {
        format!("edge|{edge_voice}|{}", cleaned.to_lowercase())
    }
}

pub fn sanitize_tts_text(raw: &str) -> Result<String, String> {
    let collapsed: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(600)
        .collect();
    let trimmed = collapsed.trim().to_string();
    if trimmed.is_empty() {
        return Err("缺少待朗读的英文单词".to_string());
    }
    Ok(trimmed)
}

fn audio_cache_dir() -> PathBuf {
    if let Some(dir) = CUSTOM_AUDIO_CACHE_DIR.get() {
        return dir.clone();
    }
    dirs::cache_dir()
        .or_else(dirs::data_local_dir)
        .unwrap_or_else(std::env::temp_dir)
        .join("StudyHub")
        .join("audio_cache")
}

fn looks_like_audio(content_type: &str, bytes: &[u8]) -> bool {
    let lower = content_type.to_lowercase();
    if lower.contains("audio") || lower.contains("octet-stream") {
        return true;
    }
    if bytes.len() >= 3 && &bytes[..3] == b"ID3" {
        return true;
    }
    bytes.len() >= 2 && bytes[0] == 0xff && (bytes[1] & 0xe0) == 0xe0
}

pub async fn fetch_tts_audio(input: TtsAudioInput) -> Result<TtsAudioResult, String> {
    let cleaned = sanitize_tts_text(&input.text)?;
    let (accent_label, type_param) = normalize_tts_accent(input.accent.as_deref());
    let provider = normalize_tts_provider(input.provider.as_deref());
    let edge_voice = resolve_edge_voice(accent_label, input.voice.as_deref());

    let mut hasher = Sha256::new();
    hasher.update(make_tts_cache_key(provider, accent_label, &edge_voice, &cleaned).as_bytes());
    let hash_hex = hex::encode(hasher.finalize());

    let cache_dir = audio_cache_dir();
    let cache_path = cache_dir.join(format!("{hash_hex}.mp3"));

    if let Ok(bytes) = fs::read(&cache_path) {
        if bytes.len() > MIN_AUDIO_BYTES && bytes.len() < MAX_AUDIO_BYTES {
            return Ok(TtsAudioResult {
                mime: "audio/mpeg".to_string(),
                audio_base64: encode_base64(&bytes),
                cached: true,
            });
        }
    }

    let audio_bytes: Vec<u8> = if provider == "edge" {
        let client = edge_tts_client()?;
        let result = client
            .synthesize(
                &cleaned,
                SpeakOptions {
                    voice: edge_voice,
                    output_format: DEFAULT_OUTPUT_FORMAT_MP3.to_owned(),
                    ..SpeakOptions::default()
                },
            )
            .await
            .map_err(|e| format!("微软自然人声合成失败: {e}"))?;

        if result.audio.len() <= MIN_AUDIO_BYTES
            || result.audio.len() >= MAX_AUDIO_BYTES
            || !looks_like_audio("", &result.audio)
        {
            return Err("微软自然人声返回了无效的音频内容".to_string());
        }
        result.audio
    } else {
        let youdao_text: String = cleaned.chars().take(160).collect();
        let url = reqwest::Url::parse_with_params(
            "https://dict.youdao.com/dictvoice",
            &[("audio", youdao_text.as_str()), ("type", type_param)],
        )
        .map_err(|e| format!("构造 TTS 请求地址失败: {e}"))?;

        let client = tts_http_client()?;
        let resp = client
            .get(url)
            .header("User-Agent", "StudyHub/1.0")
            .send()
            .await
            .map_err(|e| format!("获取词典发音失败: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!("词典发音接口返回 HTTP {}", resp.status().as_u16()));
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("读取发音音频失败: {e}"))?;

        if bytes.len() <= MIN_AUDIO_BYTES
            || bytes.len() >= MAX_AUDIO_BYTES
            || !looks_like_audio(&content_type, &bytes)
        {
            return Err("发音接口返回了无效的音频内容".to_string());
        }
        bytes.to_vec()
    };

    if fs::create_dir_all(&cache_dir).is_ok() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_path = cache_dir.join(format!("{hash_hex}.mp3.tmp.{}.{nanos}", std::process::id()));
        if fs::write(&tmp_path, &audio_bytes).is_ok() {
            if fs::rename(&tmp_path, &cache_path).is_err() {
                let _ = fs::remove_file(&tmp_path);
            }
        }
    }

    Ok(TtsAudioResult {
        mime: "audio/mpeg".to_string(),
        audio_base64: encode_base64(&audio_bytes),
        cached: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_rfc4648_base64_correctly() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"M"), "TQ==");
        assert_eq!(encode_base64(b"Ma"), "TWE=");
        assert_eq!(encode_base64(b"Man"), "TWFu");
        assert_eq!(encode_base64(&[0x00, 0xff, 0x10]), "AP8Q");
    }

    #[test]
    fn normalizes_accent_and_sanitizes_text() {
        assert_eq!(normalize_tts_accent(Some("en-GB")), ("en-GB", "1"));
        assert_eq!(normalize_tts_accent(Some("uk")), ("en-GB", "1"));
        assert_eq!(normalize_tts_accent(Some("en-US")), ("en-US", "2"));
        assert_eq!(normalize_tts_accent(None), ("en-US", "2"));

        assert_eq!(
            sanitize_tts_text("  supply   chain  ").unwrap(),
            "supply chain"
        );
        assert!(sanitize_tts_text("   ").is_err());

        let long_500 = "a".repeat(500);
        assert_eq!(sanitize_tts_text(&long_500).unwrap().len(), 500);
        let long_700 = "b".repeat(700);
        assert_eq!(sanitize_tts_text(&long_700).unwrap().len(), 600);
    }

    #[test]
    fn normalizes_provider_validates_edge_voice_and_scopes_cache_key() {
        assert_eq!(normalize_tts_provider(None), "edge");
        assert_eq!(normalize_tts_provider(Some("edge")), "edge");
        assert_eq!(normalize_tts_provider(Some("youdao")), "youdao");
        assert_eq!(normalize_tts_provider(Some("YOUDAO")), "youdao");

        assert!(is_valid_edge_voice_name("en-US-JennyNeural"));
        assert!(is_valid_edge_voice_name("en-GB-SoniaNeural"));
        assert!(is_valid_edge_voice_name("en-US-AvaMultilingualNeural"));
        assert!(!is_valid_edge_voice_name(""));
        assert!(!is_valid_edge_voice_name("en-US-Jenny"));
        assert!(!is_valid_edge_voice_name("en-US-JennyNeural;rm"));

        assert_eq!(resolve_edge_voice("en-US", None), "en-US-JennyNeural");
        assert_eq!(resolve_edge_voice("en-GB", None), "en-GB-SoniaNeural");
        assert_eq!(
            resolve_edge_voice("en-US", Some("en-US-AriaNeural")),
            "en-US-AriaNeural"
        );
        assert_eq!(
            resolve_edge_voice("en-GB", Some("invalid-voice")),
            "en-GB-SoniaNeural"
        );

        assert_eq!(
            make_tts_cache_key("youdao", "en-US", "en-US-JennyNeural", "Warehouse"),
            "en-US|warehouse"
        );
        assert_eq!(
            make_tts_cache_key("edge", "en-US", "en-US-JennyNeural", "Warehouse"),
            "edge|en-US-JennyNeural|warehouse"
        );
        assert_ne!(
            make_tts_cache_key("edge", "en-US", "en-US-JennyNeural", "Warehouse"),
            make_tts_cache_key("edge", "en-US", "en-US-AriaNeural", "Warehouse")
        );
    }
}
