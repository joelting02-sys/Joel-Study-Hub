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
const ONLINE_FETCH_TIMEOUT_MS = 6500;

let currentState: SpeechState = { speakingKey: null, status: 'idle' };
const listeners = new Set<SpeechListener>();
const blobUrlCache = new Map<string, string>();
let activeAudio: HTMLAudioElement | null = null;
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

export function stopSpeaking(): void {
  playSeq += 1;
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

function playAudioUrl(url: string, rate: SpeechRate, key: string, seq: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (seq !== playSeq) {
      resolve();
      return;
    }
    const audio = new Audio(url);
    audio.playbackRate = rate;
    activeAudio = audio;
    setState({ speakingKey: key, status: 'playing' });

    const cleanup = () => {
      if (activeAudio === audio) {
        activeAudio = null;
      }
      if (seq === playSeq) {
        setState({ speakingKey: null, status: 'idle' });
      }
    };

    audio.onended = () => {
      cleanup();
      resolve();
    };
    audio.onerror = () => {
      cleanup();
      reject(new Error('Audio playback failed'));
    };

    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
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
): Promise<void> {
  return new Promise((resolve) => {
    if (seq !== playSeq || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (seq === playSeq) setState({ speakingKey: null, status: 'idle' });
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
      let safetyTimer: number | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (safetyTimer !== undefined) {
          window.clearTimeout(safetyTimer);
        }
        if (seq === playSeq) {
          setState({ speakingKey: null, status: 'idle' });
        }
        resolve();
      };
      safetyTimer = window.setTimeout(finish, Math.max(4000, Math.min(15000, text.length * 160)));
      utterance.onend = finish;
      utterance.onerror = finish;
      window.speechSynthesis.speak(utterance);
    } catch {
      if (seq === playSeq) {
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

  const canUseRemoteAudio =
    (opts.engine === 'edge_neural' && cleaned.length <= 320) ||
    (opts.engine === 'youdao' && cleaned.length <= 160);

  if (canUseRemoteAudio) {
    const provider: TtsProvider = opts.engine === 'youdao' ? 'youdao' : 'edge';
    const resolvedVoice =
      provider === 'edge'
        ? resolveNeuralVoice(opts.accent, opts.neuralVoice ?? defaultNeuralVoice)
        : undefined;
    const cacheKey = makeAudioCacheKey(cleaned, opts.engine, opts.accent, resolvedVoice);

    const cachedUrl = blobUrlCache.get(cacheKey);
    if (cachedUrl) {
      try {
        await playAudioUrl(cachedUrl, opts.rate, key, seq);
        return;
      } catch {
        blobUrlCache.delete(cacheKey);
      }
    }

    setState({ speakingKey: key, status: 'loading' });
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        window.setTimeout(() => reject(new Error('TTS fetch timeout')), ONLINE_FETCH_TIMEOUT_MS);
      });
      const res = await Promise.race([
        studyhubApi.fetchTtsAudio({
          text: cleaned,
          accent: opts.accent,
          provider,
          voice: resolvedVoice,
        }),
        timeoutPromise,
      ]);
      if (seq !== playSeq) return;
      const blobUrl = base64ToBlobUrl(res.audioBase64, res.mime);
      cacheBlobUrl(cacheKey, blobUrl);
      await playAudioUrl(blobUrl, opts.rate, key, seq);
      return;
    } catch {
      if (seq !== playSeq) return;
      // fall back to Web Speech API
    }
  }

  await speakWithWebSpeech(cleaned, opts.accent, opts.rate, key, seq, opts.voiceName);
}
