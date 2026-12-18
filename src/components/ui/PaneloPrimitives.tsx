import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  BookOpen,
  ClipboardCheck,
  Layers,
  Library,
  MessageSquareQuote,
  Moon,
  Search,
  Settings,
  Smartphone,
  Sun,
  X,
} from 'lucide-react';
import type { FlashcardDeckFile, QuizFile, VocabEntry } from '../../types/studyhub';
import { GRAMMAR_NODES } from '../../lib/grammarCurriculum';

export interface PaneloTabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
  icon?: React.ComponentType<{ className?: string }>;
  testId?: string;
}

export function PaneloUnderlineTabs<T extends string>({
  items,
  activeId,
  onChange,
  ariaLabel,
  className = '',
  layoutId = 'panelo-underline-tab',
}: {
  items: Array<PaneloTabItem<T>>;
  activeId: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  className?: string;
  layoutId?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`no-scrollbar flex items-center gap-5 overflow-x-auto border-b border-[var(--panelo-border)] ${className}`}
    >
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = item.id === activeId;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            data-testid={item.testId}
            aria-selected={isActive}
            onClick={() => onChange(item.id)}
            className={`relative inline-flex shrink-0 items-center gap-1.5 pb-2.5 pt-1 text-[13.5px] font-medium transition-colors whitespace-nowrap ${
              isActive
                ? 'text-[var(--panelo-fg)]'
                : 'text-[var(--panelo-fg-muted)] hover:text-[var(--panelo-fg)]'
            }`}
          >
            {Icon && <Icon className="h-3.5 w-3.5 shrink-0" />}
            <span>{item.label}</span>
            {typeof item.count === 'number' && (
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                  isActive
                    ? 'bg-[var(--panelo-subtle)] text-[var(--panelo-fg)]'
                    : 'text-[var(--panelo-fg-muted)]'
                }`}
              >
                {item.count}
              </span>
            )}
            {isActive && (
              <motion.span
                layoutId={layoutId}
                transition={{ type: 'spring', stiffness: 480, damping: 38 }}
                className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-[var(--panelo-fg)]"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

export function PaneloHatchProgress({
  percent,
  tone = 'accent',
  heightClass = 'h-2',
  goalPercent,
  goalLabel,
  className = '',
  ariaLabel = '进度',
}: {
  percent: number;
  tone?: 'accent' | 'emerald' | 'amber' | 'rose';
  heightClass?: string;
  goalPercent?: number;
  goalLabel?: string;
  className?: string;
  ariaLabel?: string;
}) {
  const safePercent = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const safeGoal =
    typeof goalPercent === 'number' && Number.isFinite(goalPercent)
      ? Math.max(0, Math.min(100, goalPercent))
      : null;

  const fillClass =
    tone === 'emerald'
      ? 'bg-emerald-500 dark:bg-emerald-400'
      : tone === 'amber'
        ? 'bg-amber-500 dark:bg-amber-400'
        : tone === 'rose'
          ? 'bg-rose-500 dark:bg-rose-400'
          : 'bg-[#4062e0] dark:bg-[#7498ff]';

  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(safePercent)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={ariaLabel}
      className={`panelo-hatch relative w-full overflow-hidden rounded-full ring-1 ring-inset ring-[var(--panelo-hairline)] ${heightClass} ${className}`}
    >
      <div
        className={`h-full rounded-full transition-[width] duration-300 ease-out ${fillClass}`}
        style={{ width: `${safePercent}%` }}
      />
      {safeGoal !== null && (
        <div
          title={goalLabel || `目标 ${safeGoal}%`}
          style={{ left: `${safeGoal}%` }}
          className="pointer-events-none absolute inset-y-0 w-px border-l border-dashed border-zinc-600/75 dark:border-zinc-300/75"
        />
      )}
    </div>
  );
}

export function PaneloBottomSheet({
  open,
  onClose,
  title,
  subtitle,
  children,
  desktopClassName = 'sm:max-w-md',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  desktopClassName?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const sheetTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={title}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          onClick={onClose}
          className="fixed inset-0 z-[95] flex items-end justify-center bg-black/45 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
        >
          <motion.div
            initial={{ y: 24 }}
            animate={{ y: 0 }}
            exit={{ y: 20 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className={`safe-bottom w-full max-h-[84vh] overflow-y-auto rounded-t-[20px] bg-[var(--panelo-popover)] shadow-[var(--panelo-shadow-popover)] ring-1 ring-[var(--panelo-border)] sm:rounded-[16px] ${desktopClassName}`}
          >
            <div className="flex justify-center pt-2.5 sm:hidden">
              <span className="h-1 w-9 rounded-full bg-zinc-300 dark:bg-zinc-700" />
            </div>
            <div className="flex items-start justify-between gap-3 border-b border-[var(--panelo-hairline)] px-4 py-3 sm:px-5 sm:py-3.5">
              <div className="min-w-0">
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--panelo-fg)]">
                  {title}
                </h2>
                {subtitle && (
                  <p className="mt-0.5 text-xs text-[var(--panelo-fg-muted)]">{subtitle}</p>
                )}
              </div>
              <button
                type="button"
                aria-label={`关闭${title}`}
                onClick={onClose}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--panelo-fg-muted)] transition-colors hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 sm:p-5">{children}</div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return typeof document !== 'undefined' ? createPortal(sheetTree, document.body) : sheetTree;
}

export interface SubjectTone {
  badge: string;
  iconBox: string;
  dot: string;
}

const SUBJECT_TONES: SubjectTone[] = [
  {
    badge:
      'bg-[#e5eeff] text-[#183c81] ring-1 ring-[#d6e5ff] dark:bg-[#407ff2]/15 dark:text-[#adcbff] dark:ring-[#407ff2]/30',
    iconBox:
      'bg-[#e5eeff] text-[#4062e0] ring-1 ring-[#d6e5ff] dark:bg-[#407ff2]/15 dark:text-[#7498ff] dark:ring-[#407ff2]/30',
    dot: 'bg-[#407ff2]',
  },
  {
    badge:
      'bg-[#f5eeff] text-[#4711bb] ring-1 ring-[#e8ddfe] dark:bg-[#a37bfa]/15 dark:text-[#d4c7ff] dark:ring-[#a37bfa]/30',
    iconBox:
      'bg-[#f5eeff] text-[#6d38e0] ring-1 ring-[#e8ddfe] dark:bg-[#a37bfa]/15 dark:text-[#c4b5fd] dark:ring-[#a37bfa]/30',
    dot: 'bg-[#a37bfa]',
  },
  {
    badge:
      'bg-[#ddf9e4] text-[#065a39] ring-1 ring-[#c7f4d3] dark:bg-[#11c27b]/15 dark:text-[#90e7b5] dark:ring-[#11c27b]/30',
    iconBox:
      'bg-[#ddf9e4] text-[#0f8c58] ring-1 ring-[#c7f4d3] dark:bg-[#11c27b]/15 dark:text-[#6ee7b7] dark:ring-[#11c27b]/30',
    dot: 'bg-[#11c27b]',
  },
  {
    badge:
      'bg-[#daf4fc] text-[#095a70] ring-1 ring-[#c3edf9] dark:bg-[#05a0c6]/15 dark:text-[#95ddf7] dark:ring-[#05a0c6]/30',
    iconBox:
      'bg-[#daf4fc] text-[#0284a8] ring-1 ring-[#c3edf9] dark:bg-[#05a0c6]/15 dark:text-[#67e8f9] dark:ring-[#05a0c6]/30',
    dot: 'bg-[#05a0c6]',
  },
  {
    badge:
      'bg-[#feeee1] text-[#753501] ring-1 ring-[#fee0c8] dark:bg-[#fd9039]/15 dark:text-[#fec396] dark:ring-[#fd9039]/30',
    iconBox:
      'bg-[#feeee1] text-[#c2540a] ring-1 ring-[#fee0c8] dark:bg-[#fd9039]/15 dark:text-[#fdba74] dark:ring-[#fd9039]/30',
    dot: 'bg-[#fd9039]',
  },
  {
    badge:
      'bg-[#fff3cc] text-[#705500] ring-1 ring-[#ffebad] dark:bg-[#e0a800]/15 dark:text-[#f1d589] dark:ring-[#e0a800]/30',
    iconBox:
      'bg-[#fff3cc] text-[#9c7200] ring-1 ring-[#ffebad] dark:bg-[#e0a800]/15 dark:text-[#fcd34d] dark:ring-[#e0a800]/30',
    dot: 'bg-[#e0a800]',
  },
];

export function getSubjectTone(subject: string): SubjectTone {
  const clean = (subject || '').trim().toLowerCase();
  if (!clean) return SUBJECT_TONES[0];
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  return SUBJECT_TONES[hash % SUBJECT_TONES.length];
}

export interface CommandPaletteGrammarNode {
  id: string;
  order: number;
  title_zh: string;
  subtitle_en: string;
  one_liner_zh?: string;
}

export interface CommandPaletteAction {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  searchText?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

export function PaneloCommandPalette({
  open,
  onClose,
  quizzes,
  flashcards,
  words,
  grammarNodes = GRAMMAR_NODES,
  theme,
  onSelectTab,
  onSelectQuiz,
  onSelectFlashcardDeck,
  onSelectGrammarNode,
  onOpenSync,
  onToggleTheme,
}: {
  open: boolean;
  onClose: () => void;
  quizzes: QuizFile[];
  flashcards: FlashcardDeckFile[];
  words: VocabEntry[];
  grammarNodes?: CommandPaletteGrammarNode[];
  theme: 'light' | 'dark';
  onSelectTab: (tab: 'quiz' | 'flashcards' | 'speaking' | 'vocab' | 'review' | 'settings') => void;
  onSelectQuiz: (quizId: string) => void;
  onSelectFlashcardDeck: (deckId: string) => void;
  onSelectGrammarNode?: (nodeId: string) => void;
  onOpenSync: () => void;
  onToggleTheme: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  const staticItems = useMemo<CommandPaletteAction[]>(() => {
    const base: CommandPaletteAction[] = [
      {
        id: 'nav-quiz',
        group: '导航',
        title: '测验首页',
        subtitle: `共 ${quizzes.length} 套测验`,
        icon: <ClipboardCheck className="h-4 w-4" />,
        onSelect: () => onSelectTab('quiz'),
      },
      {
        id: 'nav-flashcards',
        group: '导航',
        title: '闪卡记忆',
        subtitle: `共 ${flashcards.length} 套闪卡`,
        icon: <BookOpen className="h-4 w-4" />,
        onSelect: () => onSelectTab('flashcards'),
      },
      {
        id: 'nav-speaking',
        group: '导航',
        title: '语法结构（系统英语语法路线与 B2 批改）',
        subtitle: `共 ${grammarNodes.length} 个语法节点 · 骨架图解、5 题微练、艾宾浩斯抽查与 B2 批改`,
        icon: <MessageSquareQuote className="h-4 w-4 text-[#4062e0] dark:text-[#7498ff]" />,
        onSelect: () => onSelectTab('speaking'),
      },
      {
        id: 'nav-vocab',
        group: '导航',
        title: '单词库',
        subtitle: `共 ${words.length} 个词条`,
        icon: <Library className="h-4 w-4" />,
        onSelect: () => onSelectTab('vocab'),
      },
      {
        id: 'nav-review',
        group: '导航',
        title: '每日复习',
        subtitle: '艾宾浩斯遗忘曲线',
        icon: <Layers className="h-4 w-4" />,
        onSelect: () => onSelectTab('review'),
      },
      {
        id: 'nav-settings',
        group: '导航',
        title: '应用设置',
        subtitle: '数据目录、翻译接口与语音设置',
        icon: <Settings className="h-4 w-4" />,
        onSelect: () => onSelectTab('settings'),
      },
      {
        id: 'act-sync',
        group: '快捷操作',
        title: '手机 / 电脑同步',
        subtitle: '打开局域网扫码或 .studyhub.gz 文件包同步',
        icon: <Smartphone className="h-4 w-4" />,
        onSelect: onOpenSync,
      },
      {
        id: 'act-theme',
        group: '快捷操作',
        title: theme === 'dark' ? '切换到浅色模式（白色预设）' : '切换到深色模式（碳黑石墨）',
        subtitle: '即时切换全局主题与系统状态栏',
        icon: theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />,
        onSelect: onToggleTheme,
      },
    ];

    const grammarItems: CommandPaletteAction[] = grammarNodes.map((node) => {
      const orderStr = String(node.order).padStart(2, '0');
      return {
        id: `grammar-${node.id}`,
        group: '语法节点',
        title: `${orderStr} · ${node.title_zh}`,
        subtitle: node.subtitle_en,
        searchText: `${orderStr} ${node.id} ${node.title_zh} ${node.subtitle_en} ${node.one_liner_zh ?? ''} 语法节点 grammar`,
        icon: <MessageSquareQuote className="h-4 w-4 text-[#4062e0] dark:text-[#7498ff]" />,
        onSelect: () => {
          if (onSelectGrammarNode) {
            onSelectGrammarNode(node.id);
          } else {
            onSelectTab('speaking');
          }
        },
      };
    });

    const quizItems: CommandPaletteAction[] = quizzes.map((q) => ({
      id: `quiz-${q.quiz_id}`,
      group: '测验套题',
      title: q.title,
      subtitle: `${q.subject} · ${q.questions.length} 题`,
      icon: <ClipboardCheck className="h-4 w-4 text-[#4062e0] dark:text-[#7498ff]" />,
      onSelect: () => onSelectQuiz(q.quiz_id),
    }));

    const deckItems: CommandPaletteAction[] = flashcards.map((d) => ({
      id: `deck-${d.deck_id}`,
      group: '闪卡套组',
      title: d.title,
      subtitle: `${d.subject} · ${d.cards.length} 张`,
      icon: <BookOpen className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />,
      onSelect: () => onSelectFlashcardDeck(d.deck_id),
    }));

    return [...base, ...grammarItems, ...quizItems, ...deckItems];
  }, [
    quizzes,
    flashcards,
    words.length,
    grammarNodes,
    theme,
    onSelectTab,
    onSelectQuiz,
    onSelectFlashcardDeck,
    onSelectGrammarNode,
    onOpenSync,
    onToggleTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return staticItems.slice(0, 14);

    const MAX_RESULTS = 20;
    const matchedStatic = staticItems.filter((item) => {
      if (item.searchText && item.searchText.toLowerCase().includes(q)) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
        item.group.toLowerCase().includes(q)
      );
    });

    // 全量检索 words（移除 60 词截断上限），精确/前缀命中排前，最后按展示上限切片以保证性能
    const exactWordMatches: VocabEntry[] = [];
    const prefixWordMatches: VocabEntry[] = [];
    const otherWordMatches: VocabEntry[] = [];
    const groupHit = '单词库词条'.includes(q);
    for (const w of words) {
      const wordLower = w.word.toLowerCase();
      if (wordLower === q) {
        exactWordMatches.push(w);
      } else if (wordLower.startsWith(q)) {
        prefixWordMatches.push(w);
      } else if (
        wordLower.includes(q) ||
        (w.meaning_zh && w.meaning_zh.toLowerCase().includes(q)) ||
        (w.subject && w.subject.toLowerCase().includes(q)) ||
        groupHit
      ) {
        otherWordMatches.push(w);
      }
    }

    const combinedWordHits = [...exactWordMatches, ...prefixWordMatches, ...otherWordMatches];
    const staticCap = combinedWordHits.length > 0 ? Math.min(matchedStatic.length, 12) : MAX_RESULTS;
    const keptStatic = matchedStatic.slice(0, staticCap);
    const remainingSlots = Math.max(0, MAX_RESULTS - keptStatic.length);
    const wordActions: CommandPaletteAction[] = combinedWordHits
      .slice(0, remainingSlots)
      .map((w) => ({
        id: `word-${w.id}`,
        group: '单词库词条',
        title: w.word,
        subtitle: `${w.meaning_zh || '待补充释义'}${w.subject ? ` · ${w.subject}` : ''}`,
        icon: <Library className="h-4 w-4 text-amber-600 dark:text-amber-400" />,
        onSelect: () => onSelectTab('vocab'),
      }));

    return [...keptStatic, ...wordActions];
  }, [staticItems, words, query, onSelectTab]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) =>
          filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
        );
      } else if (e.key === 'Enter' && filtered[activeIndex]) {
        e.preventDefault();
        filtered[activeIndex].onSelect();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, filtered, activeIndex, onClose]);

  const paletteTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="快捷跳转与命令面板"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          onClick={onClose}
          className="fixed inset-0 z-[100] flex items-start justify-center bg-black/45 px-3 pt-14 backdrop-blur-[2px] sm:pt-20"
        >
          <motion.div
            initial={{ y: -8, scale: 0.985, opacity: 0.9 }}
            animate={{ y: 0, scale: 1, opacity: 1 }}
            exit={{ y: -6, scale: 0.985, opacity: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg overflow-hidden rounded-[16px] bg-[var(--panelo-popover)] shadow-[var(--panelo-shadow-popover)] ring-1 ring-[var(--panelo-border)]"
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--panelo-hairline)] px-3.5 py-3">
              <Search className="h-4 w-4 shrink-0 text-[var(--panelo-fg-muted)]" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索测验、闪卡、语法节点、单词或快捷操作…"
                className="min-w-0 flex-1 bg-transparent text-sm text-[var(--panelo-fg)] placeholder:text-[var(--panelo-fg-muted)] focus:outline-none"
              />
              <kbd className="hidden rounded-md bg-[var(--panelo-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--panelo-fg-muted)] ring-1 ring-[var(--panelo-border)] sm:inline">
                ESC
              </kbd>
              <button
                type="button"
                aria-label="关闭命令面板"
                onClick={onClose}
                className="rounded-md p-1 text-[var(--panelo-fg-muted)] hover:bg-[var(--panelo-subtle)] hover:text-[var(--panelo-fg)] sm:hidden"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[60vh] overflow-y-auto p-1.5">
              {filtered.length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-[var(--panelo-fg-muted)]">
                  没有匹配「{query}」的测验、闪卡、语法节点或单词
                </div>
              ) : (
                filtered.map((item, idx) => {
                  const active = idx === activeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        item.onSelect();
                        onClose();
                      }}
                      className={`flex w-full items-center justify-between gap-3 rounded-[10px] px-3 py-2 text-left transition-colors ${
                        active ? 'bg-[var(--panelo-subtle)]' : 'hover:bg-[var(--panelo-subtle)]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--panelo-muted)] text-[var(--panelo-fg-secondary)]">
                          {item.icon}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-[13.5px] font-medium text-[var(--panelo-fg)]">
                            {item.title}
                          </p>
                          {item.subtitle && (
                            <p className="truncate text-[11.5px] text-[var(--panelo-fg-muted)]">
                              {item.subtitle}
                            </p>
                          )}
                        </div>
                      </div>
                      <span className="shrink-0 rounded-md bg-[var(--panelo-muted)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--panelo-fg-muted)]">
                        {item.group}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return typeof document !== 'undefined' ? createPortal(paletteTree, document.body) : paletteTree;
}
