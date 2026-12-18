import { studyhubApi } from '../api/studyhubApi';
import type { SpeechAccent, SpeechEngine, SpeechRate, TtsProvider } from '../types/studyhub';

export interface SpeechState {
  speakingKey: string | null;
  status: 'idle' | 'loading' | 'playing';
}

export interface NeuralVoicePreset {
  id: string;
  label: string;
  accent: SpeechAccent;
  gender: 'female' | 'male';
}

export const DEFAULT_US_NEURAL_VOICE = 'en-US-JennyNeural';
export const DEFAULT_GB_NEURAL_VOICE = 'en-GB-SoniaNeural';

export const NEURAL_VOICE_PRESETS: NeuralVoicePreset[] = [
  { id: 'en-US-JennyNeural', label: 'Jenny · 美式自然女声（清晰亲切）', accent: 'en-US', gender: 'female' },
  { id: 'en-US-AvaMultilingualNeural', label: 'Ava · 美式温润女声（多语自然）', accent: 'en-US', gender: 'female' },
  { id: 'en-US-AriaNeural', label: 'Aria · 美式干练女声（播音感）', accent: 'en-US', gender: 'female' },
  { id: 'en-US-EmmaMultilingualNeural', label: 'Emma · 美式柔和女声（对话自然）', accent: 'en-US', gender: 'female' },
  { id: 'en-US-MichelleNeural', label: 'Michelle · 美式明快女声', accent: 'en-US', gender: 'female' },
  { id: 'en-GB-SoniaNeural', label: 'Sonia · 英式自然女声（端庄清晰）', accent: 'en-GB', gender: 'female' },
  { id: 'en-GB-LibbyNeural', label: 'Libby · 英式轻快女声', accent: 'en-GB', gender: 'female' },
  { id: 'en-US-AndrewMultilingualNeural', label: 'Andrew · 美式自然男声', accent: 'en-US', gender: 'male' },
  { id: 'en-US-GuyNeural', label: 'Guy · 美式沉稳男声', accent: 'en-US', gender: 'male' },
  { id: 'en-GB-RyanNeural', label: 'Ryan · 英式自然男声', accent: 'en-GB', gender: 'male' },
];

type SpeechListener = (state: SpeechState) => void;

const MAX_BLOB_CACHE = 150;
export const ONLINE_FETCH_TIMEOUT_MS = 10_500;

let currentState: SpeechState = { speakingKey: null, status: 'idle' };
const listeners = new Set<SpeechListener>();
const blobUrlCache = new Map<string, string>();
let activeAudio: HTMLAudioElement | null = null;
let cancelActivePlayback: (() => void) | null = null;
let playSeq = 0;
let defaultVoiceName = '';
let defaultNeuralVoice = '';

export function setDefaultSpeechVoiceName(name?: string) {
  defaultVoiceName = (name || '').trim();
}

export function setDefaultSpeechNeuralVoice(name?: string) {
  defaultNeuralVoice = (name || '').trim();
}

export function normalizeSpeechEngine(raw: unknown): SpeechEngine {
  if (raw === 'offline_only') return 'offline_only';
  if (raw === 'youdao') return 'youdao';
  return 'edge_neural';
}

export function resolveNeuralVoice(accent: SpeechAccent, voice?: string): string {
  const trimmed = (voice || '').trim();
  if (trimmed && /^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9]+Neural$/.test(trimmed)) {
    return trimmed;
  }
  return accent === 'en-GB' ? DEFAULT_GB_NEURAL_VOICE : DEFAULT_US_NEURAL_VOICE;
}

export function getAccentForNeuralVoice(voice?: string): SpeechAccent | null {
  const trimmed = (voice || '').trim();
  if (trimmed.startsWith('en-GB-')) return 'en-GB';
  if (trimmed.startsWith('en-US-')) return 'en-US';
  return null;
}

export function makeAudioCacheKey(
  text: string,
  engine: SpeechEngine,
  accent: SpeechAccent,
  neuralVoice?: string,
): string {
  const norm = (text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (engine === 'edge_neural') {
    return `edge|${resolveNeuralVoice(accent, neuralVoice)}|${norm}`;
  }
  if (engine === 'youdao') {
    return `youdao|${accent}|${norm}`;
  }
  return `offline|${accent}|${norm}`;
}

function setState(next: SpeechState) {
  currentState = next;
  for (const fn of listeners) {
    fn(currentState);
  }
}

export function getSpeechState(): SpeechState {
  return currentState;
}

export function subscribeSpeechState(listener: SpeechListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function makeSpeechKey(text: string, accent: SpeechAccent): string {
  return `${accent}|${(text || '').trim().replace(/\s+/g, ' ').toLowerCase()}`;
}

function splitByWordsWithoutCutting(text: string, limit: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= limit) {
      cur = `${cur} ${w}`;
    } else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function splitLongSentenceOnClauses(sentence: string, limit: number): string[] {
  const trimmed = sentence.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];

  // Split after clause delimiters (, ; : — –) keeping punctuation attached to the preceding clause
  const rawClauses = trimmed
    .split(/(?<=[,;:]|\s—|\s–)\s+/)
    .map((c) => c.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const clause of rawClauses) {
    if (clause.length <= limit) {
      units.push(clause);
    } else {
      units.push(...splitByWordsWithoutCutting(clause, limit));
    }
  }

  const packed: string[] = [];
  let cur = '';
  for (const unit of units) {
    if (!cur) {
      cur = unit;
    } else if (cur.length + 1 + unit.length <= limit) {
      cur = `${cur} ${unit}`;
    } else {
      packed.push(cur);
      cur = unit;
    }
  }
  if (cur) packed.push(cur);
  return packed;
}

/**
 * 将长英文段落按句子/从句边界智能切分为适合单次 TTS 朗读的片段，绝不在单词中间截断
 */
export function splitTextForTtsChunks(text: string, maxChars = 260): string[] {
  const cleaned = (text || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return [];
  const limit = Math.max(12, Math.floor(maxChars || 260));
  if (cleaned.length <= limit) return [cleaned];

  const sentences = cleaned
    .split(/(?<!\b(?:Dr|Mr|Ms|Mrs|Prof|Sdn|Bhd|e\.g|i\.e|vs|etc)\.)(?<=[.?!;。？！])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= limit) {
      units.push(sentence);
    } else {
      units.push(...splitLongSentenceOnClauses(sentence, limit));
    }
  }

  const chunks: string[] = [];
  let cur = '';
  for (const unit of units) {
    if (!cur) {
      cur = unit;
    } else if (cur.length + 1 + unit.length <= limit) {
      cur = `${cur} ${unit}`;
    } else {
      chunks.push(cur);
      cur = unit;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

export function stopSpeaking(): void {
  playSeq += 1;
  if (cancelActivePlayback) {
    const cancel = cancelActivePlayback;
    cancelActivePlayback = null;
    try {
      cancel();
    } catch {
      // ignore
    }
  }
  if (activeAudio) {
    try {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio.currentTime = 0;
    } catch {
      // ignore
    }
    activeAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
  if (currentState.status !== 'idle' || currentState.speakingKey !== null) {
    setState({ speakingKey: null, status: 'idle' });
  }
}

function cacheBlobUrl(key: string, url: string) {
  blobUrlCache.delete(key);
  blobUrlCache.set(key, url);
  while (blobUrlCache.size > MAX_BLOB_CACHE) {
    const oldestKey = blobUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldUrl = blobUrlCache.get(oldestKey);
    blobUrlCache.delete(oldestKey);
    if (oldUrl) {
      try {
        URL.revokeObjectURL(oldUrl);
      } catch {
        // ignore
      }
    }
  }
}

function base64ToBlobUrl(base64: string, mime: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mime || 'audio/mpeg' });
  return URL.createObjectURL(blob);
}

function playAudioUrl(
  url: string,
  rate: SpeechRate,
  key: string,
  seq: number,
  resetOnEnd = true,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (seq !== playSeq) {
      resolve();
      return;
    }
    const audio = new Audio(url);
    audio.playbackRate = rate;
    activeAudio = audio;
    setState({ speakingKey: key, status: 'playing' });

    let settled = false;
    const cleanup = () => {
      if (cancelActivePlayback === cancel) {
        cancelActivePlayback = null;
      }
      if (activeAudio === audio) {
        activeAudio = null;
      }
      if (resetOnEnd && seq === playSeq) {
        setState({ speakingKey: null, status: 'idle' });
      }
    };

    const cancel = () => {
      if (settled) return;
      settled = true;
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        // ignore
      }
      cleanup();
      resolve();
    };
    cancelActivePlayback = cancel;

    audio.onended = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    audio.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Audio playback failed'));
    };

    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
    }
  });
}

function scoreEnglishVoice(v: SpeechSynthesisVoice, targetLang: string): number {
  const name = v.name.toLowerCase();
  let s = 0;
  if (v.lang.toLowerCase() === targetLang) s += 12;
  else if (v.lang.toLowerCase().startsWith(targetLang)) s += 10;
  if (name.includes('natural')) s += 8;
  if (name.includes('online')) s += 6;
  if (name.includes('google')) s += 4;
  if (name.includes('microsoft')) s += 2;
  return s;
}

export function listEnglishVoices(accent?: SpeechAccent): SpeechSynthesisVoice[] {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
  const voices = window.speechSynthesis.getVoices();
  const enVoices = voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
  const targetLang = (accent || 'en-US').toLowerCase();
  return [...enVoices].sort((a, b) => {
    const diff = scoreEnglishVoice(b, targetLang) - scoreEnglishVoice(a, targetLang);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
}

function pickPreferredVoice(
  voices: SpeechSynthesisVoice[],
  accent: SpeechAccent,
  preferredVoiceName?: string,
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const lockedName = (preferredVoiceName ?? defaultVoiceName).trim();
  if (lockedName) {
    const exact = voices.find((v) => v.name === lockedName);
    if (exact) return exact;
  }

  const targetLang = accent.toLowerCase();
  const langMatches = voices.filter((v) => v.lang.toLowerCase().startsWith(targetLang));
  const pool = langMatches.length > 0 ? langMatches : voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
  if (!pool.length) return null;

  return [...pool].sort((a, b) => {
    const diff = scoreEnglishVoice(b, targetLang) - scoreEnglishVoice(a, targetLang);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  })[0];
}

function speakWithWebSpeech(
  text: string,
  accent: SpeechAccent,
  rate: SpeechRate,
  key: string,
  seq: number,
  voiceName?: string,
  resetOnEnd = true,
): Promise<void> {
  return new Promise((resolve) => {
    if (seq !== playSeq || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (resetOnEnd && seq === playSeq) setState({ speakingKey: null, status: 'idle' });
      resolve();
      return;
    }

    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = accent;
      utterance.rate = rate;
      const voices = window.speechSynthesis.getVoices();
      const voice = pickPreferredVoice(voices, accent, voiceName);
      if (voice) {
        utterance.voice = voice;
      }

      setState({ speakingKey: key, status: 'playing' });
      let done = false;
      let safetyTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (cancelActivePlayback === finish) {
          cancelActivePlayback = null;
        }
        if (safetyTimer !== undefined) {
          globalThis.clearTimeout(safetyTimer);
        }
        if (resetOnEnd && seq === playSeq) {
          setState({ speakingKey: null, status: 'idle' });
        }
        resolve();
      };
      cancelActivePlayback = finish;
      safetyTimer = globalThis.setTimeout(
        finish,
        Math.max(4000, Math.min(18000, text.length * 160)),
      );
      utterance.onend = finish;
      utterance.onerror = finish;
      window.speechSynthesis.speak(utterance);
    } catch {
      if (resetOnEnd && seq === playSeq) {
        setState({ speakingKey: null, status: 'idle' });
      }
      resolve();
    }
  });
}

export async function speakWord(
  text: string,
  opts: {
    accent: SpeechAccent;
    rate: SpeechRate;
    engine: SpeechEngine;
    voiceName?: string;
    neuralVoice?: string;
    forceRestart?: boolean;
  },
): Promise<void> {
  const cleaned = (text || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return;

  const key = makeSpeechKey(cleaned, opts.accent);
  if (!opts.forceRestart && currentState.speakingKey === key && currentState.status !== 'idle') {
    stopSpeaking();
    return;
  }

  stopSpeaking();
  const seq = playSeq;

  const chunkLimit = opts.engine === 'youdao' ? 150 : 260;
  const chunks = splitTextForTtsChunks(cleaned, chunkLimit);
  if (chunks.length === 0) return;

  const useRemote = opts.engine === 'edge_neural' || opts.engine === 'youdao';
  const provider: TtsProvider = opts.engine === 'youdao' ? 'youdao' : 'edge';
  const resolvedVoice =
    provider === 'edge'
      ? resolveNeuralVoice(opts.accent, opts.neuralVoice ?? defaultNeuralVoice)
      : undefined;

  try {
    for (let i = 0; i < chunks.length; i += 1) {
      if (seq !== playSeq) return;
      const chunk = chunks[i];
      const isLast = i === chunks.length - 1;
      let playedRemote = false;

      if (useRemote) {
        const cacheKey = makeAudioCacheKey(chunk, opts.engine, opts.accent, resolvedVoice);
        const cachedUrl = blobUrlCache.get(cacheKey);
        if (cachedUrl) {
          try {
            await playAudioUrl(cachedUrl, opts.rate, key, seq, isLast);
            playedRemote = true;
          } catch {
            blobUrlCache.delete(cacheKey);
          }
        }

        if (!playedRemote && seq === playSeq) {
          setState({ speakingKey: key, status: 'loading' });
          let timeoutId: ReturnType<typeof globalThis.setTimeout> | undefined;
          try {
            const timeoutPromise = new Promise<never>((_, reject) => {
              timeoutId = globalThis.setTimeout(
                () => reject(new Error('TTS fetch timeout')),
                ONLINE_FETCH_TIMEOUT_MS,
              );
            });
            const res = await Promise.race([
              studyhubApi.fetchTtsAudio({
                text: chunk,
                accent: opts.accent,
                provider,
                voice: resolvedVoice,
              }),
              timeoutPromise,
            ]);
            if (seq !== playSeq) return;
            const blobUrl = base64ToBlobUrl(res.audioBase64, res.mime);
            cacheBlobUrl(cacheKey, blobUrl);
            await playAudioUrl(blobUrl, opts.rate, key, seq, isLast);
            playedRemote = true;
          } catch {
            if (seq !== playSeq) return;
            // fall back to Web Speech API for this chunk
          } finally {
            if (timeoutId !== undefined) {
              globalThis.clearTimeout(timeoutId);
            }
          }
        }
      }

      if (!playedRemote && seq === playSeq) {
        await speakWithWebSpeech(chunk, opts.accent, opts.rate, key, seq, opts.voiceName, isLast);
      }
    }
  } finally {
    if (seq === playSeq && (currentState.status !== 'idle' || currentState.speakingKey !== null)) {
      setState({ speakingKey: null, status: 'idle' });
    }
  }
}
