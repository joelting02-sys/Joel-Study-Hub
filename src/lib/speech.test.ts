import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GB_NEURAL_VOICE,
  DEFAULT_US_NEURAL_VOICE,
  getAccentForNeuralVoice,
  getSpeechState,
  makeAudioCacheKey,
  NEURAL_VOICE_PRESETS,
  normalizeSpeechEngine,
  ONLINE_FETCH_TIMEOUT_MS,
  resolveNeuralVoice,
  speakWord,
  splitTextForTtsChunks,
  stopSpeaking,
} from './speech.ts';
import { studyhubApi } from '../api/studyhubApi.ts';
import {
  isValidEdgeVoiceName,
  makeTtsCacheKey,
  normalizeTtsProvider,
  resolveEdgeVoice,
  sanitizeTtsText,
} from '../../server/tts.ts';

test('normalizeSpeechEngine migrates legacy online_cached to edge_neural', () => {
  assert.equal(normalizeSpeechEngine('online_cached'), 'edge_neural');
  assert.equal(normalizeSpeechEngine('edge_neural'), 'edge_neural');
  assert.equal(normalizeSpeechEngine('youdao'), 'youdao');
  assert.equal(normalizeSpeechEngine('offline_only'), 'offline_only');
  assert.equal(normalizeSpeechEngine(undefined), 'edge_neural');
  assert.equal(normalizeSpeechEngine('unknown'), 'edge_neural');
});

test('resolveNeuralVoice falls back to accent defaults and rejects invalid names', () => {
  assert.equal(resolveNeuralVoice('en-US', ''), DEFAULT_US_NEURAL_VOICE);
  assert.equal(resolveNeuralVoice('en-GB', ''), DEFAULT_GB_NEURAL_VOICE);
  assert.equal(resolveNeuralVoice('en-US', 'en-US-AriaNeural'), 'en-US-AriaNeural');
  assert.equal(resolveNeuralVoice('en-GB', 'en-GB-LibbyNeural'), 'en-GB-LibbyNeural');
  assert.equal(resolveNeuralVoice('en-US', 'invalid-voice'), DEFAULT_US_NEURAL_VOICE);
  assert.equal(resolveNeuralVoice('en-GB', 'en-US-JennyNeural;rm'), DEFAULT_GB_NEURAL_VOICE);
});

test('getAccentForNeuralVoice detects locale from voice ID', () => {
  assert.equal(getAccentForNeuralVoice('en-US-JennyNeural'), 'en-US');
  assert.equal(getAccentForNeuralVoice('en-GB-SoniaNeural'), 'en-GB');
  assert.equal(getAccentForNeuralVoice(''), null);
  assert.equal(getAccentForNeuralVoice('fr-FR-DeniseNeural'), null);
});

test('makeAudioCacheKey scopes memory cache by engine, voice, and normalized text', () => {
  const edgeJenny = makeAudioCacheKey('  Warehouse   Employees ', 'edge_neural', 'en-US', 'en-US-JennyNeural');
  const edgeAria = makeAudioCacheKey('warehouse employees', 'edge_neural', 'en-US', 'en-US-AriaNeural');
  const youdaoKey = makeAudioCacheKey('warehouse employees', 'youdao', 'en-US', 'en-US-JennyNeural');

  assert.equal(edgeJenny, 'edge|en-US-JennyNeural|warehouse employees');
  assert.notEqual(edgeJenny, edgeAria);
  assert.notEqual(edgeJenny, youdaoKey);
});

test('NEURAL_VOICE_PRESETS contains valid Edge voice IDs including Jenny and Sonia', () => {
  assert.ok(NEURAL_VOICE_PRESETS.length >= 10);
  assert.ok(NEURAL_VOICE_PRESETS.some((v) => v.id === 'en-US-JennyNeural' && v.gender === 'female'));
  assert.ok(NEURAL_VOICE_PRESETS.some((v) => v.id === 'en-GB-SoniaNeural' && v.gender === 'female'));
  for (const preset of NEURAL_VOICE_PRESETS) {
    assert.equal(isValidEdgeVoiceName(preset.id), true, `Invalid preset voice ID: ${preset.id}`);
  }
});

test('server/tts helpers match Rust Edge TTS normalization and cache key rules', () => {
  assert.equal(normalizeTtsProvider(undefined), 'edge');
  assert.equal(normalizeTtsProvider('edge'), 'edge');
  assert.equal(normalizeTtsProvider('YOUDAO'), 'youdao');

  assert.equal(resolveEdgeVoice('en-US', undefined), 'en-US-JennyNeural');
  assert.equal(resolveEdgeVoice('en-GB', undefined), 'en-GB-SoniaNeural');
  assert.equal(resolveEdgeVoice('en-US', 'en-US-EmmaMultilingualNeural'), 'en-US-EmmaMultilingualNeural');
  assert.equal(resolveEdgeVoice('en-GB', 'bad-voice'), 'en-GB-SoniaNeural');

  assert.equal(
    makeTtsCacheKey('youdao', 'en-US', 'en-US-JennyNeural', 'Warehouse'),
    'en-US|warehouse',
  );
  assert.equal(
    makeTtsCacheKey('edge', 'en-US', 'en-US-JennyNeural', 'Warehouse'),
    'edge|en-US-JennyNeural|warehouse',
  );
  assert.notEqual(
    makeTtsCacheKey('edge', 'en-US', 'en-US-JennyNeural', 'Warehouse'),
    makeTtsCacheKey('edge', 'en-US', 'en-US-AriaNeural', 'Warehouse'),
  );
});

test('ONLINE_FETCH_TIMEOUT_MS is raised to 10500ms and sanitizeTtsText allows up to 600 chars', () => {
  assert.equal(ONLINE_FETCH_TIMEOUT_MS, 10_500);
  const text500 = `${'word '.repeat(99)}end.`;
  assert.equal(text500.length, 499);
  assert.equal(sanitizeTtsText(text500), text500);

  const text700 = 'a'.repeat(700);
  assert.equal(sanitizeTtsText(text700).length, 600);
});

test('splitTextForTtsChunks splits on sentence and clause boundaries without cutting mid-word', () => {
  assert.deepEqual(splitTextForTtsChunks('   '), []);
  assert.deepEqual(splitTextForTtsChunks('Short sentence.'), ['Short sentence.']);

  const paragraph =
    "Dr. Smith explained Porter's Five Forces in detail. First, threat of new entrants limits industry profitability, whereas high switching costs protect incumbent brands. Second, supplier bargaining power increases whenever critical raw materials remain scarce across global markets, resulting in narrower operating margins for small retailers.";

  const chunks = splitTextForTtsChunks(paragraph, 160);
  assert.ok(chunks.length >= 2);
  for (const ch of chunks) {
    assert.ok(ch.length <= 160, `Chunk exceeded maxChars: ${ch.length}`);
  }
  // Never splits right after "Dr."
  assert.ok(chunks[0].startsWith('Dr. Smith'));
  // Joining chunks reconstructs every single word intact (no mid-word cuts)
  assert.equal(chunks.join(' '), paragraph);

  // Single long sentence without periods splits on clause/word boundaries cleanly
  const singleLong =
    'Strategic management requires balancing operational efficiency, continuous innovation, disciplined capital allocation, transparent stakeholder governance, and adaptive market positioning across rapidly changing global industries';
  const clauseChunks = splitTextForTtsChunks(singleLong, 90);
  assert.ok(clauseChunks.length >= 3);
  for (const ch of clauseChunks) {
    assert.ok(ch.length <= 90);
  }
  assert.equal(clauseChunks.join(' '), singleLong);
});

test('speakWord plays chunked text sequentially and cancels cleanly on stopSpeaking', async () => {
  const origFetchTts = studyhubApi.fetchTtsAudio;
  const origAudio = (globalThis as { Audio?: unknown }).Audio;

  const fetchedChunks: string[] = [];
  const playedUrls: string[] = [];
  const fakeAudios: Array<{
    url: string;
    playbackRate: number;
    currentTime: number;
    paused: boolean;
    onended: (() => void) | null;
    onerror: (() => void) | null;
    play: () => Promise<void>;
    pause: () => void;
  }> = [];

  class FakeAudio {
    url: string;
    playbackRate = 1;
    currentTime = 0;
    paused = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      fakeAudios.push(this);
    }
    play() {
      playedUrls.push(this.url);
      queueMicrotask(() => {
        if (!this.paused) this.onended?.();
      });
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  studyhubApi.fetchTtsAudio = async (input) => {
    fetchedChunks.push(input.text);
    return {
      mime: 'audio/mpeg',
      audioBase64: Buffer.from('ID3dummy-audio-chunk-data').toString('base64'),
      cached: false,
    };
  };
  (globalThis as { Audio?: unknown }).Audio = FakeAudio;

  try {
    const longText = [
      'Strategic firms diversify suppliers to mitigate operational disruptions across emerging global markets.',
      'Vertical integration enables manufacturers to control upstream quality standards and delivery schedules.',
      'Digital loyalty initiatives strengthen customer retention by raising perceived switching costs substantially.',
    ].join(' ');
    assert.ok(longText.length > 260);

    await speakWord(longText, {
      accent: 'en-US',
      rate: 1,
      engine: 'edge_neural',
    });

    assert.ok(fetchedChunks.length >= 2, `Expected >=2 chunks, got ${fetchedChunks.length}`);
    assert.equal(playedUrls.length, fetchedChunks.length);
    assert.deepEqual(getSpeechState(), { speakingKey: null, status: 'idle' });

    // Test clean cancellation mid-sequence
    fetchedChunks.length = 0;
    playedUrls.length = 0;
    let firstAudioRef: FakeAudio | null = null;
    class PausingFakeAudio extends FakeAudio {
      override play() {
        playedUrls.push(this.url);
        firstAudioRef = this;
        return Promise.resolve();
      }
    }
    (globalThis as { Audio?: unknown }).Audio = PausingFakeAudio;

    const cancelText = [
      'Alpha clause outlines how competitive rivalry shapes long-term pricing power in mature industries.',
      'Beta clause evaluates whether outsourcing logistics reduces overhead without compromising delivery reliability.',
      'Gamma clause explains how transparent governance frameworks improve institutional investor confidence.',
    ].join(' ');
    const pending = speakWord(cancelText, { accent: 'en-GB', rate: 1, engine: 'edge_neural' });

    // Wait a tick for chunk 1 to begin playing
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getSpeechState().status, 'playing');
    assert.ok(firstAudioRef);

    stopSpeaking();
    await pending;
    assert.equal(fetchedChunks.length, 1, 'Second chunk must not be fetched after stopSpeaking');
    assert.deepEqual(getSpeechState(), { speakingKey: null, status: 'idle' });
  } finally {
    stopSpeaking();
    studyhubApi.fetchTtsAudio = origFetchTts;
    if (origAudio === undefined) {
      delete (globalThis as { Audio?: unknown }).Audio;
    } else {
      (globalThis as { Audio?: unknown }).Audio = origAudio;
    }
  }
});
