/**
 * 单词库与间隔复习纯业务逻辑（与 UI/IO 解耦，可直接用 node:test 测试）
 */

import type {
  SubjectCode,
  VocabAiCache,
  VocabEntry,
  VocabInboxItem,
  VocabStatus,
} from '../types/studyhub.ts';

/** 艾宾浩斯遗忘曲线间隔阶梯：第 1 -> 3 -> 7 -> 15 天（共 4 轮） */
export const REVIEW_INTERVAL_STEPS = [1, 3, 7, 15] as const;

export interface ReviewStageInfo {
  stage: number;
  totalStages: number;
  isFinalStage: boolean;
}

/**
 * 根据当前间隔天数判定所处的艾宾浩斯复习轮次（共 4 轮）
 */
export function getReviewStageInfo(intervalDays: number): ReviewStageInfo {
  const totalStages = REVIEW_INTERVAL_STEPS.length;
  if (intervalDays <= 1) return { stage: 1, totalStages, isFinalStage: false };
  if (intervalDays <= 3) return { stage: 2, totalStages, isFinalStage: false };
  if (intervalDays <= 7) return { stage: 3, totalStages, isFinalStage: false };
  return { stage: totalStages, totalStages, isFinalStage: true };
}

export function normalizeWordKey(word: string): string {
  return word.trim().toLowerCase().replace(/\s+/g, ' ');
}

const IRREGULAR_LEMMAS: Record<string, string> = {
  paid: 'pay',
  sold: 'sell',
  held: 'hold',
  built: 'build',
  spent: 'spend',
  sent: 'send',
  lent: 'lend',
  meant: 'mean',
  kept: 'keep',
  led: 'lead',
  met: 'meet',
  bought: 'buy',
  brought: 'bring',
  thought: 'think',
  caught: 'catch',
  taught: 'teach',
  sought: 'seek',
  wrote: 'write',
  written: 'write',
  drove: 'drive',
  driven: 'drive',
  rose: 'rise',
  risen: 'rise',
  arose: 'arise',
  arisen: 'arise',
  chose: 'choose',
  chosen: 'choose',
  broke: 'break',
  broken: 'break',
  spoke: 'speak',
  spoken: 'speak',
  took: 'take',
  taken: 'take',
  gave: 'give',
  given: 'give',
  saw: 'see',
  seen: 'see',
  knew: 'know',
  known: 'know',
  grew: 'grow',
  grown: 'grow',
  drew: 'draw',
  drawn: 'draw',
  shown: 'show',
  went: 'go',
  gone: 'go',
  made: 'make',
  found: 'find',
  bound: 'bind',
  stood: 'stand',
  understood: 'understand',
  undertook: 'undertake',
  undertaken: 'undertake',
  withdrew: 'withdraw',
  withdrawn: 'withdraw',
  overcame: 'overcome',
  began: 'begin',
  begun: 'begin',
  ran: 'run',
  won: 'win',
  lost: 'lose',
  left: 'leave',
  felt: 'feel',
  dealt: 'deal',
  fell: 'fall',
  fallen: 'fall',
  criteria: 'criterion',
  indices: 'index',
  analyses: 'analysis',
  crises: 'crisis',
  theses: 'thesis',
  phenomena: 'phenomenon',
};

function generateInflectionCandidates(word: string): string[] {
  const key = word.toLowerCase();
  if (!/^[a-z]{3,}$/.test(key)) return [];

  const candidates: string[] = [];
  const pushCandidate = (candidate: string) => {
    if (candidate.length >= 2 && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  };

  const irregular = IRREGULAR_LEMMAS[key];
  if (irregular) {
    pushCandidate(irregular);
  }

  if (key.endsWith('ing') && key.length >= 5) {
    if (key.endsWith('ying')) {
      pushCandidate(`${key.slice(0, -4)}ie`);
    }
    const stem = key.slice(0, -3);
    pushCandidate(stem);
    pushCandidate(`${stem}e`);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      pushCandidate(stem.slice(0, -1));
    }
  }

  if (key.endsWith('ied') && key.length >= 5) {
    pushCandidate(`${key.slice(0, -3)}y`);
  }

  if (key.endsWith('ed') && key.length >= 4) {
    const stem = key.slice(0, -2);
    pushCandidate(stem);
    pushCandidate(`${stem}e`);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      pushCandidate(stem.slice(0, -1));
    }
  }

  if (key.endsWith('ies') && key.length >= 5) {
    pushCandidate(`${key.slice(0, -3)}y`);
  }

  if (key.endsWith('es') && key.length >= 4) {
    pushCandidate(key.slice(0, -2));
    pushCandidate(key.slice(0, -1));
  }

  if (key.endsWith('s') && !key.endsWith('ss') && key.length >= 3) {
    pushCandidate(key.slice(0, -1));
  }

  if (key.endsWith('ier') && key.length >= 5) {
    pushCandidate(`${key.slice(0, -3)}y`);
  }
  if (key.endsWith('iest') && key.length >= 6) {
    pushCandidate(`${key.slice(0, -4)}y`);
  }
  if (key.endsWith('er') && key.length >= 5) {
    const stem = key.slice(0, -2);
    pushCandidate(stem);
    pushCandidate(`${stem}e`);
  }
  if (key.endsWith('est') && key.length >= 6) {
    const stem = key.slice(0, -3);
    pushCandidate(stem);
    pushCandidate(`${stem}e`);
  }

  return candidates;
}

/**
 * 在单词库映射中查找匹配词条：优先精确匹配，未命中时自动尝试常见英文词形还原
 * （如 preventing -> prevent, paid -> pay, fixed assets -> fixed asset, co-founders -> co-founder）
 */
export function findVocabEntryForWord(
  rawKey: string,
  vocabLookupMap?: Map<string, VocabEntry>,
): VocabEntry | undefined {
  if (!vocabLookupMap || vocabLookupMap.size === 0) return undefined;
  const key = normalizeWordKey(rawKey);
  if (!key) return undefined;

  const exact = vocabLookupMap.get(key);
  if (exact) return exact;

  if (/^[a-z]{3,}$/.test(key)) {
    for (const candidate of generateInflectionCandidates(key)) {
      const match = vocabLookupMap.get(candidate);
      if (match) return match;
    }
    return undefined;
  }

  // 支持连字符词或短语末词的词形还原（如 co-founders -> co-founder, fixed assets -> fixed asset）
  const tailMatch = key.match(/^(.*[\s-])([a-z]{3,})$/);
  if (tailMatch) {
    const [, prefix, tailWord] = tailMatch;
    for (const candidate of generateInflectionCandidates(tailWord)) {
      const match = vocabLookupMap.get(`${prefix}${candidate}`);
      if (match) return match;
    }
  }

  return undefined;
}

/**
 * 构建单词库快速查询映射，并将翻译缓存中的「词形 -> 原形」（如 obligates -> oblige）
 * 作为不覆盖精确词条的别名写入，使原文变形词在保存原形后立即高亮。
 */
export function buildVocabLookupMap(
  words: VocabEntry[],
  surfaceAliases?: Iterable<{ surface?: string; word?: string }>,
): Map<string, VocabEntry> {
  const map = new Map<string, VocabEntry>();
  for (const w of words) {
    const k = normalizeWordKey(w.word);
    if (k) {
      map.set(k, w);
    }
  }

  if (surfaceAliases) {
    for (const alias of surfaceAliases) {
      const surfaceKey = alias.surface ? normalizeWordKey(alias.surface) : '';
      const wordKey = alias.word ? normalizeWordKey(alias.word) : '';
      if (!surfaceKey || !wordKey || surfaceKey === wordKey) continue;
      if (map.has(surfaceKey)) continue;
      const entry = map.get(wordKey) ?? findVocabEntryForWord(wordKey, map);
      if (entry) {
        map.set(surfaceKey, entry);
      }
    }
  }

  return map;
}

export function normalizeSubject(subject?: string): SubjectCode {
  const trimmed = subject?.trim();
  return trimmed ? trimmed : '未分类';
}

const FALLBACK_SUBJECT_ORDER = ['其他', '未分类'] as const;

/**
 * 汇总并排序科目列表：课程全称按英文首字母排序，兜底分类（其他、未分类）固定排在最后
 */
export function collectSortedSubjects(
  subjects: Array<string | null | undefined>,
  options: { includeOther?: boolean } = {},
): string[] {
  const unique = new Map<string, string>();
  for (const raw of subjects) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!unique.has(trimmed)) {
      unique.set(trimmed, trimmed);
    }
  }

  if (options.includeOther && !unique.has('其他')) {
    unique.set('其他', '其他');
  }

  const fallbackSet = new Set<string>(FALLBACK_SUBJECT_ORDER);
  const courses: string[] = [];
  for (const val of unique.values()) {
    if (!fallbackSet.has(val)) {
      courses.push(val);
    }
  }
  courses.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

  for (const fb of FALLBACK_SUBJECT_ORDER) {
    if (unique.has(fb)) {
      courses.push(fb);
    }
  }
  return courses;
}

/**
 * 获取本地日期字符串 YYYY-MM-DD
 */
export function formatDateYmd(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 在 YYYY-MM-DD 基础上加 N 天
 */
export function addDaysToYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  const ny = dt.getUTCFullYear();
  const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

/**
 * 计算下一次复习计划：
 * - 记得：1 -> 3 -> 7 -> 15 天（达到 15 天保持 15 天，可在卡片上点「会了」毕业）
 * - 忘了：回到 1 天
 */
export function calculateNextReview(
  currentIntervalDays: number,
  remembered: boolean,
  todayYmd: string = formatDateYmd(),
): { next_review: string; interval_days: number } {
  if (!remembered) {
    return {
      interval_days: 1,
      next_review: addDaysToYmd(todayYmd, 1),
    };
  }

  let nextInterval: number = 15;
  for (const step of REVIEW_INTERVAL_STEPS) {
    if (step > currentIntervalDays) {
      nextInterval = step;
      break;
    }
  }

  return {
    interval_days: nextInterval,
    next_review: addDaysToYmd(todayYmd, nextInterval),
  };
}

export interface AddVocabInput {
  word: string;
  meaning_zh: string;
  phonetic?: string;
  pos?: string;
  context?: string;
  source?: string;
  subject?: string;
  ai_cache?: VocabAiCache;
}

function countWordsInText(text: string): number {
  const matches = (text || '').trim().match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return matches ? matches.length : 0;
}

function shouldBackfillContext(
  existingContext: string,
  word: string,
  incomingContext: string,
): boolean {
  const inc = (incomingContext || '').trim();
  if (!inc) return false;
  const cur = (existingContext || '').trim();
  if (!cur) return true;
  if (normalizeWordKey(cur) === normalizeWordKey(word)) return true;
  if (countWordsInText(cur) < 6 && countWordsInText(inc) >= 6) return true;
  return false;
}

/**
 * 加入单词库或递增 lookup_count：
 * - 同一个词（忽略大小写）重复加入不重复创建，只把 lookup_count + 1
 * - 重复查词时自动回填缺失/残缺原句（空原句、仅单词本身、或旧原句<6词而新原句>=6词）及空 source/subject
 * - 默认（pullDueOnRelookup !== false）把未到期 learning 词拉回今日到期（间隔封顶 3 天），把已学会 learned 词降级回 learning（今日立即复习）
 */
export function addOrIncrementVocab(
  words: VocabEntry[],
  input: AddVocabInput,
  options: { now?: Date; idFactory?: () => string; pullDueOnRelookup?: boolean } = {},
): { words: VocabEntry[]; entry: VocabEntry; isNew: boolean } {
  const now = options.now ?? new Date();
  const pullDueOnRelookup = options.pullDueOnRelookup !== false;
  const idFactory =
    options.idFactory ??
    (() =>
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `w-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);

  const todayYmd = formatDateYmd(now);
  const key = normalizeWordKey(input.word);
  const existingIdx = words.findIndex((w) => normalizeWordKey(w.word) === key);

  if (existingIdx !== -1) {
    const existing = words[existingIdx];
    const incomingContext = (input.context ?? '').trim();
    const incomingSource = (input.source ?? '').trim();
    const incomingSubject = (input.subject ?? '').trim();

    const nextContext = shouldBackfillContext(existing.context, existing.word, incomingContext)
      ? incomingContext
      : existing.context;
    const nextSource = existing.source.trim() ? existing.source : incomingSource || existing.source;
    const nextSubject =
      existing.subject.trim() && existing.subject.trim() !== '未分类'
        ? existing.subject
        : incomingSubject && incomingSubject !== '未分类'
          ? incomingSubject
          : existing.subject;

    let nextStatus: VocabStatus = existing.status;
    let nextLearnedAt = existing.learned_at;
    let nextReview = existing.review;

    if (pullDueOnRelookup) {
      if (existing.status === 'learned') {
        nextStatus = 'learning';
        nextLearnedAt = null;
        nextReview = {
          interval_days: 1,
          next_review: todayYmd,
        };
      } else {
        const cappedInterval = Math.max(1, Math.min(existing.review.interval_days || 1, 3));
        const pulledDue =
          existing.review.next_review > todayYmd ? todayYmd : existing.review.next_review;
        nextReview = {
          interval_days: cappedInterval,
          next_review: pulledDue,
        };
      }
    }

    const updated: VocabEntry = {
      ...existing,
      lookup_count: existing.lookup_count + 1,
      // 如果旧条目没有中文释义而本次提供了，则补充
      meaning_zh: existing.meaning_zh || input.meaning_zh.trim(),
      phonetic: existing.phonetic || (input.phonetic ?? '').trim(),
      pos: existing.pos || (input.pos ?? '').trim(),
      context: nextContext,
      source: nextSource,
      subject: nextSubject,
      status: nextStatus,
      learned_at: nextLearnedAt,
      review: nextReview,
      ai_cache: existing.ai_cache ?? input.ai_cache,
    };
    const nextWords = [...words];
    nextWords[existingIdx] = updated;
    return { words: nextWords, entry: updated, isNew: false };
  }

  const newEntry: VocabEntry = {
    id: idFactory(),
    word: input.word.trim(),
    meaning_zh: input.meaning_zh.trim(),
    phonetic: (input.phonetic ?? '').trim(),
    pos: (input.pos ?? '').trim(),
    context: (input.context ?? '').trim(),
    source: (input.source ?? '').trim() || '粘贴的文本',
    subject: normalizeSubject(input.subject),
    status: 'learning',
    added_at: now.toISOString(),
    learned_at: null,
    lookup_count: 1,
    review: {
      next_review: addDaysToYmd(todayYmd, 1),
      interval_days: 1,
    },
    ...(input.ai_cache ? { ai_cache: input.ai_cache } : {}),
  };

  return {
    words: [newEntry, ...words],
    entry: newEntry,
    isNew: true,
  };
}

/**
 * 合并来自 vocab_inbox/*.json 的建议单词（按 word 去重，已存在则跳过不覆盖，新增设为 learning）
 */
export function mergeInboxWords(
  words: VocabEntry[],
  inboxItems: VocabInboxItem[],
  options: { now?: Date; idFactory?: () => string } = {},
): { words: VocabEntry[]; addedCount: number } {
  const existingKeys = new Set(words.map((w) => normalizeWordKey(w.word)));
  let current = [...words];
  let addedCount = 0;

  for (const item of inboxItems) {
    if (!item || typeof item.word !== 'string' || !item.word.trim()) continue;
    const key = normalizeWordKey(item.word);
    if (existingKeys.has(key)) continue;

    const res = addOrIncrementVocab(
      current,
      {
        word: item.word,
        meaning_zh: item.meaning_zh ?? '',
        phonetic: item.phonetic ?? '',
        pos: item.pos ?? '',
        context: item.context ?? '',
        source: item.source ?? 'Agent',
        subject: item.subject ?? '未分类',
      },
      options,
    );
    current = res.words;
    existingKeys.add(key);
    addedCount++;
  }

  return { words: current, addedCount };
}

/**
 * 手动切换状态（学习中 <-> 已学会）
 */
export function markWordStatus(
  words: VocabEntry[],
  id: string,
  status: VocabStatus,
  now: Date = new Date(),
): VocabEntry[] {
  return words.map((w) => {
    if (w.id !== id) return w;
    return {
      ...w,
      status,
      learned_at: status === 'learned' ? now.toISOString() : null,
    };
  });
}

/**
 * 获取今天到期的「学习中」单词（已学会的词绝不出现在复习里）
 * 优先按 lookup_count 降序（高频查词盲点先复习），相同时按 next_review 升序
 */
export function getDueReviewWords(
  words: VocabEntry[],
  todayYmd: string = formatDateYmd(),
): VocabEntry[] {
  return words
    .filter((w) => w.status === 'learning' && w.review.next_review <= todayYmd)
    .sort((a, b) => {
      const lookupDiff = (b.lookup_count || 0) - (a.lookup_count || 0);
      if (lookupDiff !== 0) return lookupDiff;
      return a.review.next_review.localeCompare(b.review.next_review);
    });
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REVERSE_IRREGULAR_MAP: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [surface, lemma] of Object.entries(IRREGULAR_LEMMAS)) {
    const list = map.get(lemma) ?? [];
    if (!list.includes(surface)) list.push(surface);
    map.set(lemma, list);
  }
  return map;
})();

function buildSingleWordClozeVariants(baseWord: string): string[] {
  const w = baseWord.toLowerCase();
  if (!w) return [];

  const out: string[] = [];
  const push = (v: string) => {
    if (v && !out.includes(v)) out.push(v);
  };

  push(w);

  if (!/^[a-z]{2,}$/.test(w)) {
    return out;
  }

  // Irregular inflections from lemma
  const irregularForms = REVERSE_IRREGULAR_MAP.get(w);
  if (irregularForms) {
    for (const form of irregularForms) push(form);
  }

  // Standard suffixes
  push(`${w}s`);
  push(`${w}es`);
  push(`${w}ed`);
  push(`${w}ing`);
  push(`${w}d`);
  push(`${w}ly`);
  push(`${w}er`);
  push(`${w}est`);

  // Dropped trailing -e: lease -> leasing/leased, concentrate -> concentrating, oblige -> obliges/obligates/obligated/obligating
  if (w.endsWith('e') && w.length >= 3) {
    const stem = w.slice(0, -1);
    push(`${stem}ing`);
    push(`${stem}ed`);
    push(`${stem}d`);
    push(`${stem}s`);
    push(`${stem}es`);
    push(`${stem}er`);
    push(`${stem}est`);
    push(`${stem}ate`);
    push(`${stem}ates`);
    push(`${stem}ated`);
    push(`${stem}ating`);
    if (w.endsWith('le') && w.length >= 4) {
      push(`${w.slice(0, -1)}y`); // simple -> simply
    }
    if (w.endsWith('ie') && w.length >= 3) {
      push(`${w.slice(0, -2)}ying`); // tie -> tying
    }
  }

  // Trailing -y: disparity -> disparities, study -> studied, primary -> primarily
  if (w.endsWith('y') && w.length >= 3) {
    const stem = w.slice(0, -1);
    push(`${stem}ies`);
    push(`${stem}ied`);
    push(`${stem}ily`);
    push(`${stem}ier`);
    push(`${stem}iest`);
  }

  // Trailing -ic: strategic -> strategically
  if (w.endsWith('ic') && w.length >= 4) {
    push(`${w}ally`);
  }

  // CVC doubled final consonant: stop -> stopped/stopping, plan -> planned/planning
  if (w.length >= 3 && /[aeiou][bcdfghlmnprtvz]$/.test(w)) {
    const last = w[w.length - 1];
    push(`${w}${last}ed`);
    push(`${w}${last}ing`);
    push(`${w}${last}er`);
  }

  // Reverse lemmatization in case targetWord itself was stored in inflected form (e.g., constraints -> constraint)
  for (const lemma of generateInflectionCandidates(w)) {
    push(lemma);
    push(`${lemma}s`);
    push(`${lemma}es`);
    push(`${lemma}ed`);
    push(`${lemma}ing`);
    if (lemma.endsWith('e') && lemma.length >= 3) {
      push(`${lemma.slice(0, -1)}ing`);
      push(`${lemma.slice(0, -1)}ed`);
    }
    if (lemma.endsWith('y') && lemma.length >= 3) {
      push(`${lemma.slice(0, -1)}ies`);
      push(`${lemma.slice(0, -1)}ied`);
    }
  }

  return out;
}

function matchPatternInSentence(
  originalSentence: string,
  normalizedSentence: string,
  patternSource: string,
): { before: string; matched: string; after: string } | null {
  const re = new RegExp(`(?<![A-Za-z0-9])${patternSource}(?![A-Za-z0-9])`, 'i');
  const m = re.exec(normalizedSentence);
  if (!m || m.index === undefined) return null;
  const start = m.index;
  const end = start + m[0].length;
  return {
    before: originalSentence.slice(0, start),
    matched: originalSentence.slice(start, end),
    after: originalSentence.slice(end),
  };
}

/**
 * 在原句中精确定位目标词（支持精确匹配、多词短语及常见英文屈折变化如 -s/-es/-ed/-ing/-d/-ly、去 e、y->ies/ied、oblige/obligates），
 * 拆分为 { before, matched, after } 供挖空填空复习使用。
 */
export function splitSentenceForCloze(
  sentence: string,
  targetWord: string,
): { before: string; matched: string; after: string } | null {
  if (!sentence || !targetWord) return null;
  const rawTarget = targetWord.trim().replace(/[’‘]/g, "'");
  if (!rawTarget) return null;

  // Replace curly apostrophes 1-to-1 so character offsets remain identical to `sentence`
  const normSentence = sentence.replace(/[’‘]/g, "'");

  // 1. Exact phrase/word match first (flexible spaces)
  const exactPattern = escapeRegExp(rawTarget).replace(/\s+/g, '\\s+');
  const exactHit = matchPatternInSentence(sentence, normSentence, exactPattern);
  if (exactHit) return exactHit;

  // 2. Single-word or hyphenated word inflections
  if (!/\s/.test(rawTarget)) {
    const hyphenMatch = rawTarget.match(/^([A-Za-z0-9'-]+-)([A-Za-z]{2,})$/);
    if (hyphenMatch) {
      const [, prefix, tail] = hyphenMatch;
      const tailVariants = buildSingleWordClozeVariants(tail).sort((a, b) => b.length - a.length);
      const pattern = `${escapeRegExp(prefix)}(?:${tailVariants.map(escapeRegExp).join('|')})`;
      return matchPatternInSentence(sentence, normSentence, pattern);
    }

    const variants = buildSingleWordClozeVariants(rawTarget).sort((a, b) => b.length - a.length);
    if (variants.length > 0) {
      const pattern = `(?:${variants.map(escapeRegExp).join('|')})`;
      const hit = matchPatternInSentence(sentence, normSentence, pattern);
      if (hit) return hit;
    }
    return null;
  }

  // 3. Multi-word phrase: allow inflecting last word (e.g. "fixed asset" -> "fixed assets")
  // or first word (e.g. "refer to" -> "refers to", "lead to" -> "leading to")
  const parts = rawTarget.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const headJoined = parts.slice(0, -1).map(escapeRegExp).join('\\s+');
    const lastVariants = buildSingleWordClozeVariants(parts[parts.length - 1]).sort(
      (a, b) => b.length - a.length,
    );
    if (lastVariants.length > 0) {
      const tailPattern = `${headJoined}\\s+(?:${lastVariants.map(escapeRegExp).join('|')})`;
      const tailHit = matchPatternInSentence(sentence, normSentence, tailPattern);
      if (tailHit) return tailHit;
    }

    const firstVariants = buildSingleWordClozeVariants(parts[0]).sort(
      (a, b) => b.length - a.length,
    );
    const restJoined = parts.slice(1).map(escapeRegExp).join('\\s+');
    if (firstVariants.length > 0) {
      const headPattern = `(?:${firstVariants.map(escapeRegExp).join('|')})\\s+${restJoined}`;
      const headHit = matchPatternInSentence(sentence, normSentence, headPattern);
      if (headHit) return headHit;
    }
  }

  return null;
}

function isUsableClozeSentence(raw: string, minWords: number): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed) return false;
  if (/:\s*$/.test(trimmed)) return false;
  return countWordsInText(trimmed) >= minWords;
}

/**
 * 为一张单词卡挑选最佳挖空例句：
 * 1) card.context（需 >= 6 词、非冒号截断、且命中 splitSentenceForCloze）
 * 2) card.ai_cache?.synonym_card?.items 中匹配的例句（优先 is_target）
 * 3) card.ai_cache?.example_en
 * 全部缺失则返回 null
 */
export function resolveBestClozeSentence(
  card: VocabEntry,
): { sentence: string; before: string; matched: string; after: string } | null {
  const targetWord = (card?.word || '').trim();
  if (!targetWord) return null;

  const ctx = (card.context || '').trim();
  if (isUsableClozeSentence(ctx, 6)) {
    const hit = splitSentenceForCloze(ctx, targetWord);
    if (hit) {
      return { sentence: ctx, ...hit };
    }
  }

  const synItems = card.ai_cache?.synonym_card?.items ?? [];
  if (synItems.length > 0) {
    const targetKey = normalizeWordKey(targetWord);
    const orderedItems = [
      ...synItems.filter(
        (item) => item.is_target === true || normalizeWordKey(item.word) === targetKey,
      ),
      ...synItems.filter(
        (item) => !(item.is_target === true || normalizeWordKey(item.word) === targetKey),
      ),
    ];
    for (const item of orderedItems) {
      const sent = (item?.sentence_en || '').trim();
      if (!isUsableClozeSentence(sent, 4)) continue;
      const directHit = splitSentenceForCloze(sent, targetWord);
      if (directHit) {
        return { sentence: sent, ...directHit };
      }
      if (
        (item.is_target || normalizeWordKey(item.word) === targetKey) &&
        item.form_in_sentence?.trim()
      ) {
        const formHit = splitSentenceForCloze(sent, item.form_in_sentence.trim());
        if (formHit) {
          return { sentence: sent, ...formHit };
        }
      }
    }
  }

  const exampleEn = (card.ai_cache?.example_en || '').trim();
  if (isUsableClozeSentence(exampleEn, 4)) {
    const exHit = splitSentenceForCloze(exampleEn, targetWord);
    if (exHit) {
      return { sentence: exampleEn, ...exHit };
    }
  }

  return null;
}

type PosBucket = 'n' | 'v' | 'adj' | 'adv' | 'phrase' | 'other';

function normalizePosBucket(rawPos: string | undefined, word: string): PosBucket {
  if (/\s/.test((word || '').trim())) return 'phrase';
  const p = (rawPos || '').trim().toLowerCase();
  if (!p) return 'other';
  if (p.includes('短语') || p.includes('phr')) return 'phrase';
  if (/^(?:adv|adverb)\b/.test(p) || p.startsWith('adv.')) return 'adv';
  if (/^(?:adj|adjective)\b/.test(p) || p.startsWith('adj.')) return 'adj';
  if (/^(?:v|vt|vi|verb)\b/.test(p) || p.startsWith('v.')) return 'v';
  if (/^(?:n|noun)\b/.test(p) || p.startsWith('n.')) return 'n';
  return 'other';
}

const ACADEMIC_CLOZE_FALLBACKS: Record<PosBucket, readonly string[]> = {
  n: [
    'initiative',
    'constraint',
    'incentive',
    'benchmark',
    'capability',
    'allocation',
    'compliance',
    'framework',
    'liability',
    'efficiency',
    'diversification',
    'stakeholder',
  ],
  v: [
    'mitigate',
    'allocate',
    'implement',
    'evaluate',
    'regulate',
    'optimize',
    'facilitate',
    'sustain',
    'differentiate',
    'integrate',
    'prevent',
    'utilize',
  ],
  adj: [
    'substantial',
    'feasible',
    'strategic',
    'consistent',
    'vulnerable',
    'transparent',
    'viable',
    'adequate',
    'relevant',
    'distinct',
    'tangible',
    'flexible',
  ],
  adv: [
    'primarily',
    'accurately',
    'significantly',
    'effectively',
    'gradually',
    'substantially',
    'consistently',
    'ultimately',
  ],
  phrase: [
    'supply chain',
    'market share',
    'cost structure',
    'value proposition',
    'brand loyalty',
    'cash flow',
    'risk management',
    'competitive advantage',
  ],
  other: [
    'initiative',
    'mitigate',
    'substantial',
    'primarily',
    'benchmark',
    'evaluate',
    'strategic',
    'compliance',
  ],
};

function hashSeed32(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function deterministicShuffle<T>(items: T[], seedText: string): T[] {
  const arr = [...items];
  let state = hashSeed32(seedText) || 1;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * 为挖空题生成确定性选项列表（目标词 + count-1 个同科目/同词性合理干扰项，排除近义词与自身，词库不足时启用学术词兜底池）
 */
export function buildClozeOptions(
  target: VocabEntry,
  allWords: VocabEntry[],
  count = 4,
): string[] {
  const targetWord = (target?.word || '').trim();
  if (!targetWord) return [];
  const desired = Math.max(2, Math.floor(count || 4));
  const targetKey = normalizeWordKey(targetWord);
  const targetSubject = normalizeSubject(target.subject);
  const targetPos = normalizePosBucket(target.pos || target.ai_cache?.pos, targetWord);
  const targetIsPhrase = /\s/.test(targetWord);

  const excluded = new Set<string>([targetKey]);
  for (const syn of target.ai_cache?.synonyms ?? []) {
    const k = normalizeWordKey(syn);
    if (k) excluded.add(k);
  }
  for (const item of target.ai_cache?.synonym_card?.items ?? []) {
    const k = normalizeWordKey(item.word);
    if (k) excluded.add(k);
  }

  const seedBase = `${target.id || ''}|${targetKey}`;

  // Partition candidate distractors from allWords into relevance tiers
  const tier1: string[] = []; // same subject + same POS
  const tier2: string[] = []; // same POS (or same phrase shape)
  const tier3: string[] = []; // same subject
  const tier4: string[] = []; // other words
  const seenKeys = new Set<string>(excluded);

  for (const w of allWords || []) {
    const text = (w?.word || '').trim();
    const k = normalizeWordKey(text);
    if (!k || seenKeys.has(k)) continue;
    seenKeys.add(k);

    const wSubject = normalizeSubject(w.subject);
    const wPos = normalizePosBucket(w.pos || w.ai_cache?.pos, text);
    const sameSubject = wSubject === targetSubject && targetSubject !== '未分类';
    const samePos = targetPos !== 'other' && wPos === targetPos;
    const sameShape = /\s/.test(text) === targetIsPhrase;

    if (sameSubject && samePos) {
      tier1.push(text);
    } else if (samePos && sameShape) {
      tier2.push(text);
    } else if (sameSubject && sameShape) {
      tier3.push(text);
    } else if (sameShape) {
      tier4.push(text);
    } else {
      tier4.push(text);
    }
  }

  const distractors: string[] = [];
  const pickedKeys = new Set<string>(excluded);
  const pullFrom = (pool: readonly string[], tag: string) => {
    if (distractors.length >= desired - 1 || pool.length === 0) return;
    const ordered = deterministicShuffle([...pool], `${seedBase}|${tag}`);
    for (const candidate of ordered) {
      const k = normalizeWordKey(candidate);
      if (!k || pickedKeys.has(k)) continue;
      pickedKeys.add(k);
      distractors.push(candidate);
      if (distractors.length >= desired - 1) break;
    }
  };

  pullFrom(tier1, 't1');
  pullFrom(tier2, 't2');
  pullFrom(tier3, 't3');
  pullFrom(tier4, 't4');
  pullFrom(ACADEMIC_CLOZE_FALLBACKS[targetPos], 'fb_pos');
  pullFrom(ACADEMIC_CLOZE_FALLBACKS.other, 'fb_other');
  pullFrom(ACADEMIC_CLOZE_FALLBACKS.n, 'fb_n');

  const combined = [targetWord, ...distractors.slice(0, desired - 1)];
  return deterministicShuffle(combined, `${seedBase}|final`);
}

export interface VocabFilterOptions {
  status: VocabStatus;
  subject: 'ALL' | SubjectCode;
  search: string;
  sortBy: 'added_desc' | 'lookup_desc';
}

export function filterAndSortVocab(
  words: VocabEntry[],
  options: VocabFilterOptions,
): VocabEntry[] {
  const q = options.search.trim().toLowerCase();
  const filtered = words.filter((w) => {
    if (w.status !== options.status) return false;
    if (options.subject !== 'ALL' && w.subject !== options.subject) return false;
    if (q) {
      const hay = `${w.word} ${w.meaning_zh} ${w.context} ${w.source}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    if (options.sortBy === 'lookup_desc') {
      if (b.lookup_count !== a.lookup_count) return b.lookup_count - a.lookup_count;
    }
    return b.added_at.localeCompare(a.added_at);
  });
}

/**
 * 自动导出 exports/单词库.md（给 Obsidian / Anki 使用）
 * 格式：表格（单词｜中文｜原句｜科目｜状态）
 */
export function exportVocabToMarkdown(words: VocabEntry[]): string {
  const escapeCell = (val: string) =>
    (val || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

  const header = [
    '# Joel Study Hub 单词库',
    '',
    `> 共 ${words.length} 词 · 学习中 ${words.filter((w) => w.status === 'learning').length} · 已学会 ${words.filter((w) => w.status === 'learned').length}`,
    '',
    '| 单词 | 中文 | 原句 | 科目 | 状态 |',
    '| --- | --- | --- | --- | --- |',
  ];

  const rows = words.map((w) => {
    const statusLabel = w.status === 'learned' ? '已学会' : '学习中';
    return `| ${escapeCell(w.word)} | ${escapeCell(w.meaning_zh)} | ${escapeCell(w.context)} | ${escapeCell(w.subject)} | ${statusLabel} |`;
  });

  return [...header, ...rows, ''].join('\n');
}
