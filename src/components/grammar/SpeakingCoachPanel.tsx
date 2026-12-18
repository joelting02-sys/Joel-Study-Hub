import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkCheck,
  BookmarkPlus,
  Clock,
  Eye,
  Loader2,
  Mic,
  MicOff,
  Send,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  ExtractedB2Pattern,
  FontScale,
  GrammarFixItem,
  SpeakingAttemptRecord,
  SpeakingBankFile,
  SpeakingCoachEvaluation,
  SpeakingCoachInput,
  SpeakingDomain,
  SpeakingFrameworkId,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  VocabEntry,
} from '../../types/studyhub';
import {
  BUILTIN_B2_SPEAKING_PROMPTS,
  SPEAKING_FRAMEWORKS,
} from '../../lib/b2SpeakingSeed';
import {
  appendSpeakingAttempt,
  deleteSpeakingPattern,
  importStarterPatterns,
  normalizePatternKey,
  togglePatternStatus,
  upsertSpeakingPattern,
} from '../../lib/speakingLogic';
import { extractErrorMessage } from '../../lib/errors';
import { formatDateYmd } from '../../lib/vocabLogic';
import { InteractiveText, type WordClickPayload } from '../InteractiveText';
import { WordSpeakButton } from '../WordSpeakButton';

interface SpeakingCoachPanelProps {
  speakingBank: SpeakingBankFile;
  words: VocabEntry[];
  vocabLookupMap: Map<string, VocabEntry>;
  fontScale: FontScale;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  canUseAiCoach: boolean;
  onSaveSpeakingBank: (nextBank: SpeakingBankFile) => Promise<void>;
  onCoachSpeaking: (input: SpeakingCoachInput) => Promise<SpeakingCoachEvaluation>;
  onWordClick: (payload: WordClickPayload) => void;
  onOpenGrammarNode?: (nodeId?: string) => void;
}

function resolveGrammarNodeForFix(fix: GrammarFixItem): string | null {
  const cat = (fix.category || '').trim();
  const detail = `${fix.reason_zh || ''} ${fix.fixed || ''} ${fix.original || ''}`.toLowerCase();

  if (cat.includes('主语骨架') || cat.includes('主语')) {
    return 'g1_svo_core';
  }
  if (cat.includes('冠词搭配') || cat.includes('冠词')) {
    return 'g1_articles';
  }
  if (cat.includes('动词压缩') || cat.includes('动词') || cat.includes('时态') || cat.includes('被动')) {
    if (/被动|passive|\b(?:is|are|was|were|be|been|being)\s+[a-z]+(?:ed|en)\b/.test(detail)) {
      return 'g2_passive';
    }
    return 'g2_present_past';
  }
  if (cat.includes('从句连接') || cat.includes('从句') || cat.includes('连接')) {
    if (/对比|转折|让步|contrast|whereas|while|although|though|however|unlike|despite/.test(detail)) {
      return 'g4_academic_contrast';
    }
    return 'g4_relative_clauses';
  }
  if (cat.includes('语域缓冲') || cat.includes('语域') || cat.includes('语气') || cat.includes('情态')) {
    return 'g2_modals';
  }
  if (cat.includes('句法') || cat.includes('语序')) {
    return 'g1_svo_core';
  }
  return null;
}

function formatHistoryTime(iso: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${m}-${d} ${hh}:${mm}`;
}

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

export const SpeakingCoachPanel: React.FC<SpeakingCoachPanelProps> = ({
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
  onWordClick,
  onOpenGrammarNode,
}) => {
  const [coachDomain, setCoachDomain] = useState<SpeakingDomain>('business');
  const [selectedPromptId, setSelectedPromptId] = useState<string>('prompt-business-1');
  const [customSituation, setCustomSituation] = useState('');
  const [isCustomMode, setIsCustomMode] = useState(false);
  const [activeFramework, setActiveFramework] = useState<SpeakingFrameworkId>('what_so_what');
  const [useVocabTargets, setUseVocabTargets] = useState(false);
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
  const [showPatternArchive, setShowPatternArchive] = useState(false);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);

  const today = formatDateYmd();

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
      .sort((a, b) => (b.lookup_count || 0) - (a.lookup_count || 0))
      .slice(0, 6)
      .map((w) => w.word.trim());
  }, [words]);

  const activeFrameworkMeta = useMemo(
    () => SPEAKING_FRAMEWORKS.find((f) => f.id === activeFramework) ?? SPEAKING_FRAMEWORKS[0],
    [activeFramework],
  );

  const savedPatternKeys = useMemo(
    () => new Set(speakingBank.patterns.map((p) => normalizePatternKey(p.template_en))),
    [speakingBank.patterns],
  );

  const savePatternToBank = async (pattern: ExtractedB2Pattern) => {
    const res = upsertSpeakingPattern(speakingBank, pattern, today);
    await onSaveSpeakingBank(res.bank);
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
    <div className="space-y-4">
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
              自定义表达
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
          <input
            type="text"
            value={customSituation}
            onChange={(e) => setCustomSituation(e.target.value)}
            placeholder="你想在什么场景表达什么意思？（可选填）"
            className="w-full rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] px-3 py-2 text-sm text-[var(--panelo-fg)]"
          />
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
            {showSampleModel && (
              <div className="flex items-start justify-between gap-2 rounded-lg bg-[var(--panelo-card)] p-2.5 ring-1 ring-[var(--panelo-border)]">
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

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--panelo-fg-muted)]">
              逻辑框架启动器（点击插入）：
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
              </button>
            ))}
          </div>
        </div>

        {learningTargetWords.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--panelo-subtle)] px-3 py-2 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--panelo-fg-secondary)]">
              <input
                type="checkbox"
                checked={useVocabTargets}
                onChange={(e) => setUseVocabTargets(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>
                融入词库生词到 AI 改写
                <span className="ml-1 text-[11px] text-[var(--panelo-fg-muted)]">
                  （可选，默认关闭）
                </span>
              </span>
            </label>
            <div className={`flex flex-wrap gap-1.5 ${useVocabTargets ? '' : 'opacity-65'}`}>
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
                  {timerRunning ? '暂停' : '计时'}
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
                清空
              </button>
            )}
          </div>

          {voiceNote && (
            <p className="rounded-lg bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
              {voiceNote}
            </p>
          )}

          <textarea
            rows={3}
            value={userDraft}
            onChange={(e) => setUserDraft(e.target.value)}
            placeholder="输入或说出你的英文段落，AI 会给出逐处语法纠偏与 B2 日常/商务双版改写…"
            className="w-full rounded-xl border border-[var(--panelo-border)] bg-[var(--panelo-subtle)] p-3 text-sm leading-relaxed text-[var(--panelo-fg)] focus:outline-none focus:ring-2 focus:ring-[#4062e0]"
          />

          {coachError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800 dark:border-rose-800/50 dark:bg-rose-950/30 dark:text-rose-200">
              {coachError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowPatternArchive((v) => !v)}
              className="text-xs font-medium text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]"
            >
              {showPatternArchive
                ? '收起已存 B2 句架与批改历史'
                : `查看已存 B2 句架 (${speakingBank.patterns.length}) & 历史 (${speakingBank.history.length})`}
            </button>
            <button
              type="button"
              disabled={coachBusy || !canUseAiCoach || !userDraft.trim()}
              onClick={() => void handleSubmitCoach()}
              className="panelo-cta inline-flex items-center gap-1.5 rounded-[10px] px-4 py-2 text-xs font-semibold disabled:opacity-45 sm:text-sm"
            >
              {coachBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              <span>{coachBusy ? 'AI 诊断中…' : 'AI 诊断并升维到 B2'}</span>
            </button>
          </div>
        </div>
      </div>

      {latestEvaluation && (
        <div className="rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--panelo-hairline)] pb-2.5">
            <div className="flex items-center gap-2">
              <span className="rounded-lg bg-[#e5eeff] px-2.5 py-1 font-mono text-xs font-bold text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
                CEFR {latestEvaluation.overall_level} · {latestEvaluation.score} 分
              </span>
              <span className="text-sm font-medium text-[var(--panelo-fg)]">
                {latestEvaluation.summary_zh}
              </span>
            </div>
          </div>

          {latestEvaluation.grammar_fixes.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2">
              {latestEvaluation.grammar_fixes.map((fix, idx) => {
                const targetNodeId = resolveGrammarNodeForFix(fix);
                return (
                  <div
                    key={`${fix.fixed}-${idx}`}
                    className="rounded-xl bg-[var(--panelo-subtle)] p-2.5 ring-1 ring-[var(--panelo-hairline)] text-xs space-y-1"
                  >
                    <div>
                      <span className="text-rose-600 line-through dark:text-rose-400">
                        {fix.original}
                      </span>
                      <span className="mx-1.5">→</span>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                        {fix.fixed}
                      </span>
                    </div>
                    <div className="text-[var(--panelo-fg-secondary)]">{fix.reason_zh}</div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                      {fix.category && (
                        <span className="rounded bg-[var(--panelo-card)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-hairline)]">
                          {fix.category}
                        </span>
                      )}
                      {onOpenGrammarNode && targetNodeId && (
                        <button
                          type="button"
                          onClick={() => onOpenGrammarNode(targetNodeId)}
                          className="inline-flex items-center rounded-md bg-[#e5eeff] px-2 py-0.5 text-[10.5px] font-semibold text-[#183c81] transition-colors hover:bg-[#d6e5ff] dark:bg-[#407ff2]/20 dark:text-[#adcbff] dark:hover:bg-[#407ff2]/30"
                        >
                          去练此语法 →
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="space-y-2">
            {[
              { label: '最小修复版', text: latestEvaluation.minimal_fix_en },
              { label: 'B2 日常口语版', text: latestEvaluation.b2_casual_en },
              { label: 'B2 商务汇报版', text: latestEvaluation.b2_business_en },
            ].map((ver) => (
              <div
                key={ver.label}
                className="flex items-start justify-between gap-2 rounded-xl bg-[var(--panelo-subtle)] p-3 ring-1 ring-[var(--panelo-hairline)]"
              >
                <div className="min-w-0 flex-1">
                  <div className="mb-0.5 text-[11px] font-semibold text-[var(--panelo-fg-muted)]">
                    {ver.label}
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
                <WordSpeakButton
                  text={ver.text}
                  accent={speechAccent}
                  rate={speechRate}
                  engine={speechEngine}
                />
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[#4062e0]/40 bg-[#e5eeff]/35 p-3 dark:bg-[#407ff2]/10">
            <div className="min-w-0 flex-1 text-xs">
              <div className="font-semibold text-[#183c81] dark:text-[#adcbff]">
                提炼句架：{latestEvaluation.extracted_pattern.template_en}
              </div>
              <div className="text-[var(--panelo-fg-secondary)]">
                {latestEvaluation.extracted_pattern.meaning_zh}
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
                  className={`inline-flex items-center gap-1 rounded-[9px] px-3 py-1.5 text-xs font-semibold ${
                    saved ? 'bg-emerald-600 text-white' : 'panelo-cta'
                  }`}
                >
                  {saved ? <BookmarkCheck className="h-3.5 w-3.5" /> : <BookmarkPlus className="h-3.5 w-3.5" />}
                  <span>{saved ? '已收藏' : '收藏句架'}</span>
                </button>
              );
            })()}
          </div>
        </div>
      )}

      {showPatternArchive && (
        <div className="rounded-[16px] bg-[var(--panelo-card)] p-4 shadow-[var(--panelo-shadow-card)] ring-1 ring-[var(--panelo-border)] space-y-4">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--panelo-fg)]">
                已存 B2 句架 ({speakingBank.patterns.length})
              </span>
              <button
                type="button"
                onClick={() => {
                  const res = importStarterPatterns(speakingBank, today);
                  void onSaveSpeakingBank(res.bank);
                }}
                className="panelo-btn-secondary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs"
              >
                <Sparkles className="h-3 w-3 text-[#4062e0]" />
                <span>载入 12 组 B2 万能句架</span>
              </button>
            </div>
            {speakingBank.patterns.length === 0 ? (
              <div className="rounded-xl bg-[var(--panelo-subtle)] px-3 py-2.5 text-xs text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-hairline)]">
                暂无已收藏 B2 句架，可在批改结果中点击「收藏句架」或载入 12 组万能句架。
              </div>
            ) : (
              <div className="space-y-2">
                {speakingBank.patterns.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-2 rounded-xl bg-[var(--panelo-subtle)] p-2.5 text-xs ring-1 ring-[var(--panelo-hairline)]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono font-semibold text-[var(--panelo-fg)]">
                        {p.template_en}
                      </div>
                      <div className="truncate text-[var(--panelo-fg-muted)]">{p.meaning_zh}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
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
                        className="panelo-btn-secondary rounded px-2 py-1 text-[11px]"
                      >
                        {p.status === 'mastered' ? '已掌握' : '学习中'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void onSaveSpeakingBank(deleteSpeakingPattern(speakingBank, p.id))
                        }
                        className="rounded p-1 text-[var(--panelo-fg-muted)] hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2.5 border-t border-[var(--panelo-hairline)] pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--panelo-fg)]">
                最近开口批改历史 ({speakingBank.history.length})
              </span>
            </div>
            {speakingBank.history.length === 0 ? (
              <div className="rounded-xl bg-[var(--panelo-subtle)] px-3 py-2.5 text-xs text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-hairline)]">
                暂无批改记录，提交一次开口表达后会自动存档在这里方便回看。
              </div>
            ) : (
              <div className="max-h-80 space-y-2 overflow-y-auto pr-0.5">
                {speakingBank.history.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl bg-[var(--panelo-subtle)] p-3 text-xs ring-1 ring-[var(--panelo-hairline)] space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-[#e5eeff] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#183c81] dark:bg-[#407ff2]/20 dark:text-[#adcbff]">
                          CEFR {item.evaluation.overall_level} · {item.evaluation.score} 分
                        </span>
                        <span className="rounded bg-[var(--panelo-card)] px-1.5 py-0.5 text-[10.5px] text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-hairline)]">
                          {DOMAIN_LABELS[item.domain] ?? item.domain}
                        </span>
                        <span className="font-mono text-[10.5px] text-[var(--panelo-fg-muted)]">
                          {formatHistoryTime(item.created_at)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setLatestEvaluation(item.evaluation);
                          setUserDraft(item.user_text);
                        }}
                        className="panelo-btn-secondary rounded-md px-2 py-0.5 text-[11px] font-medium"
                      >
                        回看批改
                      </button>
                    </div>
                    <div className="truncate font-medium text-[var(--panelo-fg-secondary)]">
                      场景：{item.situation_zh}
                    </div>
                    <div className="line-clamp-2 text-[var(--panelo-fg)]">
                      {item.user_text}
                    </div>
                    {item.evaluation.summary_zh && (
                      <div className="text-[11px] text-[var(--panelo-fg-muted)]">
                        诊断：{item.evaluation.summary_zh}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
