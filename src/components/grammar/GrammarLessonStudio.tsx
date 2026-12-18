import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Loader2,
  RotateCcw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type {
  CheckGrammarSentenceInput,
  CheckGrammarSentenceResult,
  FontScale,
  GrammarComposeExercise,
  GrammarExercise,
  GrammarLessonNode,
  GrammarNodeProgress,
  GrammarSlotRole,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  VocabEntry,
} from '../../types/studyhub';
import {
  buildGrammarHighlightParts,
  checkChoiceAnswer,
  checkFillAnswer,
  checkSpotFixAnswer,
  evaluateComposeOffline,
} from '../../lib/grammarLogic';
import { extractErrorMessage } from '../../lib/errors';
import { InteractiveText, type WordClickPayload } from '../InteractiveText';
import { WordSpeakButton } from '../WordSpeakButton';

interface GrammarLessonStudioProps {
  node: GrammarLessonNode;
  totalNodes: number;
  progress?: GrammarNodeProgress;
  customExercises?: GrammarExercise[];
  fontScale: FontScale;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  vocabLookupMap: Map<string, VocabEntry>;
  canUseAiCoach: boolean;
  onWordClick: (payload: WordClickPayload) => void;
  onBackToRoadmap: () => void;
  onPrevNode?: () => void;
  onNextNode?: () => void;
  onCompleteLesson: (scorePercent: number, missedIds: string[]) => Promise<void>;
  onCheckGrammarSentence: (input: CheckGrammarSentenceInput) => Promise<CheckGrammarSentenceResult>;
  onGenerateExtraDrills: () => Promise<number>;
}

type StudioStep = 'learn' | 'practice' | 'summary';

const SLOT_ROLE_STYLE: Record<GrammarSlotRole, string> = {
  subject: 'bg-blue-50 text-blue-800 ring-blue-200 dark:bg-blue-950/40 dark:text-blue-200 dark:ring-blue-800/60',
  aux: 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-200 dark:ring-amber-800/60',
  verb: 'bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-200 dark:ring-emerald-800/60',
  object: 'bg-violet-50 text-violet-800 ring-violet-200 dark:bg-violet-950/40 dark:text-violet-200 dark:ring-violet-800/60',
  modifier: 'bg-slate-100 text-slate-700 ring-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-700',
  connector: 'bg-rose-50 text-rose-800 ring-rose-200 dark:bg-rose-950/40 dark:text-rose-200 dark:ring-rose-800/60',
};

function renderHighlightedSentence(
  sentence: string,
  highlight: string,
  vocabLookupMap: Map<string, VocabEntry>,
  onWordClick: (payload: WordClickPayload) => void,
  source: string,
) {
  const parts = buildGrammarHighlightParts(sentence, highlight);
  return (
    <span className="leading-snug">
      {parts.map((part, idx) =>
        part.highlighted ? (
          <mark
            key={idx}
            className="rounded bg-[#e5eeff] px-1 py-0.5 font-semibold text-[#183c81] dark:bg-[#407ff2]/25 dark:text-[#adcbff]"
          >
            <InteractiveText
              text={part.text}
              vocabLookupMap={vocabLookupMap}
              onWordClick={onWordClick}
              source={source}
              subject="English Grammar"
            />
          </mark>
        ) : (
          <InteractiveText
            key={idx}
            text={part.text}
            vocabLookupMap={vocabLookupMap}
            onWordClick={onWordClick}
            source={source}
            subject="English Grammar"
          />
        ),
      )}
    </span>
  );
}

export const GrammarLessonStudio: React.FC<GrammarLessonStudioProps> = ({
  node,
  totalNodes,
  customExercises,
  speechAccent,
  speechRate,
  speechEngine,
  vocabLookupMap,
  canUseAiCoach,
  onWordClick,
  onBackToRoadmap,
  onPrevNode,
  onNextNode,
  onCompleteLesson,
  onCheckGrammarSentence,
  onGenerateExtraDrills,
}) => {
  const [step, setStep] = useState<StudioStep>('learn');
  const [exIndex, setExIndex] = useState(0);
  const [useCustomPool, setUseCustomPool] = useState(false);

  // Per-exercise state
  const [selectedChoice, setSelectedChoice] = useState('');
  const [fillInput, setFillInput] = useState('');
  const [spotSegIdx, setSpotSegIdx] = useState<number | null>(null);
  const [spotFixChoice, setSpotFixChoice] = useState('');
  const [composeInput, setComposeInput] = useState('');
  const [composeAiBusy, setComposeAiBusy] = useState(false);
  const [composeAiError, setComposeAiError] = useState('');
  const [composeAiResult, setComposeAiResult] = useState<CheckGrammarSentenceResult | null>(null);
  const [composeShowOfflineRef, setComposeShowOfflineRef] = useState(false);

  const [submitted, setSubmitted] = useState(false);
  const [isCurrentCorrect, setIsCurrentCorrect] = useState(false);
  const [resultsByExId, setResultsByExId] = useState<Record<string, boolean>>({});
  const [genBusy, setGenBusy] = useState(false);
  const [genMsg, setGenMsg] = useState('');

  const activeExercises = useMemo(() => {
    if (useCustomPool && customExercises && customExercises.length > 0) {
      return customExercises.slice(0, 5);
    }
    return node.exercises;
  }, [node.exercises, customExercises, useCustomPool]);

  const currentEx: GrammarExercise | undefined = activeExercises[exIndex];

  useEffect(() => {
    setStep('learn');
    setExIndex(0);
    setUseCustomPool(false);
    setResultsByExId({});
    setGenMsg('');
  }, [node.id]);

  useEffect(() => {
    setSelectedChoice('');
    setFillInput('');
    setSpotSegIdx(null);
    setSpotFixChoice('');
    setComposeInput('');
    setComposeAiBusy(false);
    setComposeAiError('');
    setComposeAiResult(null);
    setComposeShowOfflineRef(false);
    setSubmitted(false);
    setIsCurrentCorrect(false);
  }, [currentEx?.id, exIndex, step]);

  const ruleFormulaSummary = useMemo(
    () => node.formula_slots.map((s) => s.label).join(' + '),
    [node.formula_slots],
  );

  const recordOutcome = (exId: string, ok: boolean) => {
    setSubmitted(true);
    setIsCurrentCorrect(ok);
    setResultsByExId((prev) => ({ ...prev, [exId]: ok }));
  };

  const handleSubmitChoice = (opt: string) => {
    if (!currentEx || currentEx.type !== 'choice' || submitted) return;
    setSelectedChoice(opt);
    recordOutcome(currentEx.id, checkChoiceAnswer(currentEx, opt));
  };

  const handleSubmitFill = () => {
    if (!currentEx || currentEx.type !== 'fill' || submitted || !fillInput.trim()) return;
    recordOutcome(currentEx.id, checkFillAnswer(currentEx, fillInput));
  };

  const handleSubmitSpotFix = (fixOpt: string) => {
    if (!currentEx || currentEx.type !== 'spot_fix' || submitted || spotSegIdx === null) return;
    setSpotFixChoice(fixOpt);
    recordOutcome(currentEx.id, checkSpotFixAnswer(currentEx, spotSegIdx, fixOpt));
  };

  const handleAiCheckCompose = async (ex: GrammarComposeExercise) => {
    if (!composeInput.trim() || composeAiBusy) return;
    setComposeAiError('');
    setComposeAiBusy(true);
    try {
      const res = await onCheckGrammarSentence({
        node_id: node.id,
        node_title: node.title_zh,
        rule_formula: ruleFormulaSummary,
        target_zh: ex.prompt_zh,
        reference_en: ex.reference_en,
        user_sentence: composeInput.trim(),
      });
      setComposeAiResult(res);
      recordOutcome(ex.id, res.is_correct);
    } catch (err) {
      setComposeAiError(extractErrorMessage(err, 'AI 批改失败，可改用离线参考对照'));
      setComposeShowOfflineRef(true);
    } finally {
      setComposeAiBusy(false);
    }
  };

  const handleNextPracticeStep = async () => {
    if (exIndex + 1 < activeExercises.length) {
      setExIndex((i) => i + 1);
      return;
    }
    const total = activeExercises.length || 1;
    const correctCount = activeExercises.filter((ex) => resultsByExId[ex.id]).length;
    const missedIds = activeExercises.filter((ex) => !resultsByExId[ex.id]).map((ex) => ex.id);
    const scorePercent = Math.round((correctCount / total) * 100);
    setStep('summary');
    await onCompleteLesson(scorePercent, missedIds);
  };

  const handleGenerateMore = async () => {
    setGenMsg('');
    setGenBusy(true);
    try {
      const added = await onGenerateExtraDrills();
      if (added > 0) {
        setUseCustomPool(true);
        setResultsByExId({});
        setExIndex(0);
        setStep('practice');
        setGenMsg(`已新增 ${added} 题 AI 专属加练`);
      }
    } catch (err) {
      setGenMsg(extractErrorMessage(err, '生成加练失败'));
    } finally {
      setGenBusy(false);
    }
  };

  const scoreStats = useMemo(() => {
    const total = activeExercises.length || 1;
    const correct = activeExercises.filter((ex) => resultsByExId[ex.id]).length;
    return {
      total,
      correct,
      percent: Math.round((correct / total) * 100),
      missed: activeExercises.filter((ex) => !resultsByExId[ex.id]),
    };
  }, [activeExercises, resultsByExId]);

  const composeOfflineEval =
    currentEx?.type === 'compose' && composeShowOfflineRef
      ? evaluateComposeOffline(currentEx, composeInput)
      : null;

  return (
    <div
      data-testid="grammar-lesson-studio"
      className="mx-auto flex w-full max-w-4xl flex-col gap-2.5 md:h-full md:min-h-0"
    >
      {/* 1. 顶部精简控制条 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onBackToRoadmap}
            className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[9px] px-2.5 py-1 text-xs font-medium"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>路线图</span>
          </button>
          <span className="rounded-md bg-[#e5eeff] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
            {String(node.order).padStart(2, '0')}/{totalNodes}
          </span>
          <h1 className="truncate text-sm font-bold text-[var(--panelo-fg)] sm:text-base">
            {node.title_zh}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-[9px] bg-[var(--panelo-subtle)] p-0.5 ring-1 ring-[var(--panelo-hairline)]">
            <button
              type="button"
              onClick={() => setStep('learn')}
              className={`rounded-[7px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                step === 'learn'
                  ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                  : 'text-[var(--panelo-fg-muted)]'
              }`}
            >
              ① 骨架图解
            </button>
            <button
              type="button"
              onClick={() => {
                setResultsByExId({});
                setExIndex(0);
                setStep('practice');
              }}
              className={`rounded-[7px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                step === 'practice' || step === 'summary'
                  ? 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs'
                  : 'text-[var(--panelo-fg-muted)]'
              }`}
            >
              ② 5 题快练
            </button>
          </div>

          {canUseAiCoach && (
            <button
              type="button"
              disabled={genBusy}
              onClick={() => void handleGenerateMore()}
              className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[9px] px-2.5 py-1 text-[11px] font-medium whitespace-nowrap disabled:opacity-50"
            >
              {genBusy ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Sparkles className="h-3 w-3 text-[#4062e0] dark:text-[#7498ff]" />
              )}
              <span>AI 加练</span>
            </button>
          )}
        </div>
      </div>

      {genMsg && (
        <div className="shrink-0 rounded-lg bg-[#e5eeff]/70 px-3 py-1 text-xs text-[#183c81] dark:bg-[#407ff2]/15 dark:text-[#adcbff]">
          {genMsg}
        </div>
      )}

      {/* 2. 中间单屏主卡 */}
      <div className="flex flex-col justify-between rounded-[16px] bg-[var(--panelo-card)] p-3.5 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-5 md:min-h-0 md:flex-1 md:overflow-hidden">
        {step === 'learn' && (
          <div className="flex flex-col justify-between gap-2.5 md:h-full md:min-h-0">
            {/* 视觉公式槽位 + 一句话原理 */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {node.formula_slots.map((slot, idx) => (
                  <React.Fragment key={`${slot.label}-${idx}`}>
                    {idx > 0 && (
                      <span className="font-mono text-xs text-[var(--panelo-fg-muted)]">+</span>
                    )}
                    <span
                      className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold ring-1 ${SLOT_ROLE_STYLE[slot.role]}`}
                    >
                      <span>{slot.label}</span>
                      {slot.hint && (
                        <span className="text-[10px] font-normal opacity-75">({slot.hint})</span>
                      )}
                    </span>
                  </React.Fragment>
                ))}
              </div>
              <p className="text-xs font-medium text-[var(--panelo-fg-secondary)]">
                核心规律：{node.one_liner_zh}
              </p>
            </div>

            {/* 三行最小对比正误卡（延续同义词卡高密度单屏体验） */}
            <div className="grid gap-2 md:min-h-0 md:flex-1 md:grid-rows-3">
              {node.contrast_rows.map((row, idx) => {
                const isPitfall = row.kind === 'pitfall';
                return (
                  <div
                    key={`${row.kind}-${idx}`}
                    className={`flex flex-col justify-center rounded-xl px-3 py-2 ring-1 ${
                      isPitfall
                        ? 'bg-rose-50/55 ring-rose-200/80 dark:bg-rose-950/20 dark:ring-rose-800/50'
                        : 'bg-[var(--panelo-subtle)] ring-[var(--panelo-hairline)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                              isPitfall
                                ? 'bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200'
                                : 'bg-[var(--panelo-card)] text-[var(--panelo-fg-secondary)] ring-1 ring-[var(--panelo-border)]'
                            }`}
                          >
                            0{idx + 1} · {row.badge}
                          </span>
                          <span className="text-[11px] text-[var(--panelo-fg-muted)]">
                            {row.note_zh}
                          </span>
                        </div>

                        {isPitfall && row.wrong_en && (
                          <div className="font-mono text-xs text-rose-700 line-through dark:text-rose-300">
                            ✗ {row.wrong_en}
                          </div>
                        )}

                        <div className="text-sm font-medium text-[var(--panelo-fg)] sm:text-[15px]">
                          {isPitfall && (
                            <span className="mr-1.5 font-mono text-xs font-bold text-emerald-600 dark:text-emerald-400">
                              ✓
                            </span>
                          )}
                          {renderHighlightedSentence(
                            row.sentence_en,
                            row.highlight,
                            vocabLookupMap,
                            onWordClick,
                            node.title_zh,
                          )}
                        </div>
                      </div>

                      <WordSpeakButton
                        text={row.sentence_en}
                        accent={speechAccent}
                        rate={speechRate}
                        engine={speechEngine}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {step === 'practice' && currentEx && (
          <div className="flex flex-col justify-between gap-3 md:h-full md:min-h-0">
            {/* 练习进度点 */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--panelo-hairline)] pb-2">
              <div className="flex items-center gap-1.5">
                {activeExercises.map((ex, idx) => {
                  const res = resultsByExId[ex.id];
                  return (
                    <span
                      key={ex.id}
                      className={`h-2 rounded-full transition-all ${
                        idx === exIndex
                          ? 'w-6 bg-[#4062e0] dark:bg-[#5b7df5]'
                          : res === true
                            ? 'w-2 bg-emerald-500'
                            : res === false
                              ? 'w-2 bg-rose-500'
                              : 'w-2 bg-[var(--panelo-border)]'
                      }`}
                    />
                  );
                })}
                <span className="ml-1.5 font-mono text-xs text-[var(--panelo-fg-muted)]">
                  第 {exIndex + 1} / {activeExercises.length} 题
                </span>
              </div>
              <span className="rounded bg-[var(--panelo-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-muted)]">
                {currentEx.type === 'choice'
                  ? '直觉单选'
                  : currentEx.type === 'fill'
                    ? '精准填空'
                    : currentEx.type === 'spot_fix'
                      ? '找错修复'
                      : '短句造句'}
              </span>
            </div>

            {/* 题目交互体 */}
            <div className="flex flex-1 flex-col justify-center gap-3 md:min-h-0">
              <div className="text-xs font-medium text-[var(--panelo-fg-muted)]">
                {currentEx.prompt_zh}
              </div>

              {currentEx.type === 'choice' && (
                <>
                  <div className="rounded-xl bg-[var(--panelo-subtle)] p-3.5 text-base font-medium text-[var(--panelo-fg)] ring-1 ring-[var(--panelo-hairline)]">
                    {currentEx.sentence_en.split('___').map((part, i, arr) => (
                      <React.Fragment key={i}>
                        {part}
                        {i < arr.length - 1 && (
                          <span className="mx-1 inline-block min-w-[68px] border-b-2 border-[#4062e0] px-1.5 text-center font-mono text-sm font-semibold text-[#4062e0] dark:text-[#7498ff]">
                            {submitted ? currentEx.answer : selectedChoice || '___'}
                          </span>
                        )}
                      </React.Fragment>
                    ))}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {currentEx.options.map((opt) => {
                      const picked = selectedChoice === opt;
                      const isAns = opt === currentEx.answer;
                      return (
                        <button
                          key={opt}
                          type="button"
                          disabled={submitted}
                          onClick={() => handleSubmitChoice(opt)}
                          className={`rounded-xl px-3.5 py-2.5 text-left text-sm font-medium ring-1 transition-all ${
                            submitted
                              ? isAns
                                ? 'bg-emerald-50 text-emerald-900 ring-emerald-400 dark:bg-emerald-950/40 dark:text-emerald-200 dark:ring-emerald-700'
                                : picked
                                  ? 'bg-rose-50 text-rose-900 ring-rose-400 dark:bg-rose-950/40 dark:text-rose-200 dark:ring-rose-700'
                                  : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)] ring-[var(--panelo-hairline)] opacity-60'
                              : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg)] ring-[var(--panelo-border)] hover:ring-[#4062e0]'
                          }`}
                        >
                          {opt}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {currentEx.type === 'fill' && (
                <div className="space-y-3">
                  <div className="rounded-xl bg-[var(--panelo-subtle)] p-3.5 text-base font-medium text-[var(--panelo-fg)] ring-1 ring-[var(--panelo-hairline)]">
                    {currentEx.sentence_en.split('___').map((part, i, arr) => (
                      <React.Fragment key={i}>
                        {part}
                        {i < arr.length - 1 && (
                          <span className="mx-1 inline-block min-w-[76px] border-b-2 border-[#4062e0] px-1.5 text-center font-mono text-sm font-semibold text-[#4062e0] dark:text-[#7498ff]">
                            {submitted ? currentEx.answers[0] : fillInput || '___'}
                          </span>
                        )}
                      </React.Fragment>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      disabled={submitted}
                      value={fillInput}
                      onChange={(e) => setFillInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSubmitFill();
                      }}
                      placeholder={
                        currentEx.base_hint
                          ? `提示：${currentEx.base_hint}`
                          : '输入正确词形后按 Enter…'
                      }
                      className="min-w-[200px] flex-1 rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-3 py-2 font-mono text-sm text-[var(--panelo-fg)] focus:outline-none focus:ring-2 focus:ring-[#4062e0]"
                    />
                    {!submitted && (
                      <button
                        type="button"
                        disabled={!fillInput.trim()}
                        onClick={handleSubmitFill}
                        className="panelo-cta rounded-[10px] px-4 py-2 text-xs font-semibold disabled:opacity-45"
                      >
                        核对答案
                      </button>
                    )}
                  </div>
                </div>
              )}

              {currentEx.type === 'spot_fix' && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--panelo-subtle)] p-3.5 ring-1 ring-[var(--panelo-hairline)]">
                    {currentEx.segments.map((seg, idx) => {
                      const picked = spotSegIdx === idx;
                      const isErrSeg = idx === currentEx.error_index;
                      return (
                        <button
                          key={`${seg}-${idx}`}
                          type="button"
                          disabled={submitted}
                          onClick={() => setSpotSegIdx(idx)}
                          className={`rounded-lg px-2.5 py-1.5 text-sm font-medium ring-1 transition-all ${
                            submitted
                              ? isErrSeg
                                ? 'bg-emerald-50 text-emerald-900 ring-emerald-400 dark:bg-emerald-950/40 dark:text-emerald-200'
                                : 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] ring-[var(--panelo-border)]'
                              : picked
                                ? 'bg-[#e5eeff] text-[#183c81] ring-[#4062e0] dark:bg-[#407ff2]/25 dark:text-[#adcbff]'
                                : 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] ring-[var(--panelo-border)] hover:ring-[#4062e0]'
                          }`}
                        >
                          {submitted && isErrSeg ? (
                            <>
                              <span className="mr-1.5 line-through opacity-60">{seg}</span>
                              <span className="font-semibold">→ {currentEx.answer}</span>
                            </>
                          ) : (
                            seg
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {spotSegIdx !== null && !submitted && (
                    <div className="space-y-1.5">
                      <div className="text-xs text-[var(--panelo-fg-muted)]">
                        把「<span className="font-mono">{currentEx.segments[spotSegIdx]}</span>」改成哪一个？
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {currentEx.fix_options.map((fix) => (
                          <button
                            key={fix}
                            type="button"
                            onClick={() => handleSubmitSpotFix(fix)}
                            className="rounded-lg bg-[var(--panelo-subtle)] px-3 py-1.5 text-sm font-medium text-[var(--panelo-fg)] ring-1 ring-[var(--panelo-border)] hover:ring-[#4062e0]"
                          >
                            {fix}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {currentEx.type === 'compose' && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="rounded bg-[#e5eeff] px-2 py-0.5 font-mono font-medium text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
                      公式：{currentEx.formula_hint}
                    </span>
                    {currentEx.starter_hint && (
                      <span className="text-[var(--panelo-fg-muted)]">
                        开头提示：<code className="font-mono">{currentEx.starter_hint}</code>
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <input
                      type="text"
                      disabled={submitted}
                      value={composeInput}
                      onChange={(e) => setComposeInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && composeInput.trim() && !submitted) {
                          if (canUseAiCoach) {
                            void handleAiCheckCompose(currentEx);
                          } else {
                            setComposeShowOfflineRef(true);
                          }
                        }
                      }}
                      placeholder="用上面刚学的语法骨架写出一句完整英文…"
                      className="min-w-[220px] flex-1 rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-3 py-2 text-sm text-[var(--panelo-fg)] focus:outline-none focus:ring-2 focus:ring-[#4062e0]"
                    />
                    {!submitted && (
                      <>
                        {canUseAiCoach && (
                          <button
                            type="button"
                            disabled={composeAiBusy || !composeInput.trim()}
                            onClick={() => void handleAiCheckCompose(currentEx)}
                            className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-semibold disabled:opacity-45"
                          >
                            {composeAiBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            <span>AI 精准核对</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setComposeShowOfflineRef(true)}
                          className="panelo-btn-secondary rounded-[10px] px-3 py-2 text-xs font-medium"
                        >
                          离线对照参考句
                        </button>
                      </>
                    )}
                  </div>

                  {composeAiError && (
                    <div className="text-xs text-amber-700 dark:text-amber-300">{composeAiError}</div>
                  )}

                  {composeShowOfflineRef && !submitted && (
                    <div className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)] space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--panelo-fg)]">
                          参考答案：{currentEx.reference_en}
                        </span>
                        <WordSpeakButton
                          text={currentEx.reference_en}
                          accent={speechAccent}
                          rate={speechRate}
                          engine={speechEngine}
                        />
                      </div>
                      {composeOfflineEval && !composeOfflineEval.matchedKeywords && composeOfflineEval.missingKeywords.length > 0 && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-300">
                          关键词提示：建议包含 {composeOfflineEval.missingKeywords.join(' / ')}
                        </div>
                      )}
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => recordOutcome(currentEx.id, true)}
                          className="rounded-lg bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-700"
                        >
                          我写对了
                        </button>
                        <button
                          type="button"
                          onClick={() => recordOutcome(currentEx.id, false)}
                          className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-700 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
                        >
                          没写对（记入抽查）
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* 提交后即时 1 行诊断 */}
              {submitted && (
                <div
                  className={`flex items-start justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs ring-1 ${
                    isCurrentCorrect
                      ? 'bg-emerald-50 text-emerald-900 ring-emerald-200 dark:bg-emerald-950/35 dark:text-emerald-200 dark:ring-emerald-800/50'
                      : 'bg-rose-50 text-rose-900 ring-rose-200 dark:bg-rose-950/35 dark:text-rose-200 dark:ring-rose-800/50'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {isCurrentCorrect ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                    )}
                    <div className="space-y-0.5">
                      <div className="font-semibold">
                        {composeAiResult
                          ? composeAiResult.verdict_zh
                          : isCurrentCorrect
                            ? '完全正确！'
                            : '这里差了一步：'}
                      </div>
                      {composeAiResult ? (
                        <div>
                          标准改写：<span className="font-mono font-semibold">{composeAiResult.corrected_en}</span>
                        </div>
                      ) : (
                        <div>{currentEx.explanation_zh}</div>
                      )}
                    </div>
                  </div>
                  {(composeAiResult?.corrected_en ||
                    (currentEx.type === 'compose' && currentEx.reference_en)) && (
                    <WordSpeakButton
                      text={
                        composeAiResult?.corrected_en ||
                        (currentEx.type === 'compose' ? currentEx.reference_en : '')
                      }
                      accent={speechAccent}
                      rate={speechRate}
                      engine={speechEngine}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {step === 'summary' && (
          <div className="flex flex-col items-center justify-center gap-3 py-4 text-center md:h-full">
            <div className="inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-[#e5eeff] font-mono text-lg font-bold text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
              {scoreStats.percent}%
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[var(--panelo-fg)]">
                {scoreStats.percent >= 80
                  ? `过关！答对 ${scoreStats.correct} / ${scoreStats.total} 题`
                  : `答对 ${scoreStats.correct} / ${scoreStats.total} 题，建议再过一遍错题`}
              </h2>
              <p className="text-xs text-[var(--panelo-fg-muted)]">
                {scoreStats.percent >= 80
                  ? '已自动排入「语法抽查」艾宾浩斯记忆队列，明天会抽查 2 题巩固。'
                  : '本关已标记在「语法抽查」中优先巩固，点下面可立刻重练或 AI 加练。'}
              </p>
            </div>
            {scoreStats.missed.length > 0 && (
              <div className="w-full max-w-lg rounded-xl bg-[var(--panelo-subtle)] p-3 text-left text-xs text-[var(--panelo-fg-secondary)] ring-1 ring-[var(--panelo-hairline)]">
                <div className="mb-1 font-semibold text-[var(--panelo-fg)]">本轮易错点回看：</div>
                <ul className="list-disc space-y-0.5 pl-4">
                  {scoreStats.missed.map((m) => (
                    <li key={m.id}>{m.explanation_zh}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. 底部单行操作栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2">
        <button
          type="button"
          disabled={!onPrevNode}
          onClick={onPrevNode}
          className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium disabled:opacity-40"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>上一关</span>
        </button>

        <div className="flex items-center gap-2">
          {step === 'learn' && (
            <button
              type="button"
              onClick={() => {
                setResultsByExId({});
                setExIndex(0);
                setStep('practice');
              }}
              className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-5 py-2 text-xs font-semibold sm:text-sm"
            >
              <span>开始 {activeExercises.length} 题快练</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}

          {step === 'practice' && (
            <button
              type="button"
              disabled={!submitted}
              onClick={() => void handleNextPracticeStep()}
              className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-5 py-2 text-xs font-semibold disabled:opacity-45 sm:text-sm"
            >
              <span>
                {exIndex + 1 < activeExercises.length ? '下一题' : '完成本关'}
              </span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}

          {step === 'summary' && (
            <>
              <button
                type="button"
                onClick={() => {
                  setResultsByExId({});
                  setExIndex(0);
                  setStep('practice');
                }}
                className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3.5 py-2 text-xs font-medium"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>再练一遍</span>
              </button>
              {onNextNode && (
                <button
                  type="button"
                  onClick={onNextNode}
                  className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold sm:text-sm"
                >
                  <span>下一关</span>
                  <Check className="h-3.5 w-3.5" />
                </button>
              )}
            </>
          )}
        </div>

        <button
          type="button"
          disabled={!onNextNode}
          onClick={onNextNode}
          className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-2 text-xs font-medium disabled:opacity-40"
        >
          <span>下一关</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
};
