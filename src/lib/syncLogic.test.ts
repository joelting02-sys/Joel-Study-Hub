import test from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import { decodeQrFromImageData } from './qrScanner.ts';
import {
  buildCandidateSyncTargets,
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
  quizAutoAdvance: false,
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

test('buildSyncUrlForIp formats LAN QR URL cleanly for IPv4 and IPv6', () => {
  assert.equal(
    buildSyncUrlForIp('192.168.1.50', 54321, 'tok_abc'),
    'http://192.168.1.50:54321/sync?token=tok_abc',
  );
  assert.equal(
    buildSyncUrlForIp('2001:db8::1', 47821, 'tok_v6'),
    'http://[2001:db8::1]:47821/sync?token=tok_v6',
  );
});

test('buildCandidateSyncTargets normalizes and deduplicates URLs preserving order', () => {
  const targets = buildCandidateSyncTargets('http://192.168.100.6:47821/', [
    '192.168.100.6:47821',
    'http://[2001:db8::1]:47821',
    'http://100.64.0.2:47821',
  ]);
  assert.deepEqual(targets, [
    'http://192.168.100.6:47821',
    'http://[2001:db8::1]:47821',
    'http://100.64.0.2:47821',
  ]);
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
    {
      theme: 'dark',
      speechAccent: 'en-GB',
      wordLookupTrigger: 'hover',
      quizShowPhraseUnderline: false,
      quizAutoAdvance: true,
    },
    true,
  );
  assert.equal(mergedMobile.theme, 'dark');
  assert.equal(mergedMobile.speechAccent, 'en-GB');
  assert.equal(mergedMobile.quizShowPhraseUnderline, false);
  assert.equal(mergedMobile.quizAutoAdvance, true);
  assert.equal(mergedMobile.wordLookupTrigger, 'click');

  const mergedDesktop = mergeSyncedPreferences(
    basePrefs,
    { theme: 'dark', wordLookupTrigger: 'click' },
    false,
  );
  assert.equal(mergedDesktop.wordLookupTrigger, 'click');
});

test('QR encode and decodeQrFromImageData round-trip LAN sync URL accurately', () => {
  const url = 'http://192.168.100.6:47821/sync?token=tok_xyz123';
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const quiet = 4;
  const scale = 4;
  const imgSize = (size + quiet * 2) * scale;
  const rgba = new Uint8ClampedArray(imgSize * imgSize * 4);
  rgba.fill(255);

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!qr.modules.get(r, c)) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const y = (r + quiet) * scale + dy;
          const x = (c + quiet) * scale + dx;
          const idx = (y * imgSize + x) * 4;
          rgba[idx] = 0;
          rgba[idx + 1] = 0;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 255;
        }
      }
    }
  }

  assert.equal(decodeQrFromImageData(rgba, imgSize, imgSize), url);
});
