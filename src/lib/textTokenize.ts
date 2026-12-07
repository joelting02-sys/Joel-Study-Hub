/**
 * 英文分词、标点/所有格清洗、原句提取与术语最长匹配引擎
 */

export interface TextSegment {
  type: 'glossary' | 'phrase' | 'word' | 'separator';
  /** 展示的原始文本 */
  text: string;
  /** 如果是 glossary，记录匹配到的 glossary 原始键 */
  glossaryKey?: string;
  /** 如果是 phrase，记录匹配到的 AI/本地识别短语键 */
  phraseKey?: string;
  /** 在整段文本中的起始字符索引 */
  start: number;
  /** 在整段文本中的结束字符索引 */
  end: number;
}

/**
 * 去掉单词前后的标点和所有格：
 * - competitors' -> competitors
 * - company's / company’s -> company
 * - "hybrid," -> hybrid
 * - (suppliers) -> suppliers
 */
export function cleanToken(raw: string): string {
  if (!raw) return '';
  let s = raw.trim();
  // 去掉首尾标点（保留内部连字符和撇号以便进一步处理所有格）
  s = s.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9'’]+$/g, '');
  // 去掉所有格 's 或 ’s
  s = s.replace(/['’]s$/i, '');
  // 去掉复数所有格末尾撇号 competitors' -> competitors
  s = s.replace(/['’]+$/g, '');
  // 再清理一次首尾残留非字母数字字符
  s = s.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
  return s;
}

/**
 * 判断字符是否属于英文单词字符
 */
function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9'’-]/.test(ch);
}

/**
 * 提取点击位置所在的完整英文原句
 */
export function extractSentenceAt(text: string, charIndex: number): string {
  if (!text) return '';
  const safeIdx = Math.max(0, Math.min(charIndex, text.length - 1));

  // 向前找句子开头（换行或句末标点 . ? ! 后跟空白）
  let start = 0;
  for (let i = safeIdx - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '\n') {
      start = i + 1;
      break;
    }
    if ((ch === '.' || ch === '?' || ch === '!') && i + 1 < text.length && /\s/.test(text[i + 1])) {
      // 跳过常见缩写如 e.g. / i.e. / U.S. / Ch.5
      const prevTwo = text.slice(Math.max(0, i - 2), i + 1).toLowerCase();
      if (prevTwo === 'e.g' || prevTwo === 'i.e' || /\b[a-z]\.$/.test(text.slice(Math.max(0, i - 2), i + 1))) {
        continue;
      }
      start = i + 1;
      break;
    }
  }

  // 向后找句子结尾
  let end = text.length;
  for (let i = safeIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') {
      end = i;
      break;
    }
    if (ch === '.' || ch === '?' || ch === '!') {
      const nextCh = text[i + 1];
      if (!nextCh || /\s|["”’)\]]/.test(nextCh)) {
        end = i + 1;
        break;
      }
    }
  }

  return text.slice(start, end).trim().replace(/\s+/g, ' ');
}

function buildFlexiblePhrasePattern(rawKey: string): string {
  return rawKey
    .trim()
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/'/g, "['’]")
    .replace(/-/g, '[-–—]')
    .replace(/\s+/g, '\\s+');
}

function tryAddMatches(
  lowerText: string,
  occupied: Uint8Array,
  regex: RegExp,
  type: 'glossary' | 'phrase',
  key: string,
  out: Array<{ start: number; end: number; type: 'glossary' | 'phrase'; key: string }>,
): number {
  let added = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(lowerText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    let overlap = false;
    for (let i = start; i < end; i++) {
      if (occupied[i]) {
        overlap = true;
        break;
      }
    }
    if (!overlap) {
      for (let i = start; i < end; i++) {
        occupied[i] = 1;
      }
      out.push({ start, end, type, key });
      added++;
    }
  }
  return added;
}

/**
 * 将一段英文文本拆分为可点击的片段：
 * 1. 优先按 glossary 进行整组最长匹配（忽略大小写，要求词边界）
 * 2. 其次按 phrases（AI/本地识别的多词名词短语）进行整组最长匹配
 * 3. 其余部分拆分为可点击的英文单词与非单词分隔符
 */
export function segmentEnglishText(
  text: string,
  glossary?: Record<string, string>,
  phrases?: string[],
): TextSegment[] {
  if (!text) return [];

  // 收集按长度降序排列的 glossary 词条（最长匹配优先）
  const glossaryKeys = glossary
    ? Object.keys(glossary)
        .filter((k) => k.trim().length > 0)
        .sort((a, b) => b.length - a.length)
    : [];

  // 收集按长度降序排列的多词短语（2..6 词，去重）
  const phraseKeys: string[] = [];
  if (phrases && phrases.length > 0) {
    const seen = new Set<string>();
    for (const raw of phrases) {
      const trimmed = (raw || '').trim().replace(/\s+/g, ' ');
      if (!trimmed || !/\s/.test(trimmed)) continue;
      const wordCount = trimmed.split(/\s+/).length;
      if (wordCount < 2 || wordCount > 6) continue;
      const norm = trimmed.toLowerCase().replace(/[’‘]/g, "'");
      if (!seen.has(norm)) {
        seen.add(norm);
        phraseKeys.push(trimmed);
      }
    }
    phraseKeys.sort((a, b) => b.length - a.length);
  }

  // 找出所有不重叠的 glossary 与 phrase 匹配区间
  const matches: Array<{ start: number; end: number; type: 'glossary' | 'phrase'; key: string }> =
    [];
  if (glossaryKeys.length > 0 || phraseKeys.length > 0) {
    const lowerText = text.toLowerCase();
    const occupied = new Uint8Array(text.length);

    for (const key of glossaryKeys) {
      const pattern = buildFlexiblePhrasePattern(key);
      // 允许词组末尾带轻微复数或所有格，但要求前后为非字母边界
      const regex = new RegExp(`(?<![A-Za-z0-9])${pattern}(?:['’]s|['’])?(?![A-Za-z0-9])`, 'g');
      tryAddMatches(lowerText, occupied, regex, 'glossary', key, matches);
    }

    for (const key of phraseKeys) {
      const pattern = buildFlexiblePhrasePattern(key);
      const exactRegex = new RegExp(
        `(?<![A-Za-z0-9])${pattern}(?:['’]s|['’])?(?![A-Za-z0-9])`,
        'g',
      );
      const hits = tryAddMatches(lowerText, occupied, exactRegex, 'phrase', key, matches);
      if (hits === 0) {
        const pluralRegex = new RegExp(
          `(?<![A-Za-z0-9])${pattern}(?:['’]s|['’]|es|s)?(?![A-Za-z0-9])`,
          'g',
        );
        tryAddMatches(lowerText, occupied, pluralRegex, 'phrase', key, matches);
      }
    }

    matches.sort((a, b) => a.start - b.start);
  }

  const segments: TextSegment[] = [];

  const pushPlainSlice = (sliceStart: number, sliceEnd: number) => {
    let i = sliceStart;
    while (i < sliceEnd) {
      // 匹配包含英文字母的 token（支持连字符、撇号，如 e-commerce, competitors', don't）
      if (/[A-Za-z]/.test(text[i])) {
        const tokenStart = i;
        i++;
        while (i < sliceEnd && isWordChar(text[i])) {
          i++;
        }
        // 去掉末尾纯连字符，防止 "cloud-" 把破折号吞进词里
        let tokenEnd = i;
        while (tokenEnd > tokenStart && text[tokenEnd - 1] === '-') {
          tokenEnd--;
        }
        const rawWord = text.slice(tokenStart, tokenEnd);
        if (cleanToken(rawWord).length > 0) {
          segments.push({
            type: 'word',
            text: rawWord,
            start: tokenStart,
            end: tokenEnd,
          });
        } else {
          segments.push({
            type: 'separator',
            text: rawWord,
            start: tokenStart,
            end: tokenEnd,
          });
        }
        if (tokenEnd < i) {
          segments.push({
            type: 'separator',
            text: text.slice(tokenEnd, i),
            start: tokenEnd,
            end: i,
          });
        }
      } else {
        const sepStart = i;
        i++;
        while (i < sliceEnd && !/[A-Za-z]/.test(text[i])) {
          i++;
        }
        segments.push({
          type: 'separator',
          text: text.slice(sepStart, i),
          start: sepStart,
          end: i,
        });
      }
    }
  };

  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      pushPlainSlice(cursor, match.start);
    }
    segments.push({
      type: match.type,
      text: text.slice(match.start, match.end),
      ...(match.type === 'glossary' ? { glossaryKey: match.key } : { phraseKey: match.key }),
      start: match.start,
      end: match.end,
    });
    cursor = match.end;
  }

  if (cursor < text.length) {
    pushPlainSlice(cursor, text.length);
  }

  return segments;
}

/**
 * Extract unique clickable constituent words from an English phrase in original order.
 */
export function extractPhraseWords(phrase: string): string[] {
  if (!phrase || !phrase.trim()) return [];
  const segments = segmentEnglishText(phrase);
  const words: string[] = [];
  const seen = new Set<string>();
  for (const seg of segments) {
    if (seg.type !== 'word') continue;
    const cleaned = cleanToken(seg.text);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(seg.text);
  }
  return words;
}

export interface PhraseHighlightPart {
  text: string;
  highlighted: boolean;
}

export interface PhraseSelectableRun {
  text: string;
  start: number;
  end: number;
  selectable: boolean;
  highlighted: boolean;
}

export interface CustomSelectionRange {
  start: number;
  end: number;
  phrase: string;
}

/**
 * Compute a clean custom phrase selection spanning two word/token ranges in `text`.
 * Strips leading/trailing punctuation and collapses internal whitespace.
 */
export function extractCustomSelectionRange(
  text: string,
  anchorStart: number,
  anchorEnd: number,
  currentStart: number,
  currentEnd: number,
): CustomSelectionRange | null {
  if (!text) return null;
  const start = Math.max(0, Math.min(anchorStart, currentStart));
  const end = Math.min(text.length, Math.max(anchorEnd, currentEnd));
  if (end <= start) return null;

  const phrase = text
    .slice(start, end)
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!phrase || !/[A-Za-z]/.test(phrase) || phrase.length > 120) {
    return null;
  }

  return { start, end, phrase };
}

/**
 * Split a matched phrase into atomic word and separator runs with exact absolute offsets
 * (`baseStart + offset`), marking both individually saved words and saved multi-word
 * sub-phrases (such as "hire purchase" inside "Leasing and Hire Purchase") as highlighted.
 */
export function splitPhraseSelectableRuns(
  phraseText: string,
  baseStart: number,
  isWordHighlighted?: (cleanedWord: string) => boolean,
  savedPhraseKeys?: string[],
): PhraseSelectableRun[] {
  if (!phraseText) return [];
  const subSegments = segmentEnglishText(
    phraseText,
    undefined,
    savedPhraseKeys && savedPhraseKeys.length > 0 ? savedPhraseKeys : undefined,
  );
  const runs: PhraseSelectableRun[] = [];

  for (const sub of subSegments) {
    if (sub.type === 'word') {
      const cleaned = cleanToken(sub.text);
      const highlighted = Boolean(cleaned && isWordHighlighted?.(cleaned));
      runs.push({
        text: sub.text,
        start: baseStart + sub.start,
        end: baseStart + sub.end,
        selectable: true,
        highlighted,
      });
    } else if (sub.type === 'phrase') {
      // Split matched saved sub-phrase into atomic selectable words, all highlighted
      const innerWords = segmentEnglishText(sub.text);
      for (const inner of innerWords) {
        runs.push({
          text: inner.text,
          start: baseStart + sub.start + inner.start,
          end: baseStart + sub.start + inner.end,
          selectable: inner.type === 'word',
          highlighted: true,
        });
      }
    } else {
      runs.push({
        text: sub.text,
        start: baseStart + sub.start,
        end: baseStart + sub.end,
        selectable: false,
        highlighted: false,
      });
    }
  }

  return runs;
}

/**
 * Split a matched phrase into inline runs so individually saved words (and optionally
 * saved multi-word sub-phrases) inside the phrase can show yellow highlight without
 * disturbing the parent phrase underline.
 */
export function splitPhraseHighlightParts(
  phraseText: string,
  isWordHighlighted: (cleanedWord: string) => boolean,
  savedPhraseKeys?: string[],
): PhraseHighlightPart[] {
  if (!phraseText) return [];
  const runs = splitPhraseSelectableRuns(phraseText, 0, isWordHighlighted, savedPhraseKeys);
  const parts: PhraseHighlightPart[] = [];
  for (const run of runs) {
    const prev = parts[parts.length - 1];
    if (prev && prev.highlighted === run.highlighted) {
      prev.text += run.text;
    } else {
      parts.push({ text: run.text, highlighted: run.highlighted });
    }
  }
  return parts;
}
