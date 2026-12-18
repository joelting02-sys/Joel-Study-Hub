/**
 * 页面级 AI 预译、多词名词短语识别与永久本地缓存逻辑（纯 TS，可被前端与 node:test 共用）
 */

import type {
  GrammarSlotRole,
  LookupResult,
  PageBlockAnalysis,
  PagePhraseAnnotation,
  PageWordAnnotation,
  SentenceSkeleton,
  SentenceSkeletonChunk,
} from '../types/studyhub';
import { cleanToken, extractSentenceAt } from './textTokenize';
import {
  hashSentence,
  isCorruptedTranslationText,
  type StorageLike,
} from './translationCache';
import { normalizeWordKey } from './vocabLogic';

const SENTENCE_STARTER_STOP_WORDS = new Set([
  'the', 'a', 'an', 'which', 'what', 'when', 'where', 'why', 'how', 'within', 'in', 'on', 'at',
  'by', 'for', 'with', 'from', 'to', 'if', 'while', 'after', 'before', 'although', 'because',
  'however', 'therefore', 'this', 'that', 'these', 'those', 'it', 'they', 'we', 'he', 'she',
  'you', 'i', 'all', 'some', 'many', 'most', 'each', 'every', 'both', 'no', 'not', 'only',
  'also', 'such', 'during', 'under', 'over', 'between', 'among', 'through', 'into', 'as', 'is',
  'are', 'was', 'were', 'does', 'do', 'did', 'can', 'could', 'will', 'would', 'should', 'may',
  'might', 'must', 'consider', 'identify', 'recall', 'distinguish', 'think', 'focus', 'true',
  'false',
]);

export function normalizeAnalysisText(text: string): string {
  return (text || '')
    .trim()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ');
}

export function stripBasicMarkdown(text: string): string {
  return (text || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/__(?!_)([^_]+?)__(?!_)/g, '$1')
    .replace(/(\*\*|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasAnalyzableEnglish(text: string): boolean {
  return /[A-Za-z]{2,}/.test(text || '');
}

const ULTRA_TRIVIAL_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'as', 'is', 'am',
  'are', 'was', 'were', 'be', 'it', 'its', 'he', 'him', 'his', 'she', 'her', 'we', 'us', 'our',
  'you', 'your', 'they', 'them', 'their', 'my', 'me', 'this', 'that', 'these', 'those',
]);

export function isUltraTrivialStopWord(raw: string): boolean {
  const cleaned = (cleanToken(raw) || raw || '').trim().toLowerCase();
  return !cleaned || ULTRA_TRIVIAL_STOP_WORDS.has(cleaned);
}

export function extractBlockTargetWords(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const matches = (text || '').match(/[A-Za-z][A-Za-z0-9'’-]*/g) || [];
  for (const raw of matches) {
    const cleaned = cleanToken(raw);
    const asciiLetters = (cleaned.match(/[A-Za-z]/g) || []).length;
    if (asciiLetters < 2) continue;
    const lower = cleaned.toLowerCase();
    if (ULTRA_TRIVIAL_STOP_WORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= 48) break;
  }
  return out;
}

export function chunkBlocksForPageAnalysis<T extends { raw: string }>(
  items: T[],
  maxCharsPerBatch = 260,
  maxBlocksPerBatch = 2,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  for (const item of items) {
    const len = item.raw.length;
    if (
      current.length > 0 &&
      (current.length >= maxBlocksPerBatch || currentChars + len > maxCharsPerBatch)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += len;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function pageAnalysisCacheKey(model: string, text: string): string {
  return `v2|${(model || '').trim()}|${hashSentence(normalizeAnalysisText(text))}`;
}

const ALLOWED_CONJUNCTION_PHRASES = new Set([
  'research and development',
  'mergers and acquisitions',
  'profit and loss',
  'supply and demand',
  'terms and conditions',
  'trial and error',
  'goods and services',
  'pros and cons',
  'cause and effect',
  'assets and liabilities',
  'income and expenditure',
  'health and safety',
  'rules and regulations',
  'hardware and software',
  'research and innovation',
  'sales and marketing',
  'risk and return',
]);

/**
 * Reject AI-extracted phrases that accidentally merge two separate concepts with "and" or "or"
 * (e.g., "Leasing and Hire Purchase"), except well-known fixed pairs in ALLOWED_CONJUNCTION_PHRASES.
 */
export function isConjunctionMergedPhrase(phrase: string): boolean {
  const norm = normalizeAnalysisText(phrase).toLowerCase();
  if (!norm) return false;
  if (!/\b(?:and|or)\b/i.test(norm)) return false;
  return !ALLOWED_CONJUNCTION_PHRASES.has(norm);
}

function normalizePhraseCompareKey(raw: string): string {
  return normalizeAnalysisText(raw)
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/['’]s$/i, '')
    .replace(/['’]+$/g, '')
    .trim();
}

function phraseMatchesSourceText(phrase: string, sourceText: string): boolean {
  const normPhrase = normalizePhraseCompareKey(phrase);
  if (!normPhrase || !/\s/.test(normPhrase)) return false;
  const wordCount = normPhrase.split(/\s+/).length;
  if (wordCount < 2 || wordCount > 6) return false;

  const normSource = normalizeAnalysisText(sourceText).toLowerCase().replace(/[–—]/g, '-');
  const escaped = normPhrase
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const regex = new RegExp(`(?<![a-z0-9])${escaped}(?:'s|'|es|s)?(?![a-z0-9])`, 'i');
  return regex.test(normSource);
}

/**
 * 保守的本地专有名词短语识别（用于 AI 返回前 / 离线时 0ms 即时把 Porter's Five Forces 等并组）
 */
export function extractLocalProperNounPhrases(text: string): string[] {
  const cleaned = stripBasicMarkdown(text);
  if (!cleaned) return [];

  const allWords = cleaned.match(/[A-Za-z]+(?:['’][A-Za-z]+)?/g) || [];
  if (allWords.length >= 4) {
    const upperStartCount = allWords.filter((w) => /^[A-Z]/.test(w)).length;
    if (upperStartCount / allWords.length > 0.65) {
      return [];
    }
  }

  const results: string[] = [];
  const seen = new Set<string>();

  const sentenceChunks = cleaned.split(/(?<!\b(?:Dr|Mr|Ms|Mrs|Prof|Sdn|Bhd|e\.g|i\.e)\.)(?<=[.?!\n])\s+/);
  for (const chunk of sentenceChunks) {
    const tokens = chunk.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length) {
      const run: string[] = [];
      let j = i;
      while (j < tokens.length && run.length < 5) {
        const rawTok = tokens[j];
        const rawNoLead = rawTok.replace(/^[(["“'‘]+|[)"”'’,!?;:]+$/g, '');
        const isAbbrevTitle = /^(Dr|Mr|Ms|Mrs|Prof|Sdn|Bhd)\.$/i.test(rawNoLead);
        const trimmedTok = isAbbrevTitle
          ? rawNoLead
          : rawTok.replace(/^[(["“'‘]+|[)"”'’.,!?;:]+$/g, '');
        if (!trimmedTok) break;
        const isProperTok =
          /^(?:[A-Z][A-Za-z0-9-]*\.?(?:['’]s|['’])?|[A-Z]{2,})$/.test(trimmedTok) &&
          !/^[IVX]+$/.test(trimmedTok);
        if (!isProperTok) break;
        run.push(trimmedTok);
        // 如果原 token 末尾带句末或逗号分隔符，在这里断开短语
        if (/[,;:.!?]$/.test(rawTok) && !isAbbrevTitle) {
          j++;
          break;
        }
        j++;
      }

      if (i === 0 && run.length > 0) {
        while (run.length > 0) {
          const firstKey = cleanToken(run[0]).toLowerCase();
          if (SENTENCE_STARTER_STOP_WORDS.has(firstKey)) {
            run.shift();
          } else {
            break;
          }
        }
      }

      if (run.length >= 2) {
        const phrase = run.join(' ');
        const norm = normalizePhraseCompareKey(phrase);
        if (!seen.has(norm)) {
          seen.add(norm);
          results.push(phrase);
        }
      }

      i = Math.max(i + 1, j);
    }
  }

  return results;
}

function sanitizeAnnotationList(
  items: string[] | undefined,
  excluded: string[],
  limit = 4,
): string[] {
  const blocked = new Set(excluded.map((x) => x.trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  for (const item of items || []) {
    const trimmed = (item || '').trim();
    if (!trimmed || isCorruptedTranslationText(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (blocked.has(lower)) continue;
    if (!out.some((x) => x.toLowerCase() === lower)) {
      out.push(trimmed);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export const SKELETON_ROLE_META: Record<
  GrammarSlotRole,
  { shortLabel: string; chipClass: string; dim?: boolean }
> = {
  subject: {
    shortLabel: '主语',
    chipClass:
      'bg-blue-50/90 text-blue-800 border-blue-200/80 dark:bg-blue-950/45 dark:text-blue-200 dark:border-blue-800/60',
  },
  aux: {
    shortLabel: '助动',
    chipClass:
      'bg-amber-50/90 text-amber-800 border-amber-200/80 dark:bg-amber-950/45 dark:text-amber-200 dark:border-amber-800/60',
  },
  verb: {
    shortLabel: '谓语',
    chipClass:
      'bg-emerald-50/90 text-emerald-800 border-emerald-200/80 dark:bg-emerald-950/45 dark:text-emerald-200 dark:border-emerald-800/60',
  },
  object: {
    shortLabel: '宾/补',
    chipClass:
      'bg-violet-50/90 text-violet-800 border-violet-200/80 dark:bg-violet-950/45 dark:text-violet-200 dark:border-violet-800/60',
  },
  modifier: {
    shortLabel: '修饰',
    chipClass:
      'bg-slate-100/80 text-slate-600 border-slate-200/80 dark:bg-slate-800/70 dark:text-slate-300 dark:border-slate-700/80',
    dim: true,
  },
  connector: {
    shortLabel: '连接',
    chipClass:
      'bg-rose-50/90 text-rose-800 border-rose-200/80 dark:bg-rose-950/45 dark:text-rose-200 dark:border-rose-800/60',
  },
};

const VALID_SKELETON_ROLES = new Set<GrammarSlotRole>([
  'subject',
  'verb',
  'object',
  'modifier',
  'connector',
  'aux',
]);

const AUX_WORDS = new Set([
  'is', 'are', 'was', 'were', 'am', 'be', 'been', 'being',
  'do', 'does', 'did',
  'have', 'has', 'had',
  'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
]);

const PRE_VERB_ADVERBS = new Set([
  'not', "n't", 'never', 'always', 'often', 'usually', 'typically', 'primarily', 'mainly',
  'mostly', 'generally', 'commonly', 'frequently', 'rarely', 'seldom', 'also', 'already',
  'still', 'only', 'just', 'directly', 'indirectly', 'effectively', 'accurately', 'largely',
  'specifically', 'significantly', 'strongly', 'heavily', 'actively', 'gradually', 'rapidly',
  'quickly', 'effectively', 'easily', 'clearly', 'essentially', 'ultimately', 'further',
  'potentially', 'actually', 'typically', 'frequently', 'continuously', 'consistently',
]);

const DETERMINER_OR_PREP = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'its', 'our',
  'their', 'some', 'any', 'each', 'every', 'no', 'many', 'much', 'most', 'few', 'several',
  'both', 'all', 'other', 'another', 'such',
  'of', 'in', 'on', 'at', 'to', 'for', 'with', 'without', 'by', 'from', 'into', 'onto',
  'through', 'during', 'under', 'over', 'between', 'among', 'across', 'within', 'about',
  'against', 'toward', 'towards', 'upon', 'per', 'as',
]);

const COMMON_ACADEMIC_VERB_STEMS = new Set([
  'refer', 'define', 'describe', 'explain', 'represent', 'reflect', 'prevent', 'address',
  'reduce', 'increase', 'improve', 'enhance', 'utilize', 'utilise', 'use', 'apply',
  'introduce', 'collect', 'earn', 'create', 'provide', 'offer', 'allow', 'enable', 'require',
  'involve', 'include', 'contain', 'consist', 'focus', 'rely', 'depend', 'lead', 'result',
  'cause', 'affect', 'influence', 'determine', 'measure', 'evaluate', 'assess', 'analyze',
  'analyse', 'compare', 'contrast', 'distinguish', 'identify', 'ensure', 'maintain', 'sustain',
  'achieve', 'support', 'manage', 'control', 'monitor', 'track', 'handle', 'process',
  'integrate', 'connect', 'link', 'transfer', 'exchange', 'share', 'distribute', 'allocate',
  'invest', 'finance', 'lease', 'purchase', 'buy', 'sell', 'pay', 'cost', 'generate',
  'produce', 'manufacture', 'deliver', 'ship', 'operate', 'function', 'perform', 'compete',
  'enter', 'exit', 'expand', 'diversify', 'grow', 'decline', 'shift', 'change', 'transform',
  'adapt', 'adopt', 'implement', 'execute', 'develop', 'design', 'build', 'establish', 'form',
  'own', 'hold', 'bear', 'face', 'limit', 'restrict', 'constrain', 'minimize', 'maximize',
  'optimize', 'protect', 'secure', 'store', 'retrieve', 'transmit', 'communicate',
  'collaborate', 'negotiate', 'persuade', 'motivate', 'train', 'recruit', 'hire', 'retain',
  'satisfy', 'target', 'segment', 'position', 'price', 'promote', 'market', 'launch',
  'innovate', 'disrupt', 'automate', 'streamline', 'outsource', 'centralize', 'decentralize',
  'delegate', 'coordinate', 'standardize', 'comply', 'regulate', 'govern', 'report', 'record',
  'calculate', 'estimate', 'predict', 'forecast', 'plan', 'prioritize', 'balance', 'align',
  'mitigate', 'eliminate', 'overcome', 'solve', 'resolve', 'convert', 'combine', 'merge',
  'acquire', 'partner', 'borrow', 'lend', 'owe', 'repay', 'depreciate', 'amortize', 'value',
  'review', 'check', 'confirm', 'verify', 'demonstrate', 'illustrate', 'indicate', 'suggest',
  'show', 'prove', 'mean', 'imply', 'state', 'argue', 'claim', 'assume', 'expect', 'consider',
  'regard', 'view', 'treat', 'see', 'make', 'take', 'give', 'get', 'keep', 'become', 'remain',
  'seem', 'appear', 'tend', 'help', 'work', 'run', 'start', 'begin', 'continue', 'stop',
  'fail', 'succeed', 'win', 'lose', 'choose', 'select', 'decide', 'prefer', 'seek', 'aim',
  'strive', 'want', 'need', 'lack', 'lower', 'raise', 'switch', 'disrupt', 'oblige', 'obligate',
  'concentrate', 'encourage', 'discourage', 'attract', 'occur', 'exist', 'differ', 'vary',
  'depend', 'belong', 'exceed', 'decline', 'rise', 'fall', 'drop', 'boost', 'strengthen',
  'weaken', 'undermine', 'facilitate', 'accelerate', 'trigger', 'drive', 'shape', 'serve',
  'operate', 'cover', 'span', 'carry', 'bring', 'put', 'set', 'place', 'turn', 'move',
  'end', 'expose', 'open', 'close', 'finish', 'sign', 'send', 'submit', 'write', 'speak',
  'assign', 'license', 'certify', 'register', 'classify', 'organize', 'organise', 'found',
  'list', 'quote', 'fund', 'back', 'tailor', 'customize', 'customise', 'dedicate', 'isolate',
  'authorize', 'authorise', 'approve', 'validate', 'project', 'retain',
]);

const PRENOMINAL_ED_ADJECTIVES = new Set([
  'limited', 'unlimited', 'customized', 'customised', 'dedicated', 'isolated', 'integrated',
  'registered', 'structured', 'detailed', 'planned', 'fixed', 'paid', 'unpaid', 'salaried',
  'closed', 'shared', 'written', 'spoken', 'related', 'unrelated', 'combined', 'expected',
  'required', 'certified', 'licensed', 'preferred', 'centralized', 'decentralized',
  'standardized', 'automated', 'specialized', 'established', 'listed', 'quoted', 'balanced',
  'extended', 'reduced', 'increased', 'advanced', 'improved', 'refined', 'targeted',
  'perceived', 'measured', 'verified', 'validated', 'approved', 'authorized', 'funded',
  'backed', 'owned', 'controlled', 'managed', 'operated', 'protected', 'secured',
  'invested', 'borrowed', 'retained', 'earned', 'projected', 'estimated', 'forecasted',
]);

const POSTMOD_FOLLOW_PREPS = new Set([
  'to', 'by', 'in', 'for', 'with', 'on', 'from', 'at', 'as', 'into', 'under', 'through',
  'between', 'among', 'around', 'across', 'within', 'about', 'of', 'against', 'over',
]);

const IRREGULAR_PAST_VERBS = new Set([
  'became', 'began', 'bought', 'brought', 'built', 'chose', 'came', 'dealt', 'drew', 'drove',
  'fell', 'felt', 'found', 'gave', 'grew', 'held', 'kept', 'knew', 'led', 'left', 'lent',
  'lost', 'made', 'meant', 'met', 'paid', 'ran', 'rose', 'saw', 'sent', 'sold', 'sought',
  'spent', 'spoke', 'stood', 'taught', 'thought', 'took', 'understood', 'undertook', 'went',
  'withdrew', 'won', 'wrote',
]);

const POSTMOD_PARTICIPLE_STARTERS = new Set([
  'designed', 'used', 'based', 'associated', 'related', 'relating', 'focused', 'aimed',
  'intended', 'required', 'located', 'involved', 'provided', 'offered', 'created',
  'developed', 'built', 'known', 'referred', 'working', 'operating', 'dealing', 'involving',
  'containing', 'requiring', 'including', 'arising', 'resulting', 'leading', 'offering',
  'providing', 'targeting', 'serving', 'seeking', 'facing', 'caused', 'driven', 'owned',
  'managed', 'held', 'issued', 'produced', 'manufactured', 'funded', 'backed', 'tailored',
  'addressed', 'sent', 'submitted', 'signed', 'written', 'allocated', 'assigned', 'linked',
  'connected', 'applied', 'adopted', 'implemented', 'classified', 'structured', 'established',
  'founded', 'regulated', 'governed', 'delivered', 'shipped', 'stored', 'collected',
  'shared', 'financed', 'supported', 'selected', 'chosen', 'named', 'called', 'termed',
  'defined', 'licensed', 'certified', 'registered', 'compared', 'combined',
]);

const REPORTING_VERBS_FOR_THAT = new Set([
  'ensure', 'ensures', 'ensured', 'show', 'shows', 'showed', 'indicate', 'indicates',
  'indicated', 'suggest', 'suggests', 'suggested', 'mean', 'means', 'meant', 'state',
  'states', 'stated', 'believe', 'believes', 'believed', 'assume', 'assumes', 'assumed',
  'argue', 'argues', 'argued', 'note', 'notes', 'noted', 'confirm', 'confirms', 'confirmed',
  'demonstrate', 'demonstrates', 'demonstrated', 'imply', 'implies', 'implied', 'reveal',
  'reveals', 'revealed', 'explain', 'explains', 'explained', 'prove', 'proves', 'proved',
  'recognize', 'recognizes', 'realize', 'realizes', 'find', 'finds', 'found', 'require',
  'requires', 'required', 'expect', 'expects', 'expected', 'guarantee', 'guarantees',
]);

type SkeletonFeature =
  | 'contrast'
  | 'definition'
  | 'participle_adv'
  | 'postmod'
  | 'relative'
  | 'adverbial'
  | 'noun_clause'
  | 'passive'
  | 'opener';

function cleanWordForVerbCheck(tok: string): string {
  return tok.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, '').toLowerCase();
}

function isLikelyMainVerbToken(rawTok: string, prevLower?: string): boolean {
  const w = cleanWordForVerbCheck(rawTok);
  if (!w || w.length < 2) return false;
  if (AUX_WORDS.has(w) || PRE_VERB_ADVERBS.has(w) || DETERMINER_OR_PREP.has(w)) return false;
  if (prevLower && (DETERMINER_OR_PREP.has(prevLower) || prevLower === 'to')) {
    return false;
  }
  if (COMMON_ACADEMIC_VERB_STEMS.has(w) || IRREGULAR_PAST_VERBS.has(w)) return true;
  if (w.endsWith('s') && !w.endsWith('ss') && COMMON_ACADEMIC_VERB_STEMS.has(w.slice(0, -1))) {
    return true;
  }
  if (w.endsWith('es') && COMMON_ACADEMIC_VERB_STEMS.has(w.slice(0, -2))) {
    return true;
  }
  if (w.endsWith('ies') && COMMON_ACADEMIC_VERB_STEMS.has(`${w.slice(0, -3)}y`)) {
    return true;
  }
  if (w.endsWith('ed') && w.length >= 4) {
    const stem = w.slice(0, -2);
    if (
      COMMON_ACADEMIC_VERB_STEMS.has(stem) ||
      COMMON_ACADEMIC_VERB_STEMS.has(`${stem}e`) ||
      (w.endsWith('ied') && COMMON_ACADEMIC_VERB_STEMS.has(`${w.slice(0, -3)}y`))
    ) {
      return true;
    }
  }
  if (/(?:izes?|ises?|ates?|ifies?|ized|ised|ated|ified)$/.test(w)) {
    return true;
  }
  return false;
}

function isPastParticipleLike(rawTok: string): boolean {
  const w = cleanWordForVerbCheck(rawTok);
  if (!w || w.length < 3) return false;
  if (
    w === 'known' ||
    w === 'shown' ||
    w === 'built' ||
    w === 'made' ||
    w === 'paid' ||
    w === 'held' ||
    w === 'sold' ||
    w === 'given' ||
    w === 'taken' ||
    w === 'driven' ||
    w === 'written' ||
    w === 'chosen' ||
    w === 'seen' ||
    w === 'done' ||
    w === 'run' ||
    w === 'set' ||
    w === 'put' ||
    w === 'led' ||
    w === 'found' ||
    w === 'kept' ||
    w === 'sent' ||
    w === 'spent' ||
    w === 'meant'
  ) {
    return true;
  }
  return w.endsWith('ed') && w.length >= 4;
}

function splitTrailingPrepModifier(
  objectText: string,
  features: Set<SkeletonFeature>,
): SentenceSkeletonChunk[] {
  const trimmed = objectText.trim();
  if (!trimmed) return [];
  const words = trimmed.split(/\s+/);
  if (words.length < 5) {
    return [{ text: trimmed, role: 'object' }];
  }
  const trailingPrepRe =
    /\s+((?:in|for|during|under|within|across|over|after|before|through|at|on|every)\s+(?:a|an|the|this|that|each|every|its|their|our|economic|global|long-term|short-term|fixed|final|digital|daily|weekly|monthly|quarterly|annual|recent|modern|competitive)\b.+)$/i;
  const m = trimmed.match(trailingPrepRe);
  if (m && m.index !== undefined && m.index >= 4) {
    const head = trimmed.slice(0, m.index).trim();
    const tail = m[1].trim();
    if (head.split(/\s+/).length >= 2 && tail.split(/\s+/).length >= 2) {
      if (/\b(?:of|for|in|with)\s+[a-z]+ing\b/i.test(tail)) {
        features.add('postmod');
      }
      return [
        { text: head, role: 'object' },
        { text: tail, role: 'modifier' },
      ];
    }
  }
  return [{ text: trimmed, role: 'object' }];
}

function sliceMainClauseSvo(
  clause: string,
  features: Set<SkeletonFeature>,
): SentenceSkeletonChunk[] {
  const trimmed = clause.trim();
  if (!trimmed) return [];

  // Academic definition phrasing check
  if (
    /\b(?:refers\s+(?:primarily\s+)?to|is\s+(?:commonly\s+|generally\s+|often\s+)?defined\s+as|is\s+known\s+as|consists\s+of)\b/i.test(
      trimmed,
    )
  ) {
    features.add('definition');
  }

  const tokens = trimmed.split(/\s+/);
  if (tokens.length <= 2) {
    return [{ text: trimmed, role: 'subject' }];
  }

  // Handle Wh-question inversion: e.g. "Which of Porter's Five Forces is this initiative primarily designed to address"
  const firstLower = cleanWordForVerbCheck(tokens[0]);
  if (['which', 'what', 'how', 'why'].includes(firstLower)) {
    const auxIdx = tokens.findIndex(
      (tok, i) => i >= 1 && i <= 8 && AUX_WORDS.has(cleanWordForVerbCheck(tok)),
    );
    if (auxIdx >= 1 && auxIdx < tokens.length - 1) {
      // Look for a verb/participle after aux + subject NP
      let mainVerbIdx = -1;
      for (let k = auxIdx + 2; k < tokens.length; k++) {
        const prevL = cleanWordForVerbCheck(tokens[k - 1]);
        const curL = cleanWordForVerbCheck(tokens[k]);
        if (
          isLikelyMainVerbToken(tokens[k], prevL) ||
          isPastParticipleLike(tokens[k]) ||
          (curL.endsWith('ing') && curL.length >= 5)
        ) {
          mainVerbIdx = k;
          break;
        }
      }
      if (mainVerbIdx > auxIdx + 1) {
        let verbStart = mainVerbIdx;
        while (
          verbStart > auxIdx + 1 &&
          PRE_VERB_ADVERBS.has(cleanWordForVerbCheck(tokens[verbStart - 1]))
        ) {
          verbStart -= 1;
        }
        let verbEnd = mainVerbIdx;
        // Extend infinitive complement like "designed to address"
        if (
          verbEnd + 2 < tokens.length &&
          cleanWordForVerbCheck(tokens[verbEnd + 1]) === 'to'
        ) {
          verbEnd += 2;
        }
        if (
          ['is', 'are', 'was', 'were', 'be', 'been'].includes(
            cleanWordForVerbCheck(tokens[auxIdx]),
          ) &&
          isPastParticipleLike(tokens[mainVerbIdx])
        ) {
          features.add('passive');
        }
        const chunks: SentenceSkeletonChunk[] = [
          { text: tokens.slice(0, auxIdx).join(' '), role: 'object' },
          { text: tokens[auxIdx], role: 'aux' },
        ];
        const subjTokens = tokens.slice(auxIdx + 1, verbStart);
        if (subjTokens.length > 0) {
          chunks.push({ text: subjTokens.join(' '), role: 'subject' });
        }
        chunks.push({ text: tokens.slice(verbStart, verbEnd + 1).join(' '), role: 'verb' });
        if (verbEnd + 1 < tokens.length) {
          chunks.push(
            ...splitTrailingPrepModifier(tokens.slice(verbEnd + 1).join(' '), features),
          );
        }
        return chunks;
      }
    }
  }

  // Detect embedded subject post-modifier: e.g. "A strategy designed to prevent ... requires capital."
  // or "A formal letter addressed to Dear Sir/Madam must end with ..."
  let embeddedPostmodStart = -1;
  let embeddedPostmodEnd = -1;
  for (let i = 1; i < tokens.length - 2; i++) {
    const w = cleanWordForVerbCheck(tokens[i]);
    const prevW = cleanWordForVerbCheck(tokens[i - 1]);
    const nextW = cleanWordForVerbCheck(tokens[i + 1]);
    if (
      AUX_WORDS.has(prevW) ||
      PRE_VERB_ADVERBS.has(prevW) ||
      DETERMINER_OR_PREP.has(prevW)
    ) {
      continue;
    }
    const isPrenomAdj = PRENOMINAL_ED_ADJECTIVES.has(w);
    const hasPostmodPrep = POSTMOD_FOLLOW_PREPS.has(nextW);
    const isPostmodStarter =
      (POSTMOD_PARTICIPLE_STARTERS.has(w) && (!isPrenomAdj || hasPostmodPrep)) ||
      (w.endsWith('ed') && w.length >= 4 && hasPostmodPrep);
    if (isPostmodStarter) {
      // Check if there is a finite verb or aux later in the clause
      for (let j = i + 2; j < tokens.length; j++) {
        const jw = cleanWordForVerbCheck(tokens[j]);
        const jPrev = cleanWordForVerbCheck(tokens[j - 1]);
        if (jPrev === 'to') continue;
        if (
          (AUX_WORDS.has(jw) && jw !== 'be' && jw !== 'being') ||
          (isLikelyMainVerbToken(tokens[j], jPrev) && !PRENOMINAL_ED_ADJECTIVES.has(jw))
        ) {
          embeddedPostmodStart = i;
          embeddedPostmodEnd = j;
          break;
        }
      }
      if (embeddedPostmodStart !== -1) break;
    }
  }

  if (embeddedPostmodStart !== -1 && embeddedPostmodEnd > embeddedPostmodStart) {
    features.add('postmod');
    const subjHead = tokens.slice(0, embeddedPostmodStart).join(' ');
    const postmodText = tokens.slice(embeddedPostmodStart, embeddedPostmodEnd).join(' ');
    const restText = tokens.slice(embeddedPostmodEnd).join(' ');
    const restChunks = slicePredicateFromVerbStart(restText, features);
    return [
      { text: subjHead, role: 'subject' },
      { text: postmodText, role: 'modifier' },
      ...restChunks,
    ];
  }

  // Imperative sentence starting directly with a verb (e.g. "Compare leasing and hire purchase.")
  if (isLikelyMainVerbToken(tokens[0])) {
    return slicePredicateFromVerbStart(trimmed, features);
  }

  // Standard S + (Aux) + V + O scan:
  // Prioritize modals/auxiliaries & non-prenominal finite verbs over pre-nominal -ed adjectives or earlier -ed participles
  let verbIdx = -1;
  let isAuxHit = false;
  let deferredEdIdx = -1;
  for (let i = 1; i < tokens.length; i++) {
    const w = cleanWordForVerbCheck(tokens[i]);
    const prevW = cleanWordForVerbCheck(tokens[i - 1]);
    if (AUX_WORDS.has(w) && prevW !== 'to' && w !== 'being') {
      verbIdx = i;
      isAuxHit = true;
      break;
    }
    if (isLikelyMainVerbToken(tokens[i], prevW)) {
      if (PRENOMINAL_ED_ADJECTIVES.has(w)) {
        if (deferredEdIdx === -1) deferredEdIdx = i;
        continue;
      }
      if (w.endsWith('ed')) {
        const hasLaterFiniteAux = tokens.slice(i + 1).some((tok, offset) => {
          const tw = cleanWordForVerbCheck(tok);
          const tPrev = cleanWordForVerbCheck(tokens[i + offset]);
          return AUX_WORDS.has(tw) && tw !== 'be' && tw !== 'being' && tPrev !== 'to';
        });
        if (hasLaterFiniteAux) {
          if (deferredEdIdx === -1) deferredEdIdx = i;
          continue;
        }
      }
      verbIdx = i;
      isAuxHit = false;
      break;
    }
  }

  if (verbIdx === -1 && deferredEdIdx !== -1) {
    verbIdx = deferredEdIdx;
    isAuxHit = false;
  }

  // Fallback verb scan for unknown verbs ending in -ed / -s after subject
  if (verbIdx === -1) {
    for (let i = 1; i < tokens.length - 1; i++) {
      const w = cleanWordForVerbCheck(tokens[i]);
      const prevW = cleanWordForVerbCheck(tokens[i - 1]);
      if (
        !DETERMINER_OR_PREP.has(prevW) &&
        prevW !== 'to' &&
        !DETERMINER_OR_PREP.has(w) &&
        !PRE_VERB_ADVERBS.has(w) &&
        !PRENOMINAL_ED_ADJECTIVES.has(w) &&
        w.length >= 4 &&
        (w.endsWith('ed') || (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('is') && !w.endsWith('us')))
      ) {
        verbIdx = i;
        break;
      }
    }
  }

  if (verbIdx === -1) {
    return [{ text: trimmed, role: 'subject' }];
  }

  // Pull pre-verb adverbs (e.g. "rarely switch", "primarily focuses") into the verb phrase
  let subjectEnd = verbIdx;
  while (
    subjectEnd > 1 &&
    PRE_VERB_ADVERBS.has(cleanWordForVerbCheck(tokens[subjectEnd - 1]))
  ) {
    subjectEnd -= 1;
  }

  const subjectTokens = tokens.slice(0, subjectEnd);
  const subjectChunks = splitSubjectPostModifier(subjectTokens.join(' '), features);
  const predicateText = tokens.slice(subjectEnd).join(' ');
  const predicateChunks = slicePredicateFromVerbStart(predicateText, features, isAuxHit);

  return [...subjectChunks, ...predicateChunks];
}

function splitSubjectPostModifier(
  subjectText: string,
  features: Set<SkeletonFeature>,
): SentenceSkeletonChunk[] {
  const trimmed = subjectText.trim();
  if (!trimmed) return [];
  const words = trimmed.split(/\s+/);
  // Only split long noun phrases (5+ words) containing a clear post-modifying "of/in/for/with/between..." phrase
  if (words.length >= 5) {
    const prepIdx = words.findIndex(
      (tok, i) =>
        i >= 2 &&
        i <= words.length - 2 &&
        /^(?:of|in|for|with|from|between|among|under|within)$/i.test(cleanWordForVerbCheck(tok)),
    );
    if (prepIdx >= 2) {
      features.add('postmod');
      return [
        { text: words.slice(0, prepIdx).join(' '), role: 'subject' },
        { text: words.slice(prepIdx).join(' '), role: 'modifier' },
      ];
    }
  }
  return [{ text: trimmed, role: 'subject' }];
}

function slicePredicateFromVerbStart(
  predicateText: string,
  features: Set<SkeletonFeature>,
  startsWithAuxHint = false,
): SentenceSkeletonChunk[] {
  const tokens = predicateText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const chunks: SentenceSkeletonChunk[] = [];
  let idx = 0;

  // Consume leading adverbs before aux/verb
  const leadAdvs: string[] = [];
  while (idx < tokens.length && PRE_VERB_ADVERBS.has(cleanWordForVerbCheck(tokens[idx]))) {
    leadAdvs.push(tokens[idx]);
    idx += 1;
  }
  if (idx >= tokens.length) {
    return [{ text: predicateText.trim(), role: 'verb' }];
  }

  const firstW = cleanWordForVerbCheck(tokens[idx]);
  const isAux = startsWithAuxHint || AUX_WORDS.has(firstW);

  if (isAux) {
    // Gather auxiliary chain (e.g. "may not", "has been", "is primarily", "will be")
    const auxParts: string[] = [...leadAdvs, tokens[idx]];
    idx += 1;
    while (
      idx < tokens.length &&
      (AUX_WORDS.has(cleanWordForVerbCheck(tokens[idx])) ||
        PRE_VERB_ADVERBS.has(cleanWordForVerbCheck(tokens[idx])))
    ) {
      auxParts.push(tokens[idx]);
      idx += 1;
    }

    // Check if next token is a main verb or past participle or V-ing
    const nextW = idx < tokens.length ? cleanWordForVerbCheck(tokens[idx]) : '';
    const hasMainVerbAfterAux =
      idx < tokens.length &&
      (isLikelyMainVerbToken(tokens[idx]) ||
        isPastParticipleLike(tokens[idx]) ||
        (nextW.endsWith('ing') && nextW.length >= 5));

    if (hasMainVerbAfterAux) {
      const hasBeAux = auxParts.some((p) =>
        ['is', 'are', 'was', 'were', 'be', 'been', 'being'].includes(cleanWordForVerbCheck(p)),
      );
      if (hasBeAux && isPastParticipleLike(tokens[idx])) {
        features.add('passive');
      }
      chunks.push({ text: auxParts.join(' '), role: 'aux' });

      const verbParts: string[] = [tokens[idx]];
      idx += 1;
      // Include fixed phrasal preposition: "defined as", "referred to as", "designed to <V>", "focus on", "rely on"
      if (
        idx < tokens.length &&
        /^(?:to|as|on|in|into|upon|for|with|from|out|up)$/i.test(cleanWordForVerbCheck(tokens[idx]))
      ) {
        const prep = cleanWordForVerbCheck(tokens[idx]);
        if (
          prep === 'to' &&
          idx + 1 < tokens.length &&
          /^(?:designed|used|intended|required|expected|able|likely|supposed|aimed)$/i.test(
            cleanWordForVerbCheck(verbParts[0]),
          )
        ) {
          verbParts.push(tokens[idx], tokens[idx + 1]);
          idx += 2;
        } else if (
          (prep === 'as' && /^(?:defined|known|regarded|viewed|seen|treated)$/i.test(cleanWordForVerbCheck(verbParts[0]))) ||
          (prep === 'to' && /^(?:referred|related|linked|connected|applied)$/i.test(cleanWordForVerbCheck(verbParts[0]))) ||
          (prep === 'on' && /^(?:based|focused|relying|depending)$/i.test(cleanWordForVerbCheck(verbParts[0])))
        ) {
          verbParts.push(tokens[idx]);
          idx += 1;
        }
      }
      chunks.push({ text: verbParts.join(' '), role: 'verb' });
    } else {
      // Copula be / main verb have/do (e.g. "is a market structure")
      chunks.push({ text: auxParts.join(' '), role: 'verb' });
    }
  } else {
    const verbParts: string[] = [...leadAdvs, tokens[idx]];
    const verbRoot = cleanWordForVerbCheck(tokens[idx]);
    idx += 1;
    // Include tightly bound prepositional verb particle ("refers to", "focuses on", "relies on", "depends on", "consists of", "leads to", "results in")
    if (idx < tokens.length) {
      const nextPrep = cleanWordForVerbCheck(tokens[idx]);
      if (
        (nextPrep === 'to' && /^refers?|^referred|^leads?|^led|^applies?|^applied|^belongs?|^contributes?|^responds?|^tends?/.test(verbRoot)) ||
        (nextPrep === 'on' && /^focus(?:es|ed)?|^rel(?:y|ies|ied)|^depends?/.test(verbRoot)) ||
        (nextPrep === 'of' && /^consists?/.test(verbRoot)) ||
        (nextPrep === 'in' && /^results?|^engages?|^invests?/.test(verbRoot))
      ) {
        verbParts.push(tokens[idx]);
        idx += 1;
      }
    }
    chunks.push({ text: verbParts.join(' '), role: 'verb' });
  }

  if (idx < tokens.length) {
    chunks.push(...splitTrailingPrepModifier(tokens.slice(idx).join(' '), features));
  }
  return chunks;
}

interface ClauseSplitHit {
  index: number;
  connector: string;
  bodyStart: number;
  feature: SkeletonFeature;
  includeConnectorAsModifier?: boolean;
}

function findNextClauseSplit(text: string): ClauseSplitHit | null {
  const candidates: ClauseSplitHit[] = [];

  const scan = (
    re: RegExp,
    feature: SkeletonFeature,
    includeConnectorAsModifier = false,
    validate?: (m: RegExpExecArray) => boolean,
  ) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index < 6) continue; // not a leading clause
      if (validate && !validate(m)) continue;
      const connector = (m[1] || '').trim();
      const bodyStart = includeConnectorAsModifier ? m.index : m.index + m[0].length;
      candidates.push({
        index: m.index,
        connector,
        bodyStart,
        feature,
        includeConnectorAsModifier,
      });
      break;
    }
  };

  // 1. Academic contrast connectors
  scan(
    /(?:,\s*|\s+)(whereas|rather than|compared to|compared with|instead of|in contrast to|as opposed to|unlike)\b/gi,
    'contrast',
  );
  scan(/,\s*(while)\b/gi, 'contrast');

  // 2. Participial result / manner adverbials: ", meaning ...", ", leading to ...", ", resulting in ...", ", V-ing ..."
  scan(
    /,\s*((?:(?:thereby|thus|effectively|ultimately)\s+)?(?:meaning|leading\s+to|resulting\s+in|allowing|enabling|reducing|increasing|causing|creating|preventing|ensuring|making|providing|improving|helping|forcing|limiting|leaving|generating)\b)/gi,
    'participle_adv',
    true,
  );
  scan(/\s+((?:by|through|without)\s+[a-z]{3,}ing\b)/gi, 'participle_adv', true);

  // 3. Subordinate logic / conditional connectors
  scan(
    /(?:,\s*|\s+)(although|though|even though|because|since|unless|if|when|so that|provided that|as long as)\b/gi,
    'adverbial',
  );

  // 4. Relative clauses (which / who / whose / where)
  scan(/(?:,\s*|\s+)(which|who|whose|where)\b/gi, 'relative');

  // 5. "that" — distinguish noun clause (after reporting verb) vs relative clause (after noun)
  scan(/(?:,\s*|\s+)(that)\b/gi, 'relative', false, (m) => {
    const before = text.slice(0, m.index).trim();
    const prevWord = cleanWordForVerbCheck(before.split(/\s+/).pop() || '');
    if (!prevWord || DETERMINER_OR_PREP.has(prevWord) || prevWord === 'so' || prevWord === 'such') {
      return false;
    }
    return !REPORTING_VERBS_FOR_THAT.has(prevWord);
  });
  scan(/(?:,\s*|\s+)(that|whether)\b/gi, 'noun_clause', false, (m) => {
    const conn = (m[1] || '').toLowerCase();
    if (conn === 'whether') return true;
    const before = text.slice(0, m.index).trim();
    const prevWord = cleanWordForVerbCheck(before.split(/\s+/).pop() || '');
    return REPORTING_VERBS_FOR_THAT.has(prevWord);
  });

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0];
}

function sliceSingleSentence(
  sentence: string,
  features: Set<SkeletonFeature>,
): { chunks: SentenceSkeletonChunk[]; coreEn: string } {
  const chunks: SentenceSkeletonChunk[] = [];
  let rest = sentence.trim();
  if (!rest) return { chunks: [], coreEn: '' };

  // Check leading subordinate clause before comma
  const leadSubMatch = rest.match(
    /^(Although|Though|Even though|Whereas|While|Because|Since|Unless|If|When|Whenever|Before|After|Once|Until|As long as|Provided that)\b([^,]+,)\s*(.+)$/i,
  );
  if (leadSubMatch) {
    const conn = leadSubMatch[1].trim();
    const subBody = leadSubMatch[2].trim();
    rest = leadSubMatch[3].trim();
    const connLower = conn.toLowerCase();
    if (connLower === 'whereas' || connLower === 'while') {
      features.add('contrast');
    } else {
      features.add('adverbial');
    }
    chunks.push({ text: conn, role: 'connector' });
    chunks.push({ text: subBody, role: 'modifier' });
  } else {
    // Check leading contrast / participial / prepositional opener before comma
    const leadContrastOpener = rest.match(
      /^(Compared to|Compared with|Instead of|Rather than|In contrast to|Unlike)\b([^,]{2,110},)\s*(.+)$/i,
    );
    if (leadContrastOpener) {
      features.add('contrast');
      chunks.push({ text: leadContrastOpener[1].trim(), role: 'connector' });
      chunks.push({ text: leadContrastOpener[2].trim(), role: 'modifier' });
      rest = leadContrastOpener[3].trim();
    } else {
      const leadPrepOpener = rest.match(
        /^(Within|In|On|At|During|Under|Through|By|For|With|Without|Across|Despite|According to|Based on|Given|Using|Following|Considering|From|Between|Among|To\s+[a-z]+)\b([^,]{1,110},)\s*(.+)$/i,
      );
      if (leadPrepOpener) {
        const openerFull = `${leadPrepOpener[1]}${leadPrepOpener[2]}`.trim();
        if (/^(?:By|Through|Without)\s+[a-z]{3,}ing\b/i.test(openerFull)) {
          features.add('participle_adv');
        } else {
          features.add('opener');
        }
        chunks.push({ text: openerFull, role: 'modifier' });
        rest = leadPrepOpener[3].trim();
      }
    }
  }

  // Handle embedded subject relative clause: "Customers who collect points rarely switch brands."
  const embeddedRelMatch = rest.match(
    /^([A-Z][A-Za-z0-9'’-]+(?:\s+[A-Za-z0-9'’-]+){0,3})\s+(who|which|that)\s+(.+)$/,
  );
  if (embeddedRelMatch) {
    const subjCandidate = embeddedRelMatch[1].trim();
    const relPronoun = embeddedRelMatch[2].trim();
    const afterRelTokens = embeddedRelMatch[3].trim().split(/\s+/);
    // Find first verb inside relative clause, then a second finite verb for the main clause
    let relVerbIdx = -1;
    let mainVerbIdx = -1;
    for (let i = 0; i < afterRelTokens.length; i++) {
      const w = cleanWordForVerbCheck(afterRelTokens[i]);
      const prevW = i > 0 ? cleanWordForVerbCheck(afterRelTokens[i - 1]) : undefined;
      const isV = AUX_WORDS.has(w) || isLikelyMainVerbToken(afterRelTokens[i], prevW);
      if (isV) {
        if (relVerbIdx === -1) {
          relVerbIdx = i;
        } else if (i >= relVerbIdx + 2 && prevW !== 'to') {
          mainVerbIdx = i;
          break;
        }
      }
    }
    if (relVerbIdx !== -1 && mainVerbIdx !== -1) {
      // Pull pre-verb adverb into main verb
      let splitAt = mainVerbIdx;
      while (
        splitAt > relVerbIdx + 1 &&
        PRE_VERB_ADVERBS.has(cleanWordForVerbCheck(afterRelTokens[splitAt - 1]))
      ) {
        splitAt -= 1;
      }
      features.add('relative');
      const relBody = afterRelTokens.slice(0, splitAt).join(' ');
      const mainPred = afterRelTokens.slice(splitAt).join(' ');
      const predChunks = slicePredicateFromVerbStart(mainPred, features);
      chunks.push({ text: subjCandidate, role: 'subject' });
      chunks.push({ text: relPronoun, role: 'connector' });
      chunks.push({ text: relBody, role: 'modifier' });
      chunks.push(...predChunks);
      const coreParts = [subjCandidate, ...predChunks.filter((c) => c.role !== 'modifier').map((c) => c.text)];
      return {
        chunks,
        coreEn: coreParts.join(' ').replace(/\s+/g, ' ').trim(),
      };
    }
  }

  // Split main clause from trailing subordinate / relative / contrast / participial segments
  const firstHit = findNextClauseSplit(rest);
  const mainPart = firstHit ? rest.slice(0, firstHit.index).trim() : rest;
  const mainChunks = sliceMainClauseSvo(mainPart, features);
  chunks.push(...mainChunks);

  // Iteratively slice trailing clauses/modifiers
  if (firstHit) {
    let cursorText = rest.slice(firstHit.index).trim();
    let safety = 0;
    while (cursorText && safety < 6) {
      safety += 1;
      // Match the clause boundary right at the start of cursorText
      let hit: ClauseSplitHit | null = null;
      if (safety === 1) {
        hit = {
          ...firstHit,
          index: 0,
          bodyStart: firstHit.bodyStart - firstHit.index,
        };
      } else {
        const nextLeading = findNextClauseSplit(`______ ${cursorText}`);
        if (nextLeading && nextLeading.index <= 9) {
          const offset = nextLeading.index - 7;
          hit = {
            ...nextLeading,
            index: Math.max(0, offset),
            bodyStart: Math.max(0, nextLeading.bodyStart - 7),
          };
        }
      }

      if (!hit) {
        chunks.push({ text: cursorText, role: 'modifier' });
        break;
      }

      features.add(hit.feature);
      if (hit.includeConnectorAsModifier) {
        const bodyRaw = cursorText.replace(/^,\s*/, '').trim();
        const nextInside = findNextClauseSplit(bodyRaw);
        if (nextInside) {
          const seg = bodyRaw.slice(0, nextInside.index).trim();
          if (seg) chunks.push({ text: seg, role: 'modifier' });
          cursorText = bodyRaw.slice(nextInside.index).trim();
        } else {
          if (bodyRaw) chunks.push({ text: bodyRaw, role: 'modifier' });
          break;
        }
      } else {
        if (hit.connector) {
          chunks.push({ text: hit.connector, role: 'connector' });
        }
        const afterConn = cursorText.slice(hit.bodyStart).trim();
        if (!afterConn) break;
        const nextInside = findNextClauseSplit(afterConn);
        if (nextInside) {
          const seg = afterConn.slice(0, nextInside.index).trim();
          if (seg) chunks.push({ text: seg, role: 'modifier' });
          cursorText = afterConn.slice(nextInside.index).trim();
        } else {
          chunks.push({ text: afterConn, role: 'modifier' });
          break;
        }
      }
    }
  }

  const coreEn = mainChunks
    .filter((c) => c.role !== 'modifier')
    .map((c) => c.text)
    .join(' ')
    .replace(/[,;:\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    chunks,
    coreEn: coreEn || mainPart || sentence.trim(),
  };
}

function selectSkeletonPatternAndNode(features: Set<SkeletonFeature>): {
  pattern_zh: string;
  grammar_node_id: string;
} {
  if (features.has('contrast')) {
    return {
      pattern_zh: '对比/对照句型（主干 + 对比维度）',
      grammar_node_id: 'g4_academic_contrast',
    };
  }
  if (features.has('definition')) {
    return {
      pattern_zh: '学术定义框架（概念 + refers to / defined as）',
      grammar_node_id: 'g4_academic_contrast',
    };
  }
  if (features.has('participle_adv')) {
    return {
      pattern_zh: '分词状语拆骨（主干 + 结果/方式 V-ing）',
      grammar_node_id: 'g4_participle_adv',
    };
  }
  if (features.has('postmod')) {
    return {
      pattern_zh: '后置修饰拆骨（核心名词 + 分词/介词定语）',
      grammar_node_id: 'g4_postmod',
    };
  }
  if (features.has('relative')) {
    return {
      pattern_zh: '定语从句拆骨（主干 + which/that/where 修饰）',
      grammar_node_id: 'g4_relative_clauses',
    };
  }
  if (features.has('adverbial')) {
    return {
      pattern_zh: '逻辑状语从句（条件/因果/让步 + 主句）',
      grammar_node_id: 'g4_adverbial_clauses',
    };
  }
  if (features.has('noun_clause')) {
    return {
      pattern_zh: '名词从句骨架（主谓 + that/whether 从句）',
      grammar_node_id: 'g4_noun_clauses',
    };
  }
  if (features.has('passive')) {
    return {
      pattern_zh: '被动语态主干（主语 + be + 过去分词）',
      grammar_node_id: 'g2_passive',
    };
  }
  if (features.has('opener')) {
    return {
      pattern_zh: '背景状语前置 + 英文核心主干',
      grammar_node_id: 'g3_word_order',
    };
  }
  return {
    pattern_zh: '主谓宾核心骨架（S + V + O）',
    grammar_node_id: 'g1_svo_core',
  };
}

/**
 * 0ms 本地确定性学术英语句子拆骨器：拆分主干 SVO 与定语/状语/分词/对比从句，输出角色块与语法节点映射
 */
export function buildOfflineSentenceSkeleton(text: string): SentenceSkeleton {
  const cleaned = normalizeAnalysisText(stripBasicMarkdown(text || ''));
  if (!cleaned) {
    return {
      chunks: [],
      core_en: '',
      pattern_zh: '主谓宾核心骨架（S + V + O）',
      grammar_node_id: 'g1_svo_core',
    };
  }

  const sentences = cleaned
    .split(/(?<!\b(?:Dr|Mr|Ms|Mrs|Prof|Sdn|Bhd|e\.g|i\.e|vs|etc)\.)(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const features = new Set<SkeletonFeature>();
  const allChunks: SentenceSkeletonChunk[] = [];
  const coreParts: string[] = [];

  for (const sent of sentences.slice(0, 3)) {
    const sliced = sliceSingleSentence(sent, features);
    allChunks.push(...sliced.chunks);
    if (sliced.coreEn) {
      coreParts.push(sliced.coreEn);
    }
  }

  const { pattern_zh, grammar_node_id } = selectSkeletonPatternAndNode(features);
  const combinedCore =
    coreParts.length <= 2
      ? coreParts.join(' · ')
      : coreParts.sort((a, b) => b.length - a.length)[0];

  return {
    chunks: allChunks.length > 0 ? allChunks : [{ text: cleaned, role: 'subject' }],
    core_en: combinedCore || cleaned,
    pattern_zh,
    grammar_node_id,
  };
}

export function sanitizeSentenceSkeleton(
  raw: SentenceSkeleton | undefined | null,
): SentenceSkeleton | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rawChunks = Array.isArray(raw.chunks) ? raw.chunks : [];
  const chunks: SentenceSkeletonChunk[] = [];
  for (const ch of rawChunks) {
    const text = (ch?.text || '').trim().replace(/\s+/g, ' ');
    if (!text || isCorruptedTranslationText(text)) continue;
    const role: GrammarSlotRole = VALID_SKELETON_ROLES.has(ch.role) ? ch.role : 'modifier';
    chunks.push({ text, role });
  }
  if (chunks.length === 0) return undefined;

  const coreRaw = (raw.core_en || '').trim().replace(/\s+/g, ' ');
  const coreEn =
    coreRaw && !isCorruptedTranslationText(coreRaw)
      ? coreRaw
      : chunks
          .filter((c) => c.role !== 'modifier')
          .map((c) => c.text)
          .join(' ')
          .trim() || chunks.map((c) => c.text).join(' ').trim();

  const patternRaw = (raw.pattern_zh || '').trim();
  const patternZh =
    patternRaw && !isCorruptedTranslationText(patternRaw)
      ? patternRaw
      : '主谓宾核心骨架（S + V + O）';

  const nodeId = (raw.grammar_node_id || '').trim();
  const validNodeId = nodeId && /^[a-z0-9_]+$/i.test(nodeId) ? nodeId : undefined;

  return {
    chunks,
    core_en: coreEn,
    pattern_zh: patternZh,
    ...(validNodeId ? { grammar_node_id: validNodeId } : {}),
  };
}

/**
 * 优先返回 AI 页面分析中经校验的句子骨架；若缺失则 0ms 回退到本地离线句骨切片器
 */
export function resolveSentenceSkeleton(
  block: PageBlockAnalysis | null | undefined,
  text: string,
): SentenceSkeleton {
  const valid = sanitizeSentenceSkeleton(block?.skeleton);
  if (valid && valid.chunks.length > 0) {
    return valid;
  }
  return buildOfflineSentenceSkeleton(text);
}

export function sanitizePageBlockAnalysis(
  block: PageBlockAnalysis,
  sourceText: string,
): PageBlockAnalysis {
  const translationZh =
    block.translation_zh && !isCorruptedTranslationText(block.translation_zh)
      ? block.translation_zh.trim()
      : '';

  const seenPhrases = new Set<string>();
  const validPhrases: PagePhraseAnnotation[] = [];

  for (const p of block.phrases || []) {
    const rawText = (p?.text || '').trim().replace(/\s+/g, ' ');
    const meaning = (p?.meaning_zh || '').trim();
    if (!rawText || !meaning || isCorruptedTranslationText(meaning)) continue;
    if (isConjunctionMergedPhrase(rawText)) continue;
    if (!phraseMatchesSourceText(rawText, sourceText)) continue;
    const key = normalizePhraseCompareKey(rawText);
    if (seenPhrases.has(key)) continue;
    seenPhrases.add(key);
    const phonetic = (p.phonetic || '').trim().replace(/^\/+|\/+$/g, '').trim();
    const alternatives = sanitizeAnnotationList(p.alternatives, [meaning, translationZh], 4);
    const synonyms = sanitizeAnnotationList(p.synonyms, [rawText], 4);
    validPhrases.push({
      text: rawText,
      meaning_zh: meaning,
      ...(phonetic && !isCorruptedTranslationText(phonetic) ? { phonetic } : {}),
      ...(p.pos?.trim() ? { pos: p.pos.trim() } : {}),
      ...(p.plain_zh?.trim() && !isCorruptedTranslationText(p.plain_zh)
        ? { plain_zh: p.plain_zh.trim() }
        : {}),
      ...(alternatives.length > 0 ? { alternatives } : {}),
      ...(synonyms.length > 0 ? { synonyms } : {}),
    });
  }

  const seenWords = new Set<string>();
  const validWords: PageWordAnnotation[] = [];
  for (const w of block.words || []) {
    const rawSurface = (w?.surface || '').trim();
    const meaning = (w?.meaning_zh || '').trim();
    if (!rawSurface || !meaning || isCorruptedTranslationText(meaning)) continue;
    const cleanedKey = (cleanToken(rawSurface) || rawSurface).toLowerCase();
    if (!cleanedKey || seenWords.has(cleanedKey)) continue;
    seenWords.add(cleanedKey);
    const phonetic = (w.phonetic || '').trim().replace(/^\/+|\/+$/g, '').trim();
    const lemma = (w.lemma || '').trim();
    const alternatives = sanitizeAnnotationList(w.alternatives, [meaning, translationZh], 4);
    const synonyms = sanitizeAnnotationList(w.synonyms, [rawSurface, lemma], 4);
    validWords.push({
      surface: rawSurface,
      ...(lemma ? { lemma } : {}),
      meaning_zh: meaning,
      ...(phonetic && !isCorruptedTranslationText(phonetic) ? { phonetic } : {}),
      ...(w.pos?.trim() ? { pos: w.pos.trim() } : {}),
      ...(w.plain_zh?.trim() && !isCorruptedTranslationText(w.plain_zh)
        ? { plain_zh: w.plain_zh.trim() }
        : {}),
      ...(alternatives.length > 0 ? { alternatives } : {}),
      ...(synonyms.length > 0 ? { synonyms } : {}),
    });
  }

  const skeleton = sanitizeSentenceSkeleton(block.skeleton);

  return {
    id: block.id || '',
    translation_zh: translationZh,
    phrases: validPhrases,
    words: validWords,
    ...(skeleton ? { skeleton } : {}),
  };
}

export function buildLookupFromPageAnalysis(
  analysis: PageBlockAnalysis | undefined | null,
  surface: string,
  matchedPhraseKey?: string,
): LookupResult | null {
  if (!analysis) return null;
  const trimmedSurface = (surface || '').trim();
  if (!trimmedSurface) return null;

  const phraseTarget = normalizePhraseCompareKey(matchedPhraseKey || trimmedSurface);
  if (phraseTarget && /\s/.test(phraseTarget)) {
    const phraseHit = analysis.phrases.find(
      (p) => normalizePhraseCompareKey(p.text) === phraseTarget,
    );
    if (phraseHit) {
      return {
        word: phraseHit.text,
        surface: trimmedSurface,
        phonetic: phraseHit.phonetic || '',
        pos: phraseHit.pos || '短语',
        meaning_zh: phraseHit.meaning_zh,
        ...(analysis.translation_zh ? { context_zh: analysis.translation_zh } : {}),
        ...(phraseHit.plain_zh ? { plain_zh: phraseHit.plain_zh } : {}),
        ...(phraseHit.alternatives && phraseHit.alternatives.length > 0
          ? { alternatives: phraseHit.alternatives }
          : {}),
        ...(phraseHit.synonyms && phraseHit.synonyms.length > 0
          ? { synonyms: phraseHit.synonyms }
          : {}),
        source: 'api',
        found: true,
      };
    }
  }

  const cleanedSurface = cleanToken(trimmedSurface) || trimmedSurface;
  const surfaceLower = cleanedSurface.toLowerCase();
  const wordHit = analysis.words.find((w) => {
    const wSurface = (cleanToken(w.surface) || w.surface).trim().toLowerCase();
    const wLemma = (w.lemma || '').trim().toLowerCase();
    return wSurface === surfaceLower || (wLemma && wLemma === surfaceLower);
  });

  if (!wordHit) return null;

  const resolvedWord = (wordHit.lemma || cleanToken(wordHit.surface) || wordHit.surface).trim();
  const lemmaNote =
    resolvedWord.toLowerCase() !== surfaceLower ? `${cleanedSurface} → ${resolvedWord}` : undefined;

  return {
    word: resolvedWord,
    surface: cleanedSurface,
    phonetic: wordHit.phonetic || '',
    pos: wordHit.pos || '',
    meaning_zh: wordHit.meaning_zh,
    ...(analysis.translation_zh ? { context_zh: analysis.translation_zh } : {}),
    ...(wordHit.plain_zh ? { plain_zh: wordHit.plain_zh } : {}),
    ...(wordHit.alternatives && wordHit.alternatives.length > 0
      ? { alternatives: wordHit.alternatives }
      : {}),
    ...(wordHit.synonyms && wordHit.synonyms.length > 0
      ? { synonyms: wordHit.synonyms }
      : {}),
    ...(lemmaNote ? { lemmaNote } : {}),
    source: 'api',
    found: true,
  };
}

export function isCompleteRichLookup(result?: LookupResult | null): boolean {
  return Boolean(
    result?.found &&
      result.source === 'api' &&
      result.meaning_zh.trim() &&
      result.synonyms &&
      result.synonyms.length > 0 &&
      result.alternatives &&
      result.alternatives.length > 0,
  );
}

export function findSentenceForTerm(blockText: string, term: string): string {
  const trimmedBlock = (blockText || '').trim();
  const trimmedTerm = (term || '').trim();
  if (!trimmedBlock) return '';
  if (!trimmedTerm) return trimmedBlock;
  const normBlock = trimmedBlock.replace(/[’‘]/g, "'").toLowerCase();
  const normTerm = trimmedTerm.replace(/[’‘]/g, "'").toLowerCase();
  const idx = normBlock.indexOf(normTerm);
  if (idx >= 0) {
    return extractSentenceAt(trimmedBlock, idx);
  }
  return trimmedBlock;
}

export function buildCacheSeedsFromPageAnalysis(
  blockText: string,
  analysis: PageBlockAnalysis,
): Array<{ wordKey: string; sentence: string; result: LookupResult }> {
  const seeds: Array<{ wordKey: string; sentence: string; result: LookupResult }> = [];
  const trimmedBlock = (blockText || '').trim();

  const pushSeeds = (wordKey: string, term: string, result: LookupResult | null) => {
    if (!wordKey || !result || !result.meaning_zh.trim() || (result.synonyms?.length ?? 0) === 0) {
      return;
    }
    const sentence = findSentenceForTerm(trimmedBlock, term);
    if (sentence) {
      seeds.push({ wordKey, sentence, result });
    }
    if (trimmedBlock && trimmedBlock !== sentence) {
      seeds.push({ wordKey, sentence: trimmedBlock, result });
    }
  };

  for (const p of analysis.phrases || []) {
    const res = buildLookupFromPageAnalysis(analysis, p.text, p.text);
    pushSeeds(normalizeWordKey(p.text), p.text, res);
  }

  for (const w of analysis.words || []) {
    const res = buildLookupFromPageAnalysis(analysis, w.surface);
    const surfaceKey = normalizeWordKey(cleanToken(w.surface) || w.surface);
    pushSeeds(surfaceKey, w.surface, res);
    if (w.lemma) {
      const lemmaKey = normalizeWordKey(w.lemma);
      if (lemmaKey && lemmaKey !== surfaceKey) {
        pushSeeds(lemmaKey, w.surface, res);
      }
    }
  }

  return seeds;
}

export function patchPageBlockAnalysis(
  analysis: PageBlockAnalysis,
  updated: LookupResult,
  surface: string,
): PageBlockAnalysis {
  const targetSurface = (surface || updated.surface || updated.word || '').trim();
  if (!targetSurface || !updated.meaning_zh.trim()) return analysis;

  const isPhrase = /\s/.test(targetSurface) || /\s/.test(updated.word);
  if (isPhrase) {
    const targetCmp = normalizePhraseCompareKey(targetSurface);
    const wordCmp = normalizePhraseCompareKey(updated.word);
    let matched = false;
    const nextPhrases = (analysis.phrases || []).map((p) => {
      const pCmp = normalizePhraseCompareKey(p.text);
      if (pCmp === targetCmp || pCmp === wordCmp) {
        matched = true;
        return {
          ...p,
          meaning_zh: updated.meaning_zh.trim(),
          ...(updated.phonetic ? { phonetic: updated.phonetic } : {}),
          ...(updated.pos ? { pos: updated.pos } : {}),
          ...(updated.plain_zh ? { plain_zh: updated.plain_zh } : {}),
          ...(updated.alternatives && updated.alternatives.length > 0
            ? { alternatives: updated.alternatives }
            : {}),
          ...(updated.synonyms && updated.synonyms.length > 0
            ? { synonyms: updated.synonyms }
            : {}),
        };
      }
      return p;
    });
    if (!matched) {
      return analysis;
    }
    return {
      ...analysis,
      phrases: nextPhrases,
    };
  }

  const cleanedSurface = cleanToken(targetSurface) || targetSurface;
  const surfaceLower = cleanedSurface.toLowerCase();
  const lemmaLower = (updated.word || '').trim().toLowerCase();
  let matched = false;
  const nextWords = (analysis.words || []).map((w) => {
    const wSurface = (cleanToken(w.surface) || w.surface).trim().toLowerCase();
    const wLemma = (w.lemma || '').trim().toLowerCase();
    if (
      wSurface === surfaceLower ||
      wSurface === lemmaLower ||
      (wLemma && (wLemma === surfaceLower || wLemma === lemmaLower))
    ) {
      matched = true;
      return {
        ...w,
        ...(updated.word ? { lemma: updated.word } : {}),
        meaning_zh: updated.meaning_zh.trim(),
        ...(updated.phonetic ? { phonetic: updated.phonetic } : {}),
        ...(updated.pos ? { pos: updated.pos } : {}),
        ...(updated.plain_zh ? { plain_zh: updated.plain_zh } : {}),
        ...(updated.alternatives && updated.alternatives.length > 0
          ? { alternatives: updated.alternatives }
          : {}),
        ...(updated.synonyms && updated.synonyms.length > 0
          ? { synonyms: updated.synonyms }
          : {}),
      };
    }
    return w;
  });

  if (!matched) {
    nextWords.push({
      surface: cleanedSurface,
      ...(updated.word ? { lemma: updated.word } : {}),
      meaning_zh: updated.meaning_zh.trim(),
      ...(updated.phonetic ? { phonetic: updated.phonetic } : {}),
      ...(updated.pos ? { pos: updated.pos } : {}),
      ...(updated.plain_zh ? { plain_zh: updated.plain_zh } : {}),
      ...(updated.alternatives && updated.alternatives.length > 0
        ? { alternatives: updated.alternatives }
        : {}),
      ...(updated.synonyms && updated.synonyms.length > 0
        ? { synonyms: updated.synonyms }
        : {}),
    });
  }

  return {
    ...analysis,
    words: nextWords,
  };
}

export function getShortInlineGloss(meaningZh?: string): string {
  const raw = (meaningZh || '').trim();
  if (!raw) return '';
  let first = raw.split(/[；;，,]/)[0]?.trim() || raw;
  if (first.length > 8) {
    first = first.replace(/\s*[（(][^）)]*[）)]\s*/g, '').trim() || first;
  }
  if (first.length > 10) {
    return `${first.slice(0, 9)}…`;
  }
  return first;
}

export const LEGACY_PAGE_ANALYSIS_CACHE_KEY = 'studyhub_page_analysis_cache_v1';
const DEFAULT_PAGE_CACHE_KEY = LEGACY_PAGE_ANALYSIS_CACHE_KEY;
const DEFAULT_MAX_PAGE_ENTRIES = 5000;

export class PersistentPageAnalysisCache {
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private map: Map<string, PageBlockAnalysis>;
  private onPersistCallback: ((entries: Record<string, PageBlockAnalysis>) => void) | null = null;
  private onDeltaCallback: ((upserts: Record<string, PageBlockAnalysis>) => void) | null = null;

  constructor(
    storage?: StorageLike | null,
    storageKey = DEFAULT_PAGE_CACHE_KEY,
    maxEntries = DEFAULT_MAX_PAGE_ENTRIES,
  ) {
    if (storage !== undefined) {
      this.storage = storage;
    } else if (typeof window !== 'undefined' && window.localStorage) {
      this.storage = window.localStorage;
    } else {
      this.storage = null;
    }
    this.storageKey = storageKey;
    this.maxEntries = maxEntries;
    this.map = this.load();
  }

  private load(): Map<string, PageBlockAnalysis> {
    const map = new Map<string, PageBlockAnalysis>();
    if (!this.storage) return map;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return map;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && typeof item[0] === 'string' && item[1] && typeof item[1] === 'object') {
            const val = item[1] as PageBlockAnalysis;
            if (!isCorruptedTranslationText(val.translation_zh)) {
              map.set(item[0], val);
            }
          }
        }
      }
    } catch {
      // 忽略损坏缓存
    }
    return map;
  }

  private touch(key: string, value: PageBlockAnalysis): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get(model: string, text: string): PageBlockAnalysis | undefined {
    const norm = normalizeAnalysisText(text);
    if (!norm) return undefined;
    const key = pageAnalysisCacheKey(model, norm);
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.touch(key, hit);
    return hit;
  }

  set(model: string, text: string, analysis: PageBlockAnalysis): void {
    const norm = normalizeAnalysisText(text);
    if (!norm) return;
    const sanitized = sanitizePageBlockAnalysis(analysis, text);
    const key = pageAnalysisCacheKey(model, norm);
    this.touch(key, sanitized);
    this.persist();
    if (this.onDeltaCallback) {
      this.onDeltaCallback({ [key]: sanitized });
    }
  }

  delete(model: string, text: string): void {
    const norm = normalizeAnalysisText(text);
    if (!norm) return;
    const key = pageAnalysisCacheKey(model, norm);
    if (this.map.delete(key)) {
      this.persist();
    }
  }

  clear(): void {
    this.map.clear();
  }

  setOnPersist(cb: ((entries: Record<string, PageBlockAnalysis>) => void) | null): void {
    this.onPersistCallback = cb;
  }

  setOnDelta(cb: ((upserts: Record<string, PageBlockAnalysis>) => void) | null): void {
    this.onDeltaCallback = cb;
  }

  importEntries(entries: Record<string, PageBlockAnalysis>): void {
    if (!entries || typeof entries !== 'object') return;
    let changed = false;
    for (const [k, val] of Object.entries(entries)) {
      if (!k || !val || typeof val !== 'object') continue;
      if (isCorruptedTranslationText(val.translation_zh)) continue;
      if (!this.map.has(k)) {
        this.touch(k, val);
        changed = true;
      }
    }
    if (changed) {
      this.persist(false);
    }
  }

  exportEntries(): Record<string, PageBlockAnalysis> {
    const out: Record<string, PageBlockAnalysis> = {};
    for (const [k, v] of this.map.entries()) {
      out[k] = v;
    }
    return out;
  }

  private persist(notifyExternal = true): void {
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(Array.from(this.map.entries())));
    } catch {
      // 忽略存储配额异常
    }
    if (notifyExternal && this.onPersistCallback) {
      this.onPersistCallback(this.exportEntries());
    }
  }
}
