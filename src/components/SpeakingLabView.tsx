import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  HelpCircle,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  B2GrammarPillarId,
  ExtractedB2Pattern,
  FontScale,
  GenerateSpeakingDrillsInput,
  GenerateSpeakingDrillsResult,
  SpeakingAttemptRecord,
  SpeakingBankFile,
  SpeakingChunkDrill,
  SpeakingCoachEvaluation,
  SpeakingCoachInput,
  SpeakingDomain,
  SpeakingFrameworkId,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  VocabEntry,
} from '../types/studyhub';
import {
  B2_GRAMMAR_PILLARS,
  BUILTIN_B2_CHUNK_DRILLS,
  BUILTIN_B2_SPEAKING_PROMPTS,
  SPEAKING_FRAMEWORKS,
} from '../lib/b2SpeakingSeed';
import {
  appendCustomSpeakingDrills,
  appendSpeakingAttempt,
  buildShuffledDrillTokens,
  deleteSpeakingPattern,
  evaluateChunkAssembly,
  getDueSpeakingPatterns,
  importStarterPatterns,
  normalizePatternKey,
  recordPatternReview,
  togglePatternStatus,
  upsertSpeakingPattern,
  type DrillTokenOption,
} from '../lib/speakingLogic';
import { extractErrorMessage } from '../lib/errors';
import { formatDateYmd, getReviewStageInfo } from '../lib/vocabLogic';
import { InteractiveText, type WordClickPayload } from './InteractiveText';
import { WordSpeakButton } from './WordSpeakButton';
import { PaneloHatchProgress, PaneloUnderlineTabs } from './ui/PaneloPrimitives';

interface SpeakingLabViewProps {
  speakingBank: SpeakingBankFile;
  words: VocabEntry[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  canUseAiCoach: boolean;
  translationConfigured: boolean;
  onSaveSpeakingBank: (nextBank: SpeakingBankFile) => Promise<void>;
  onCoachSpeaking: (input: SpeakingCoachInput) => Promise<SpeakingCoachEvaluation>;
  onGenerateDrills: (input: GenerateSpeakingDrillsInput) => Promise<GenerateSpeakingDrillsResult>;
  onWordClick: (payload: WordClickPayload) => void;
}

type SpeakingSubTab = 'drills' | 'coach' | 'bank';
type BankScope = 'due' | 'all' | 'history';

const DOMAIN_LABELS: Record<SpeakingDomain, string> = {
  daily: '日常沟通',
  college: '大学 / Presentation',
  business: '商业合作',
};

const TEXT_SCALE_CLASS: Record<FontScale, string> = {
  normal: 'text-[15px] leading-[1.65]',
  large: 'text-[16.5px] leading-[1.7]',
  xlarge: 'text-[18px] leading-[1.75]',
};

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as SpeechRecognitionCtor) : null;
}

export const SpeakingLabView: React.FC<SpeakingLabViewProps> = ({
  speakingBank,
  words,
  vocabLookupMap,
  fontScale,
  speechAccent,
  speechRate,
  speechEngine,
  canUseAiCoach,
  translationConfigured,
  onSaveSpeakingBank,
  onCoachSpeaking,
  onGenerateDrills,
  onWordClick,
}) => {
  const [subTab, setSubTab] = useState<SpeakingSubTab>('drills');

  // ==================== Tab 1: 句骨闯关状态 ====================
  const [pillarFilter, setPillarFilter] = useState<'all' | B2GrammarPillarId>('all');
  const [drillIndex, setDrillIndex] = useState(0);
  const [selectedTokens, setSelectedTokens] = useState<DrillTokenOption[]>([]);
  const [drillSubmitted, setDrillSubmitted] = useState(false);
  const [showPitfallHint, setShowPitfallHint] = useState(false);
  const [generatingDrills, setGeneratingDrills] = useState(false);
  const [drillGenMessage, setDrillGenMessage] = useState('');
  const [drillGenError, setDrillGenError] = useState('');

  const allDrills = useMemo(
    () => [...speakingBank.custom_drills, ...BUILTIN_B2_CHUNK_DRILLS],
    [speakingBank.custom_drills],
  );

  const filteredDrills = useMemo(() => {
    if (pillarFilter === 'all') return allDrills;
    return allDrills.filter((d) => d.pillar === pillarFilter);
  }, [allDrills, pillarFilter]);

  const safeDrillIndex =
    filteredDrills.length > 0 ? Math.min(drillIndex, filteredDrills.length - 1) : 0;
  const currentDrill: SpeakingChunkDrill | null = filteredDrills[safeDrillIndex] ?? null;

  const currentPillarMeta = useMemo(
    () => B2_GRAMMAR_PILLARS.find((p) => p.id === currentDrill?.pillar) ?? B2_GRAMMAR_PILLARS[0],
    [currentDrill?.pillar],
  );

  const candidateTokens = useMemo(
    () => (currentDrill ? buildShuffledDrillTokens(currentDrill) : []),
    [currentDrill],
  );

  const selectedTokenIds = useMemo(
    () => new Set(selectedTokens.map((t) => t.id)),
    [selectedTokens],
  );

  const drillEval = useMemo(() => {
    if (!currentDrill || !drillSubmitted) return null;
    return evaluateChunkAssembly(
      currentDrill,
      selectedTokens.map((t) => t.text),
    );
  }, [currentDrill, drillSubmitted, selectedTokens]);

  const savedPatternKeys = useMemo(
    () => new Set(speakingBank.patterns.map((p) => normalizePatternKey(p.template_en))),
    [speakingBank.patterns],
  );

  useEffect(() => {
    setSelectedTokens([]);
    setDrillSubmitted(false);
    setShowPitfallHint(false);
  }, [currentDrill?.id]);

  // ==================== Tab 2: 开口实战状态 ====================
  const [coachDomain, setCoachDomain] = useState<SpeakingDomain>('business');
  const [selectedPromptId, setSelectedPromptId] = useState<string>('prompt-business-1');
  const [customSituation, setCustomSituation] = useState('');
  const [isCustomMode, setIsCustomMode] = useState(false);
  const [activeFramework, setActiveFramework] = useState<SpeakingFrameworkId>('what_so_what');
  const [useVocabTargets, setUseVocabTargets] = useState(true);
  const [userDraft, setUserDraft] = useState('');
  const [timerPreset, setTimerPreset] = useState<30 | 45 | 60>(45);
  const [timerRunning, setTimerRunning] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number>(45);
  const [elapsedSpeakSec, setElapsedSpeakSec] = useState<number>(0);
  const [isRecording, setIsRecording] = useState(false);
  const [voiceNote, setVoiceNote] = useState('');
  const [coachBusy, setCoachBusy] = useState(false);
  const [coachError, setCoachError] = useState('');
  const [latestEvaluation, setLatestEvaluation] = useState<SpeakingCoachEvaluation | null>(null);
  const [showSampleModel, setShowSampleModel] = useState(false);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);

  const domainPrompts = useMemo(
    () => BUILTIN_B2_SPEAKING_PROMPTS.filter((p) => p.domain === coachDomain),
    [coachDomain],
  );
  const currentPrompt = useMemo(
    () =>
      domainPrompts.find((p) => p.id === selectedPromptId) ??
      domainPrompts[0] ??
      BUILTIN_B2_SPEAKING_PROMPTS[0],
    [domainPrompts, selectedPromptId],
  );

  useEffect(() => {
    if (!domainPrompts.some((p) => p.id === selectedPromptId) && domainPrompts[0]) {
      setSelectedPromptId(domainPrompts[0].id);
      setActiveFramework(domainPrompts[0].recommended_framework);
    }
  }, [domainPrompts, selectedPromptId]);

  useEffect(() => {
    if (!timerRunning) return;
    const timer = window.setInterval(() => {
      setElapsedSpeakSec((prev) => prev + 1);
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setTimerRunning(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [timerRunning]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore cleanup
      }
    };
  }, []);

  const learningTargetWords = useMemo(() => {
    return words
      .filter((w) => w.status === 'learning' && /^[a-zA-Z][a-zA-Z\s-]{1,28}$/.test(w.word.trim()))
      .slice(0, 6)
      .map((w) => w.word.trim());
  }, [words]);

  const activeFrameworkMeta = useMemo(
    () => SPEAKING_FRAMEWORKS.find((f) => f.id === activeFramework) ?? SPEAKING_FRAMEWORKS[0],
    [activeFramework],
  );

  // ==================== Tab 3: 句构复习库状态 ====================
  const [bankScope, setBankScope] = useState<BankScope>('due');
  const [reviewRevealed, setReviewRevealed] = useState(false);
  const today = formatDateYmd();
  const duePatterns = useMemo(
    () => getDueSpeakingPatterns(speakingBank.patterns, today),
    [speakingBank.patterns, today],
  );
  const currentReviewPattern = duePatterns[0] ?? null;

  useEffect(() => {
    setReviewRevealed(false);
  }, [currentReviewPattern?.id]);

  // ==================== 交互逻辑 ====================
  const savePatternToBank = async (pattern: ExtractedB2Pattern) => {
    const res = upsertSpeakingPattern(speakingBank, pattern, today);
    await onSaveSpeakingBank(res.bank);
  };

  const handleGenerateAiDrills = async () => {
    setDrillGenError('');
    setDrillGenMessage('');
    setGeneratingDrills(true);
    try {
      const targetPillar =
        pillarFilter === 'all' ? currentDrill?.pillar ?? 'it_gerund_subject' : pillarFilter;
      const res = await onGenerateDrills({
        pillar: targetPillar,
        domain: currentDrill?.domain ?? 'business',
        target_words: learningTargetWords.slice(0, 2),
        count: 3,
      });
      const merged = appendCustomSpeakingDrills(speakingBank, res.drills);
      await onSaveSpeakingBank(merged.bank);
      setDrillIndex(0);
      setDrillGenMessage(`已生成 ${merged.addedCount} 道新 B2 句骨闯关题`);
    } catch (err) {
      setDrillGenError(extractErrorMessage(err, '生成句骨闯关题失败'));
    } finally {
      setGeneratingDrills(false);
    }
  };

  const handleToggleSpeechInput = () => {
    setVoiceNote('');
    if (isRecording) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsRecording(false);
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceNote(
        '当前 WebView 不支持内置语音识别；桌面端可直接按 Win + H 语音输入，或用手机键盘麦克风开口转写。',
      );
      return;
    }

    try {
      const recognition = new Ctor();
      recognition.lang = speechAccent === 'en-GB' ? 'en-GB' : 'en-US';
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.onresult = (evt: unknown) => {
        const rec = evt as {
          resultIndex?: number;
          results?: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }>;
        };
        if (!rec?.results) return;
        const chunks: string[] = [];
        const startIdx = typeof rec.resultIndex === 'number' ? rec.resultIndex : 0;
        for (let i = startIdx; i < rec.results.length; i += 1) {
          const item = rec.results[i];
          if (item?.isFinal && item[0]?.transcript) {
            chunks.push(item[0].transcript.trim());
          }
        }
        if (chunks.length > 0) {
          const appended = chunks.join(' ').trim();
          setUserDraft((prev) => (prev.trim() ? `${prev.trim()} ${appended}` : appended));
        }
      };
      recognition.onerror = () => {
        setIsRecording(false);
        setVoiceNote('麦克风权限未开启或系统语音引擎不可用，可改用 Win + H 或打字输入。');
      };
      recognition.onend = () => {
        setIsRecording(false);
      };
      recognitionRef.current = recognition;
      recognition.start();
      setIsRecording(true);
      if (!timerRunning) {
        setSecondsLeft(timerPreset);
        setElapsedSpeakSec(0);
        setTimerRunning(true);
      }
    } catch {
      setIsRecording(false);
      setVoiceNote('启动语音识别失败，可改用 Win + H 或手机语音键盘。');
    }
  };

  const handleSubmitCoach = async () => {
    const trimmed = userDraft.trim();
    if (!trimmed) {
      setCoachError('请先输入或说出你的英文表达');
      return;
    }
    setCoachError('');
    setCoachBusy(true);
    setTimerRunning(false);
    if (isRecording) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsRecording(false);
    }

    const situationZh = isCustomMode
      ? customSituation.trim() || '自由英文表达与 B2 语法升维'
      : currentPrompt.situation_zh;

    try {
      const evaluation = await onCoachSpeaking({
        domain: coachDomain,
        situation_zh: situationZh,
        user_text: trimmed,
        framework: activeFramework,
        target_words: useVocabTargets ? learningTargetWords.slice(0, 2) : undefined,
      });
      setLatestEvaluation(evaluation);
      const attempt: SpeakingAttemptRecord = {
        id: `att_${Date.now()}`,
        domain: coachDomain,
        situation_zh: situationZh,
        user_text: trimmed,
        duration_seconds: elapsedSpeakSec > 0 ? elapsedSpeakSec : undefined,
        evaluation,
        created_at: evaluation.evaluated_at || new Date().toISOString(),
      };
      const nextBank = appendSpeakingAttempt(speakingBank, attempt);
      await onSaveSpeakingBank(nextBank);
    } catch (err) {
      setCoachError(extractErrorMessage(err, 'AI 语法与口语批改失败'));
    } finally {
      setCoachBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      {/* 顶部标题与三合一子页签 */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold tracking-[-0.02em] text-[var(--panelo-fg)]">
              句构与口语工坊（B1 → B2）
            </h1>
            <p className="mt-1 text-xs text-[var(--panelo-fg-muted)]">
              补全大马日常英文的语法骨架，用「主干结论 + 逻辑容器」练成脱口而出的 B2 表达
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs text-[var(--panelo-fg-muted)]">
            <span className="rounded-lg bg-[var(--panelo-subtle)] px-2.5 py-1 ring-1 ring-[var(--panelo-hairline)]">
              句架待复习 <strong className="font-mono text-[var(--panelo-fg)]">{duePatterns.length}</strong>
            </span>
            <span className="rounded-lg bg-[var(--panelo-subtle)] px-2.5 py-1 ring-1 ring-[var(--panelo-hairline)]">
              已收句架 <strong className="font-mono text-[var(--panelo-fg)]">{speakingBank.patterns.length}</strong>
            </span>
          </div>
        </div>

        <PaneloUnderlineTabs
          ariaLabel="句构口语子模式"
          activeId={subTab}
          onChange={(id) => setSubTab(id as SpeakingSubTab)}
          layoutId="speaking-subtab-underline"
          items={[
            { id: 'drills', label: '句骨闯关', count: filteredDrills.length },
            { id: 'coach', label: '开口实战' },
            { id: 'bank', label: '句构复习库', count: duePatterns.length },
          ]}
        />
      </div>

      {/* ==================== TAB 1: 句骨闯关 ==================== */}
      {subTab === 'drills' && (
        <div className="space-y-4">
          {/* 6 大靶点筛选 + AI 出题 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="no-scrollbar flex max-w-full items-center gap-1.5 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => {
                  setPillarFilter('all');
                  setDrillIndex(0);
                }}
                className={`shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  pillarFilter === 'all'
                    ? 'bg-[#4062e0] text-white dark:bg-[#5b7df5]'
                    : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)] hover:text-[var(--panelo-fg)]'
                }`}
              >
                全部靶点 ({allDrills.length})
              </button>
              {B2_GRAMMAR_PILLARS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setPillarFilter(p.id);
                    setDrillIndex(0);
                  }}
                  className={`shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    pillarFilter === p.id
                      ? 'bg-[#4062e0] text-white dark:bg-[#5b7df5]'
                      : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)] hover:text-[var(--panelo-fg)]'
                  }`}
                >
                  {p.title_zh}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={!canUseAiCoach || generatingDrills}
              onClick={() => void handleGenerateAiDrills()}
              title={
                translationConfigured
                  ? '用当前 AI 模型结合生词库生成 3 道新闯关题'
                  : '请先在设置中配置通用对话模型'
              }
              className="panelo-btn-secondary inline-flex shrink-0 items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {generatingDrills ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[#4062e0] dark:text-[#7498ff]" />
              )}
              <span>{generatingDrills ? '生成中…' : 'AI 结合生词出新题'}</span>
            </button>
          </div>

          {drillGenMessage && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-800 dark:border-emerald-800/50 dark:bg-emerald-950/30 dark:text-emerald-200">
              {drillGenMessage}
            </div>
          )}
          {drillGenError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800 dark:border-rose-800/50 dark:bg-rose-950/30 dark:text-rose-200">
              {drillGenError}
            </div>
          )}

          {currentDrill && (
            <div className="rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-6">
              {/* 顶部题号与靶点标签 */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--panelo-hairline)] pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-md bg-[#e5eeff] px-2 py-0.5 text-[11px] font-semibold text-[#183c81] dark:bg-[#407ff2]/15 dark:text-[#adcbff]">
                    {DOMAIN_LABELS[currentDrill.domain]}
                  </span>
                  <span className="rounded-md bg-[var(--panelo-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-secondary)]">
                    {currentPillarMeta.title_zh} · {currentPillarMeta.grammar_label}
                  </span>
                  {currentDrill.custom && (
                    <span className="rounded-md bg-purple-100 px-2 py-0.5 text-[11px] font-medium text-purple-800 dark:bg-purple-950/40 dark:text-purple-200">
                      AI 新题
                    </span>
                  )}
                </div>
                <span className="font-mono text-xs tabular-nums text-[var(--panelo-fg-muted)]">
                  {safeDrillIndex + 1} / {filteredDrills.length}
                </span>
              </div>

              {/* 中文意图 + 易错提示 */}
              <div className="mt-4 space-y-2">
                <div className="text-xs font-medium text-[var(--panelo-fg-muted)]">
                  请按 B2 英文句法骨架拼出下面这句话（注意避开 2 个大马 B1 语法陷阱块）：
                </div>
                <div className="text-lg font-semibold leading-snug text-[var(--panelo-fg)]">
                  「{currentDrill.intent_zh}」
                </div>
                {currentDrill.b1_pitfall_en && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setShowPitfallHint((v) => !v)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 hover:underline dark:text-amber-300"
                    >
                      <HelpCircle className="h-3.5 w-3.5" />
                      <span>{showPitfallHint ? '收起常见直译错法' : '查看大马 B1 常见错法提示'}</span>
                    </button>
                    {showPitfallHint && (
                      <div className="mt-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200 dark:bg-amber-950/30 dark:text-amber-200 dark:ring-amber-800/50">
                        常见直译坑：<span className="font-mono line-through">{currentDrill.b1_pitfall_en}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 已拼装句槽 */}
              <div className="mt-5">
                <div className="mb-1.5 flex items-center justify-between text-xs text-[var(--panelo-fg-muted)]">
                  <span>已拼装语块（点击可退回）：</span>
                  {selectedTokens.length > 0 && !drillSubmitted && (
                    <button
                      type="button"
                      onClick={() => setSelectedTokens([])}
                      className="inline-flex items-center gap-1 text-xs hover:text-[var(--panelo-fg)]"
                    >
                      <RotateCcw className="h-3 w-3" />
                      清空重排
                    </button>
                  )}
                </div>
                <div className="flex min-h-[64px] flex-wrap items-center gap-2 rounded-xl border border-dashed border-[var(--panelo-border)] bg-[var(--panelo-subtle)] p-3">
                  {selectedTokens.length === 0 ? (
                    <span className="text-xs text-[var(--panelo-fg-muted)]">
                      点击下方英文语块按「主干 → 连接 → 补充」顺序拼出完整 B2 句子…
                    </span>
                  ) : (
                    selectedTokens.map((tok, idx) => {
                      const isTrapPicked = drillSubmitted && tok.isTrap;
                      const isWrongPos =
                        drillSubmitted &&
                        !tok.isTrap &&
                        normalizePatternKey(currentDrill.target_chunks[idx] || '') !==
                          normalizePatternKey(tok.text);
                      return (
                        <button
                          key={tok.id}
                          type="button"
                          disabled={drillSubmitted}
                          onClick={() =>
                            setSelectedTokens((prev) => prev.filter((item) => item.id !== tok.id))
                          }
                          className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-all ${
                            isTrapPicked || isWrongPos
                              ? 'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950/50 dark:text-rose-200 dark:ring-rose-700'
                              : drillSubmitted
                                ? 'bg-emerald-100 text-emerald-900 ring-1 ring-emerald-300 dark:bg-emerald-950/50 dark:text-emerald-200 dark:ring-emerald-700'
                                : 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs ring-1 ring-[var(--panelo-border)] hover:ring-[#4062e0]'
                          }`}
                        >
                          {tok.text}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* 候选语块池 */}
              <div className="mt-4">
                <div className="mb-1.5 text-xs text-[var(--panelo-fg-muted)]">
                  候选语块（共 {candidateTokens.length} 块，其中 2 块是 B1 语法陷阱）：
                </div>
                <div className="flex flex-wrap gap-2">
                  {candidateTokens.map((tok) => {
                    const used = selectedTokenIds.has(tok.id);
                    return (
                      <button
                        key={tok.id}
                        type="button"
                        disabled={used || drillSubmitted}
                        onClick={() => setSelectedTokens((prev) => [...prev, tok])}
                        className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-all ${
                          used
                            ? 'cursor-default bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)] opacity-35'
                            : 'bg-[var(--panelo-card)] text-[var(--panelo-fg)] shadow-xs ring-1 ring-[var(--panelo-border)] hover:bg-[#e5eeff]/60 hover:ring-[#4062e0] dark:hover:bg-[#407ff2]/15'
                        }`}
                      >
                        {tok.text}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 提交与诊断结果 */}
              {!drillSubmitted ? (
                <div className="mt-5 flex flex-wrap items-center justify-between gap-2 pt-2">
                  <button
                    type="button"
                    disabled={selectedTokens.length === 0}
                    onClick={() => setDrillSubmitted(true)}
                    className="inline-flex items-center gap-1.5 rounded-[10px] bg-[#4062e0] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#3150c7] disabled:opacity-45 dark:bg-[#5b7df5] dark:hover:bg-[#496be6]"
                  >
                    <Check className="h-4 w-4" />
                    <span>检查句法结构</span>
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safeDrillIndex <= 0}
                      onClick={() => setDrillIndex((i) => Math.max(0, i - 1))}
                      className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-1.5 text-xs disabled:opacity-40"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      上一题
                    </button>
                    <button
                      type="button"
                      disabled={safeDrillIndex >= filteredDrills.length - 1}
                      onClick={() =>
                        setDrillIndex((i) => Math.min(filteredDrills.length - 1, i + 1))
                      }
                      className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-1.5 text-xs disabled:opacity-40"
                    >
                      下一题
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ) : (
                drillEval && (
                  <div className="mt-5 space-y-4 border-t border-[var(--panelo-hairline)] pt-4">
                    <div
                      className={`flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-sm ${
                        drillEval.isCorrect
                          ? 'bg-emerald-50 text-emerald-900 ring-1 ring-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-200 dark:ring-emerald-800/50'
                          : 'bg-rose-50 text-rose-900 ring-1 ring-rose-200 dark:bg-rose-950/30 dark:text-rose-200 dark:ring-rose-800/50'
                      }`}
                    >
                      {drillEval.isCorrect ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                      )}
                      <div className="space-y-1">
                        <div className="font-semibold">
                          {drillEval.isCorrect
                            ? '句骨完全正确！这就是标准的 B2 结构化表达。'
                            : drillEval.pickedTraps.length > 0
                              ? `踩中了 B1 语法陷阱块：${drillEval.pickedTraps.join(' / ')}`
                              : '语块顺序或长度还有偏差，对照下面标准结构看一眼：'}
                        </div>
                        <div className="text-xs opacity-90">{currentDrill.grammar_tip_zh}</div>
                      </div>
                    </div>

                    {/* 双语域标准表达 + 跟读 + 点词查词 */}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)]">
                        <div className="mb-1 flex items-center justify-between">
                          <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--panelo-fg-muted)]">
                            B2 日常口语版 (Casual)
                          </span>
                          <WordSpeakButton
                            text={currentDrill.casual_en}
                            accent={speechAccent}
                            rate={speechRate}
                            engine={speechEngine}
                          />
                        </div>
                        <div className={TEXT_SCALE_CLASS[fontScale]}>
                          <InteractiveText
                            text={currentDrill.casual_en}
                            vocabLookupMap={vocabLookupMap}
                            onWordClick={onWordClick}
                            source={currentDrill.intent_zh}
                            subject="Business English"
                          />
                        </div>
                      </div>

                      <div className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)]">
                        <div className="mb-1 flex items-center justify-between">
                          <span className="text-[11px] font-semibold uppercase tracking-wide text-[#4062e0] dark:text-[#7498ff]">
                            B2 商务/正式版 (Business)
                          </span>
                          <WordSpeakButton
                            text={currentDrill.business_en}
                            accent={speechAccent}
                            rate={speechRate}
                            engine={speechEngine}
                          />
                        </div>
                        <div className={TEXT_SCALE_CLASS[fontScale]}>
                          <InteractiveText
                            text={currentDrill.business_en}
                            vocabLookupMap={vocabLookupMap}
                            onWordClick={onWordClick}
                            source={currentDrill.intent_zh}
                            subject="Business English"
                          />
                        </div>
                      </div>
                    </div>

                    {/* 底部操作：存句架 + 重做 / 下一题 */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {(() => {
                        const alreadySaved = savedPatternKeys.has(
                          normalizePatternKey(currentDrill.pattern_template),
                        );
                        return (
                          <button
                            type="button"
                            onClick={() =>
                              void savePatternToBank({
                                template_en: currentDrill.pattern_template,
                                meaning_zh: currentDrill.intent_zh,
                                category: currentPillarMeta.title_zh,
                                casual_en: currentDrill.casual_en,
                                business_en: currentDrill.business_en,
                                grammar_note_zh: currentDrill.grammar_tip_zh,
                              })
                            }
                            className={`inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-medium ring-1 transition-colors ${
                              alreadySaved
                                ? 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-300 dark:ring-emerald-800/50'
                                : 'panelo-btn-secondary'
                            }`}
                          >
                            {alreadySaved ? (
                              <BookmarkCheck className="h-3.5 w-3.5" />
                            ) : (
                              <BookmarkPlus className="h-3.5 w-3.5" />
                            )}
                            <span>{alreadySaved ? '已在句构复习库（再练 +1）' : '存入句构复习库'}</span>
                          </button>
                        );
                      })()}

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedTokens([]);
                            setDrillSubmitted(false);
                          }}
                          className="panelo-btn-secondary inline-flex items-center gap-1 rounded-[10px] px-3 py-1.5 text-xs"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          重拼本题
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setDrillIndex((i) =>
                              i + 1 < filteredDrills.length ? i + 1 : 0,
                            );
                          }}
                          className="inline-flex items-center gap-1 rounded-[10px] bg-[#4062e0] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#3150c7] dark:bg-[#5b7df5]"
                        >
                          <span>下一题</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                )
              )}
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 2: 开口实战 ==================== */}
      {subTab === 'coach' && (
        <div className="space-y-4">
          {/* 场景选择栏 */}
          <div className="rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['daily', 'college', 'business'] as SpeakingDomain[]).map((dom) => (
                  <button
                    key={dom}
                    type="button"
                    onClick={() => {
                      setCoachDomain(dom);
                      setIsCustomMode(false);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      !isCustomMode && coachDomain === dom
                        ? 'bg-[#4062e0] text-white dark:bg-[#5b7df5]'
                        : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)] hover:text-[var(--panelo-fg)]'
                    }`}
                  >
                    {DOMAIN_LABELS[dom]}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setIsCustomMode((v) => !v)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    isCustomMode
                      ? 'bg-[#4062e0] text-white dark:bg-[#5b7df5]'
                      : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)] hover:text-[var(--panelo-fg)]'
                  }`}
                >
                  自定义我想说的话
                </button>
              </div>

              {!isCustomMode && (
                <select
                  aria-label="选择口语场景题"
                  value={currentPrompt.id}
                  onChange={(e) => {
                    const next = domainPrompts.find((p) => p.id === e.target.value);
                    if (next) {
                      setSelectedPromptId(next.id);
                      setActiveFramework(next.recommended_framework);
                      setShowSampleModel(false);
                    }
                  }}
                  className="max-w-full rounded-lg border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-2.5 py-1.5 text-xs text-[var(--panelo-fg)]"
                >
                  {domainPrompts.map((p, idx) => (
                    <option key={p.id} value={p.id}>
                      {idx + 1}. {p.title_zh}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {isCustomMode ? (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-[var(--panelo-fg-muted)]">
                  你想在什么场景表达什么意思？（可选填，方便 AI 选准语域）
                </label>
                <input
                  type="text"
                  value={customSituation}
                  onChange={(e) => setCustomSituation(e.target.value)}
                  placeholder="例如：跟合伙人说目前数据不够，先做小范围测试再决定"
                  className="w-full rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-3 py-2 text-sm text-[var(--panelo-fg)] placeholder:text-[var(--panelo-fg-muted)] focus:outline-none focus:ring-2 focus:ring-[#4062e0]"
                />
              </div>
            ) : (
              <div className="rounded-xl bg-[var(--panelo-subtle)] p-3.5 ring-1 ring-[var(--panelo-hairline)] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-[var(--panelo-fg)]">
                    {currentPrompt.title_zh}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSampleModel((v) => !v)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-[#4062e0] hover:underline dark:text-[#7498ff]"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    <span>{showSampleModel ? '隐藏参考范例' : '先看 B2 范例'}</span>
                  </button>
                </div>
                <p className="text-xs leading-relaxed text-[var(--panelo-fg-secondary)]">
                  {currentPrompt.situation_zh}
                </p>
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  语法注意点：{currentPrompt.grammar_focus_zh}
                </p>
                {showSampleModel && (
                  <div className="mt-2 flex items-start justify-between gap-2 rounded-lg bg-[var(--panelo-card)] p-2.5 ring-1 ring-[var(--panelo-border)]">
                    <div className="text-sm text-[var(--panelo-fg)]">
                      <InteractiveText
                        text={currentPrompt.sample_b2_en}
                        vocabLookupMap={vocabLookupMap}
                        onWordClick={onWordClick}
                        source={currentPrompt.title_zh}
                        subject="Business English"
                      />
                    </div>
                    <WordSpeakButton
                      text={currentPrompt.sample_b2_en}
                      accent={speechAccent}
                      rate={speechRate}
                      engine={speechEngine}
                    />
                  </div>
                )}
              </div>
            )}

            {/* 3 套逻辑开口容器（点击句首即可插入） */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--panelo-fg-muted)]">
                  开口逻辑容器（点击句首启动器直接插入输入框）：
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {SPEAKING_FRAMEWORKS.map((fw) => (
                    <button
                      key={fw.id}
                      type="button"
                      onClick={() => setActiveFramework(fw.id)}
                      className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                        activeFramework === fw.id
                          ? 'bg-[var(--panelo-fg)] text-[var(--panelo-card)]'
                          : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
                      }`}
                    >
                      {fw.name}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                {activeFrameworkMeta.slots.map((slot) => (
                  <button
                    key={slot.label}
                    type="button"
                    onClick={() =>
                      setUserDraft((prev) =>
                        prev.trim() ? `${prev.trim()} ${slot.starter}` : slot.starter,
                      )
                    }
                    className="rounded-xl bg-[var(--panelo-subtle)] p-2.5 text-left ring-1 ring-[var(--panelo-hairline)] transition-colors hover:ring-[#4062e0]"
                  >
                    <div className="text-[11px] font-semibold text-[#4062e0] dark:text-[#7498ff]">
                      + {slot.label}
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-[var(--panelo-fg)]">
                      {slot.starter}…
                    </div>
                    <div className="mt-0.5 text-[10.5px] text-[var(--panelo-fg-muted)]">
                      {slot.tip_zh}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* 词库靶词联动 */}
            {learningTargetWords.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--panelo-subtle)] px-3 py-2 text-xs">
                <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--panelo-fg-secondary)]">
                  <input
                    type="checkbox"
                    checked={useVocabTargets}
                    onChange={(e) => setUseVocabTargets(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>联动词库生词（试着把其中 1 个用进句子）：</span>
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {learningTargetWords.slice(0, 3).map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() =>
                        setUserDraft((prev) => (prev.trim() ? `${prev.trim()} ${w}` : w))
                      }
                      className="rounded-md bg-[var(--panelo-card)] px-2 py-0.5 font-mono text-[11px] text-[var(--panelo-fg)] ring-1 ring-[var(--panelo-border)] hover:ring-[#4062e0]"
                    >
                      + {w}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 语音输入 + 限时倒计时 + 文本框 */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleToggleSpeechInput}
                    className={`inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-semibold transition-colors ${
                      isRecording
                        ? 'bg-rose-600 text-white hover:bg-rose-700'
                        : 'panelo-btn-secondary'
                    }`}
                  >
                    {isRecording ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                    <span>{isRecording ? '停止语音转写' : '语音开口说'}</span>
                  </button>

                  <div className="inline-flex items-center gap-1 rounded-[10px] bg-[var(--panelo-subtle)] px-2 py-1 text-xs ring-1 ring-[var(--panelo-hairline)]">
                    <Clock className="h-3.5 w-3.5 text-[var(--panelo-fg-muted)]" />
                    <span className="font-mono tabular-nums font-semibold text-[var(--panelo-fg)]">
                      {timerRunning ? `${secondsLeft}s` : `${timerPreset}s`}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (timerRunning) {
                          setTimerRunning(false);
                        } else {
                          setSecondsLeft(timerPreset);
                          setElapsedSpeakSec(0);
                          setTimerRunning(true);
                        }
                      }}
                      className="ml-1 rounded bg-[var(--panelo-card)] px-1.5 py-0.5 text-[11px] font-medium text-[#4062e0] ring-1 ring-[var(--panelo-border)] dark:text-[#7498ff]"
                    >
                      {timerRunning ? '暂停' : '开始计时'}
                    </button>
                    <select
                      aria-label="计时时长"
                      value={timerPreset}
                      onChange={(e) => {
                        const val = Number(e.target.value) as 30 | 45 | 60;
                        setTimerPreset(val);
                        setSecondsLeft(val);
                        setTimerRunning(false);
                      }}
                      className="bg-transparent text-[11px] text-[var(--panelo-fg-muted)] focus:outline-none"
                    >
                      <option value={30}>30s</option>
                      <option value={45}>45s</option>
                      <option value={60}>60s</option>
                    </select>
                  </div>
                </div>

                {userDraft.trim() && (
                  <button
                    type="button"
                    onClick={() => setUserDraft('')}
                    className="text-xs text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]"
                  >
                    清空内容
                  </button>
                )}
              </div>

              {voiceNote && (
                <p className="rounded-lg bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                  {voiceNote}
                </p>
              )}

              <textarea
                rows={4}
                value={userDraft}
                onChange={(e) => setUserDraft(e.target.value)}
                placeholder="直接用你平时最自然的英文打出来或语音说出来，不要怕语法错，AI 会逐处拆解并帮你升维到 B2…"
                className="w-full rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] p-3 text-sm leading-relaxed text-[var(--panelo-fg)] placeholder:text-[var(--panelo-fg-muted)] focus:outline-none focus:ring-2 focus:ring-[#4062e0]"
              />

              {coachError && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800 dark:border-rose-800/50 dark:bg-rose-950/30 dark:text-rose-200">
                  {coachError}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-[var(--panelo-fg-muted)]">
                  {canUseAiCoach
                    ? '将诊断主语骨架、冠词搭配、动词压缩与 B2 商务/日常双版改写'
                    : '提示：请在「设置 → 翻译模型」选择通用对话模型以启用 AI 批改'}
                </span>
                <button
                  type="button"
                  disabled={coachBusy || !canUseAiCoach || !userDraft.trim()}
                  onClick={() => void handleSubmitCoach()}
                  className="inline-flex items-center gap-1.5 rounded-[10px] bg-[#4062e0] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#3150c7] disabled:opacity-45 dark:bg-[#5b7df5]"
                >
                  {coachBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                  <span>{coachBusy ? 'AI 诊断升维中…' : 'AI 诊断并升维到 B2'}</span>
                </button>
              </div>
            </div>
          </div>

          {/* 批改结果区 */}
          {latestEvaluation && (
            <div className="rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--panelo-hairline)] pb-3">
                <div className="flex items-center gap-2.5">
                  <span className="rounded-lg bg-[#e5eeff] px-2.5 py-1 font-mono text-xs font-bold text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
                    CEFR {latestEvaluation.overall_level} · {latestEvaluation.score} 分
                  </span>
                  <span className="text-sm font-medium text-[var(--panelo-fg)]">
                    {latestEvaluation.summary_zh}
                  </span>
                </div>
                {latestEvaluation.model && (
                  <span className="font-mono text-[11px] text-[var(--panelo-fg-muted)]">
                    {latestEvaluation.model}
                  </span>
                )}
              </div>

              {/* 逐处语法纠偏 */}
              {latestEvaluation.grammar_fixes.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-[var(--panelo-fg-muted)]">
                    语法断层逐处拆解：
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {latestEvaluation.grammar_fixes.map((fix, idx) => (
                      <div
                        key={`${fix.fixed}-${idx}`}
                        className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)] space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="rounded bg-[var(--panelo-card)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--panelo-fg-muted)]">
                            {fix.category}
                          </span>
                        </div>
                        <div className="text-xs">
                          <span className="text-rose-600 line-through dark:text-rose-400">
                            {fix.original}
                          </span>
                          <span className="mx-1.5 text-[var(--panelo-fg-muted)]">→</span>
                          <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                            {fix.fixed}
                          </span>
                        </div>
                        <div className="text-xs text-[var(--panelo-fg-secondary)]">
                          {fix.reason_zh}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 三阶改写对比 */}
              <div className="space-y-2.5">
                {[
                  { label: '最小修复版（仅补语法零件）', text: latestEvaluation.minimal_fix_en },
                  { label: 'B2 日常口语版 (Casual)', text: latestEvaluation.b2_casual_en },
                  { label: 'B2 商务/课堂汇报版 (Business)', text: latestEvaluation.b2_business_en },
                ].map((ver) => (
                  <div
                    key={ver.label}
                    className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)]"
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-[var(--panelo-fg-muted)]">
                        {ver.label}
                      </span>
                      <WordSpeakButton
                        text={ver.text}
                        accent={speechAccent}
                        rate={speechRate}
                        engine={speechEngine}
                      />
                    </div>
                    <div className={TEXT_SCALE_CLASS[fontScale]}>
                      <InteractiveText
                        text={ver.text}
                        vocabLookupMap={vocabLookupMap}
                        onWordClick={onWordClick}
                        source={ver.label}
                        subject="Business English"
                      />
                    </div>
                  </div>
                ))}
              </div>

              {/* 提炼句架一键入库 */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-[#4062e0]/40 bg-[#e5eeff]/35 p-3.5 dark:bg-[#407ff2]/10">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-xs font-semibold text-[#183c81] dark:text-[#adcbff]">
                    提炼 B2 可复用句架 · {latestEvaluation.extracted_pattern.category}
                  </div>
                  <div className="font-mono text-sm font-medium text-[var(--panelo-fg)]">
                    {latestEvaluation.extracted_pattern.template_en}
                  </div>
                  <div className="text-xs text-[var(--panelo-fg-secondary)]">
                    {latestEvaluation.extracted_pattern.meaning_zh}（{latestEvaluation.extracted_pattern.grammar_note_zh}）
                  </div>
                </div>
                {(() => {
                  const saved = savedPatternKeys.has(
                    normalizePatternKey(latestEvaluation.extracted_pattern.template_en),
                  );
                  return (
                    <button
                      type="button"
                      onClick={() => void savePatternToBank(latestEvaluation.extracted_pattern)}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-semibold ${
                        saved
                          ? 'bg-emerald-600 text-white'
                          : 'bg-[#4062e0] text-white hover:bg-[#3150c7] dark:bg-[#5b7df5]'
                      }`}
                    >
                      {saved ? (
                        <BookmarkCheck className="h-3.5 w-3.5" />
                      ) : (
                        <BookmarkPlus className="h-3.5 w-3.5" />
                      )}
                      <span>{saved ? '已存入复习库' : '加入句构复习库'}</span>
                    </button>
                  );
                })()}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 3: 句构复习库 ==================== */}
      {subTab === 'bank' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {[
                { id: 'due', label: `今日待复习 (${duePatterns.length})` },
                { id: 'all', label: `全部句架 (${speakingBank.patterns.length})` },
                { id: 'history', label: `开口批改记录 (${speakingBank.history.length})` },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setBankScope(item.id as BankScope)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    bankScope === item.id
                      ? 'bg-[#4062e0] text-white dark:bg-[#5b7df5]'
                      : 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg-secondary)] hover:text-[var(--panelo-fg)]'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                const res = importStarterPatterns(speakingBank, today);
                void onSaveSpeakingBank(res.bank);
              }}
              className="panelo-btn-secondary inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-medium"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#4062e0] dark:text-[#7498ff]" />
              <span>载入 12 组 B2 核心万能句架</span>
            </button>
          </div>

          {/* 1) 今日待复习 SRS 卡 */}
          {bankScope === 'due' && (
            <>
              {!currentReviewPattern ? (
                <div className="rounded-[16px] bg-[var(--panelo-card)] p-8 text-center shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] space-y-3">
                  <div className="text-base font-semibold text-[var(--panelo-fg)]">
                    {speakingBank.patterns.length === 0
                      ? '句构复习库还是空的'
                      : '今天到期的 B2 句架已经全部练完'}
                  </div>
                  <p className="text-xs text-[var(--panelo-fg-muted)]">
                    {speakingBank.patterns.length === 0
                      ? '你可以直接点右上角「载入 12 组 B2 核心万能句架」，或者在「句骨闯关 / 开口实战」中收藏你练过的句型。'
                      : '继续保持！明天到期的句架会自动排入这里。'}
                  </p>
                  {speakingBank.patterns.length === 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const res = importStarterPatterns(speakingBank, today);
                        void onSaveSpeakingBank(res.bank);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-[10px] bg-[#4062e0] px-4 py-2 text-xs font-semibold text-white hover:bg-[#3150c7]"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>立即载入 12 组 B2 核心句架</span>
                    </button>
                  )}
                </div>
              ) : (
                (() => {
                  const stage = getReviewStageInfo(currentReviewPattern.review.interval_days);
                  return (
                    <div className="rounded-[16px] bg-[var(--panelo-card)] p-5 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] space-y-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="rounded-md bg-[var(--panelo-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-secondary)]">
                          {currentReviewPattern.category}
                        </span>
                        <span className="font-mono text-xs text-[var(--panelo-fg-muted)]">
                          艾宾浩斯第 {stage.stage}/{stage.totalStages} 轮 · 剩余 {duePatterns.length} 组
                        </span>
                      </div>
                      <PaneloHatchProgress
                        percent={(stage.stage / stage.totalStages) * 100}
                        tone="accent"
                        heightClass="h-1.5"
                      />

                      <div className="rounded-xl bg-[var(--panelo-subtle)] p-4 text-center space-y-2">
                        <div className="text-xs text-[var(--panelo-fg-muted)]">
                          先不看英文，试着张嘴说出这个中文意图对应的 B2 句型：
                        </div>
                        <div className="text-lg font-semibold text-[var(--panelo-fg)]">
                          「{currentReviewPattern.meaning_zh}」
                        </div>
                      </div>

                      {!reviewRevealed ? (
                        <div className="flex justify-center pt-1">
                          <button
                            type="button"
                            onClick={() => setReviewRevealed(true)}
                            className="inline-flex items-center gap-1.5 rounded-[10px] bg-[#4062e0] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#3150c7]"
                          >
                            <Eye className="h-4 w-4" />
                            <span>核对句架与双语域例句</span>
                          </button>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div className="rounded-xl border border-[#4062e0]/30 bg-[#e5eeff]/30 p-3 dark:bg-[#407ff2]/10">
                            <div className="text-[11px] font-semibold text-[#183c81] dark:text-[#adcbff]">
                              万能句法骨架
                            </div>
                            <div className="mt-1 font-mono text-sm font-semibold text-[var(--panelo-fg)]">
                              {currentReviewPattern.template_en}
                            </div>
                            <div className="mt-1 text-xs text-[var(--panelo-fg-secondary)]">
                              语法避坑：{currentReviewPattern.grammar_note_zh}
                            </div>
                          </div>

                          <div className="grid gap-3 sm:grid-cols-2">
                            <div className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)]">
                              <div className="mb-1 flex items-center justify-between">
                                <span className="text-[11px] font-semibold text-[var(--panelo-fg-muted)]">
                                  日常例句
                                </span>
                                <WordSpeakButton
                                  text={currentReviewPattern.casual_en}
                                  accent={speechAccent}
                                  rate={speechRate}
                                  engine={speechEngine}
                                />
                              </div>
                              <InteractiveText
                                text={currentReviewPattern.casual_en}
                                vocabLookupMap={vocabLookupMap}
                                onWordClick={onWordClick}
                                source={currentReviewPattern.category}
                                subject="Business English"
                              />
                            </div>
                            <div className="rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)]">
                              <div className="mb-1 flex items-center justify-between">
                                <span className="text-[11px] font-semibold text-[#4062e0] dark:text-[#7498ff]">
                                  商务例句
                                </span>
                                <WordSpeakButton
                                  text={currentReviewPattern.business_en}
                                  accent={speechAccent}
                                  rate={speechRate}
                                  engine={speechEngine}
                                />
                              </div>
                              <InteractiveText
                                text={currentReviewPattern.business_en}
                                vocabLookupMap={vocabLookupMap}
                                onWordClick={onWordClick}
                                source={currentReviewPattern.category}
                                subject="Business English"
                              />
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                            <button
                              type="button"
                              onClick={() => {
                                const nextBank = recordPatternReview(
                                  speakingBank,
                                  currentReviewPattern.id,
                                  false,
                                  today,
                                );
                                void onSaveSpeakingBank(nextBank);
                              }}
                              className="inline-flex items-center gap-1.5 rounded-[10px] border border-rose-300 bg-rose-50 px-4 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
                            >
                              还不顺口（重置第 1 天）
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const nextBank = recordPatternReview(
                                  speakingBank,
                                  currentReviewPattern.id,
                                  true,
                                  today,
                                );
                                void onSaveSpeakingBank(nextBank);
                              }}
                              className="inline-flex items-center gap-1.5 rounded-[10px] bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                            >
                              <Check className="h-3.5 w-3.5" />
                              <span>
                                {stage.isFinalStage ? '脱口而出（标记已掌握）' : '顺口了（进入下一轮）'}
                              </span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()
              )}
            </>
          )}

          {/* 2) 全部句架清单 */}
          {bankScope === 'all' && (
            <div className="space-y-2.5">
              {speakingBank.patterns.map((p) => (
                <div
                  key={p.id}
                  className="rounded-xl bg-[var(--panelo-card)] p-3.5 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-[var(--panelo-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--panelo-fg-secondary)]">
                        {p.category}
                      </span>
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                          p.status === 'mastered'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                            : 'bg-blue-100 text-blue-800 dark:bg-blue-950/40 dark:text-blue-300'
                        }`}
                      >
                        {p.status === 'mastered' ? '已掌握' : `复习中 · 下次 ${p.review.next_review}`}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          void onSaveSpeakingBank(
                            togglePatternStatus(
                              speakingBank,
                              p.id,
                              p.status === 'mastered' ? 'learning' : 'mastered',
                              today,
                            ),
                          )
                        }
                        className="panelo-btn-secondary rounded-lg px-2 py-1 text-[11px]"
                      >
                        {p.status === 'mastered' ? '退回再练' : '标为已掌握'}
                      </button>
                      <button
                        type="button"
                        aria-label={`删除句架 ${p.template_en}`}
                        onClick={() => void onSaveSpeakingBank(deleteSpeakingPattern(speakingBank, p.id))}
                        className="rounded-lg p-1 text-[var(--panelo-fg-muted)] hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="font-mono text-sm font-semibold text-[var(--panelo-fg)]">
                    {p.template_en}
                  </div>
                  <div className="text-xs text-[var(--panelo-fg-secondary)]">
                    {p.meaning_zh} · {p.grammar_note_zh}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 3) 最近开口批改记录 */}
          {bankScope === 'history' && (
            <div className="space-y-2.5">
              {speakingBank.history.length === 0 ? (
                <div className="rounded-xl bg-[var(--panelo-card)] p-6 text-center text-xs text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-border)]">
                  还没有开口批改记录，去「开口实战」说一句试试看！
                </div>
              ) : (
                speakingBank.history.map((rec) => (
                  <div
                    key={rec.id}
                    className="rounded-xl bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--panelo-fg-muted)]">
                      <span>
                        {DOMAIN_LABELS[rec.domain]} · {rec.situation_zh}
                      </span>
                      <span className="font-mono">
                        {rec.evaluation.overall_level} ({rec.evaluation.score}分) ·{' '}
                        {rec.created_at.slice(0, 10)}
                      </span>
                    </div>
                    <div className="text-xs text-rose-700 dark:text-rose-300">
                      原句：{rec.user_text}
                    </div>
                    <div className="flex items-center justify-between gap-2 text-sm text-[var(--panelo-fg)]">
                      <span>B2 商务版：{rec.evaluation.b2_business_en}</span>
                      <WordSpeakButton
                        text={rec.evaluation.b2_business_en}
                        accent={speechAccent}
                        rate={speechRate}
                        engine={speechEngine}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
