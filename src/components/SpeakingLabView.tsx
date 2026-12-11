import React, { useEffect, useMemo, useState } from 'react';
import type {
  CheckGrammarSentenceInput,
  CheckGrammarSentenceResult,
  FontScale,
  GenerateGrammarDrillsInput,
  GenerateGrammarDrillsResult,
  GenerateSpeakingDrillsInput,
  GenerateSpeakingDrillsResult,
  SpeakingBankFile,
  SpeakingCoachEvaluation,
  SpeakingCoachInput,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  VocabEntry,
} from '../types/studyhub';
import { GRAMMAR_NODES, GRAMMAR_STAGES } from '../lib/grammarCurriculum';
import {
  appendCustomGrammarDrills,
  getDueGrammarNodes,
  recordGrammarLessonCompletion,
  recordGrammarNodeReview,
} from '../lib/grammarLogic';
import { formatDateYmd } from '../lib/vocabLogic';
import { type WordClickPayload } from './InteractiveText';
import { PaneloUnderlineTabs } from './ui/PaneloPrimitives';
import { GrammarRoadmapPanel } from './grammar/GrammarRoadmapPanel';
import { GrammarLessonStudio } from './grammar/GrammarLessonStudio';
import { GrammarReviewCard } from './grammar/GrammarReviewCard';
import { SpeakingCoachPanel } from './grammar/SpeakingCoachPanel';

interface SpeakingLabViewProps {
  speakingBank: SpeakingBankFile;
  words: VocabEntry[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  canUseAiCoach: boolean;
  translationConfigured?: boolean;
  onSaveSpeakingBank: (nextBank: SpeakingBankFile) => Promise<void>;
  onCoachSpeaking: (input: SpeakingCoachInput) => Promise<SpeakingCoachEvaluation>;
  onGenerateDrills?: (input: GenerateSpeakingDrillsInput) => Promise<GenerateSpeakingDrillsResult>;
  onCheckGrammarSentence: (input: CheckGrammarSentenceInput) => Promise<CheckGrammarSentenceResult>;
  onGenerateGrammarDrills: (input: GenerateGrammarDrillsInput) => Promise<GenerateGrammarDrillsResult>;
  onLockViewportChange?: (locked: boolean) => void;
  onWordClick: (payload: WordClickPayload) => void;
}

type GrammarLabTab = 'path' | 'review' | 'coach';

export const SpeakingLabView: React.FC<SpeakingLabViewProps> = ({
  speakingBank,
  words,
  vocabLookupMap,
  fontScale,
  speechAccent,
  speechRate,
  speechEngine,
  canUseAiCoach,
  onSaveSpeakingBank,
  onCoachSpeaking,
  onCheckGrammarSentence,
  onGenerateGrammarDrills,
  onLockViewportChange,
  onWordClick,
}) => {
  const [subTab, setSubTab] = useState<GrammarLabTab>('path');
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);

  const today = formatDateYmd();
  const progressMap = speakingBank.grammar_progress ?? {};
  const customDrillsMap = speakingBank.custom_grammar_drills ?? {};

  const dueGrammarNodes = useMemo(
    () => getDueGrammarNodes(GRAMMAR_NODES, progressMap, today),
    [progressMap, today],
  );

  const activeNodeIndex = useMemo(
    () => (activeNodeId ? GRAMMAR_NODES.findIndex((n) => n.id === activeNodeId) : -1),
    [activeNodeId],
  );
  const activeNode = activeNodeIndex >= 0 ? GRAMMAR_NODES[activeNodeIndex] : null;

  const isStudioOrReviewLocked = (subTab === 'path' && activeNode !== null) || subTab === 'review';

  useEffect(() => {
    onLockViewportChange?.(isStudioOrReviewLocked);
  }, [isStudioOrReviewLocked, onLockViewportChange]);

  useEffect(() => {
    return () => {
      onLockViewportChange?.(false);
    };
  }, [onLockViewportChange]);

  const learningTargetWords = useMemo(() => {
    return words
      .filter((w) => w.status === 'learning' && /^[a-zA-Z][a-zA-Z\s-]{1,28}$/.test(w.word.trim()))
      .slice(0, 6)
      .map((w) => w.word.trim());
  }, [words]);

  return (
    <div
      className={`mx-auto w-full max-w-4xl ${
        isStudioOrReviewLocked ? 'flex flex-col gap-3 md:h-full md:min-h-0' : 'space-y-4'
      }`}
    >
      {/* 当打开单个语法精学 Studio 时隐藏顶部一级 Tab，为 960×640 单屏留出充裕空间 */}
      {!(subTab === 'path' && activeNode !== null) && (
        <div className="shrink-0 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h1 className="text-lg font-bold tracking-[-0.02em] text-[var(--panelo-fg)] sm:text-xl">
                英语语法与结构路线
              </h1>
              <p className="text-xs text-[var(--panelo-fg-muted)]">
                先看懂「公式骨架 + 三行正误对比」，再用 5 题快练与艾宾浩斯抽查把语法练成肌肉记忆
              </p>
            </div>
          </div>

          <PaneloUnderlineTabs
            ariaLabel="语法与结构学习模式"
            activeId={subTab}
            onChange={(id) => {
              const next = id as GrammarLabTab;
              setSubTab(next);
              if (next !== 'path') {
                setActiveNodeId(null);
              }
            }}
            layoutId="grammar-lab-tab-underline"
            items={[
              { id: 'path', label: '语法路线', count: GRAMMAR_NODES.length },
              { id: 'review', label: '语法抽查', count: dueGrammarNodes.length },
              { id: 'coach', label: 'B2 开口批改' },
            ]}
          />
        </div>
      )}

      {subTab === 'path' && !activeNode && (
        <GrammarRoadmapPanel
          stages={GRAMMAR_STAGES}
          nodes={GRAMMAR_NODES}
          progressMap={progressMap}
          onSelectNode={(nodeId) => setActiveNodeId(nodeId)}
        />
      )}

      {subTab === 'path' && activeNode && (
        <div className="md:min-h-0 md:flex-1">
          <GrammarLessonStudio
            node={activeNode}
            totalNodes={GRAMMAR_NODES.length}
            progress={progressMap[activeNode.id]}
            customExercises={customDrillsMap[activeNode.id]}
            fontScale={fontScale}
            speechAccent={speechAccent}
            speechRate={speechRate}
            speechEngine={speechEngine}
            vocabLookupMap={vocabLookupMap}
            canUseAiCoach={canUseAiCoach}
            onWordClick={onWordClick}
            onBackToRoadmap={() => setActiveNodeId(null)}
            onPrevNode={
              activeNodeIndex > 0
                ? () => setActiveNodeId(GRAMMAR_NODES[activeNodeIndex - 1].id)
                : undefined
            }
            onNextNode={
              activeNodeIndex >= 0 && activeNodeIndex + 1 < GRAMMAR_NODES.length
                ? () => setActiveNodeId(GRAMMAR_NODES[activeNodeIndex + 1].id)
                : undefined
            }
            onCompleteLesson={async (scorePercent, missedIds) => {
              const nextBank = recordGrammarLessonCompletion(
                speakingBank,
                activeNode.id,
                scorePercent,
                missedIds,
                today,
              );
              await onSaveSpeakingBank(nextBank);
            }}
            onCheckGrammarSentence={onCheckGrammarSentence}
            onGenerateExtraDrills={async () => {
              const res = await onGenerateGrammarDrills({
                node_id: activeNode.id,
                node_title: activeNode.title_zh,
                rule_formula: activeNode.formula_slots.map((s) => s.label).join(' + '),
                target_words: learningTargetWords.slice(0, 2),
                count: 3,
              });
              const appended = appendCustomGrammarDrills(
                speakingBank,
                activeNode.id,
                res.exercises,
              );
              if (appended.addedCount > 0) {
                await onSaveSpeakingBank(appended.bank);
              }
              return appended.addedCount;
            }}
          />
        </div>
      )}

      {subTab === 'review' && (
        <div className="md:min-h-0 md:flex-1">
          <GrammarReviewCard
            dueNodes={dueGrammarNodes}
            allNodes={GRAMMAR_NODES}
            progressMap={progressMap}
            customDrillsMap={customDrillsMap}
            onRecordReview={async (nodeId, remembered) => {
              const nextBank = recordGrammarNodeReview(speakingBank, nodeId, remembered, today);
              await onSaveSpeakingBank(nextBank);
            }}
            onGoToRoadmap={(nodeId) => {
              setSubTab('path');
              setActiveNodeId(nodeId ?? null);
            }}
          />
        </div>
      )}

      {subTab === 'coach' && (
        <SpeakingCoachPanel
          speakingBank={speakingBank}
          words={words}
          vocabLookupMap={vocabLookupMap}
          fontScale={fontScale}
          speechAccent={speechAccent}
          speechRate={speechRate}
          speechEngine={speechEngine}
          canUseAiCoach={canUseAiCoach}
          onSaveSpeakingBank={onSaveSpeakingBank}
          onCoachSpeaking={onCoachSpeaking}
          onWordClick={onWordClick}
        />
      )}
    </div>
  );
};
