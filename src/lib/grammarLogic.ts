import type {
  GrammarChoiceExercise,
  GrammarComposeExercise,
  GrammarExercise,
  GrammarFillExercise,
  GrammarLessonNode,
  GrammarNodeProgress,
  GrammarSpotFixExercise,
  SpeakingBankFile,
} from '../types/studyhub.ts';
import { calculateNextReview, formatDateYmd } from './vocabLogic.ts';

const CONTRACTION_PAIRS: Array<[RegExp, string]> = [
  [/\bdon't\b/g, 'do not'],
  [/\bdoesn't\b/g, 'does not'],
  [/\bdidn't\b/g, 'did not'],
  [/\bisn't\b/g, 'is not'],
  [/\baren't\b/g, 'are not'],
  [/\bwasn't\b/g, 'was not'],
  [/\bweren't\b/g, 'were not'],
  [/\bhaven't\b/g, 'have not'],
  [/\bhasn't\b/g, 'has not'],
  [/\bcan't\b/g, 'cannot'],
  [/\bwon't\b/g, 'will not'],
  [/\bshouldn't\b/g, 'should not'],
  [/\bwouldn't\b/g, 'would not'],
  [/\bcouldn't\b/g, 'could not'],
  [/\bit's\b/g, 'it is'],
  [/\bthere's\b/g, 'there is'],
  [/\bi'm\b/g, 'i am'],
  [/\bhe's\b/g, 'he is'],
  [/\bshe's\b/g, 'she is'],
  [/\bwe're\b/g, 'we are'],
  [/\bthey're\b/g, 'they are'],
  [/\bi've\b/g, 'i have'],
  [/\bwe've\b/g, 'we have'],
];

export function normalizeGrammarAnswer(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[’‘]/g, "'")
    .replace(/^[.,!?;:"“”()[\]]+|[.,!?;:"“”()[\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function expandCommonContractions(normalized: string): string {
  let out = normalized;
  for (const [pattern, replacement] of CONTRACTION_PAIRS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function checkChoiceAnswer(ex: GrammarChoiceExercise, selected: string): boolean {
  return normalizeGrammarAnswer(selected) === normalizeGrammarAnswer(ex.answer);
}

export function checkFillAnswer(ex: GrammarFillExercise, input: string): boolean {
  const normInput = normalizeGrammarAnswer(input);
  if (!normInput) return false;
  const expandedInput = expandCommonContractions(normInput);
  return ex.answers.some((ans) => {
    const normAns = normalizeGrammarAnswer(ans);
    if (!normAns) return false;
    return normInput === normAns || expandedInput === expandCommonContractions(normAns);
  });
}

export function checkSpotFixAnswer(
  ex: GrammarSpotFixExercise,
  selectedSegmentIndex: number,
  selectedFix: string,
): boolean {
  return (
    selectedSegmentIndex === ex.error_index &&
    normalizeGrammarAnswer(selectedFix) === normalizeGrammarAnswer(ex.answer)
  );
}

export function evaluateComposeOffline(
  ex: GrammarComposeExercise,
  userSentence: string,
): { matchedExact: boolean; matchedKeywords: boolean; missingKeywords: string[] } {
  const normUser = expandCommonContractions(normalizeGrammarAnswer(userSentence));
  const refs = [ex.reference_en, ...(ex.alt_references ?? [])]
    .map((r) => expandCommonContractions(normalizeGrammarAnswer(r)))
    .filter(Boolean);
  const matchedExact = Boolean(normUser) && refs.includes(normUser);

  const keywords = (ex.required_keywords ?? []).map((k) => normalizeGrammarAnswer(k)).filter(Boolean);
  const missingKeywords = keywords.filter((kw) => !normUser.includes(kw));
  return {
    matchedExact,
    matchedKeywords: normUser.length > 0 && missingKeywords.length === 0,
    missingKeywords,
  };
}

export function buildGrammarHighlightParts(
  sentence: string,
  highlight: string,
): Array<{ text: string; highlighted: boolean }> {
  const target = (highlight || '').trim();
  if (!sentence) return [];
  if (!target) return [{ text: sentence, highlighted: false }];

  const lowerSentence = sentence.toLowerCase();
  const lowerTarget = target.toLowerCase();
  const idx = lowerSentence.indexOf(lowerTarget);
  if (idx === -1) {
    return [{ text: sentence, highlighted: false }];
  }

  const parts: Array<{ text: string; highlighted: boolean }> = [];
  if (idx > 0) {
    parts.push({ text: sentence.slice(0, idx), highlighted: false });
  }
  parts.push({
    text: sentence.slice(idx, idx + target.length),
    highlighted: true,
  });
  const restIdx = idx + target.length;
  if (restIdx < sentence.length) {
    parts.push({ text: sentence.slice(restIdx), highlighted: false });
  }
  return parts;
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + days);
  return formatDateYmd(dt);
}

export function recordGrammarLessonCompletion(
  bank: SpeakingBankFile,
  nodeId: string,
  scorePercent: number,
  missedIds: string[],
  today: string = formatDateYmd(),
): SpeakingBankFile {
  const currentMap = { ...(bank.grammar_progress ?? {}) };
  const prev = currentMap[nodeId];
  const nowIso = new Date().toISOString();
  const cleanScore = Math.max(0, Math.min(100, Math.round(scorePercent)));
  const passed = cleanScore >= 80;
  const uniqueMissed = Array.from(new Set(missedIds.filter(Boolean)));

  let nextReview = { next_review: today, interval_days: 1 };
  let nextStatus: GrammarNodeProgress['status'] = 'learning';
  let masteredAt: string | null = null;

  if (!prev) {
    nextReview = {
      next_review: passed ? addDaysYmd(today, 1) : today,
      interval_days: 1,
    };
  } else {
    const prevInterval = prev.review?.interval_days || 1;
    const isDueOrOverdue = (prev.review?.next_review || today) <= today;
    if (!passed) {
      nextReview = { next_review: today, interval_days: 1 };
    } else if (isDueOrOverdue) {
      const wasFinal = prevInterval >= 15;
      nextReview = calculateNextReview(prevInterval, true, today);
      if (wasFinal) {
        nextStatus = 'mastered';
        masteredAt = prev.mastered_at || nowIso;
      }
    } else {
      nextReview = prev.review;
      if (prev.status === 'mastered') {
        nextStatus = 'mastered';
        masteredAt = prev.mastered_at || nowIso;
      }
    }
  }

  currentMap[nodeId] = {
    node_id: nodeId,
    status: nextStatus,
    attempts: (prev?.attempts ?? 0) + 1,
    best_score: Math.max(prev?.best_score ?? 0, cleanScore),
    last_score: cleanScore,
    missed_exercise_ids: uniqueMissed,
    last_practiced_at: nowIso,
    mastered_at: masteredAt,
    review: nextReview,
  };

  return {
    ...bank,
    grammar_progress: currentMap,
  };
}

export function recordGrammarNodeReview(
  bank: SpeakingBankFile,
  nodeId: string,
  remembered: boolean,
  today: string = formatDateYmd(),
): SpeakingBankFile {
  const currentMap = { ...(bank.grammar_progress ?? {}) };
  const prev = currentMap[nodeId];
  if (!prev) return bank;

  const nowIso = new Date().toISOString();
  const prevInterval = prev.review?.interval_days || 1;
  const wasFinal = prevInterval >= 15;
  const nextReview = calculateNextReview(prevInterval, remembered, today);
  const graduated = remembered && wasFinal;

  currentMap[nodeId] = {
    ...prev,
    status: graduated ? 'mastered' : 'learning',
    attempts: prev.attempts + 1,
    missed_exercise_ids: remembered ? [] : prev.missed_exercise_ids,
    last_practiced_at: nowIso,
    mastered_at: graduated ? prev.mastered_at || nowIso : null,
    review: nextReview,
  };

  return {
    ...bank,
    grammar_progress: currentMap,
  };
}

export function getDueGrammarNodes(
  nodes: GrammarLessonNode[],
  progressMap: Record<string, GrammarNodeProgress> | undefined,
  today: string = formatDateYmd(),
): GrammarLessonNode[] {
  const map = progressMap ?? {};
  return nodes
    .filter((node) => {
      const prog = map[node.id];
      if (!prog || prog.status !== 'learning') return false;
      return (prog.review?.next_review || today) <= today;
    })
    .sort((a, b) => {
      const ra = map[a.id]?.review?.next_review || today;
      const rb = map[b.id]?.review?.next_review || today;
      const cmp = ra.localeCompare(rb);
      return cmp !== 0 ? cmp : a.order - b.order;
    });
}

export function pickReviewExercisesForNode(
  node: GrammarLessonNode,
  progress: GrammarNodeProgress | undefined,
  customDrills: GrammarExercise[] | undefined,
  count = 2,
): GrammarExercise[] {
  const pool = [...node.exercises, ...(customDrills ?? [])];
  const fastDrills = pool.filter((ex) => ex.type !== 'compose');
  const source = fastDrills.length > 0 ? fastDrills : pool;
  if (source.length === 0) return [];

  const missedSet = new Set(progress?.missed_exercise_ids ?? []);
  const missedFirst = source.filter((ex) => missedSet.has(ex.id));
  const others = source.filter((ex) => !missedSet.has(ex.id));

  const offset = others.length > 0 ? (progress?.attempts ?? 0) % others.length : 0;
  const rotatedOthers = [...others.slice(offset), ...others.slice(0, offset)];
  const ordered = [...missedFirst, ...rotatedOthers];
  return ordered.slice(0, Math.min(count, ordered.length));
}

export function getGrammarRoadmapStats(
  nodes: GrammarLessonNode[],
  progressMap: Record<string, GrammarNodeProgress> | undefined,
  today: string = formatDateYmd(),
): {
  totalNodes: number;
  startedCount: number;
  masteredCount: number;
  dueCount: number;
  overallPercent: number;
  recommendedNodeId: string;
} {
  const map = progressMap ?? {};
  const totalNodes = nodes.length;
  let startedCount = 0;
  let masteredCount = 0;

  for (const node of nodes) {
    const p = map[node.id];
    if (!p || p.status === 'not_started') continue;
    startedCount += 1;
    if (p.status === 'mastered') masteredCount += 1;
  }

  const due = getDueGrammarNodes(nodes, map, today);
  const firstNotStarted = nodes.find((n) => !map[n.id] || map[n.id].status === 'not_started');
  const firstLearning = nodes.find((n) => map[n.id]?.status === 'learning');
  const recommendedNodeId =
    due[0]?.id ?? firstNotStarted?.id ?? firstLearning?.id ?? nodes[0]?.id ?? '';

  const overallPercent =
    totalNodes > 0 ? Math.round(((startedCount * 0.5 + masteredCount * 0.5) / totalNodes) * 100) : 0;

  return {
    totalNodes,
    startedCount,
    masteredCount,
    dueCount: due.length,
    overallPercent,
    recommendedNodeId,
  };
}

export function appendCustomGrammarDrills(
  bank: SpeakingBankFile,
  nodeId: string,
  exercises: GrammarExercise[],
): { bank: SpeakingBankFile; addedCount: number } {
  const currentMap = { ...(bank.custom_grammar_drills ?? {}) };
  const existing = currentMap[nodeId] ?? [];
  const seenPrompts = new Set(existing.map((ex) => normalizeGrammarAnswer(ex.prompt_zh)));
  const fresh: GrammarExercise[] = [];

  for (const ex of exercises) {
    const key = normalizeGrammarAnswer(ex.prompt_zh);
    if (!key || seenPrompts.has(key)) continue;
    seenPrompts.add(key);
    fresh.push({ ...ex, custom: true });
  }

  if (fresh.length === 0) return { bank, addedCount: 0 };
  currentMap[nodeId] = [...fresh, ...existing].slice(0, 15);
  return {
    bank: {
      ...bank,
      custom_grammar_drills: currentMap,
    },
    addedCount: fresh.length,
  };
}
