import React from 'react';
import { ArrowRight, CheckCircle2, Clock, Sparkles } from 'lucide-react';
import type {
  GrammarLessonNode,
  GrammarNodeProgress,
  GrammarStageMeta,
} from '../../types/studyhub';
import { formatDateYmd } from '../../lib/vocabLogic';
import { getGrammarRoadmapStats } from '../../lib/grammarLogic';
import { PaneloHatchProgress } from '../ui/PaneloPrimitives';

interface GrammarRoadmapPanelProps {
  stages: GrammarStageMeta[];
  nodes: GrammarLessonNode[];
  progressMap: Record<string, GrammarNodeProgress>;
  onSelectNode: (nodeId: string) => void;
}

export const GrammarRoadmapPanel: React.FC<GrammarRoadmapPanelProps> = ({
  stages,
  nodes,
  progressMap,
  onSelectNode,
}) => {
  const today = formatDateYmd();
  const stats = getGrammarRoadmapStats(nodes, progressMap, today);
  const recommendedNode = nodes.find((n) => n.id === stats.recommendedNodeId) ?? nodes[0];

  return (
    <div className="space-y-5">
      {/* 顶部总览与一键继续条 */}
      <div className="rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--panelo-fg-muted)]">
              <span className="rounded-md bg-[#e5eeff] px-2 py-0.5 font-semibold text-[#183c81] dark:bg-[#407ff2]/15 dark:text-[#adcbff]">
                4 阶段 · {stats.totalNodes} 个核心语法骨架
              </span>
              <span>
                已学 <strong className="font-mono text-[var(--panelo-fg)]">{stats.startedCount}</strong>/{stats.totalNodes}
              </span>
              <span>
                已掌握 <strong className="font-mono text-emerald-600 dark:text-emerald-400">{stats.masteredCount}</strong>
              </span>
              {stats.dueCount > 0 && (
                <span className="rounded-md bg-amber-50 px-2 py-0.5 font-medium text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                  今日待抽查 {stats.dueCount}
                </span>
              )}
            </div>
            <PaneloHatchProgress percent={stats.overallPercent} tone="accent" heightClass="h-2" />
          </div>

          {recommendedNode && (
            <button
              type="button"
              onClick={() => onSelectNode(recommendedNode.id)}
              className="panelo-cta inline-flex shrink-0 items-center gap-2 rounded-[11px] px-4 py-2.5 text-xs font-semibold sm:text-sm"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {stats.startedCount === 0 ? '开始第 01 关：' : '继续学习：'}
                {String(recommendedNode.order).padStart(2, '0')} · {recommendedNode.title_zh}
              </span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 4 阶段 16 节点路线图 */}
      <div className="space-y-5">
        {stages.map((stage) => {
          const stageNodes = nodes.filter((n) => n.stage === stage.id);
          const stageDone = stageNodes.filter((n) => {
            const st = progressMap[n.id]?.status;
            return st === 'learning' || st === 'mastered';
          }).length;

          return (
            <section key={stage.id} className="space-y-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-bold tracking-[-0.01em] text-[var(--panelo-fg)]">
                      {stage.title_zh}
                    </h2>
                    <span className="font-mono text-[11px] text-[var(--panelo-fg-muted)]">
                      {stage.badge_en}
                    </span>
                  </div>
                  <p className="text-xs text-[var(--panelo-fg-muted)]">{stage.subtitle_zh}</p>
                </div>
                <span className="font-mono text-xs text-[var(--panelo-fg-muted)]">
                  {stageDone}/{stageNodes.length}
                </span>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2">
                {stageNodes.map((node) => {
                  const prog = progressMap[node.id];
                  const status = prog?.status ?? 'not_started';
                  const isDue =
                    status === 'learning' && (prog?.review?.next_review || today) <= today;

                  return (
                    <button
                      key={node.id}
                      type="button"
                      data-testid={`grammar-node-${node.id}`}
                      onClick={() => onSelectNode(node.id)}
                      className="group flex items-start justify-between gap-3 rounded-[14px] bg-[var(--panelo-card)] p-3.5 text-left shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] transition-all hover:ring-[#4062e0] dark:hover:ring-[#5b7df5]"
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <span
                          className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-mono text-xs font-bold ${
                            status === 'mastered'
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                              : status === 'learning'
                                ? 'bg-[#e5eeff] text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]'
                                : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)]'
                          }`}
                        >
                          {String(node.order).padStart(2, '0')}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-[var(--panelo-fg)] group-hover:text-[#4062e0] dark:group-hover:text-[#7498ff]">
                            {node.title_zh}
                          </div>
                          <div className="truncate font-mono text-[11px] text-[var(--panelo-fg-muted)]">
                            {node.subtitle_en}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-col items-end gap-1">
                        {status === 'mastered' ? (
                          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" />
                            已掌握
                          </span>
                        ) : isDue ? (
                          <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                            <Clock className="h-3 w-3" />
                            待抽查
                          </span>
                        ) : status === 'learning' ? (
                          <span className="rounded-md bg-[#e5eeff] px-2 py-0.5 text-[11px] font-medium text-[#183c81] dark:bg-[#407ff2]/15 dark:text-[#adcbff]">
                            复习中
                          </span>
                        ) : (
                          <span className="rounded-md bg-[var(--panelo-subtle)] px-2 py-0.5 text-[11px] text-[var(--panelo-fg-muted)]">
                            未开始
                          </span>
                        )}
                        {prog && prog.attempts > 0 && (
                          <span className="font-mono text-[10.5px] text-[var(--panelo-fg-muted)]">
                            最高 {prog.best_score}%
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
};
