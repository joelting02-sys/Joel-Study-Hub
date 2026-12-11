import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Check, Eye, RotateCcw } from 'lucide-react';
import type {
  GrammarExercise,
  GrammarLessonNode,
  GrammarNodeProgress,
} from '../../types/studyhub';
import {
  checkChoiceAnswer,
  checkFillAnswer,
  checkSpotFixAnswer,
  pickReviewExercisesForNode,
} from '../../lib/grammarLogic';
import { getReviewStageInfo } from '../../lib/vocabLogic';
import { PaneloHatchProgress } from '../ui/PaneloPrimitives';

interface GrammarReviewCardProps {
  dueNodes: GrammarLessonNode[];
  allNodes: GrammarLessonNode[];
  progressMap: Record<string, GrammarNodeProgress>;
  customDrillsMap: Record<string, GrammarExercise[]>;
  onRecordReview: (nodeId: string, remembered: boolean) => Promise<void>;
  onGoToRoadmap: (nodeId?: string) => void;
}

export const GrammarReviewCard: React.FC<GrammarReviewCardProps> = ({
  dueNodes,
  allNodes,
  progressMap,
  customDrillsMap,
  onRecordReview,
  onGoToRoadmap,
}) => {
  const [practiceAnyNode, setPracticeAnyNode] = useState<GrammarLessonNode | null>(null);
  const currentNode = dueNodes[0] ?? practiceAnyNode;

  const [exIdx, setExIdx] = useState(0);
  const [showFormula, setShowFormula] = useState(false);
  const [selectedChoice, setSelectedChoice] = useState('');
  const [fillInput, setFillInput] = useState('');
  const [spotSegIdx, setSpotSegIdx] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [isCorrect, setIsCorrect] = useState(false);
  const [allDoneCount, setAllDoneCount] = useState(0);

  const reviewExercises = useMemo(() => {
    if (!currentNode) return [];
    return pickReviewExercisesForNode(
      currentNode,
      progressMap[currentNode.id],
      customDrillsMap[currentNode.id],
      2,
    );
  }, [currentNode, progressMap, customDrillsMap]);

  const activeEx = reviewExercises[exIdx];

  useEffect(() => {
    setExIdx(0);
    setShowFormula(false);
    setAllDoneCount(0);
  }, [currentNode?.id]);

  useEffect(() => {
    setSelectedChoice('');
    setFillInput('');
    setSpotSegIdx(null);
    setSubmitted(false);
    setIsCorrect(false);
  }, [activeEx?.id, exIdx]);

  if (!currentNode) {
    const practicedList = allNodes.filter((n) => Boolean(progressMap[n.id]));
    return (
      <div
        data-testid="grammar-srs-review"
        className="mx-auto flex w-full max-w-3xl flex-col items-center justify-center rounded-[16px] bg-[var(--panelo-card)] p-8 text-center shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] md:h-full"
      >
        <div className="space-y-2">
          <h2 className="text-base font-bold text-[var(--panelo-fg)]">
            {practicedList.length === 0
              ? '还没有已学习的语法节点'
              : '今日到期的语法抽查已全部完成！'}
          </h2>
          <p className="text-xs text-[var(--panelo-fg-muted)]">
            {practicedList.length === 0
              ? '先去「语法路线」完成第 01 关，系统会自动按 1→3→7→15 天为你安排抽查。'
              : '太稳了！明天的复习节点会自动出现在这里，也可以随时自由抽查已学语法。'}
          </p>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => onGoToRoadmap()}
            className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold"
          >
            <span>去语法路线</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
          {practicedList.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const picked = practicedList[Math.floor(Math.random() * practicedList.length)];
                setPracticeAnyNode(picked);
              }}
              className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3.5 py-2 text-xs font-medium"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>自由抽查 1 关</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const prog = progressMap[currentNode.id];
  const stage = getReviewStageInfo(prog?.review?.interval_days || 1);

  const handleFinishExercise = (ok: boolean) => {
    setSubmitted(true);
    setIsCorrect(ok);
    setAllDoneCount((c) => c + 1);
  };

  return (
    <div
      data-testid="grammar-srs-review"
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 md:h-full md:min-h-0"
    >
      {/* 顶部艾宾浩斯进度 */}
      <div className="shrink-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="rounded-md bg-[#e5eeff] px-2 py-0.5 font-mono text-xs font-semibold text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
              {String(currentNode.order).padStart(2, '0')} · {currentNode.title_zh}
            </span>
            <span className="font-mono text-xs text-[var(--panelo-fg-muted)]">
              第 {stage.stage}/{stage.totalStages} 轮 · 待抽查 {dueNodes.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowFormula((v) => !v)}
            className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[9px] px-2.5 py-1 text-xs font-medium"
          >
            <Eye className="h-3.5 w-3.5" />
            <span>{showFormula ? '回到抽查题' : '看一眼骨架'}</span>
          </button>
        </div>
        <PaneloHatchProgress
          percent={(stage.stage / stage.totalStages) * 100}
          tone="accent"
          heightClass="h-1.5"
        />
      </div>

      {/* 中间单屏卡 */}
      <div className="flex flex-col justify-center rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-5 md:min-h-0 md:flex-1 md:overflow-hidden">
        {showFormula ? (
          <div className="space-y-3">
            <div className="text-xs font-semibold text-[var(--panelo-fg-muted)]">
              核心公式：{currentNode.one_liner_zh}
            </div>
            <div className="space-y-2">
              {currentNode.contrast_rows.map((r, i) => (
                <div
                  key={i}
                  className="rounded-xl bg-[var(--panelo-subtle)] px-3 py-2 text-sm ring-1 ring-[var(--panelo-hairline)]"
                >
                  <span className="mr-2 font-mono text-xs text-[var(--panelo-fg-muted)]">
                    0{i + 1}
                  </span>
                  <span className="font-medium text-[var(--panelo-fg)]">{r.sentence_en}</span>
                  <span className="ml-2 text-xs text-[var(--panelo-fg-muted)]">· {r.note_zh}</span>
                </div>
              ))}
            </div>
          </div>
        ) : activeEx ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs text-[var(--panelo-fg-muted)]">
              <span>{activeEx.prompt_zh}</span>
              <span className="font-mono">
                抽查 {exIdx + 1}/{reviewExercises.length}
              </span>
            </div>

            {activeEx.type === 'choice' && (
              <>
                <div className="rounded-xl bg-[var(--panelo-subtle)] p-3.5 text-base font-medium text-[var(--panelo-fg)] ring-1 ring-[var(--panelo-hairline)]">
                  {activeEx.sentence_en}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {activeEx.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      disabled={submitted}
                      onClick={() => {
                        setSelectedChoice(opt);
                        handleFinishExercise(checkChoiceAnswer(activeEx, opt));
                      }}
                      className={`rounded-xl px-3.5 py-2.5 text-left text-sm font-medium ring-1 transition-all ${
                        submitted
                          ? opt === activeEx.answer
                            ? 'bg-emerald-50 text-emerald-900 ring-emerald-400 dark:bg-emerald-950/40 dark:text-emerald-200'
                            : selectedChoice === opt
                              ? 'bg-rose-50 text-rose-900 ring-rose-400 dark:bg-rose-950/40 dark:text-rose-200'
                              : 'bg-[var(--panelo-subtle)] opacity-55 ring-[var(--panelo-hairline)]'
                          : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg)] ring-[var(--panelo-border)] hover:ring-[#4062e0]'
                      }`}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              </>
            )}

            {activeEx.type === 'fill' && (
              <div className="space-y-2.5">
                <div className="rounded-xl bg-[var(--panelo-subtle)] p-3.5 text-base font-medium text-[var(--panelo-fg)] ring-1 ring-[var(--panelo-hairline)]">
                  {activeEx.sentence_en}
                </div>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    disabled={submitted}
                    value={fillInput}
                    onChange={(e) => setFillInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && fillInput.trim() && !submitted) {
                        handleFinishExercise(checkFillAnswer(activeEx, fillInput));
                      }
                    }}
                    placeholder={activeEx.base_hint ? `提示：${activeEx.base_hint}` : '输入答案…'}
                    className="min-w-[180px] flex-1 rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-3 py-2 font-mono text-sm text-[var(--panelo-fg)]"
                  />
                  {!submitted && (
                    <button
                      type="button"
                      disabled={!fillInput.trim()}
                      onClick={() => handleFinishExercise(checkFillAnswer(activeEx, fillInput))}
                      className="panelo-cta rounded-[10px] px-4 py-2 text-xs font-semibold disabled:opacity-45"
                    >
                      核对
                    </button>
                  )}
                </div>
              </div>
            )}

            {activeEx.type === 'spot_fix' && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-2 rounded-xl bg-[var(--panelo-subtle)] p-3.5 ring-1 ring-[var(--panelo-hairline)]">
                  {activeEx.segments.map((seg, idx) => (
                    <button
                      key={idx}
                      type="button"
                      disabled={submitted}
                      onClick={() => setSpotSegIdx(idx)}
                      className={`rounded-lg px-2.5 py-1.5 text-sm font-medium ring-1 ${
                        submitted && idx === activeEx.error_index
                          ? 'bg-emerald-50 text-emerald-900 ring-emerald-400 dark:bg-emerald-950/40 dark:text-emerald-200'
                          : spotSegIdx === idx
                            ? 'bg-[#e5eeff] text-[#183c81] ring-[#4062e0] dark:bg-[#407ff2]/25 dark:text-[#adcbff]'
                            : 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] ring-[var(--panelo-border)]'
                      }`}
                    >
                      {seg}
                    </button>
                  ))}
                </div>
                {spotSegIdx !== null && !submitted && (
                  <div className="flex flex-wrap gap-2">
                    {activeEx.fix_options.map((fix) => (
                      <button
                        key={fix}
                        type="button"
                        onClick={() =>
                          handleFinishExercise(checkSpotFixAnswer(activeEx, spotSegIdx, fix))
                        }
                        className="rounded-lg bg-[var(--panelo-subtle)] px-3 py-1.5 text-sm font-medium ring-1 ring-[var(--panelo-border)] hover:ring-[#4062e0]"
                      >
                        {fix}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {submitted && (
              <div
                className={`rounded-xl px-3.5 py-2 text-xs ring-1 ${
                  isCorrect
                    ? 'bg-emerald-50 text-emerald-900 ring-emerald-200 dark:bg-emerald-950/35 dark:text-emerald-200'
                    : 'bg-rose-50 text-rose-900 ring-rose-200 dark:bg-rose-950/35 dark:text-rose-200'
                }`}
              >
                <strong>{isCorrect ? '✓ 答对了：' : '✗ 再注意一下：'}</strong>
                {activeEx.explanation_zh}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* 底部 SRS 按钮 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => onGoToRoadmap(currentNode.id)}
          className="panelo-btn-secondary rounded-[10px] px-3 py-2 text-xs font-medium"
        >
          回本关精学
        </button>

        <div className="flex items-center gap-2">
          {submitted && exIdx + 1 < reviewExercises.length ? (
            <button
              type="button"
              onClick={() => setExIdx((i) => i + 1)}
              className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold"
            >
              <span>下一抽查题</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={allDoneCount === 0}
                onClick={() => {
                  setPracticeAnyNode(null);
                  void onRecordReview(currentNode.id, false);
                }}
                className="rounded-[10px] border border-rose-300 bg-rose-50 px-4 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-45 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
              >
                还不熟（重置第 1 天）
              </button>
              <button
                type="button"
                disabled={allDoneCount === 0}
                onClick={() => {
                  setPracticeAnyNode(null);
                  void onRecordReview(currentNode.id, true);
                }}
                className="inline-flex items-center gap-1.5 rounded-[10px] bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-45"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{stage.isFinalStage ? '已掌握' : '稳了（下一轮）'}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
