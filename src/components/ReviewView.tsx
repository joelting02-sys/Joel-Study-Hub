/**
 * 复习卡片页面（艾宾浩斯遗忘曲线：第 1 → 3 → 7 → 15 天，共 4 轮；忘了回到第 1 天）
 * - 仅显示今天到期且状态为「学习中」的单词（「已学会」绝不出现在待复习队列）
 * - 正面：英文单词 + 音标 + 英文原句
 * - 背面：中文意思 + 科目与出处；到了第 15 天最后一天可点「会了」直接记入「已学会」
 * - 顶部提供「已学会」按钮，方便随时查看所有已学会的内容并支持退回重新复习
 */

import React, { useContext, useEffect, useMemo, useState } from 'react';
import { Award, Check, CheckCircle2, Eye, Loader2, RotateCcw } from 'lucide-react';
import type {
  FontScale,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  VocabEntry,
  VocabStatus,
} from '../types/studyhub';
import {
  calculateNextReview,
  formatDateYmd,
  getDueReviewWords,
  getReviewStageInfo,
} from '../lib/vocabLogic';
import { formatPhoneticDisplay } from '../lib/lookupHelpers';
import { speakWord } from '../lib/speech';
import {
  InteractiveText,
  PageAnalysisContext,
  StudyWordButton,
  type WordClickPayload,
} from './InteractiveText';
import { WordSpeakButton } from './WordSpeakButton';
import { PaneloUnderlineTabs } from './ui/PaneloPrimitives';

interface ReviewViewProps {
  words: VocabEntry[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  isPopoverOpen: boolean;
  onRecordReview: (id: string, remembered: boolean) => Promise<void>;
  onMarkWordStatus: (id: string, status: VocabStatus) => Promise<void>;
  onWordClick: (payload: WordClickPayload) => void;
  onNavigateVocab: () => void;
}

const READING_SIZE_CLASS: Record<FontScale, string> = {
  normal: 'text-[16px] leading-[1.65]',
  large: 'text-[18px] leading-[1.7]',
  xlarge: 'text-[20px] leading-[1.75]',
};

function formatLearnedDate(iso: string | null): string {
  if (!iso) return '已掌握';
  return iso.slice(0, 10);
}

function getDisplaySynonyms(item: VocabEntry): string[] {
  return Array.from(
    new Map(
      (item.ai_cache?.synonyms || [])
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== item.word.trim().toLowerCase())
        .map((s) => [s.toLowerCase(), s]),
    ).values(),
  ).slice(0, 3);
}

export const ReviewView: React.FC<ReviewViewProps> = ({
  words,
  vocabLookupMap,
  fontScale,
  speechAccent,
  speechRate,
  speechEngine,
  isPopoverOpen,
  onRecordReview,
  onMarkWordStatus,
  onWordClick,
  onNavigateVocab,
}) => {
  const [subTab, setSubTab] = useState<'due' | 'learned'>('due');
  const [revealed, setRevealed] = useState(false);
  const [showContextTranslation, setShowContextTranslation] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [completedCount, setCompletedCount] = useState(0);
  const [graduatedCount, setGraduatedCount] = useState(0);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const today = formatDateYmd();
  const dueWords = useMemo(() => getDueReviewWords(words, today), [words, today]);
  const learnedWords = useMemo(
    () =>
      words
        .filter((w) => w.status === 'learned')
        .sort((a, b) => (b.learned_at || b.added_at).localeCompare(a.learned_at || a.added_at)),
    [words],
  );
  const currentCard = dueWords[0] ?? null;
  const {
    getBlockAnalysis,
    isAnalyzingText,
    requestPageAnalysis,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
  } = useContext(PageAnalysisContext);

  useEffect(() => {
    setRevealed(false);
    setShowContextTranslation(false);
  }, [currentCard?.id]);

  useEffect(() => {
    if (
      subTab !== 'due' ||
      !currentCard?.context ||
      !canAutoPreAnalyze ||
      !autoPreAnalyzeEnabled
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void requestPageAnalysis([currentCard.context], {
        subject: currentCard.subject,
        silent: true,
      });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [
    subTab,
    currentCard?.id,
    currentCard?.context,
    currentCard?.subject,
    canAutoPreAnalyze,
    autoPreAnalyzeEnabled,
    requestPageAnalysis,
  ]);

  // 空格键翻开卡片背面；R 键手动朗读当前单词（仅在显式按键时触发，绝不自动朗读）
  useEffect(() => {
    if (subTab !== 'due' || !currentCard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      if (isPopoverOpen) return;
      if (!revealed && e.code === 'Space') {
        e.preventDefault();
        setRevealed(true);
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        void speakWord(currentCard.word, {
          accent: speechAccent,
          rate: speechRate,
          engine: speechEngine,
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [subTab, currentCard, revealed, isPopoverOpen, speechAccent, speechRate, speechEngine]);

  const handleAnswer = async (remembered: boolean) => {
    if (!currentCard || submitting) return;
    setSubmitting(true);
    try {
      await onRecordReview(currentCard.id, remembered);
      setCompletedCount((c) => c + 1);
      setRevealed(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleGraduateLearned = async () => {
    if (!currentCard || submitting) return;
    setSubmitting(true);
    try {
      await onMarkWordStatus(currentCard.id, 'learned');
      setCompletedCount((c) => c + 1);
      setGraduatedCount((c) => c + 1);
      setRevealed(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestoreLearning = async (id: string) => {
    setRestoringId(id);
    try {
      await onMarkWordStatus(id, 'learning');
    } finally {
      setRestoringId(null);
    }
  };

  const headerSection = (
    <div className="shrink-0 space-y-3 border-b border-[var(--panelo-hairline)] pb-3 md:flex md:flex-row md:items-center md:justify-between md:gap-4 md:space-y-0 md:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2 md:justify-start md:gap-4">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-bold tracking-[-0.02em] text-[var(--panelo-fg)] md:text-lg">
            每日复习
          </h1>
          <span className="hidden rounded-full bg-[var(--panelo-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-muted)] xl:inline-flex">
            艾宾浩斯 1→3→7→15 天
          </span>
        </div>
        <p className="w-full text-xs text-[var(--panelo-fg-muted)] md:hidden">
          艾宾浩斯遗忘曲线 4 轮间隔：第 1 → 3 → 7 → 15 天；最后一天点「会了」即记入「已学会」
        </p>

        {/* 复习页内置「待复习 / 已学会」Panelo 下划线切换 */}
        <PaneloUnderlineTabs
          ariaLabel="复习视图切换"
          layoutId="review-subtab-indicator"
          activeId={subTab}
          onChange={setSubTab}
          className="w-full md:w-auto md:border-b-0"
          items={[
            { id: 'due', label: '今日待复习', count: dueWords.length },
            { id: 'learned', label: '已学会', count: learnedWords.length, icon: CheckCircle2 },
          ]}
        />
      </div>

      <div className="text-xs font-medium tabular-nums text-[var(--panelo-fg-secondary)]">
        今日待复习 {dueWords.length} 词 · 本次完成 {completedCount} 词
        {graduatedCount > 0 ? `（含会了 ${graduatedCount} 词）` : ''}
      </div>
    </div>
  );

  if (subTab === 'learned') {
    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 md:h-full md:min-h-0 md:gap-3.5">
        {headerSection}

        {learnedWords.length === 0 ? (
          <div className="panelo-card flex flex-col items-center justify-center p-10 text-center md:flex-1">
            <p className="text-lg font-semibold text-[var(--panelo-fg)]">
              还没有记录「已学会」的单词
            </p>
            <p className="mt-2 text-sm text-[var(--panelo-fg-muted)]">
              在复习时点「会了」或「已会了」，就会自动收录到这里
            </p>
            <button
              type="button"
              onClick={() => setSubTab('due')}
              className="panelo-cta mt-5 rounded-[10px] px-5 py-2.5 text-sm font-semibold"
            >
              返回今日复习
            </button>
          </div>
        ) : (
          <div
            data-testid="review-learned-list"
            className="panelo-card divide-y divide-[var(--panelo-hairline)] overflow-hidden md:min-h-0 md:flex-1 md:overflow-y-auto"
          >
            {learnedWords.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-3 p-5 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <StudyWordButton
                      word={item.word}
                      dataStudyWord={item.word}
                      className="study-word cursor-pointer text-left text-lg font-bold text-slate-900 dark:text-slate-50"
                      onTrigger={(rect, trigger) =>
                        onWordClick({
                          surface: item.word,
                          sentence: item.context,
                          anchorRect: rect,
                          source: item.source || '复习已学会',
                          subject: item.subject,
                          trigger,
                        })
                      }
                    />
                    <WordSpeakButton
                      text={item.word}
                      accent={speechAccent}
                      rate={speechRate}
                      engine={speechEngine}
                    />
                    {formatPhoneticDisplay(item.phonetic) && (
                      <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                        {formatPhoneticDisplay(item.phonetic)}
                      </span>
                    )}
                    {item.pos && (
                      <span className="text-xs text-slate-500 dark:text-slate-400">{item.pos}</span>
                    )}
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      <span>已学会 · {formatLearnedDate(item.learned_at)}</span>
                    </span>
                  </div>

                  {(() => {
                    const synonyms = getDisplaySynonyms(item);
                    if (synonyms.length === 0) return null;
                    return (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                          同义：
                        </span>
                        {synonyms.map((syn) => (
                          <StudyWordButton
                            key={syn}
                            word={syn}
                            dataStudyWord={syn}
                            className="study-word inline-flex cursor-pointer items-center rounded-md border border-slate-200/90 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 transition-colors hover:border-blue-300 hover:bg-blue-50 dark:border-slate-700/80 dark:bg-slate-800/80 dark:text-blue-300 dark:hover:border-blue-600 dark:hover:bg-blue-950/50"
                            onTrigger={(rect, trigger) =>
                              onWordClick({
                                surface: syn,
                                sentence: item.context,
                                anchorRect: rect,
                                source: item.source || '复习已学会',
                                subject: item.subject,
                                trigger,
                              })
                            }
                          />
                        ))}
                      </div>
                    );
                  })()}

                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    {item.meaning_zh || '（暂无中文释义）'}
                  </p>

                  {item.context && (
                    <p
                      data-study-selectable="true"
                      data-study-source={item.source || '复习已学会'}
                      data-study-subject={item.subject}
                      className="text-xs leading-relaxed text-slate-500 dark:text-slate-400"
                    >
                      <InteractiveText
                        text={item.context}
                        source={item.source}
                        subject={item.subject}
                        vocabLookupMap={vocabLookupMap}
                        onWordClick={onWordClick}
                      />
                    </p>
                  )}

                  <p className="text-xs text-slate-400 dark:text-slate-500">
                    {item.subject} · {item.source} · 已累计查询 {item.lookup_count} 次
                  </p>
                </div>

                <button
                  type="button"
                  disabled={restoringId === item.id}
                  onClick={() => void handleRestoreLearning(item.id)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{restoringId === item.id ? '处理中…' : '重回复习'}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (!currentCard) {
    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 md:h-full md:min-h-0 md:gap-3.5">
        {headerSection}

        <div className="panelo-card flex flex-col items-center justify-center p-10 text-center md:flex-1">
          <p className="text-xl font-semibold text-[var(--panelo-fg)]">
            {completedCount > 0
              ? `太棒了！今日 ${completedCount} 个到期单词已全部复习完成`
              : '今日没有到期的复习单词'}
          </p>
          <p className="mt-2 text-sm text-[var(--panelo-fg-muted)]">
            已标记为「已学会」的单词不会再出现在复习队列中
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {learnedWords.length > 0 && (
              <button
                type="button"
                onClick={() => setSubTab('learned')}
                className="inline-flex items-center gap-1.5 rounded-[10px] border border-emerald-200 bg-emerald-50 px-5 py-2.5 text-sm font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-900/40"
              >
                <CheckCircle2 className="h-4 w-4" />
                <span>查看已学会记录 ({learnedWords.length})</span>
              </button>
            )}
            <button
              type="button"
              onClick={onNavigateVocab}
              className="panelo-cta rounded-[10px] px-5 py-2.5 text-sm font-semibold"
            >
              前往单词库查看全部词汇
            </button>
          </div>
        </div>
      </div>
    );
  }

  const nextRemembered = calculateNextReview(currentCard.review.interval_days, true, today);
  const stageInfo = getReviewStageInfo(currentCard.review.interval_days);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 md:h-full md:min-h-0 md:gap-3.5">
      {headerSection}

      <div
        data-testid="review-card"
        className="panelo-card flex flex-col p-5 sm:p-6 md:min-h-0 md:flex-1 md:overflow-hidden md:px-7 md:py-4 lg:px-8 lg:py-5"
      >
        {/* 顶部：元数据与艾宾浩斯 4 段式进度 */}
        <div className="shrink-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--panelo-fg-muted)]">
            <span>
              {currentCard.subject} · {currentCard.source}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full px-2.5 py-0.5 font-semibold tabular-nums ${
                  stageInfo.isFinalStage
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'bg-[var(--panelo-accent-soft)] text-[var(--panelo-accent-fg)]'
                }`}
              >
                第 {stageInfo.stage}/{stageInfo.totalStages} 轮 ·{' '}
                {stageInfo.isFinalStage
                  ? `第 ${currentCard.review.interval_days} 天（最后一轮）`
                  : `当前间隔 ${currentCard.review.interval_days} 天`}
              </span>
              <span className="tabular-nums">已查询 {currentCard.lookup_count} 次</span>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-1.5" aria-label="艾宾浩斯 4 轮记忆进度">
            {Array.from({ length: stageInfo.totalStages }, (_, idx) => {
              const filled = idx < stageInfo.stage;
              return (
                <div
                  key={idx}
                  className={`h-1.5 rounded-full transition-colors ${
                    filled
                      ? stageInfo.isFinalStage
                        ? 'bg-emerald-500 dark:bg-emerald-400'
                        : 'bg-[#4062e0] dark:bg-[#7498ff]'
                      : 'panelo-hatch'
                  }`}
                />
              );
            })}
          </div>
        </div>

        {/* 中部：单词 + 原句 + 中文释义（桌面端垂直居中，极小屏时仅内部滚动） */}
        <div className="flex min-h-0 flex-1 flex-col justify-center py-5 md:overflow-y-auto md:py-2.5 lg:py-3">
          <div className="text-center">
            <div className="inline-flex items-center justify-center gap-2.5">
              {revealed ? (
                <StudyWordButton
                  word={currentCard.word}
                  dataStudyWord={currentCard.word}
                  className="study-word cursor-pointer text-3xl font-bold tracking-tight text-[var(--panelo-fg)]"
                  onTrigger={(rect, trigger) =>
                    onWordClick({
                      surface: currentCard.word,
                      sentence: currentCard.context,
                      anchorRect: rect,
                      source: currentCard.source || '每日复习',
                      subject: currentCard.subject,
                      trigger,
                    })
                  }
                />
              ) : (
                <h2 className="text-3xl font-bold tracking-tight text-[var(--panelo-fg)]">
                  {currentCard.word}
                </h2>
              )}
              <WordSpeakButton
                text={currentCard.word}
                accent={speechAccent}
                rate={speechRate}
                engine={speechEngine}
                size="sm"
                title={`点我朗读 ${currentCard.word} (快捷键 R)`}
              />
            </div>
            {(formatPhoneticDisplay(currentCard.phonetic) || currentCard.pos) && (
              <p className="mt-1.5 font-mono text-sm text-[var(--panelo-fg-muted)]">
                {formatPhoneticDisplay(currentCard.phonetic)}
                {formatPhoneticDisplay(currentCard.phonetic) && currentCard.pos ? ' · ' : ''}
                {currentCard.pos}
              </p>
            )}
          </div>

          {currentCard.context && (
            <div className="mt-5 space-y-2 lg:mt-4">
              <div className="flex items-start justify-between gap-2.5 rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-bg)]/75 px-4 py-3.5 lg:px-5 lg:py-3.5">
                <div
                  data-study-selectable="true"
                  data-study-source={currentCard.source}
                  data-study-subject={currentCard.subject}
                  className={`min-w-0 flex-1 text-[var(--panelo-fg-secondary)] ${READING_SIZE_CLASS[fontScale]}`}
                >
                  {(() => {
                    const escaped = currentCard.word
                      .trim()
                      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const parts = escaped
                      ? currentCard.context.split(
                          new RegExp(`(${escaped}(?:s|es|ed|ing|'s|’s|')?)`, 'gi'),
                        )
                      : [currentCard.context];
                    return parts.map((part, idx) =>
                      idx % 2 === 1 ? (
                        <mark
                          key={idx}
                          className="rounded bg-blue-100 px-1 py-0.5 font-semibold text-blue-900 dark:bg-blue-900/60 dark:text-blue-200"
                        >
                          {revealed ? (
                            <StudyWordButton
                              word={part}
                              dataStudyWord={currentCard.word}
                              className="study-word inline cursor-pointer text-left font-inherit align-baseline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                              onTrigger={(rect, trigger) =>
                                onWordClick({
                                  surface: currentCard.word,
                                  sentence: currentCard.context,
                                  anchorRect: rect,
                                  source: currentCard.source || '每日复习',
                                  subject: currentCard.subject,
                                  trigger,
                                })
                              }
                            />
                          ) : (
                            part
                          )}
                        </mark>
                      ) : (
                        <InteractiveText
                          key={idx}
                          text={part}
                          contextText={currentCard.context}
                          source={currentCard.source}
                          subject={currentCard.subject}
                          vocabLookupMap={vocabLookupMap}
                          onWordClick={onWordClick}
                        />
                      ),
                    );
                  })()}
                </div>

                {canAutoPreAnalyze && (
                  <button
                    type="button"
                    data-testid="review-context-translate-btn"
                    aria-pressed={showContextTranslation}
                    title={showContextTranslation ? '收起本句中文翻译' : '点击查看本句中文翻译'}
                    onClick={() => {
                      const next = !showContextTranslation;
                      setShowContextTranslation(next);
                      if (
                        next &&
                        !getBlockAnalysis(currentCard.context)?.translation_zh &&
                        !isAnalyzingText(currentCard.context)
                      ) {
                        void requestPageAnalysis([currentCard.context], {
                          subject: currentCard.subject,
                          force: true,
                        });
                      }
                    }}
                    className={`mt-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold transition-colors ${
                      showContextTranslation
                        ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-950/60 dark:text-blue-300'
                        : 'border-[var(--panelo-border)] bg-[var(--panelo-card)] text-[var(--panelo-fg-muted)] hover:border-blue-300 hover:text-blue-600 dark:hover:border-blue-600 dark:hover:text-blue-300'
                    }`}
                  >
                    {showContextTranslation && isAnalyzingText(currentCard.context) ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      '中'
                    )}
                  </button>
                )}
              </div>

              {showContextTranslation && (
                <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-3.5 py-2 text-[13px] leading-snug text-slate-700 dark:border-blue-900/50 dark:bg-blue-950/25 dark:text-slate-200">
                  <span className="mr-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300">
                    本句译文：
                  </span>
                  <span>
                    {getBlockAnalysis(currentCard.context)?.translation_zh ||
                      (isAnalyzingText(currentCard.context) ? '正在翻译本句…' : '暂无译文')}
                  </span>
                </div>
              )}
            </div>
          )}

          {revealed && (
            <div className="mt-5 border-t border-[var(--panelo-hairline)] pt-4 text-center lg:mt-4 lg:pt-3.5">
              <p className="text-[11px] font-medium text-[var(--panelo-fg-muted)]">中文释义</p>
              <p
                data-testid="review-meaning-zh"
                className="mt-1.5 text-xl font-bold text-[var(--panelo-fg)] sm:text-2xl"
              >
                {currentCard.meaning_zh || '（暂无中文释义）'}
              </p>
              {(() => {
                const synonyms = getDisplaySynonyms(currentCard);
                if (synonyms.length === 0) return null;
                return (
                  <div className="mt-2 flex flex-wrap items-center justify-center gap-1.5">
                    <span className="text-[11px] font-medium text-[var(--panelo-fg-muted)]">
                      同义：
                    </span>
                    {synonyms.map((syn) => (
                      <StudyWordButton
                        key={syn}
                        word={syn}
                        dataStudyWord={syn}
                        className="study-word inline-flex cursor-pointer items-center rounded-md border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 transition-colors hover:border-blue-300 hover:bg-blue-50 dark:text-blue-300 dark:hover:border-blue-600 dark:hover:bg-blue-950/50"
                        onTrigger={(rect, trigger) =>
                          onWordClick({
                            surface: syn,
                            sentence: currentCard.context,
                            anchorRect: rect,
                            source: currentCard.source || '每日复习',
                            subject: currentCard.subject,
                            trigger,
                          })
                        }
                      />
                    ))}
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* 底部固定操作栏 */}
        <div className="mt-5 shrink-0 border-t border-[var(--panelo-hairline)] pt-4 md:mt-3 md:pt-3 lg:pt-3.5">
          {!revealed ? (
            <div className="flex flex-wrap justify-center gap-3">
              <button
                type="button"
                onClick={() => setRevealed(true)}
                className="panelo-cta inline-flex items-center gap-2 rounded-[10px] px-6 py-2.5 text-sm font-semibold"
              >
                <Eye className="h-4 w-4 sm:h-4.5 sm:w-4.5" />
                <span>
                  显示中文释义<span className="hidden sm:inline">（Space）</span>
                </span>
              </button>
            </div>
          ) : stageInfo.isFinalStage ? (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(false)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-900/40"
              >
                <RotateCcw className="h-4 w-4" />
                <span>忘了（回到第 1 天）</span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(true)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] border border-[var(--panelo-border)] bg-[var(--panelo-card)] px-4 py-2.5 text-sm font-semibold text-[var(--panelo-fg-secondary)] transition-colors hover:bg-[var(--panelo-subtle)] disabled:opacity-50"
              >
                <Check className="h-4 w-4" />
                <span>再按 15 天复习</span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleGraduateLearned()}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <Award className="h-4 w-4" />
                <span>会了（记入已学会）</span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_auto]">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(false)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-900/40"
              >
                <RotateCcw className="h-4 w-4" />
                <span>忘了（明天再复习）</span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAnswer(true)}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <Check className="h-4 w-4" />
                <span>记得（第 {nextRemembered.interval_days} 天后再复习）</span>
              </button>

              <button
                type="button"
                disabled={submitting}
                title="已彻底会了，提前记入「已学会」"
                onClick={() => void handleGraduateLearned()}
                className="inline-flex items-center justify-center gap-1.5 rounded-[10px] border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-4 py-2.5 text-sm font-semibold text-[var(--panelo-fg-secondary)] transition-colors hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-50 sm:col-span-2 lg:col-span-1 dark:hover:border-emerald-700 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300"
              >
                <Award className="h-4 w-4 shrink-0" />
                <span>提前记入「已学会」</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
