import type {
  ExtractedB2Pattern,
  SpeakingAttemptRecord,
  SpeakingBankFile,
  SpeakingChunkDrill,
  SpeakingPatternEntry,
  SpeakingPatternStatus,
} from '../types/studyhub.ts';
import { STARTER_B2_PATTERNS } from './b2SpeakingSeed.ts';
import { calculateNextReview, formatDateYmd } from './vocabLogic.ts';

export function createEmptySpeakingBank(): SpeakingBankFile {
  return {
    version: 1,
    patterns: [],
    custom_drills: [],
    history: [],
  };
}

export function normalizePatternKey(templateEn: string): string {
  return (templateEn || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function makePatternId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `pat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizeSpeakingBank(raw: unknown): SpeakingBankFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptySpeakingBank();
  }
  const obj = raw as Record<string, unknown>;
  const patterns: SpeakingPatternEntry[] = Array.isArray(obj.patterns)
    ? (obj.patterns as SpeakingPatternEntry[]).filter(
        (p) => p && typeof p === 'object' && typeof p.template_en === 'string' && p.template_en.trim().length > 0,
      )
    : [];
  const custom_drills: SpeakingChunkDrill[] = Array.isArray(obj.custom_drills)
    ? (obj.custom_drills as SpeakingChunkDrill[]).filter(
        (d) =>
          d &&
          typeof d === 'object' &&
          typeof d.intent_zh === 'string' &&
          Array.isArray(d.target_chunks) &&
          d.target_chunks.length > 0,
      )
    : [];
  const history: SpeakingAttemptRecord[] = Array.isArray(obj.history)
    ? (obj.history as SpeakingAttemptRecord[]).filter(
        (h) => h && typeof h === 'object' && typeof h.user_text === 'string' && Boolean(h.evaluation),
      )
    : [];

  return {
    version: 1,
    patterns,
    custom_drills,
    history,
  };
}

export interface DrillTokenOption {
  id: string;
  text: string;
  isTrap: boolean;
}

export function buildShuffledDrillTokens(
  drill: SpeakingChunkDrill,
  seedInput?: number,
): DrillTokenOption[] {
  const combined: DrillTokenOption[] = [
    ...drill.target_chunks.map((text, i) => ({
      id: `${drill.id}_ok_${i}`,
      text,
      isTrap: false,
    })),
    ...drill.trap_chunks.map((text, i) => ({
      id: `${drill.id}_trap_${i}`,
      text,
      isTrap: true,
    })),
  ];

  // Deterministic seeded Fisher-Yates shuffle
  let seed =
    typeof seedInput === 'number'
      ? seedInput
      : drill.id.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 17);

  for (let i = combined.length - 1; i > 0; i -= 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const j = seed % (i + 1);
    const tmp = combined[i];
    combined[i] = combined[j];
    combined[j] = tmp;
  }
  return combined;
}

export interface ChunkAssemblyEvaluation {
  isCorrect: boolean;
  joinedEn: string;
  targetEn: string;
  pickedTraps: string[];
  firstMismatchIndex: number;
}

export function evaluateChunkAssembly(
  drill: SpeakingChunkDrill,
  chosenTexts: string[],
): ChunkAssemblyEvaluation {
  const trapSet = new Set(drill.trap_chunks.map((t) => normalizePatternKey(t)));
  const pickedTraps = chosenTexts.filter((t) => trapSet.has(normalizePatternKey(t)));
  const targetEn = drill.target_chunks.join(' ').trim();
  const joinedEn = chosenTexts.join(' ').trim();

  let firstMismatchIndex = -1;
  const maxLen = Math.max(drill.target_chunks.length, chosenTexts.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (
      normalizePatternKey(chosenTexts[i] || '') !==
      normalizePatternKey(drill.target_chunks[i] || '')
    ) {
      firstMismatchIndex = i;
      break;
    }
  }

  const isCorrect =
    pickedTraps.length === 0 &&
    chosenTexts.length === drill.target_chunks.length &&
    firstMismatchIndex === -1;

  return {
    isCorrect,
    joinedEn,
    targetEn,
    pickedTraps,
    firstMismatchIndex,
  };
}

export function upsertSpeakingPattern(
  bank: SpeakingBankFile,
  input: ExtractedB2Pattern,
  today: string = formatDateYmd(),
): { bank: SpeakingBankFile; isNew: boolean; entry: SpeakingPatternEntry } {
  const key = normalizePatternKey(input.template_en);
  const existingIdx = bank.patterns.findIndex((p) => normalizePatternKey(p.template_en) === key);
  const nowIso = new Date().toISOString();

  if (existingIdx !== -1) {
    const existing = bank.patterns[existingIdx];
    const updatedEntry: SpeakingPatternEntry = {
      ...existing,
      meaning_zh: input.meaning_zh.trim() || existing.meaning_zh,
      category: input.category.trim() || existing.category,
      casual_en: input.casual_en.trim() || existing.casual_en,
      business_en: input.business_en.trim() || existing.business_en,
      grammar_note_zh: input.grammar_note_zh.trim() || existing.grammar_note_zh,
      practice_count: existing.practice_count + 1,
    };
    const nextPatterns = [...bank.patterns];
    nextPatterns[existingIdx] = updatedEntry;
    return {
      bank: { ...bank, patterns: nextPatterns },
      isNew: false,
      entry: updatedEntry,
    };
  }

  const created: SpeakingPatternEntry = {
    id: makePatternId(),
    template_en: input.template_en.trim(),
    meaning_zh: input.meaning_zh.trim(),
    category: input.category.trim() || 'B2 核心句架',
    casual_en: input.casual_en.trim(),
    business_en: input.business_en.trim(),
    grammar_note_zh: input.grammar_note_zh.trim(),
    status: 'learning',
    practice_count: 1,
    added_at: nowIso,
    mastered_at: null,
    review: {
      next_review: today,
      interval_days: 1,
    },
  };

  return {
    bank: {
      ...bank,
      patterns: [created, ...bank.patterns],
    },
    isNew: true,
    entry: created,
  };
}

export function importStarterPatterns(
  bank: SpeakingBankFile,
  today: string = formatDateYmd(),
): { bank: SpeakingBankFile; addedCount: number } {
  let nextBank = bank;
  let addedCount = 0;
  const existingKeys = new Set(bank.patterns.map((p) => normalizePatternKey(p.template_en)));

  for (const starter of STARTER_B2_PATTERNS) {
    const key = normalizePatternKey(starter.template_en);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const res = upsertSpeakingPattern(nextBank, starter, today);
    nextBank = res.bank;
    if (res.isNew) addedCount += 1;
  }

  return { bank: nextBank, addedCount };
}

export function recordPatternReview(
  bank: SpeakingBankFile,
  id: string,
  remembered: boolean,
  today: string = formatDateYmd(),
): SpeakingBankFile {
  const idx = bank.patterns.findIndex((p) => p.id === id);
  if (idx === -1) return bank;

  const target = bank.patterns[idx];
  const wasFinalStage = target.review.interval_days >= 15;
  const nextReview = calculateNextReview(target.review.interval_days, remembered, today);
  const graduated = remembered && wasFinalStage;

  const updated: SpeakingPatternEntry = {
    ...target,
    practice_count: target.practice_count + 1,
    status: graduated ? 'mastered' : 'learning',
    mastered_at: graduated ? new Date().toISOString() : null,
    review: nextReview,
  };

  const nextPatterns = [...bank.patterns];
  nextPatterns[idx] = updated;
  return { ...bank, patterns: nextPatterns };
}

export function togglePatternStatus(
  bank: SpeakingBankFile,
  id: string,
  status: SpeakingPatternStatus,
  today: string = formatDateYmd(),
): SpeakingBankFile {
  const idx = bank.patterns.findIndex((p) => p.id === id);
  if (idx === -1) return bank;

  const target = bank.patterns[idx];
  const updated: SpeakingPatternEntry = {
    ...target,
    status,
    mastered_at: status === 'mastered' ? new Date().toISOString() : null,
    review:
      status === 'learning'
        ? { next_review: today, interval_days: 1 }
        : target.review,
  };

  const nextPatterns = [...bank.patterns];
  nextPatterns[idx] = updated;
  return { ...bank, patterns: nextPatterns };
}

export function deleteSpeakingPattern(bank: SpeakingBankFile, id: string): SpeakingBankFile {
  return {
    ...bank,
    patterns: bank.patterns.filter((p) => p.id !== id),
  };
}

export function getDueSpeakingPatterns(
  patterns: SpeakingPatternEntry[],
  today: string = formatDateYmd(),
): SpeakingPatternEntry[] {
  return patterns
    .filter((p) => p.status === 'learning' && (p.review?.next_review || today) <= today)
    .sort((a, b) => (a.review?.next_review || '').localeCompare(b.review?.next_review || ''));
}

export function appendCustomSpeakingDrills(
  bank: SpeakingBankFile,
  drills: SpeakingChunkDrill[],
): { bank: SpeakingBankFile; addedCount: number } {
  const existingIntents = new Set(bank.custom_drills.map((d) => normalizePatternKey(d.intent_zh)));
  const fresh: SpeakingChunkDrill[] = [];
  for (const d of drills) {
    const key = normalizePatternKey(d.intent_zh);
    if (!key || existingIntents.has(key)) continue;
    existingIntents.add(key);
    fresh.push({ ...d, custom: true });
  }
  if (fresh.length === 0) return { bank, addedCount: 0 };
  return {
    bank: {
      ...bank,
      custom_drills: [...fresh, ...bank.custom_drills].slice(0, 80),
    },
    addedCount: fresh.length,
  };
}

export function appendSpeakingAttempt(
  bank: SpeakingBankFile,
  record: SpeakingAttemptRecord,
  maxHistory = 50,
): SpeakingBankFile {
  const filtered = bank.history.filter((h) => h.id !== record.id);
  return {
    ...bank,
    history: [record, ...filtered].slice(0, maxHistory),
  };
}

export function mergeSpeakingBanks(localRaw: unknown, remoteRaw: unknown): SpeakingBankFile {
  const local = normalizeSpeakingBank(localRaw);
  const remote = normalizeSpeakingBank(remoteRaw);

  const patternMap = new Map<string, SpeakingPatternEntry>();
  const addPattern = (entry: SpeakingPatternEntry) => {
    const key = normalizePatternKey(entry.template_en);
    const prev = patternMap.get(key);
    if (!prev) {
      patternMap.set(key, entry);
      return;
    }
    const status =
      prev.status === 'mastered' || entry.status === 'mastered' ? 'mastered' : 'learning';
    const nextReview =
      (entry.review?.next_review || '') > (prev.review?.next_review || '')
        ? entry.review
        : prev.review;
    patternMap.set(key, {
      ...prev,
      practice_count: Math.max(prev.practice_count || 1, entry.practice_count || 1),
      status,
      mastered_at:
        status === 'mastered' ? prev.mastered_at || entry.mastered_at || new Date().toISOString() : null,
      review: nextReview,
    });
  };
  local.patterns.forEach(addPattern);
  remote.patterns.forEach(addPattern);

  const drillMap = new Map<string, SpeakingChunkDrill>();
  for (const d of [...local.custom_drills, ...remote.custom_drills]) {
    const key = normalizePatternKey(d.intent_zh) || d.id;
    if (!drillMap.has(key)) {
      drillMap.set(key, d);
    }
  }

  const historyMap = new Map<string, SpeakingAttemptRecord>();
  for (const h of [...local.history, ...remote.history]) {
    if (!historyMap.has(h.id)) {
      historyMap.set(h.id, h);
    }
  }
  const mergedHistory = Array.from(historyMap.values())
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(0, 50);

  return {
    version: 1,
    patterns: Array.from(patternMap.values()),
    custom_drills: Array.from(drillMap.values()).slice(0, 80),
    history: mergedHistory,
  };
}
