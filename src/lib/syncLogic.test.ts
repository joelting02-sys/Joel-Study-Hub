import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSyncUrlForIp,
  isMobileClient,
  mergeSyncedPreferences,
  parseSyncInput,
} from './syncLogic.ts';
import type { AppPreferences } from '../types/studyhub.ts';

const basePrefs: AppPreferences = {
  theme: 'light',
  fontScale: 'normal',
  translationMode: 'auto_fallback',
  autoAddTranslatedVocab: false,
  wordLookupTrigger: 'hover',
  speechAccent: 'en-US',
  speechRate: 1,
  speechEngine: 'edge_neural',
  speechVoiceName: '',
  speechNeuralVoice: '',
  quizSafeAnswerMode: false,
  quizShuffleQuestions: false,
  quizShuffleOptions: false,
  quizLayoutMode: 'fill',
  autoPreAnalyzePage: true,
  showInlineGloss: false,
  quizShowPhraseUnderline: true,
  quizShowVocabHighlight: true,
};

test('isMobileClient recognizes android and ios only', () => {
  assert.equal(isMobileClient('android'), true);
  assert.equal(isMobileClient('iOS'), true);
  assert.equal(isMobileClient('windows'), false);
  assert.equal(isMobileClient(undefined), false);
});

test('buildSyncUrlForIp formats LAN QR URL cleanly', () => {
  assert.equal(
    buildSyncUrlForIp('192.168.1.50', 54321, 'tok_abc'),
    'http://192.168.1.50:54321/sync?token=tok_abc',
  );
});

test('parseSyncInput supports QR URLs and manual host:port + pairCode', () => {
  const qr = parseSyncInput('http://192.168.1.8:55123/sync?token=secret99');
  assert.deepEqual(qr, { url: 'http://192.168.1.8:55123', token: 'secret99' });

  const manual = parseSyncInput('192.168.1.8:55123', '482910');
  assert.deepEqual(manual, { url: 'http://192.168.1.8:55123', pairCode: '482910' });

  const missingCode = parseSyncInput('192.168.1.8:55123');
  assert.equal('error' in missingCode, true);

  const badProto = parseSyncInput('ftp://192.168.1.8:55123', '482910');
  assert.equal('error' in badProto, true);
});

test('mergeSyncedPreferences applies desktop settings while preserving click lookup on mobile', () => {
  const mergedMobile = mergeSyncedPreferences(
    { ...basePrefs, wordLookupTrigger: 'click' },
    { theme: 'dark', speechAccent: 'en-GB', wordLookupTrigger: 'hover', quizShowPhraseUnderline: false },
    true,
  );
  assert.equal(mergedMobile.theme, 'dark');
  assert.equal(mergedMobile.speechAccent, 'en-GB');
  assert.equal(mergedMobile.quizShowPhraseUnderline, false);
  assert.equal(mergedMobile.wordLookupTrigger, 'click');

  const mergedDesktop = mergeSyncedPreferences(
    basePrefs,
    { theme: 'dark', wordLookupTrigger: 'click' },
    false,
  );
  assert.equal(mergedDesktop.wordLookupTrigger, 'click');
});
