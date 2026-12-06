/**
 * 可查词的英文文本渲染组件（支持鼠标悬停自动翻译与点击查词两种模式）
 * - 自动按 glossary 做最长词组匹配（整组高亮虚下划线）
 * - 每个英文单词均为独立按钮，点击时调用 e.stopPropagation()
 *   （确保在测验选项内查翻译时，不会误触发作答）
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import {
  buildLookupFromPageAnalysis,
  extractLocalProperNounPhrases,
  getShortInlineGloss,
} from '../lib/pageAnalysis';
import {
  cleanToken,
  extractSentenceAt,
  segmentEnglishText,
  splitPhraseHighlightParts,
  type PhraseHighlightPart,
} from '../lib/textTokenize';
import { isBasicStopWord } from '../lib/translationCache';
import { findVocabEntryForWord, normalizeWordKey } from '../lib/vocabLogic';
import type {
  LookupResult,
  PageBlockAnalysis,
  VocabEntry,
  WordLookupTrigger,
} from '../types/studyhub';

const HOVER_OPEN_DELAY_MS = 240;

export interface WordLookupBehaviorContextValue {
  triggerMode: WordLookupTrigger;
  onHoverScheduleClose: () => void;
  onHoverCancelClose: () => void;
}

export const WordLookupBehaviorContext = createContext<WordLookupBehaviorContextValue>({
  triggerMode: 'hover',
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
}

interface StudyWordButtonProps {
  word: string;
  highlightedParts?: PhraseHighlightPart[];
  inlineGloss?: string;
  isPhrase?: boolean;
  dataStudyWord: string;
  className: string;
  onTrigger: (rect: DOMRect, trigger: WordLookupTrigger) => void;
}

export const StudyWordButton: React.FC<StudyWordButtonProps> = ({
  word,
  highlightedParts,
  inlineGloss,
  isPhrase = false,
  dataStudyWord,
  className,
  onTrigger,
}) => {
  const { triggerMode, onHoverScheduleClose, onHoverCancelClose } =
    useContext(WordLookupBehaviorContext);
  const hoverTimerRef = useRef<number | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const handleMouseEnter = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (triggerMode !== 'hover') return;
    onHoverCancelClose();
    clearHoverTimer();
    const rect = e.currentTarget.getBoundingClientRect();
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      onTrigger(rect, 'hover');
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseLeave = () => {
    clearHoverTimer();
    if (triggerMode === 'hover') {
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

  const renderedContent = highlightedParts ? (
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

  return (
    <button
      type="button"
      data-study-word={dataStudyWord}
      aria-label={`查询单词 ${word}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={handleClick}
      className={className}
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
  const effectiveAnalysis =
    blockAnalysis ?? (contextText ? getBlockAnalysis(contextText) : undefined) ?? getBlockAnalysis(text);

  const detectedPhrases = useMemo(() => {
    if (effectiveAnalysis) {
      return effectiveAnalysis.phrases.map((p) => p.text);
    }
    return extractLocalProperNounPhrases(text);
  }, [effectiveAnalysis, text]);

  const segments = useMemo(
    () => segmentEnglishText(text, glossary, detectedPhrases),
    [text, glossary, detectedPhrases],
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
      let sentence: string;
      if (contextText && contextText.length >= text.length) {
        const fragmentPos = contextText.indexOf(text);
        const absoluteIdx =
          fragmentPos >= 0 ? fragmentPos + start : Math.max(0, contextText.indexOf(surface));
        sentence = extractSentenceAt(contextText, Math.max(0, absoluteIdx));
      } else {
        sentence = extractSentenceAt(text, start);
      }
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
    [contextText, text, effectiveAnalysis, onWordClick, glossary, source, subject],
  );

  return (
    <span className={className}>
      {segments.map((seg, idx) => {
        if (seg.type === 'separator') {
          return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
        }

        const keyToCheck = seg.glossaryKey
          ? normalizeWordKey(seg.glossaryKey)
          : seg.phraseKey
            ? normalizeWordKey(seg.phraseKey)
            : normalizeWordKey(cleanToken(seg.text));
        const savedEntry = findVocabEntryForWord(keyToCheck, vocabLookupMap);
        const isLearning = savedEntry?.status === 'learning';
        const isPhrase = seg.type === 'glossary' || seg.type === 'phrase';

        let highlightedParts: PhraseHighlightPart[] | undefined;
        if (isPhrase && !isLearning && vocabLookupMap && vocabLookupMap.size > 0) {
          const parts = splitPhraseHighlightParts(
            seg.text,
            (cleanedWord) =>
              findVocabEntryForWord(normalizeWordKey(cleanedWord), vocabLookupMap)?.status ===
              'learning',
          );
          if (parts.some((p) => p.highlighted)) {
            highlightedParts = parts;
          }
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
          seg.type === 'glossary' ? 'study-word-glossary' : '',
          seg.type === 'phrase' ? 'study-word-phrase' : '',
          isLearning ? 'study-word-saved' : '',
        ]
          .filter(Boolean)
          .join(' ');

        return (
          <StudyWordButton
            key={idx}
            word={seg.text}
            highlightedParts={highlightedParts}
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
