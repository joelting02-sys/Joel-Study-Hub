use crate::models::{AddVocabInput, VocabEntry, VocabInboxItem, VocabReview};
use chrono::{Duration, Local, NaiveDate, Utc};
use std::collections::HashSet;
use uuid::Uuid;

pub const REVIEW_INTERVAL_STEPS: [i64; 4] = [1, 3, 7, 15];

pub fn normalize_word_key(word: &str) -> String {
    word.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub fn normalize_subject(subject: Option<&str>) -> String {
    match subject.map(str::trim) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => "未分类".to_string(),
    }
}

pub fn format_today_ymd() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn add_days_to_ymd(ymd: &str, days: i64) -> String {
    if let Ok(date) = NaiveDate::parse_from_str(ymd, "%Y-%m-%d") {
        if let Some(next) = date.checked_add_signed(Duration::days(days)) {
            return next.format("%Y-%m-%d").to_string();
        }
    }
    (Local::now().date_naive() + Duration::days(days))
        .format("%Y-%m-%d")
        .to_string()
}

/// 记忆曲线：记得 1 -> 3 -> 7 -> 15（上限 15）；忘了重置为 1
pub fn calculate_next_review(
    current_interval_days: i64,
    remembered: bool,
    today_ymd: &str,
) -> VocabReview {
    if !remembered {
        return VocabReview {
            interval_days: 1,
            next_review: add_days_to_ymd(today_ymd, 1),
        };
    }

    let mut next_interval = 15;
    for step in REVIEW_INTERVAL_STEPS {
        if step > current_interval_days {
            next_interval = step;
            break;
        }
    }

    VocabReview {
        interval_days: next_interval,
        next_review: add_days_to_ymd(today_ymd, next_interval),
    }
}

fn count_context_words(text: &str) -> usize {
    let mut count = 0usize;
    let mut in_word = false;
    let chars: Vec<char> = text.trim().chars().collect();
    for (i, &ch) in chars.iter().enumerate() {
        if ch.is_ascii_alphanumeric() {
            if !in_word {
                count += 1;
                in_word = true;
            }
        } else if matches!(ch, '\'' | '’' | '-') {
            let next_alnum = chars
                .get(i + 1)
                .map(|c| c.is_ascii_alphanumeric())
                .unwrap_or(false);
            if !in_word || !next_alnum {
                in_word = false;
            }
        } else {
            in_word = false;
        }
    }
    count
}

fn should_backfill_context(existing_context: &str, word: &str, incoming_context: &str) -> bool {
    let inc = incoming_context.trim();
    if inc.is_empty() {
        return false;
    }
    let cur = existing_context.trim();
    if cur.is_empty() {
        return true;
    }
    if normalize_word_key(cur) == normalize_word_key(word) {
        return true;
    }
    count_context_words(cur) < 6 && count_context_words(inc) >= 6
}

pub fn add_or_increment_vocab(
    words: Vec<VocabEntry>,
    input: &AddVocabInput,
    today_ymd: &str,
    now_iso: &str,
) -> (Vec<VocabEntry>, VocabEntry, bool) {
    add_or_increment_vocab_with_options(words, input, today_ymd, now_iso, true)
}

pub fn add_or_increment_vocab_with_options(
    mut words: Vec<VocabEntry>,
    input: &AddVocabInput,
    today_ymd: &str,
    now_iso: &str,
    pull_due_on_relookup: bool,
) -> (Vec<VocabEntry>, VocabEntry, bool) {
    let key = normalize_word_key(&input.word);
    if let Some(idx) = words
        .iter()
        .position(|w| normalize_word_key(&w.word) == key)
    {
        let existing = &mut words[idx];
        existing.lookup_count += 1;
        if existing.meaning_zh.is_empty() {
            existing.meaning_zh = input.meaning_zh.trim().to_string();
        }
        if existing.phonetic.is_empty() {
            existing.phonetic = input.phonetic.as_deref().unwrap_or("").trim().to_string();
        }
        if existing.pos.is_empty() {
            existing.pos = input.pos.as_deref().unwrap_or("").trim().to_string();
        }
        let incoming_context = input.context.as_deref().unwrap_or("").trim();
        if should_backfill_context(&existing.context, &existing.word, incoming_context) {
            existing.context = incoming_context.to_string();
        }
        let incoming_source = input.source.as_deref().unwrap_or("").trim();
        if existing.source.trim().is_empty() && !incoming_source.is_empty() {
            existing.source = incoming_source.to_string();
        }
        let incoming_subject = input.subject.as_deref().unwrap_or("").trim();
        if (existing.subject.trim().is_empty() || existing.subject.trim() == "未分类")
            && !incoming_subject.is_empty()
            && incoming_subject != "未分类"
        {
            existing.subject = incoming_subject.to_string();
        }
        if existing.ai_cache.is_none() && input.ai_cache.is_some() {
            existing.ai_cache = input.ai_cache.clone();
        }
        if pull_due_on_relookup {
            if existing.status == "learned" {
                existing.status = "learning".to_string();
                existing.learned_at = None;
                existing.review = VocabReview {
                    interval_days: 1,
                    next_review: today_ymd.to_string(),
                };
            } else {
                let capped_interval = existing.review.interval_days.clamp(1, 3);
                let pulled_due = if existing.review.next_review.as_str() > today_ymd {
                    today_ymd.to_string()
                } else {
                    existing.review.next_review.clone()
                };
                existing.review = VocabReview {
                    interval_days: capped_interval,
                    next_review: pulled_due,
                };
            }
        }
        let cloned = existing.clone();
        return (words, cloned, false);
    }

    let source = match input.source.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => "粘贴的文本".to_string(),
    };

    let new_entry = VocabEntry {
        id: Uuid::new_v4().to_string(),
        word: input.word.trim().to_string(),
        meaning_zh: input.meaning_zh.trim().to_string(),
        phonetic: input.phonetic.as_deref().unwrap_or("").trim().to_string(),
        pos: input.pos.as_deref().unwrap_or("").trim().to_string(),
        context: input.context.as_deref().unwrap_or("").trim().to_string(),
        source,
        subject: normalize_subject(input.subject.as_deref()),
        status: "learning".to_string(),
        added_at: now_iso.to_string(),
        learned_at: None,
        lookup_count: 1,
        review: VocabReview {
            next_review: add_days_to_ymd(today_ymd, 1),
            interval_days: 1,
        },
        ai_cache: input.ai_cache.clone(),
    };

    let mut next_words = Vec::with_capacity(words.len() + 1);
    next_words.push(new_entry.clone());
    next_words.extend(words);
    (next_words, new_entry, true)
}

pub fn merge_inbox_words(
    mut current: Vec<VocabEntry>,
    inbox_items: &[VocabInboxItem],
    today_ymd: &str,
    now_iso: &str,
) -> (Vec<VocabEntry>, usize) {
    let mut existing_keys: HashSet<String> = current
        .iter()
        .map(|w| normalize_word_key(&w.word))
        .collect();
    let mut added_count = 0usize;

    for item in inbox_items {
        let word_trimmed = item.word.trim();
        if word_trimmed.is_empty() {
            continue;
        }
        let key = normalize_word_key(word_trimmed);
        if existing_keys.contains(&key) {
            continue;
        }

        let input = AddVocabInput {
            word: word_trimmed.to_string(),
            meaning_zh: item.meaning_zh.clone().unwrap_or_default(),
            phonetic: item.phonetic.clone(),
            pos: item.pos.clone(),
            context: item.context.clone(),
            source: Some(item.source.clone().unwrap_or_else(|| "Agent".to_string())),
            subject: Some(
                item.subject
                    .clone()
                    .unwrap_or_else(|| "未分类".to_string()),
            ),
            ai_cache: None,
        };
        let (next_words, _, _) = add_or_increment_vocab(current, &input, today_ymd, now_iso);
        current = next_words;
        existing_keys.insert(key);
        added_count += 1;
    }

    (current, added_count)
}

pub fn mark_word_status(words: &mut [VocabEntry], id: &str, status: &str) {
    let now_iso = Utc::now().to_rfc3339();
    for w in words.iter_mut() {
        if w.id == id {
            w.status = status.to_string();
            w.learned_at = if status == "learned" {
                Some(now_iso.clone())
            } else {
                None
            };
        }
    }
}

pub fn export_vocab_to_markdown(words: &[VocabEntry]) -> String {
    let escape_cell = |val: &str| {
        val.replace('|', "\\|")
            .replace("\r\n", " ")
            .replace('\n', " ")
            .trim()
            .to_string()
    };

    let learning_count = words.iter().filter(|w| w.status == "learning").count();
    let learned_count = words.iter().filter(|w| w.status == "learned").count();

    let mut lines = vec![
        "# Joel Study Hub 单词库".to_string(),
        String::new(),
        format!(
            "> 共 {} 词 · 学习中 {} · 已学会 {}",
            words.len(),
            learning_count,
            learned_count
        ),
        String::new(),
        "| 单词 | 中文 | 原句 | 科目 | 状态 |".to_string(),
        "| --- | --- | --- | --- | --- |".to_string(),
    ];

    for w in words {
        let status_label = if w.status == "learned" {
            "已学会"
        } else {
            "学习中"
        };
        lines.push(format!(
            "| {} | {} | {} | {} | {} |",
            escape_cell(&w.word),
            escape_cell(&w.meaning_zh),
            escape_cell(&w.context),
            escape_cell(&w.subject),
            status_label
        ));
    }
    lines.push(String::new());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_intervals_follow_1_3_7_15_and_reset() {
        let r1 = calculate_next_review(1, true, "2026-05-01");
        assert_eq!(r1.interval_days, 3);
        assert_eq!(r1.next_review, "2026-05-04");

        let r2 = calculate_next_review(3, true, "2026-05-04");
        assert_eq!(r2.interval_days, 7);

        let r3 = calculate_next_review(7, true, "2026-05-11");
        assert_eq!(r3.interval_days, 15);

        let r4 = calculate_next_review(15, true, "2026-05-26");
        assert_eq!(r4.interval_days, 15);

        let forgot = calculate_next_review(15, false, "2026-05-26");
        assert_eq!(forgot.interval_days, 1);
        assert_eq!(forgot.next_review, "2026-05-27");
    }

    #[test]
    fn add_and_merge_deduplicate_case_insensitively() {
        let input = AddVocabInput {
            word: "Latency".to_string(),
            meaning_zh: "延迟".to_string(),
            phonetic: None,
            pos: None,
            context: None,
            source: None,
            subject: Some("ICT".to_string()),
            ai_cache: None,
        };
        let (words, entry, is_new) =
            add_or_increment_vocab(vec![], &input, "2026-05-01", "2026-05-01T00:00:00Z");
        assert!(is_new);
        assert_eq!(entry.lookup_count, 1);

        let (words2, entry2, is_new2) =
            add_or_increment_vocab(words, &input, "2026-05-01", "2026-05-01T00:00:00Z");
        assert!(!is_new2);
        assert_eq!(words2.len(), 1);
        assert_eq!(entry2.lookup_count, 2);

        let inbox = vec![
            VocabInboxItem {
                word: "latency".to_string(),
                meaning_zh: Some("不应覆盖".to_string()),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: None,
            },
            VocabInboxItem {
                word: "throughput".to_string(),
                meaning_zh: Some("吞吐量".to_string()),
                phonetic: None,
                pos: None,
                context: None,
                source: None,
                subject: Some("ICT".to_string()),
            },
        ];
        let (merged, added) = merge_inbox_words(words2, &inbox, "2026-05-01", "2026-05-01T00:00:00Z");
        assert_eq!(added, 1);
        assert_eq!(merged.len(), 2);
    }

    #[test]
    fn relookup_backfills_weak_context_pulls_due_date_and_demotes_learned() {
        let initial = vec![VocabEntry {
            id: "w-1".to_string(),
            word: "initiative".to_string(),
            meaning_zh: "举措".to_string(),
            phonetic: String::new(),
            pos: "n.".to_string(),
            context: "initiative".to_string(),
            source: String::new(),
            subject: "未分类".to_string(),
            status: "learning".to_string(),
            added_at: "2026-12-01T00:00:00Z".to_string(),
            learned_at: None,
            lookup_count: 1,
            review: VocabReview {
                next_review: "2026-12-15".to_string(),
                interval_days: 7,
            },
            ai_cache: None,
        }];

        let relookup_input = AddVocabInput {
            word: "Initiative".to_string(),
            meaning_zh: "举措".to_string(),
            phonetic: None,
            pos: None,
            context: Some(
                "Which force is this initiative primarily designed to address today?".to_string(),
            ),
            source: Some("ICT Quiz Q3".to_string()),
            subject: Some("Information Systems".to_string()),
            ai_cache: None,
        };

        let (words, entry, is_new) = add_or_increment_vocab(
            initial,
            &relookup_input,
            "2026-12-05",
            "2026-12-05T10:00:00Z",
        );
        assert!(!is_new);
        assert_eq!(entry.lookup_count, 2);
        assert_eq!(
            entry.context,
            "Which force is this initiative primarily designed to address today?"
        );
        assert_eq!(entry.source, "ICT Quiz Q3");
        assert_eq!(entry.subject, "Information Systems");
        assert_eq!(entry.review.next_review, "2026-12-05");
        assert_eq!(entry.review.interval_days, 3);

        let mut learned_words = words;
        mark_word_status(&mut learned_words, "w-1", "learned");
        assert_eq!(learned_words[0].status, "learned");

        let (kept_words, kept_entry, _) = add_or_increment_vocab_with_options(
            learned_words.clone(),
            &relookup_input,
            "2026-12-06",
            "2026-12-06T10:00:00Z",
            false,
        );
        assert_eq!(kept_words[0].status, "learned");
        assert_eq!(kept_entry.lookup_count, 3);

        let (_, demoted_entry, _) = add_or_increment_vocab(
            learned_words,
            &relookup_input,
            "2026-12-06",
            "2026-12-06T10:00:00Z",
        );
        assert_eq!(demoted_entry.status, "learning");
        assert_eq!(demoted_entry.learned_at, None);
        assert_eq!(demoted_entry.review.interval_days, 1);
        assert_eq!(demoted_entry.review.next_review, "2026-12-06");
    }
}
