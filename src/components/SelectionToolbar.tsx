import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Languages, Play } from 'lucide-react';
import { speakWord } from '../lib/speech';
import type { SpeechAccent, SpeechEngine, SpeechRate } from '../types/studyhub';
import type { WordClickPayload } from './InteractiveText';

interface SelectionState {
  text: string;
  sentence: string;
  rect: DOMRect;
  source: string;
  subject: string;
  isTouch: boolean;
}

interface SelectionToolbarProps {
  speechAccent: SpeechAccent;
  speechRate: SpeechRate;
  speechEngine: SpeechEngine;
  onTranslateSelection: (payload: WordClickPayload) => void;
}

const MULTI_WORD_ENGLISH_RE = /[A-Za-z][A-Za-z0-9'’-]*\s+[A-Za-z]/;

function extractSelectedEnglishText(range: Range): string {
  const frag = range.cloneContents();
  frag.querySelectorAll('rt').forEach((el) => el.remove());
  return (frag.textContent || '').replace(/\s+/g, ' ').trim();
}

function isCoarsePointerDevice(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  );
}

export const SelectionToolbar: React.FC<SelectionToolbarProps> = ({
  speechAccent,
  speechRate,
  speechEngine,
  onTranslateSelection,
}) => {
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const readTimerRef = useRef<number | null>(null);
  const usingTouchRef = useRef(false);
  const lastTouchTimeRef = useRef(0);
  const toolbarTouchUntilRef = useRef(0);

  const clearPendingRead = useCallback(() => {
    if (readTimerRef.current !== null) {
      window.clearTimeout(readTimerRef.current);
      readTimerRef.current = null;
    }
  }, []);

  const readSelection = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection(null);
      return;
    }

    const range = sel.getRangeAt(0);
    const rawText = extractSelectedEnglishText(range) || sel.toString().replace(/\s+/g, ' ').trim();
    if (!rawText || rawText.length > 240 || !MULTI_WORD_ENGLISH_RE.test(rawText)) {
      setSelection(null);
      return;
    }

    const anchorNode = range.commonAncestorContainer;
    const anchorEl =
      anchorNode.nodeType === Node.ELEMENT_NODE
        ? (anchorNode as HTMLElement)
        : anchorNode.parentElement;

    if (!anchorEl) {
      setSelection(null);
      return;
    }

    if (
      anchorEl.closest('input, textarea, [data-testid="word-lookup-popover"], [data-study-selection-toolbar]')
    ) {
      return;
    }

    const container = anchorEl.closest('[data-study-selectable="true"]') as HTMLElement | null;
    if (!container) {
      setSelection(null);
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelection(null);
      return;
    }

    const source = container.getAttribute('data-study-source') || '划词翻译';
    const subject = container.getAttribute('data-study-subject') || '其他';
    const containerText = (container.textContent || rawText).replace(/\s+/g, ' ').trim();
    const sentence = containerText.slice(0, 500);

    setSelection({
      text: rawText,
      sentence,
      rect,
      source,
      subject,
      isTouch: usingTouchRef.current || isCoarsePointerDevice(),
    });
  }, []);

  const scheduleReadSelection = useCallback(
    (delayMs: number) => {
      clearPendingRead();
      readTimerRef.current = window.setTimeout(() => {
        readTimerRef.current = null;
        readSelection();
      }, delayMs);
    },
    [clearPendingRead, readSelection],
  );

  useEffect(() => {
    const handleMouseUp = () => {
      if (Date.now() - lastTouchTimeRef.current <= 500) return;
      scheduleReadSelection(10);
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        clearPendingRead();
        setSelection(null);
        return;
      }
      if (e.shiftKey) {
        scheduleReadSelection(10);
      }
    };
    const handleScroll = () => {
      clearPendingRead();
      setSelection(null);
    };
    const handleMouseDown = (e: MouseEvent) => {
      if (Date.now() - lastTouchTimeRef.current > 600) {
        usingTouchRef.current = false;
      }
      const target = e.target as HTMLElement | null;
      if (target && toolbarRef.current?.contains(target)) return;
      clearPendingRead();
      setSelection(null);
    };
    const handleTouchStart = (e: TouchEvent) => {
      usingTouchRef.current = true;
      lastTouchTimeRef.current = Date.now();
      const target = e.target as HTMLElement | null;
      if (target && toolbarRef.current?.contains(target)) {
        toolbarTouchUntilRef.current = Date.now() + 450;
        return;
      }
      clearPendingRead();
      setSelection(null);
    };
    const handleTouchEnd = (e: TouchEvent) => {
      usingTouchRef.current = true;
      lastTouchTimeRef.current = Date.now();
      const target = e.target as HTMLElement | null;
      if (target && toolbarRef.current?.contains(target)) return;
      scheduleReadSelection(80);
    };
    const handleSelectionChange = () => {
      if (!usingTouchRef.current && !isCoarsePointerDevice()) return;
      if (Date.now() < toolbarTouchUntilRef.current) return;
      scheduleReadSelection(180);
    };

    document.addEventListener('mouseup', handleMouseUp);
    document.addEventListener('keyup', handleKeyUp);
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('touchend', handleTouchEnd, { passive: true });
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      clearPendingRead();
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('keyup', handleKeyUp);
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('touchend', handleTouchEnd);
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [clearPendingRead, scheduleReadSelection]);

  if (!selection) return null;

  const preferBelow =
    selection.isTouch && selection.rect.bottom + 56 < window.innerHeight - 64;
  const top = preferBelow
    ? Math.max(8, selection.rect.bottom + 12)
    : Math.max(8, selection.rect.top - 42);
  const left = Math.min(
    Math.max(12, selection.rect.left + selection.rect.width / 2 - 64),
    Math.max(12, window.innerWidth - 144),
  );

  return (
    <div
      ref={toolbarRef}
      data-study-selection-toolbar="true"
      style={{ top: `${top}px`, left: `${left}px` }}
      onMouseDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
      onTouchStart={(e) => {
        toolbarTouchUntilRef.current = Date.now() + 450;
        e.stopPropagation();
      }}
      onClick={(e) => e.stopPropagation()}
      className="fixed z-50 flex items-center gap-0.5 rounded-full bg-[#18181b] px-1.5 py-1 text-[#fafafa] shadow-[var(--panelo-shadow-popover)] ring-1 ring-white/15 dark:bg-[#222326]"
    >
      <button
        type="button"
        aria-label="朗读选中内容"
        onClick={() => {
          void speakWord(selection.text, {
            accent: speechAccent,
            rate: speechRate,
            engine: speechEngine,
          });
        }}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/10 hover:text-white"
      >
        <Play className="h-3 w-3 fill-current" />
        <span>读</span>
      </button>
      <span className="h-3.5 w-px bg-white/15" aria-hidden="true" />
      <button
        type="button"
        aria-label="翻译选中内容"
        onClick={() => {
          const payload: WordClickPayload = {
            surface: selection.text,
            sentence: selection.sentence,
            anchorRect: selection.rect,
            source: selection.source,
            subject: selection.subject,
            trigger: 'click',
            customSelection: true,
          };
          clearPendingRead();
          setSelection(null);
          window.getSelection()?.removeAllRanges();
          onTranslateSelection(payload);
        }}
        className="inline-flex items-center gap-1 rounded-full bg-[#4062e0] px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-[#3252cc] dark:bg-[#7498ff] dark:text-[#0a0a0a]"
      >
        <Languages className="h-3.5 w-3.5" />
        <span>译</span>
      </button>
    </div>
  );
};
