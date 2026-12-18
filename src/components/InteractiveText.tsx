/**
 * 可查词的英文文本渲染组件（支持鼠标悬停自动翻译与点击查词两种模式）
 * - 自动按 glossary 做最长词组匹配（整组高亮虚下划线）
 * - 每个英文单词均为独立按钮，点击时调用 e.stopPropagation()
 *   （确保在测验选项内查翻译时，不会误触发作答）
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildLookupFromPageAnalysis,
  extractLocalProperNounPhrases,
  getShortInlineGloss,
  isConjunctionMergedPhrase,
  SKELETON_ROLE_META,
} from '../lib/pageAnalysis';
import {
  cleanToken,
  extractCustomSelectionRange,
  extractSentenceAt,
  segmentEnglishText,
  splitPhraseSelectableRuns,
  type PhraseHighlightPart,
  type PhraseSelectableRun,
} from '../lib/textTokenize';
import { isBasicStopWord } from '../lib/translationCache';
import { findVocabEntryForWord, normalizeWordKey } from '../lib/vocabLogic';
import type {
  GrammarSlotRole,
  LookupResult,
  PageBlockAnalysis,
  SentenceSkeleton,
  VocabEntry,
  WordLookupTrigger,
} from '../types/studyhub';

const HOVER_OPEN_DELAY_MS = 240;

export interface WordLookupBehaviorContextValue {
  triggerMode: WordLookupTrigger;
  isPinnedLookupOpen: boolean;
  onHoverScheduleClose: () => void;
  onHoverCancelClose: () => void;
}

export const WordLookupBehaviorContext = createContext<WordLookupBehaviorContextValue>({
  triggerMode: 'hover',
  isPinnedLookupOpen: false,
  onHoverScheduleClose: () => {},
  onHoverCancelClose: () => {},
});

export interface PageAnalysisContextValue {
  getBlockAnalysis: (text: string) => PageBlockAnalysis | undefined;
  requestPageAnalysis: (
    texts: string[],
    options?: { subject?: string; force?: boolean; silent?: boolean },
  ) => Promise<void>;
  isAnalyzingText: (text: string) => boolean;
  getAnalysisError: (text: string) => string | undefined;
  canAutoPreAnalyze: boolean;
  autoPreAnalyzeEnabled: boolean;
  showInlineGloss: boolean;
  onToggleInlineGloss: () => void;
}

export const PageAnalysisContext = createContext<PageAnalysisContextValue>({
  getBlockAnalysis: () => undefined,
  requestPageAnalysis: async () => {},
  isAnalyzingText: () => false,
  getAnalysisError: () => undefined,
  canAutoPreAnalyze: false,
  autoPreAnalyzeEnabled: false,
  showInlineGloss: false,
  onToggleInlineGloss: () => {},
});

export interface TextDisplayOptionsContextValue {
  showPhraseUnderline: boolean;
  showVocabHighlight: boolean;
}

export const TextDisplayOptionsContext = createContext<TextDisplayOptionsContextValue>({
  showPhraseUnderline: true,
  showVocabHighlight: true,
});

export interface OriginPhraseContext {
  text: string;
  surface: string;
  glossaryKey?: string;
  phraseKey?: string;
  words: string[];
}

export interface WordClickPayload {
  surface: string;
  matchedGlossaryKey?: string;
  matchedPhraseKey?: string;
  preAnalyzed?: LookupResult;
  blockAnalysis?: PageBlockAnalysis;
  blockText?: string;
  originPhrase?: OriginPhraseContext;
  sentence: string;
  anchorRect: DOMRect;
  glossary?: Record<string, string>;
  source: string;
  subject: string;
  trigger?: WordLookupTrigger;
  customSelection?: boolean;
}

interface StudyWordButtonProps {
  word: string;
  highlightedParts?: PhraseHighlightPart[];
  phraseRuns?: PhraseSelectableRun[];
  selectStart?: number;
  selectEnd?: number;
  dragRange?: { start: number; end: number } | null;
  dragSelectionActive?: boolean;
  inlineGloss?: string;
  isPhrase?: boolean;
  dataStudyWord: string;
  className: string;
  onTrigger: (rect: DOMRect, trigger: WordLookupTrigger) => void;
}

export const StudyWordButton: React.FC<StudyWordButtonProps> = ({
  word,
  highlightedParts,
  phraseRuns,
  selectStart,
  selectEnd,
  dragRange,
  dragSelectionActive = false,
  inlineGloss,
  isPhrase = false,
  dataStudyWord,
  className,
  onTrigger,
}) => {
  const { triggerMode, isPinnedLookupOpen, onHoverScheduleClose, onHoverCancelClose } =
    useContext(WordLookupBehaviorContext);
  const hoverTimerRef = useRef<number | null>(null);
  const dragSelectionActiveRef = useRef(dragSelectionActive);
  dragSelectionActiveRef.current = dragSelectionActive;
  const isPinnedLookupOpenRef = useRef(isPinnedLookupOpen);
  isPinnedLookupOpenRef.current = isPinnedLookupOpen;

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  useEffect(() => {
    if (dragSelectionActive || isPinnedLookupOpen) {
      clearHoverTimer();
    }
  }, [dragSelectionActive, isPinnedLookupOpen, clearHoverTimer]);

  const handleMouseEnter = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (triggerMode !== 'hover' || dragSelectionActive || isPinnedLookupOpen) return;
    onHoverCancelClose();
    clearHoverTimer();
    const rect = e.currentTarget.getBoundingClientRect();
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      if (dragSelectionActiveRef.current || isPinnedLookupOpenRef.current) return;
      onTrigger(rect, 'hover');
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseDown = () => {
    clearHoverTimer();
    onHoverCancelClose();
  };

  const handleMouseLeave = () => {
    clearHoverTimer();
    if (triggerMode === 'hover' && !dragSelectionActive && !isPinnedLookupOpen) {
      onHoverScheduleClose();
    }
  };

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    // 关键规则：阻止事件冒泡，防止在测验选项里点单词时触发作答
    e.stopPropagation();
    e.preventDefault();
    clearHoverTimer();
    onHoverCancelClose();
    onTrigger(e.currentTarget.getBoundingClientRect(), 'click');
  };

  const isRangeSelected = (s: number, e: number): boolean =>
    Boolean(dragRange && e > dragRange.start && s < dragRange.end);

  const renderedContent = phraseRuns ? (
    phraseRuns.map((run, rIdx) => {
      const selected = isRangeSelected(run.start, run.end);
      const spanClass = [
        selected ? 'study-word-drag-selected' : '',
        run.highlighted ? 'study-word-saved-part' : '',
      ]
        .filter(Boolean)
        .join(' ');
      if (run.selectable) {
        return (
          <span
            key={rIdx}
            data-select-start={run.start}
            data-select-end={run.end}
            data-study-saved-subword={run.highlighted ? 'true' : undefined}
            className={spanClass || undefined}
          >
            {run.text}
          </span>
        );
      }
      if (spanClass) {
        return (
          <span
            key={rIdx}
            data-study-saved-subword={run.highlighted ? 'true' : undefined}
            className={spanClass}
          >
            {run.text}
          </span>
        );
      }
      return <React.Fragment key={rIdx}>{run.text}</React.Fragment>;
    })
  ) : highlightedParts ? (
    highlightedParts.map((part, pIdx) =>
      part.highlighted ? (
        <span
          key={pIdx}
          data-study-saved-subword="true"
          className="study-word-saved-part"
        >
          {part.text}
        </span>
      ) : (
        <React.Fragment key={pIdx}>{part.text}</React.Fragment>
      ),
    )
  ) : (
    word
  );

  const singleWordSelected =
    !phraseRuns &&
    selectStart !== undefined &&
    selectEnd !== undefined &&
    isRangeSelected(selectStart, selectEnd);
  const effectiveClassName = singleWordSelected
    ? `${className} study-word-drag-selected`
    : className;

  return (
    <button
      type="button"
      data-study-word={dataStudyWord}
      data-select-start={!phraseRuns ? selectStart : undefined}
      data-select-end={!phraseRuns ? selectEnd : undefined}
      aria-label={`查询单词 ${word}`}
      onMouseEnter={handleMouseEnter}
      onMouseDown={handleMouseDown}
      onMouseLeave={handleMouseLeave}
      onClick={handleClick}
      className={effectiveClassName}
    >
      {inlineGloss ? (
        <ruby className="study-ruby">
          {renderedContent}
          <rt className={isPhrase ? 'study-rt study-rt-phrase' : 'study-rt'}>{inlineGloss}</rt>
        </ruby>
      ) : (
        renderedContent
      )}
    </button>
  );
};

interface InteractiveTextProps {
  text: string;
  /** 所在整句/整段的完整纯文本（用于 Markdown 加粗/斜体内部查词时仍能提取完整原句） */
  contextText?: string;
  blockAnalysis?: PageBlockAnalysis;
  glossary?: Record<string, string>;
  source: string;
  subject: string;
  vocabLookupMap?: Map<string, VocabEntry>;
  onWordClick: (payload: WordClickPayload) => void;
  className?: string;
}

interface DragSession {
  button: number;
  sourceText: string;
  anchorStart: number;
  anchorEnd: number;
  currentStart: number;
  currentEnd: number;
  startX: number;
  startY: number;
  active: boolean;
  longPressTimer: number | null;
}

function findSelectableSpanAtPoint(
  container: HTMLElement,
  clientX: number,
  clientY: number,
  maxDx = Infinity,
): { start: number; end: number } | null {
  const el = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
  const direct = el?.closest('[data-select-start]') as HTMLElement | null;
  if (direct && container.contains(direct)) {
    const start = Number(direct.getAttribute('data-select-start'));
    const end = Number(direct.getAttribute('data-select-end'));
    if (Number.isFinite(start) && Number.isFinite(end)) {
      return { start, end };
    }
  }

  // Pointer is over a space or gap between words: snap to nearest selectable word on the same line
  const nodes = container.querySelectorAll<HTMLElement>('[data-select-start]');
  let best: { start: number; end: number } | null = null;
  let bestScore = Infinity;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const dy =
      clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    if (dy > 28) continue;
    const dx =
      clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    if (dx > maxDx) continue;
    const score = dy * 1000 + dx;
    if (score < bestScore) {
      const start = Number(node.getAttribute('data-select-start'));
      const end = Number(node.getAttribute('data-select-end'));
      if (Number.isFinite(start) && Number.isFinite(end)) {
        bestScore = score;
        best = { start, end };
      }
    }
  }

  return best;
}

function computeUnionRect(container: HTMLElement, start: number, end: number): DOMRect | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-select-start]');
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const elStart = Number(node.getAttribute('data-select-start'));
    const elEnd = Number(node.getAttribute('data-select-end'));
    if (!Number.isFinite(elStart) || !Number.isFinite(elEnd)) continue;
    if (elEnd > start && elStart < end) {
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      minLeft = Math.min(minLeft, rect.left);
      minTop = Math.min(minTop, rect.top);
      maxRight = Math.max(maxRight, rect.right);
      maxBottom = Math.max(maxBottom, rect.bottom);
    }
  }

  if (!Number.isFinite(minLeft)) return null;
  return new DOMRect(minLeft, minTop, maxRight - minLeft, maxBottom - minTop);
}

function installOneShotBlocker(
  eventType: 'click' | 'contextmenu' | 'mousedown',
  durationMs = 200,
) {
  let timerId: number | null = null;
  const handler = (evt: Event) => {
    const target = evt.target as HTMLElement | null;
    if (target?.closest('[data-testid="word-lookup-popover"]')) {
      return;
    }
    evt.stopPropagation();
    evt.preventDefault();
    window.removeEventListener(eventType, handler, true);
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
  };
  window.addEventListener(eventType, handler, true);
  timerId = window.setTimeout(() => {
    window.removeEventListener(eventType, handler, true);
  }, durationMs);
}

export const InteractiveText: React.FC<InteractiveTextProps> = ({
  text,
  contextText,
  blockAnalysis,
  glossary,
  source,
  subject,
  vocabLookupMap,
  onWordClick,
  className = '',
}) => {
  const { getBlockAnalysis, showInlineGloss } = useContext(PageAnalysisContext);
  const { showPhraseUnderline, showVocabHighlight } = useContext(TextDisplayOptionsContext);
  const { onHoverCancelClose } = useContext(WordLookupBehaviorContext);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const [dragRange, setDragRange] = useState<{ start: number; end: number } | null>(null);

  const effectiveAnalysis =
    blockAnalysis ?? (contextText ? getBlockAnalysis(contextText) : undefined) ?? getBlockAnalysis(text);

  const detectedPhrases = useMemo(() => {
    const raw = effectiveAnalysis
      ? effectiveAnalysis.phrases.map((p) => p.text)
      : extractLocalProperNounPhrases(text);
    return raw.filter((p) => !isConjunctionMergedPhrase(p));
  }, [effectiveAnalysis, text]);

  const savedMultiWordKeys = useMemo(() => {
    if (!vocabLookupMap || vocabLookupMap.size === 0) return undefined;
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const entry of vocabLookupMap.values()) {
      if (entry.status !== 'learning') continue;
      const trimmed = (entry.word || '').trim().replace(/\s+/g, ' ');
      if (!trimmed || !/\s/.test(trimmed)) continue;
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        keys.push(trimmed);
      }
    }
    return keys.length > 0 ? keys : undefined;
  }, [vocabLookupMap]);

  const segments = useMemo(
    () => segmentEnglishText(text, glossary, detectedPhrases),
    [text, glossary, detectedPhrases],
  );

  const extractSentenceForRange = useCallback(
    (start: number, surface: string) => {
      if (contextText && contextText.length >= text.length) {
        const fragmentPos = contextText.indexOf(text);
        const absoluteIdx =
          fragmentPos >= 0 ? fragmentPos + start : Math.max(0, contextText.indexOf(surface));
        return extractSentenceAt(contextText, Math.max(0, absoluteIdx));
      }
      return extractSentenceAt(text, start);
    },
    [contextText, text],
  );

  const isTextLearning = useCallback(
    (rawText: string, extraKey?: string): boolean => {
      if (!vocabLookupMap || vocabLookupMap.size === 0) return false;
      const primaryKey = extraKey
        ? normalizeWordKey(extraKey)
        : normalizeWordKey(cleanToken(rawText) || rawText);
      if (findVocabEntryForWord(primaryKey, vocabLookupMap)?.status === 'learning') {
        return true;
      }
      if (effectiveAnalysis) {
        const hit = buildLookupFromPageAnalysis(effectiveAnalysis, rawText, extraKey);
        if (hit?.word) {
          const lemmaEntry = findVocabEntryForWord(normalizeWordKey(hit.word), vocabLookupMap);
          if (lemmaEntry?.status === 'learning') {
            return true;
          }
        }
      }
      return false;
    },
    [vocabLookupMap, effectiveAnalysis],
  );

  const triggerSegment = useCallback(
    (
      rect: DOMRect,
      trigger: WordLookupTrigger,
      surface: string,
      start: number,
      glossaryKey?: string,
      phraseKey?: string,
    ) => {
      const sentence = extractSentenceForRange(start, surface);
      const preAnalyzed = buildLookupFromPageAnalysis(
        effectiveAnalysis,
        surface,
        glossaryKey || phraseKey,
      );
      const fullBlockText = contextText || text;
      onWordClick({
        surface,
        matchedGlossaryKey: glossaryKey,
        matchedPhraseKey: phraseKey,
        ...(preAnalyzed ? { preAnalyzed } : {}),
        ...(effectiveAnalysis ? { blockAnalysis: effectiveAnalysis } : {}),
        ...(fullBlockText ? { blockText: fullBlockText } : {}),
        sentence,
        anchorRect: rect,
        glossary,
        source,
        subject,
        trigger,
      });
    },
    [contextText, text, effectiveAnalysis, extractSentenceForRange, onWordClick, glossary, source, subject],
  );

  const latestPropsRef = useRef({
    text,
    contextText,
    effectiveAnalysis,
    extractSentenceForRange,
    glossary,
    source,
    subject,
    onWordClick,
  });
  latestPropsRef.current = {
    text,
    contextText,
    effectiveAnalysis,
    extractSentenceForRange,
    glossary,
    source,
    subject,
    onWordClick,
  };

  useEffect(() => {
    const session = dragSessionRef.current;
    if (session?.longPressTimer !== null && session?.longPressTimer !== undefined) {
      window.clearTimeout(session.longPressTimer);
    }
    dragSessionRef.current = null;
    setDragRange(null);
  }, [text]);

  useEffect(() => {
    const handleWindowMouseMove = (e: MouseEvent) => {
      const session = dragSessionRef.current;
      const container = containerRef.current;
      if (!session || !container) return;

      const hit = findSelectableSpanAtPoint(container, e.clientX, e.clientY);

      if (!session.active && session.button === 0) {
        const dist = Math.hypot(e.clientX - session.startX, e.clientY - session.startY);
        if (dist > 6 && hit && (hit.start !== session.anchorStart || hit.end !== session.anchorEnd)) {
          session.active = true;
          if (session.longPressTimer !== null) {
            window.clearTimeout(session.longPressTimer);
            session.longPressTimer = null;
          }
          window.getSelection()?.removeAllRanges();
        } else if (dist > 10 && session.longPressTimer !== null) {
          window.clearTimeout(session.longPressTimer);
          session.longPressTimer = null;
        }
      }

      if (session.active) {
        window.getSelection()?.removeAllRanges();
        if (hit) {
          session.currentStart = hit.start;
          session.currentEnd = hit.end;
          setDragRange({
            start: Math.min(session.anchorStart, hit.start),
            end: Math.max(session.anchorEnd, hit.end),
          });
        }
      }
    };

    const finalizeDragSession = (fromTouch: boolean) => {
      const session = dragSessionRef.current;
      if (!session) return;
      dragSessionRef.current = null;

      if (session.longPressTimer !== null) {
        window.clearTimeout(session.longPressTimer);
        session.longPressTimer = null;
      }

      const container = containerRef.current;
      const latest = latestPropsRef.current;
      setDragRange(null);

      if (!session.active || !container || latest.text !== session.sourceText) return;

      window.getSelection()?.removeAllRanges();
      if (fromTouch) {
        installOneShotBlocker('click', 450);
        installOneShotBlocker('mousedown', 450);
      } else if (session.button === 0) {
        installOneShotBlocker('click', 200);
      } else if (session.button === 2) {
        installOneShotBlocker('contextmenu', 300);
      }

      const sel = extractCustomSelectionRange(
        latest.text,
        session.anchorStart,
        session.anchorEnd,
        session.currentStart,
        session.currentEnd,
      );
      if (!sel) return;

      const unionRect = computeUnionRect(container, sel.start, sel.end);
      if (!unionRect) return;

      const sentence = latest.extractSentenceForRange(sel.start, sel.phrase);
      const fullBlockText = latest.contextText || latest.text;
      latest.onWordClick({
        surface: sel.phrase,
        ...(latest.effectiveAnalysis ? { blockAnalysis: latest.effectiveAnalysis } : {}),
        ...(fullBlockText ? { blockText: fullBlockText } : {}),
        sentence,
        anchorRect: unionRect,
        glossary: latest.glossary,
        source: latest.source,
        subject: latest.subject,
        trigger: 'click',
        customSelection: true,
      });
    };

    const handleWindowMouseUp = () => {
      finalizeDragSession(false);
    };

    window.addEventListener('mousemove', handleWindowMouseMove);
    window.addEventListener('mouseup', handleWindowMouseUp);

    const handleWindowTouchMove = (e: TouchEvent) => {
      const session = dragSessionRef.current;
      const container = containerRef.current;
      const touch = e.touches[0];
      if (!session || !container || !touch) return;

      if (!session.active) {
        const dist = Math.hypot(touch.clientX - session.startX, touch.clientY - session.startY);
        if (dist > 10) {
          if (session.longPressTimer !== null) {
            window.clearTimeout(session.longPressTimer);
            session.longPressTimer = null;
          }
          dragSessionRef.current = null;
        }
        return;
      }

      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      const hit = findSelectableSpanAtPoint(container, touch.clientX, touch.clientY);
      if (hit) {
        session.currentStart = hit.start;
        session.currentEnd = hit.end;
        setDragRange({
          start: Math.min(session.anchorStart, hit.start),
          end: Math.max(session.anchorEnd, hit.end),
        });
      }
    };

    const handleWindowTouchEnd = (e: TouchEvent) => {
      const session = dragSessionRef.current;
      if (!session) return;
      if (!session.active) {
        if (session.longPressTimer !== null) {
          window.clearTimeout(session.longPressTimer);
          session.longPressTimer = null;
        }
        dragSessionRef.current = null;
        return;
      }
      e.preventDefault();
      finalizeDragSession(true);
    };

    window.addEventListener('touchmove', handleWindowTouchMove, { passive: false });
    window.addEventListener('touchend', handleWindowTouchEnd, { passive: false });
    window.addEventListener('touchcancel', handleWindowTouchEnd);
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mouseup', handleWindowMouseUp);
      window.removeEventListener('touchmove', handleWindowTouchMove);
      window.removeEventListener('touchend', handleWindowTouchEnd);
      window.removeEventListener('touchcancel', handleWindowTouchEnd);
      const session = dragSessionRef.current;
      if (session?.longPressTimer !== null && session?.longPressTimer !== undefined) {
        window.clearTimeout(session.longPressTimer);
      }
      dragSessionRef.current = null;
    };
  }, []);

  const handleContainerMouseDown = (e: React.MouseEvent<HTMLSpanElement>) => {
    if (e.button !== 0 && e.button !== 2) return;
    const container = containerRef.current;
    if (!container) return;
    const targetSpan = (e.target as HTMLElement | null)?.closest('[data-select-start]') as HTMLElement | null;
    const directBounds =
      targetSpan && container.contains(targetSpan)
        ? {
            start: Number(targetSpan.getAttribute('data-select-start')),
            end: Number(targetSpan.getAttribute('data-select-end')),
          }
        : null;
    const spanBounds =
      directBounds && Number.isFinite(directBounds.start) && Number.isFinite(directBounds.end)
        ? directBounds
        : findSelectableSpanAtPoint(container, e.clientX, e.clientY, 18);
    if (!spanBounds) return;

    const { start: anchorStart, end: anchorEnd } = spanBounds;
    onHoverCancelClose();

    if (dragSessionRef.current?.longPressTimer !== null && dragSessionRef.current?.longPressTimer !== undefined) {
      window.clearTimeout(dragSessionRef.current.longPressTimer);
    }

    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      window.getSelection()?.removeAllRanges();
      dragSessionRef.current = {
        button: 2,
        sourceText: text,
        anchorStart,
        anchorEnd,
        currentStart: anchorStart,
        currentEnd: anchorEnd,
        startX: e.clientX,
        startY: e.clientY,
        active: true,
        longPressTimer: null,
      };
      setDragRange({ start: anchorStart, end: anchorEnd });
      return;
    }

    const session: DragSession = {
      button: 0,
      sourceText: text,
      anchorStart,
      anchorEnd,
      currentStart: anchorStart,
      currentEnd: anchorEnd,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
      longPressTimer: directBounds
        ? window.setTimeout(() => {
            if (dragSessionRef.current !== session) return;
            session.longPressTimer = null;
            session.active = true;
            window.getSelection()?.removeAllRanges();
            setDragRange({
              start: Math.min(session.anchorStart, session.currentStart),
              end: Math.max(session.anchorEnd, session.currentEnd),
            });
          }, 260)
        : null,
    };
    dragSessionRef.current = session;
  };

  const handleContainerTouchStart = (e: React.TouchEvent<HTMLSpanElement>) => {
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const container = containerRef.current;
    const targetSpan = (e.target as HTMLElement | null)?.closest('[data-select-start]') as HTMLElement | null;
    if (!container || !targetSpan || !container.contains(targetSpan)) return;

    const anchorStart = Number(targetSpan.getAttribute('data-select-start'));
    const anchorEnd = Number(targetSpan.getAttribute('data-select-end'));
    if (!Number.isFinite(anchorStart) || !Number.isFinite(anchorEnd)) return;

    onHoverCancelClose();

    if (dragSessionRef.current?.longPressTimer !== null && dragSessionRef.current?.longPressTimer !== undefined) {
      window.clearTimeout(dragSessionRef.current.longPressTimer);
    }

    const session: DragSession = {
      button: 0,
      sourceText: text,
      anchorStart,
      anchorEnd,
      currentStart: anchorStart,
      currentEnd: anchorEnd,
      startX: touch.clientX,
      startY: touch.clientY,
      active: false,
      longPressTimer: window.setTimeout(() => {
        if (dragSessionRef.current !== session) return;
        session.longPressTimer = null;
        session.active = true;
        window.getSelection()?.removeAllRanges();
        setDragRange({
          start: Math.min(session.anchorStart, session.currentStart),
          end: Math.max(session.anchorEnd, session.currentEnd),
        });
      }, 280),
    };
    dragSessionRef.current = session;
  };

  const handleContainerContextMenu = (e: React.MouseEvent<HTMLSpanElement>) => {
    const targetSpan = (e.target as HTMLElement | null)?.closest('[data-select-start]');
    if (targetSpan) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <span
      ref={containerRef}
      onMouseDown={handleContainerMouseDown}
      onTouchStart={handleContainerTouchStart}
      onContextMenu={handleContainerContextMenu}
      className={`${className}${dragRange ? ' study-touch-select-active' : ''}`}
    >
      {segments.map((seg, idx) => {
        if (seg.type === 'separator') {
          return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
        }

        const isLearning =
          showVocabHighlight && isTextLearning(seg.text, seg.glossaryKey || seg.phraseKey);
        const isPhrase = seg.type === 'glossary' || seg.type === 'phrase';

        let phraseRuns: PhraseSelectableRun[] | undefined;
        if (isPhrase) {
          phraseRuns = splitPhraseSelectableRuns(
            seg.text,
            seg.start,
            showVocabHighlight && !isLearning && vocabLookupMap && vocabLookupMap.size > 0
              ? (cleanedWord) => isTextLearning(cleanedWord)
              : undefined,
            showVocabHighlight && !isLearning ? savedMultiWordKeys : undefined,
          );
        }

        let inlineGloss = '';
        if (showInlineGloss) {
          if (seg.type === 'glossary' && seg.glossaryKey && glossary?.[seg.glossaryKey]) {
            inlineGloss = getShortInlineGloss(glossary[seg.glossaryKey]);
          } else if (seg.type === 'phrase') {
            const hit = buildLookupFromPageAnalysis(effectiveAnalysis, seg.text, seg.phraseKey);
            inlineGloss = getShortInlineGloss(hit?.meaning_zh);
          } else if (seg.type === 'word' && !isBasicStopWord(seg.text)) {
            const hit = buildLookupFromPageAnalysis(effectiveAnalysis, seg.text);
            inlineGloss = getShortInlineGloss(hit?.meaning_zh);
          }
        }

        const tokenClass = [
          'study-word inline cursor-pointer text-left font-inherit align-baseline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500',
          showPhraseUnderline && seg.type === 'glossary' ? 'study-word-glossary' : '',
          showPhraseUnderline && seg.type === 'phrase' ? 'study-word-phrase' : '',
          isLearning ? 'study-word-saved' : '',
        ]
          .filter(Boolean)
          .join(' ');

        return (
          <StudyWordButton
            key={idx}
            word={seg.text}
            phraseRuns={phraseRuns}
            selectStart={!isPhrase ? seg.start : undefined}
            selectEnd={!isPhrase ? seg.end : undefined}
            dragRange={dragRange}
            dragSelectionActive={Boolean(dragRange)}
            inlineGloss={inlineGloss || undefined}
            isPhrase={isPhrase}
            dataStudyWord={seg.glossaryKey || seg.phraseKey || seg.text}
            className={tokenClass}
            onTrigger={(rect, trigger) =>
              triggerSegment(rect, trigger, seg.text, seg.start, seg.glossaryKey, seg.phraseKey)
            }
          />
        );
      })}
    </span>
  );
};

export interface SentenceSkeletonInlineProps {
  text: string;
  skeleton: SentenceSkeleton;
  glossary?: Record<string, string>;
  source: string;
  subject: string;
  vocabLookupMap?: Map<string, VocabEntry>;
  onWordClick: (payload: WordClickPayload) => void;
  onOpenGrammarNode?: (nodeId?: string) => void;
  compact?: boolean;
  className?: string;
}

const SKELETON_UNDERLINE_CLASS: Record<GrammarSlotRole, string> = {
  subject: 'border-blue-400/65 dark:border-blue-500/65',
  aux: 'border-amber-400/70 dark:border-amber-500/70',
  verb: 'border-emerald-400/70 dark:border-emerald-500/70',
  object: 'border-violet-400/65 dark:border-violet-500/65',
  connector: 'border-rose-400/70 dark:border-rose-500/70',
  modifier: 'border-slate-300/75 border-dashed dark:border-slate-600/75',
};

export const SentenceSkeletonInline: React.FC<SentenceSkeletonInlineProps> = ({
  text,
  skeleton,
  glossary,
  source,
  subject,
  vocabLookupMap,
  onWordClick,
  onOpenGrammarNode,
  compact = false,
  className = '',
}) => {
  const { getBlockAnalysis, showInlineGloss } = useContext(PageAnalysisContext);
  const blockAnalysis = getBlockAnalysis(text);
  const chunks = skeleton?.chunks ?? [];

  return (
    <div
      data-testid="sentence-skeleton-inline"
      className={`${compact ? 'space-y-1.5' : 'space-y-2'} ${className}`.trim()}
    >
      <div
        className={`leading-[inherit] ${showInlineGloss ? 'study-inline-gloss-active' : ''}`.trim()}
      >
        {chunks.length > 0 ? (
          chunks.map((chunk, idx) => {
            const meta = SKELETON_ROLE_META[chunk.role] ?? SKELETON_ROLE_META.modifier;
            const isDim = Boolean(meta.dim || chunk.role === 'modifier');
            const underlineClass =
              SKELETON_UNDERLINE_CLASS[chunk.role] ?? SKELETON_UNDERLINE_CLASS.modifier;

            return (
              <React.Fragment key={`${idx}-${chunk.role}`}>
                {idx > 0 && (
                  <span
                    aria-hidden="true"
                    className="mx-1 select-none font-mono text-[0.78em] font-semibold text-slate-300 dark:text-slate-600"
                  >
                    /
                  </span>
                )}
                <span
                  data-skeleton-role={chunk.role}
                  className={`inline transition-opacity ${
                    isDim ? 'opacity-70 hover:opacity-100' : ''
                  }`}
                >
                  <span
                    className={`mr-1 inline-block rounded border px-1 py-0 align-[0.08em] font-sans text-[10px] font-semibold leading-[1.35] select-none ${meta.chipClass}`}
                  >
                    {meta.shortLabel}
                  </span>
                  <span className={`border-b pb-[1px] ${underlineClass}`}>
                    <InteractiveText
                      text={chunk.text}
                      contextText={text}
                      blockAnalysis={blockAnalysis}
                      glossary={glossary}
                      source={source}
                      subject={subject}
                      vocabLookupMap={vocabLookupMap}
                      onWordClick={onWordClick}
                    />
                  </span>
                </span>
              </React.Fragment>
            );
          })
        ) : (
          <InteractiveText
            text={text}
            blockAnalysis={blockAnalysis}
            glossary={glossary}
            source={source}
            subject={subject}
            vocabLookupMap={vocabLookupMap}
            onWordClick={onWordClick}
          />
        )}
      </div>

      {(skeleton?.core_en || skeleton?.pattern_zh) && (
        <div
          data-testid="sentence-skeleton-summary"
          onClick={(e) => e.stopPropagation()}
          className={`flex items-center justify-between gap-2 rounded-lg border border-indigo-200/75 bg-indigo-50/60 text-slate-700 dark:border-indigo-800/50 dark:bg-indigo-950/30 dark:text-slate-200 ${
            compact ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'
          }`}
        >
          <p
            title={`主干: ${skeleton.core_en}${skeleton.pattern_zh ? ` · ${skeleton.pattern_zh}` : ''}`}
            className="min-w-0 flex-1 truncate"
          >
            <span className="font-semibold text-indigo-700 dark:text-indigo-300">主干: </span>
            <span className="font-medium text-slate-900 dark:text-slate-100">
              {skeleton.core_en}
            </span>
            {skeleton.pattern_zh && (
              <>
                <span className="mx-1.5 text-slate-400 dark:text-slate-500">·</span>
                <span className="text-slate-600 dark:text-slate-300">{skeleton.pattern_zh}</span>
              </>
            )}
          </p>
          {onOpenGrammarNode && (
            <button
              type="button"
              data-testid="skeleton-open-grammar-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenGrammarNode(skeleton.grammar_node_id);
              }}
              className="shrink-0 whitespace-nowrap rounded-md border border-indigo-300/80 bg-white/90 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 transition-colors hover:bg-indigo-100/70 dark:border-indigo-700/80 dark:bg-slate-900/80 dark:text-indigo-300 dark:hover:bg-indigo-950/70"
            >
              去练此结构 →
            </button>
          )}
        </div>
      )}
    </div>
  );
};
