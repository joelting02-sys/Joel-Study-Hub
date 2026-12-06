/**
 * 单词库页面
 * - 两个分页：「学习中」「已学会」，实时显示数量
 * - 支持顶部「快速查词 / 翻译入库」：输入任意英文单词或短语，自动调用离线词典 + 外部翻译模型接口并一键加入单词库
 * - 列表内点击单词或原句中的任意英文单词均可弹出点词翻译卡片
 * - 支持单条一键「模型翻译」更新释义、行内编辑中文、标记已学会、两步确认删除以及导出 exports/单词库.md
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Languages,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  LookupResult,
  SpeechAccent,
  SpeechEngine,
  SpeechRate,
  SubjectCode,
  VocabAiCache,
  VocabEntry,
  VocabStatus,
} from '../types/studyhub';
import { collectSortedSubjects, filterAndSortVocab, normalizeWordKey } from '../lib/vocabLogic';
import { extractErrorMessage } from '../lib/errors';
import { formatPhoneticDisplay } from '../lib/lookupHelpers';
import { vocabAiCacheFromLookup } from '../lib/translationCache';
import { InteractiveText, StudyWordButton, type WordClickPayload } from './InteractiveText';
import { WordSpeakButton } from './WordSpeakButton';

interface VocabViewProps {
  words: VocabEntry[];
  vocabLookupMap: Map<string, VocabEntry>;
  knownSubjects?: string[];
  translationConfigured: boolean;
  translationModel?: string;
  autoTranslatingWordId?: string | null;
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  onWordClick: (payload: WordClickPayload) => void;
  onLookupAndTranslate: (payload: {
    surface: string;
    sentence?: string;
    subject?: string;
    preferApi?: boolean;
  }) => Promise<LookupResult>;
  onAddVocab: (payload: {
    word: string;
    meaning_zh: string;
    phonetic: string;
    pos: string;
    context: string;
    source: string;
    subject: string;
    ai_cache?: VocabAiCache;
  }) => Promise<void>;
  onUpdateWord: (
    id: string,
    patch: {
      word?: string;
      meaning_zh?: string;
      phonetic?: string;
      pos?: string;
      status?: VocabStatus;
      subject?: string;
      ai_cache?: VocabAiCache;
      clear_ai_cache?: boolean;
    },
  ) => Promise<void>;
  onDeleteWord: (id: string) => Promise<void>;
}

/**
 * 在英文原句中高亮目标单词，同时让整句里的每个英文单词都支持点击翻译
 */
function HighlightedInteractiveSentence({
  sentence,
  target,
  source,
  subject,
  vocabLookupMap,
  onWordClick,
}: {
  sentence: string;
  target: string;
  source: string;
  subject: string;
  vocabLookupMap: Map<string, VocabEntry>;
  onWordClick: (payload: WordClickPayload) => void;
}) {
  if (!sentence) {
    return <span className="text-slate-400 dark:text-slate-500">无原句记录</span>;
  }
  const escaped = target.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) {
    return (
      <InteractiveText
        text={sentence}
        source={source}
        subject={subject}
        vocabLookupMap={vocabLookupMap}
        onWordClick={onWordClick}
      />
    );
  }

  const regex = new RegExp(`(${escaped}(?:s|es|ed|ing|'s|’s|')?)`, 'gi');
  const parts = sentence.split(regex);

  return (
    <span className="whitespace-pre-line">
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <mark
            key={idx}
            className="rounded-xs bg-transparent px-0.5 font-semibold text-blue-700 underline decoration-blue-500 decoration-2 underline-offset-4 dark:text-blue-300 dark:decoration-blue-400"
          >
            <InteractiveText
              text={part}
              contextText={sentence}
              source={source}
              subject={subject}
              vocabLookupMap={vocabLookupMap}
              onWordClick={onWordClick}
            />
          </mark>
        ) : (
          <InteractiveText
            key={idx}
            text={part}
            contextText={sentence}
            source={source}
            subject={subject}
            vocabLookupMap={vocabLookupMap}
            onWordClick={onWordClick}
          />
        ),
      )}
    </span>
  );
}

export const VocabView: React.FC<VocabViewProps> = ({
  words,
  vocabLookupMap,
  knownSubjects,
  translationConfigured,
  translationModel,
  autoTranslatingWordId,
  speechAccent,
  speechRate,
  speechEngine,
  onWordClick,
  onLookupAndTranslate,
  onAddVocab,
  onUpdateWord,
  onDeleteWord,
}) => {
  const [activeTab, setActiveTab] = useState<VocabStatus>('learning');
  const [subject, setSubject] = useState<'ALL' | SubjectCode>('ALL');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'added_desc' | 'lookup_desc'>('added_desc');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingWord, setEditingWord] = useState('');
  const [editingMeaning, setEditingMeaning] = useState('');
  const [editingSubject, setEditingSubject] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string>('');

  // 快速查词并入库
  const [quickWord, setQuickWord] = useState('');
  const [quickContext, setQuickContext] = useState('');
  const [quickLoading, setQuickLoading] = useState(false);
  const [quickSaving, setQuickSaving] = useState(false);
  const [quickResult, setQuickResult] = useState<LookupResult | null>(null);
  const [quickWordDraft, setQuickWordDraft] = useState('');
  const [quickContextDraft, setQuickContextDraft] = useState('');
  const [quickManualMeaning, setQuickManualMeaning] = useState('');
  const [quickSubject, setQuickSubject] = useState('');
  const [quickError, setQuickError] = useState('');
  const [quickSavedNotice, setQuickSavedNotice] = useState('');

  const existingInputMatch = useMemo(
    () => vocabLookupMap.get(normalizeWordKey(quickWord)) ?? null,
    [vocabLookupMap, quickWord],
  );
  const existingDraftMatch = useMemo(
    () => vocabLookupMap.get(normalizeWordKey(quickWordDraft || quickResult?.word || '')) ?? null,
    [vocabLookupMap, quickWordDraft, quickResult?.word],
  );

  const locateExistingWord = (entry: VocabEntry) => {
    setActiveTab(entry.status);
    setSubject('ALL');
    setSearch(entry.word);
    setQuickResult(null);
    setQuickError('');
  };

  const learningCount = useMemo(
    () => words.filter((w) => w.status === 'learning').length,
    [words],
  );
  const learnedCount = useMemo(
    () => words.filter((w) => w.status === 'learned').length,
    [words],
  );
  const availableSubjects = useMemo(
    () => collectSortedSubjects(words.map((w) => w.subject)),
    [words],
  );
  const editableSubjects = useMemo(
    () =>
      collectSortedSubjects([...(knownSubjects ?? []), ...availableSubjects], {
        includeOther: true,
      }),
    [knownSubjects, availableSubjects],
  );

  useEffect(() => {
    if (subject !== 'ALL' && !availableSubjects.includes(subject)) {
      setSubject('ALL');
    }
  }, [subject, availableSubjects]);

  const visibleWords = useMemo(
    () =>
      filterAndSortVocab(words, {
        status: activeTab,
        subject,
        search,
        sortBy,
      }),
    [words, activeTab, subject, search, sortBy],
  );

  const startEdit = (entry: VocabEntry) => {
    setEditingId(entry.id);
    setEditingWord(entry.word);
    setEditingMeaning(entry.meaning_zh);
    setEditingSubject(entry.subject || '其他');
    setConfirmDeleteId(null);
    setRowError('');
  };

  const saveEdit = async (id: string) => {
    const trimmedWord = editingWord.trim();
    if (!trimmedWord) {
      setRowError('英文单词不能为空');
      return;
    }
    const existingEntry = words.find((w) => w.id === id);
    const wordChanged = Boolean(
      existingEntry && normalizeWordKey(existingEntry.word) !== normalizeWordKey(trimmedWord),
    );
    setRowError('');
    try {
      await onUpdateWord(id, {
        word: trimmedWord,
        meaning_zh: editingMeaning,
        subject: editingSubject.trim() || '其他',
        ...(wordChanged ? { clear_ai_cache: true } : {}),
      });
      setEditingId(null);
    } catch (err) {
      setRowError(extractErrorMessage(err, '保存修改失败'));
    }
  };

  const runQuickLookup = async (
    targetWord: string,
    preferApi = false,
  ) => {
    const cleaned = targetWord.trim();
    if (!cleaned) return;
    if (!preferApi && vocabLookupMap.has(normalizeWordKey(cleaned))) {
      setQuickError(`单词库中已存在「${cleaned}」，不能重复添加`);
      return;
    }
    setQuickLoading(true);
    setQuickError('');
    setQuickSavedNotice('');
    setQuickResult(null);
    setQuickWordDraft('');
    setQuickContextDraft('');
    setQuickManualMeaning('');
    setQuickSubject(subject === 'ALL' ? '其他' : subject);
    try {
      const res = await onLookupAndTranslate({
        surface: cleaned,
        sentence: quickContext.trim(),
        subject: subject === 'ALL' ? '其他' : subject,
        preferApi,
      });
      setQuickResult(res);
      setQuickWordDraft(res.word || cleaned);
      setQuickContextDraft(quickContext.trim() || res.example_en || '');
      if (res.found) {
        setQuickManualMeaning(res.meaning_zh);
      }
    } catch (err) {
      setQuickError(extractErrorMessage(err, '查词翻译失败'));
    } finally {
      setQuickLoading(false);
    }
  };

  const handleQuickLookup = async (e: React.FormEvent, preferApi = false) => {
    e.preventDefault();
    await runQuickLookup(quickWord, preferApi);
  };

  const handleQuickAdd = async () => {
    if (!quickResult) return;
    const finalWord = quickWordDraft.trim() || quickResult.word;
    const finalMeaning = quickManualMeaning.trim() || quickResult.meaning_zh.trim();
    const finalContext = quickContextDraft.trim() || quickContext.trim();
    const finalSubject = (quickSubject || (subject === 'ALL' ? '其他' : subject)).trim() || '其他';
    if (!finalWord) {
      setQuickError('英文单词不能为空');
      return;
    }
    if (vocabLookupMap.has(normalizeWordKey(finalWord))) {
      setQuickError(`单词库中已存在「${finalWord}」，不能重复添加`);
      return;
    }
    if (!finalMeaning) {
      setQuickError('请先输入或翻译出中文释义再加入单词库');
      return;
    }
    setQuickSaving(true);
    setQuickError('');
    try {
      await onAddVocab({
        word: finalWord,
        meaning_zh: finalMeaning,
        phonetic: quickResult.phonetic || '',
        pos: quickResult.pos || '',
        context: finalContext,
        source: '单词库快速查词',
        subject: finalSubject,
        ...(quickResult.source === 'api'
          ? { ai_cache: vocabAiCacheFromLookup(quickResult, translationModel) }
          : {}),
      });
      setQuickSavedNotice(`已将「${finalWord}」加入单词库`);
      setQuickWord('');
      setQuickContext('');
      setQuickResult(null);
      setQuickWordDraft('');
      setQuickContextDraft('');
      setQuickManualMeaning('');
      setQuickSubject('');
    } catch (err) {
      setQuickError(extractErrorMessage(err, '保存单词失败'));
    } finally {
      setQuickSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="border-b border-slate-200 pb-5 dark:border-slate-800">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
          单词库
        </h1>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          鼠标指到或点击任意英文单词或原句词即可调用词典 / 翻译接口查义，修改实时写入 vocab.json
        </p>
      </div>

      {/* 快速查词 / 翻译模型一键入库 */}
      <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-[#131C31]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Languages className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              快速查词翻译并加入单词库
            </h2>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {translationConfigured
              ? '已接入外部翻译模型 API（未收录词自动调用）'
              : '当前使用离线词典（可在「设置」接入你的翻译模型 API）'}
          </span>
        </div>

        <form onSubmit={(e) => void handleQuickLookup(e, false)} className="flex flex-col gap-2.5 sm:flex-row">
          <input
            type="text"
            aria-label="输入英文单词或短语"
            value={quickWord}
            onChange={(e) => {
              setQuickWord(e.target.value);
              if (quickSavedNotice) setQuickSavedNotice('');
            }}
            placeholder="输入英文单词或词组，例如 amortization"
            className="flex-1 rounded-lg border border-slate-300 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
          <input
            type="text"
            aria-label="可选原句语境"
            value={quickContext}
            onChange={(e) => setQuickContext(e.target.value)}
            placeholder="可选：粘贴所在英文原句（留空时由大模型自动生成例句）"
            className="flex-1 rounded-lg border border-slate-300 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
          <button
            type="submit"
            disabled={quickLoading || !quickWord.trim() || Boolean(existingInputMatch)}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap dark:bg-blue-500 dark:hover:bg-blue-600"
          >
            {quickLoading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>翻译中…</span>
              </>
            ) : existingInputMatch ? (
              <span>已在词库</span>
            ) : (
              <>
                <Languages className="h-4 w-4" />
                <span>查询翻译</span>
              </>
            )}
          </button>
        </form>

        {existingInputMatch && !quickResult && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
            <span>
              单词库中已存在「<strong className="font-mono">{existingInputMatch.word}</strong>」
              （{existingInputMatch.status === 'learned' ? '已学会' : '学习中'} ·{' '}
              {existingInputMatch.meaning_zh || '无释义'}），不能重复添加。
            </span>
            <button
              type="button"
              onClick={() => locateExistingWord(existingInputMatch)}
              className="rounded-md border border-amber-300 bg-white px-2.5 py-1 font-semibold text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
            >
              定位该词
            </button>
          </div>
        )}

        {quickResult && (
          <div className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-700 dark:bg-slate-900/50">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-base font-bold text-slate-900 dark:text-slate-50">
                  {quickWordDraft || quickResult.word}
                </span>
                <WordSpeakButton
                  text={quickWordDraft || quickResult.word}
                  accent={speechAccent}
                  rate={speechRate}
                  engine={speechEngine}
                />
                {formatPhoneticDisplay(quickResult.phonetic) && (
                  <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                    {formatPhoneticDisplay(quickResult.phonetic)}
                  </span>
                )}
                {quickResult.pos && (
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    {quickResult.pos}
                  </span>
                )}
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  · {quickResult.source === 'api' ? '翻译接口' : quickResult.found ? '离线词典' : '未收录'}
                </span>
              </div>
            </div>

            {existingDraftMatch && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
                <span>
                  单词库中已存在「<strong className="font-mono">{existingDraftMatch.word}</strong>」
                  （{existingDraftMatch.status === 'learned' ? '已学会' : '学习中'}），无法重复添加。
                </span>
                <button
                  type="button"
                  onClick={() => locateExistingWord(existingDraftMatch)}
                  className="rounded-md border border-amber-300 bg-white px-2.5 py-1 font-semibold text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
                >
                  定位该词
                </button>
              </div>
            )}

            {quickResult.correctedFrom && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-xs text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/35 dark:text-emerald-200">
                <span>
                  检测到拼写有误，已自动纠正：
                  <span className="mx-1 line-through opacity-70">{quickResult.correctedFrom}</span>→
                  <strong className="ml-1 font-mono">{quickResult.word}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setQuickWordDraft(quickResult.correctedFrom || quickResult.surface)}
                  className="font-medium text-emerald-700 underline hover:text-emerald-900 dark:text-emerald-300"
                >
                  仍按原拼写
                </button>
              </div>
            )}

            {quickResult.suggestions && quickResult.suggestions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
                <span>
                  拼写提醒：词典未收录「<span className="font-mono">{quickResult.surface}</span>」，你是不是想查：
                </span>
                {quickResult.suggestions.map((sug) => (
                  <button
                    key={sug}
                    type="button"
                    disabled={quickLoading}
                    onClick={() => {
                      setQuickWord(sug);
                      void runQuickLookup(sug, false);
                    }}
                    className="rounded-md border border-amber-300 bg-white px-2 py-0.5 font-mono font-semibold text-amber-900 transition-colors hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200 dark:hover:bg-slate-800"
                  >
                    {sug}
                  </button>
                ))}
              </div>
            )}

            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                aria-label="确认或修改英文拼写"
                value={quickWordDraft}
                onChange={(e) => setQuickWordDraft(e.target.value)}
                placeholder="英文单词拼写…"
                className="sm:w-44 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                aria-label="确认或修改中文释义"
                value={quickManualMeaning}
                onChange={(e) => setQuickManualMeaning(e.target.value)}
                placeholder="输入或调整中文释义…"
                className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <select
                aria-label="选择加入的科目"
                data-testid="quick-add-subject-select"
                value={quickSubject || (subject === 'ALL' ? '其他' : subject)}
                onChange={(e) => setQuickSubject(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              >
                {editableSubjects.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={
                  quickSaving ||
                  !quickManualMeaning.trim() ||
                  !quickWordDraft.trim() ||
                  Boolean(existingDraftMatch)
                }
                onClick={() => void handleQuickAdd()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <Plus className="h-4 w-4" />
                <span>
                  {quickSaving ? '保存中…' : existingDraftMatch ? '已在单词库' : '加入单词库'}
                </span>
              </button>
            </div>

            {(quickContextDraft || quickResult.example_en) && (
              <div className="space-y-1">
                <label
                  htmlFor="quick-context-draft"
                  className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
                >
                  {!quickContext.trim() && quickResult.example_en
                    ? '原句（大模型自动生成，可微调）：'
                    : '原句：'}
                </label>
                <input
                  id="quick-context-draft"
                  type="text"
                  value={quickContextDraft}
                  onChange={(e) => setQuickContextDraft(e.target.value)}
                  placeholder="英文例句…"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                />
              </div>
            )}
          </div>
        )}

        {quickSavedNotice && (
          <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
            {quickSavedNotice}
          </p>
        )}
        {quickError && (
          <p className="text-xs text-red-600 dark:text-red-400" role="alert">
            {quickError}
          </p>
        )}
      </section>

      {rowError && (
        <div
          role="alert"
          className="flex items-center justify-between rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-300"
        >
          <span>{rowError}</span>
          <button
            type="button"
            onClick={() => setRowError('')}
            aria-label="关闭错误提示"
            className="ml-3 shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 分页 + 搜索 + 科目筛选 + 排序 */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div
          role="tablist"
          aria-label="单词状态分类"
          className="flex items-center gap-1 rounded-lg bg-slate-200/70 p-1 w-fit dark:bg-slate-800/80"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'learning'}
            onClick={() => setActiveTab('learning')}
            className={`rounded-md px-4 py-1.5 text-sm font-semibold tabular-nums transition-colors whitespace-nowrap ${
              activeTab === 'learning'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            学习中 ({learningCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'learned'}
            onClick={() => setActiveTab('learned')}
            className={`rounded-md px-4 py-1.5 text-sm font-semibold tabular-nums transition-colors whitespace-nowrap ${
              activeTab === 'learned'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-50'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            已学会 ({learnedCount})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 sm:w-64 sm:flex-none">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              aria-label="搜索单词或中文释义"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索单词、中文或原句…"
              className="w-full rounded-lg border border-slate-300 bg-white py-2 pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>

          {availableSubjects.length > 0 && (
            <select
              aria-label="按科目筛选"
              value={subject}
              onChange={(e) => setSubject(e.target.value as 'ALL' | SubjectCode)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="ALL">全部科目</option>
              {availableSubjects.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}

          <select
            aria-label="排序方式"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'added_desc' | 'lookup_desc')}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          >
            <option value="added_desc">按加入日期最新</option>
            <option value="lookup_desc">按查询次数最多</option>
          </select>
        </div>
      </div>

      {/* 单词列表 */}
      {visibleWords.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-12 text-center dark:border-slate-800 dark:bg-[#131C31]">
          <p className="text-base font-medium text-slate-800 dark:text-slate-200">
            {activeTab === 'learning' ? '暂无「学习中」的单词' : '暂无「已学会」的单词'}
          </p>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
            在测验中点击英文单词、使用上方快速查词，或由本地 Agent 写入 <span className="font-mono">vocab_inbox/</span> 即可加入单词库
          </p>
        </div>
      ) : (
        <div
          data-testid="vocab-list"
          className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#131C31]"
        >
          {visibleWords.map((item) => {
            const addedDate = item.added_at.slice(0, 10);
            const isEditing = editingId === item.id;
            const isConfirmingDelete = confirmDeleteId === item.id;
            const isAutoTranslating = autoTranslatingWordId === item.id;
            const synonyms = Array.from(
              new Map(
                (item.ai_cache?.synonyms || [])
                  .map((s) => s.trim())
                  .filter((s) => s && s.toLowerCase() !== item.word.trim().toLowerCase())
                  .map((s) => [s.toLowerCase(), s]),
              ).values(),
            ).slice(0, 3);

            return (
              <div
                key={item.id}
                data-testid={`vocab-row-${item.word.toLowerCase()}`}
                className="flex flex-col gap-3 p-5 lg:flex-row lg:items-start lg:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-2">
                  {/* 单词（支持悬停或点击弹出翻译卡片） + 小播放键 + 音标 + 词性 + 同义词 */}
                  <div className="space-y-1">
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
                            source: item.source || '单词库',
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
                        <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                          {item.pos}
                        </span>
                      )}
                    </div>

                    {synonyms.length > 0 && (
                      <div
                        data-testid={`vocab-synonyms-${item.word.toLowerCase()}`}
                        className="flex flex-wrap items-center gap-1.5"
                      >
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
                                source: item.source || '单词库',
                                subject: item.subject,
                                trigger,
                              })
                            }
                          />
                        ))}
                      </div>
                    )}
                  </div>

                  {isEditing ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        aria-label={`编辑 ${item.word} 的英文拼写`}
                        value={editingWord}
                        onChange={(e) => setEditingWord(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void saveEdit(item.id);
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                        placeholder="英文拼写"
                        className="w-44 rounded-lg border border-blue-400 bg-white px-3 py-1.5 font-mono text-sm text-slate-900 focus:outline-none dark:border-blue-500 dark:bg-slate-900 dark:text-slate-100"
                      />
                      <input
                        type="text"
                        aria-label={`编辑 ${item.word} 的中文意思`}
                        value={editingMeaning}
                        onChange={(e) => setEditingMeaning(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void saveEdit(item.id);
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                        placeholder="中文释义"
                        className="w-full max-w-md rounded-lg border border-blue-400 bg-white px-3 py-1.5 text-sm text-slate-900 focus:outline-none dark:border-blue-500 dark:bg-slate-900 dark:text-slate-100"
                      />
                      <select
                        aria-label={`编辑 ${item.word} 的所属科目`}
                        data-testid={`vocab-edit-subject-${item.word.toLowerCase()}`}
                        value={editingSubject}
                        onChange={(e) => setEditingSubject(e.target.value)}
                        className="rounded-lg border border-blue-400 bg-white px-3 py-1.5 text-sm text-slate-800 focus:outline-none dark:border-blue-500 dark:bg-slate-900 dark:text-slate-100"
                      >
                        {collectSortedSubjects([...editableSubjects, editingSubject], {
                          includeOther: true,
                        }).map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => void saveEdit(item.id)}
                        className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      <p className="text-base font-medium text-slate-800 dark:text-slate-100">
                        {item.meaning_zh || '（未填写中文释义）'}
                      </p>
                      {item.ai_cache?.plain_zh && (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          通俗：{item.ai_cache.plain_zh}
                        </p>
                      )}
                    </div>
                  )}

                  {/* 原句（目标词高亮 + 所有英文单词皆可点词翻译） */}
                  <p
                    data-study-selectable="true"
                    data-study-source={item.source || '单词库'}
                    data-study-subject={item.subject}
                    className="text-sm leading-relaxed text-slate-600 dark:text-slate-300"
                  >
                    <HighlightedInteractiveSentence
                      sentence={item.context}
                      target={item.word}
                      source={item.source || '单词库'}
                      subject={item.subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={onWordClick}
                    />
                  </p>

                  {/* 干净无胶囊元数据 */}
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      {item.subject}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">加入 {addedDate}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums font-medium text-slate-700 dark:text-slate-300">
                      查询 {item.lookup_count} 次
                    </span>
                    {item.source && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{item.source}</span>
                      </>
                    )}
                    {item.status === 'learning' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">下次复习 {item.review.next_review}</span>
                      </>
                    )}
                    {isAutoTranslating && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>模型翻译并缓存中…</span>
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* 行操作区 */}
                <div className="flex shrink-0 flex-wrap items-center gap-2 lg:pt-0.5">
                  {item.status === 'learning' ? (
                    <button
                      type="button"
                      aria-label={`标记 ${item.word} 已学会`}
                      onClick={() => void onUpdateWord(item.id, { status: 'learned' })}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-800 transition-colors hover:bg-emerald-100 whitespace-nowrap dark:border-emerald-800/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
                    >
                      <Check className="h-4 w-4" />
                      <span>标记已学会</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={`将 ${item.word} 改回学习中`}
                      onClick={() => void onUpdateWord(item.id, { status: 'learning' })}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-100 whitespace-nowrap dark:border-amber-800/60 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/50"
                    >
                      <RotateCcw className="h-4 w-4" />
                      <span>改回学习中</span>
                    </button>
                  )}

                  <button
                    type="button"
                    aria-label={`编辑 ${item.word} 的中文`}
                    onClick={() => startEdit(item)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    <span>编辑</span>
                  </button>

                  {isConfirmingDelete ? (
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={`确认删除 ${item.word}`}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          void onDeleteWord(item.id);
                        }}
                        className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-700 whitespace-nowrap"
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-label={`删除 ${item.word}`}
                      onClick={() => {
                        setConfirmDeleteId(item.id);
                        setEditingId(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-red-600 transition-colors hover:border-red-200 hover:bg-red-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-red-400 dark:hover:border-red-900 dark:hover:bg-red-950/40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>删除</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
