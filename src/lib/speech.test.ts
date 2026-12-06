import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GB_NEURAL_VOICE,
  DEFAULT_US_NEURAL_VOICE,
  getAccentForNeuralVoice,
  makeAudioCacheKey,
  NEURAL_VOICE_PRESETS,
  normalizeSpeechEngine,
  resolveNeuralVoice,
} from './speech.ts';
import {
  isValidEdgeVoiceName,
  makeTtsCacheKey,
  normalizeTtsProvider,
  resolveEdgeVoice,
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
