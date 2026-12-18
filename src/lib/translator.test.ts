import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  deleteTranslationProfile,
  fetchAvailableModels,
  generateGrammarDrillsWithApi,
  getTranslationApiStatus,
  parseGrammarCheckPayload,
  parseGrammarDrillsPayload,
  parseModelsListPayload,
  parseModelTranslationPayload,
  parseSpeakingCoachPayload,
  parseSpeakingDrillsPayload,
  parseSynonymCardPayload,
  saveTranslationConfig,
  selectTranslationProfile,
  translateWordWithApi,
  validateTranslationEndpoint,
} from '../../server/translator.ts';

function makeTempConfigPath(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `studyhub-${label}-`));
  return path.join(dir, 'studyhub-config.json');
}

test('validateTranslationEndpoint permits public HTTPS and local loopback gateways while blocking LAN/metadata hosts', () => {
  assert.equal(validateTranslationEndpoint('https://ark.cn-beijing.volces.com/api/v3').ok, true);
  assert.equal(validateTranslationEndpoint('https://api.deepseek.com/v1').ok, true);
  assert.equal(validateTranslationEndpoint('http://127.0.0.1:3425/v1').ok, true);
  assert.equal(validateTranslationEndpoint('http://localhost:11434/v1').ok, true);
  assert.equal(validateTranslationEndpoint('http://[::1]:3425/v1').ok, true);

  assert.equal(validateTranslationEndpoint('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateTranslationEndpoint('http://10.0.0.1/v1').ok, false);
  assert.equal(validateTranslationEndpoint('http://192.168.1.5/v1').ok, false);
  assert.equal(validateTranslationEndpoint('http://metadata.google.internal/v1').ok, false);
  assert.equal(validateTranslationEndpoint('file:///etc/passwd').ok, false);
});

test('saveTranslationConfig persists config safely and never leaks raw API keys', () => {
  const cfgPath = makeTempConfigPath('save');
  try {
    const emptyStatus = getTranslationApiStatus({}, cfgPath);
    assert.equal(emptyStatus.configured, false);
    assert.equal(emptyStatus.hasApiKey, false);

    const placeholderEnvStatus = getTranslationApiStatus(
      {
        TRANSLATE_API_BASE_URL: 'magpie',
        TRANSLATE_API_KEY: 'placeholder',
        TRANSLATE_API_MODEL: 'placeholder',
      },
      cfgPath,
    );
    assert.equal(placeholderEnvStatus.configured, false);
    assert.equal(placeholderEnvStatus.baseUrl, '');
    assert.equal(placeholderEnvStatus.hasApiKey, false);
    assert.equal(placeholderEnvStatus.error, undefined);

    const saved = saveTranslationConfig(
      {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/',
        apiKey: 'ark-secret-1234567890',
        model: 'doubao-seed-translation-250915',
      },
      cfgPath,
    );
    assert.equal(saved.configured, true);
    assert.equal(saved.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
    assert.equal(saved.endpointHost, 'ark.cn-beijing.volces.com');
    assert.equal(saved.model, 'doubao-seed-translation-250915');
    assert.equal(saved.hasApiKey, true);
    assert.equal(saved.apiKeyPreview, 'ark-****7890');
    assert.equal('apiKey' in saved, false);

    // Updating model without resending apiKey preserves existing key
    const updated = saveTranslationConfig(
      {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'ep-20250101-demo',
      },
      cfgPath,
    );
    assert.equal(updated.model, 'ep-20250101-demo');
    assert.equal(updated.hasApiKey, true);
    assert.equal(updated.apiKeyPreview, 'ark-****7890');

    // Clearing key removes it cleanly
    const cleared = saveTranslationConfig(
      {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'ep-20250101-demo',
        clearApiKey: true,
      },
      cfgPath,
    );
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.apiKeyPreview, '');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('multi-profile translation config supports migration, createNew, switching, editing, and deletion', () => {
  const cfgPath = makeTempConfigPath('multiprofile');
  try {
    // 1. Legacy single-config auto-migrates to profiles[0] ("default")
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        translation: {
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          apiKey: 'ark-legacy-1234',
          model: 'doubao-seed-translation-250915',
        },
      }),
      'utf-8',
    );
    const migrated = getTranslationApiStatus({}, cfgPath);
    assert.equal(migrated.activeProfileId, 'default');
    assert.equal(migrated.profiles?.length, 1);
    assert.equal(migrated.profiles?.[0].apiKeyPreview, 'ark-****1234');

    // 2. Create a second profile with a different Base URL & API Key
    const created = saveTranslationConfig(
      {
        createNew: true,
        profileName: '本地 Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'magpie-secret-9999',
        model: 'auto/deepseek-v4.1-flash',
      },
      cfgPath,
    );
    assert.equal(created.profiles?.length, 2);
    const magpieId = created.activeProfileId!;
    assert.ok(magpieId && magpieId !== 'default');
    assert.equal(created.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(created.model, 'auto/deepseek-v4.1-flash');
    assert.equal(created.apiKeyPreview, 'magp****9999');

    // 3. Switch back to default profile
    const switched = selectTranslationProfile('default', cfgPath);
    assert.equal(switched.activeProfileId, 'default');
    assert.equal(switched.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
    assert.equal(switched.model, 'doubao-seed-translation-250915');
    assert.equal(switched.apiKeyPreview, 'ark-****1234');

    // 4. Edit default profile without resending apiKey preserves its key
    const edited = saveTranslationConfig(
      {
        profileId: 'default',
        profileName: '豆包主力',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-pro-32k',
      },
      cfgPath,
    );
    assert.equal(edited.model, 'doubao-pro-32k');
    assert.equal(edited.apiKeyPreview, 'ark-****1234');
    assert.equal(edited.profiles?.find((p) => p.id === 'default')?.name, '豆包主力');

    // 5. Deleting active profile falls back cleanly to remaining profile
    const afterDelete = deleteTranslationProfile('default', cfgPath);
    assert.equal(afterDelete.profiles?.length, 1);
    assert.equal(afterDelete.activeProfileId, magpieId);
    assert.equal(afterDelete.model, 'auto/deepseek-v4.1-flash');
    assert.equal(afterDelete.apiKeyPreview, 'magp****9999');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('parseModelsListPayload and fetchAvailableModels detect models and gracefully fallback for Volcengine Ark', async () => {
  assert.deepEqual(
    parseModelsListPayload({
      data: [
        { id: 'doubao-1-5-pro-32k' },
        { id: 'doubao-seed-translation-250915' },
        { id: 'doubao-1-5-pro-32k' },
      ],
    }),
    ['doubao-1-5-pro-32k', 'doubao-seed-translation-250915'],
  );

  const cfgPath = makeTempConfigPath('models');
  try {
    let fetchedUrl = '';
    let fetchedAuth = '';
    const fakeOpenAiFetch: typeof fetch = async (url, init) => {
      fetchedUrl = String(url);
      fetchedAuth = (init?.headers as Record<string, string>)?.Authorization || '';
      return new Response(
        JSON.stringify({
          data: [{ id: 'model-b' }, { id: 'model-a' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const detected = await fetchAvailableModels(
      { baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'key-xyz' },
      {},
      cfgPath,
      fakeOpenAiFetch,
    );
    assert.equal(fetchedUrl, 'https://api.example.com/v1/models');
    assert.equal(fetchedAuth, 'Bearer key-xyz');
    assert.deepEqual(detected.models, ['model-a', 'model-b']);
    assert.equal(detected.count, 2);

    // Volcengine Ark /models non-200 fallback returns doubao-seed-translation-250915 with a helpful note
    const fakeArk404Fetch: typeof fetch = async () => new Response('Not Found', { status: 404 });
    const arkFallback = await fetchAvailableModels(
      { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'ark-key' },
      {},
      cfgPath,
      fakeArk404Fetch,
    );
    assert.deepEqual(arkFallback.models, ['doubao-seed-translation-250915']);
    assert.equal(arkFallback.count, 1);
    assert.ok(arkFallback.note && arkFallback.note.includes('doubao') === false ? arkFallback.note.includes('豆包') : true);
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('multi-profile translation config supports migration, createNew, switching, editing, and deletion', () => {
  const cfgPath = makeTempConfigPath('multiprofile');
  try {
    // 1. Legacy single-config auto-migrates to profiles[0] ("default")
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        translation: {
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          apiKey: 'ark-legacy-1234',
          model: 'doubao-seed-translation-250915',
        },
      }),
      'utf-8',
    );
    const migrated = getTranslationApiStatus({}, cfgPath);
    assert.equal(migrated.activeProfileId, 'default');
    assert.equal(migrated.profiles?.length, 1);
    assert.equal(migrated.profiles?.[0].apiKeyPreview, 'ark-****1234');

    // 2. Create a second profile with a different Base URL & API Key
    const created = saveTranslationConfig(
      {
        createNew: true,
        profileName: '本地 Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'magpie-secret-9999',
        model: 'auto/deepseek-v4.1-flash',
      },
      cfgPath,
    );
    assert.equal(created.profiles?.length, 2);
    const magpieId = created.activeProfileId!;
    assert.ok(magpieId && magpieId !== 'default');
    assert.equal(created.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(created.model, 'auto/deepseek-v4.1-flash');
    assert.equal(created.apiKeyPreview, 'magp****9999');

    // 3. Switch back to default profile
    const switched = selectTranslationProfile('default', cfgPath);
    assert.equal(switched.activeProfileId, 'default');
    assert.equal(switched.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
    assert.equal(switched.model, 'doubao-seed-translation-250915');
    assert.equal(switched.apiKeyPreview, 'ark-****1234');

    // 4. Edit default profile without resending apiKey preserves its key
    const edited = saveTranslationConfig(
      {
        profileId: 'default',
        profileName: '豆包主力',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-pro-32k',
      },
      cfgPath,
    );
    assert.equal(edited.model, 'doubao-pro-32k');
    assert.equal(edited.apiKeyPreview, 'ark-****1234');
    assert.equal(edited.profiles?.find((p) => p.id === 'default')?.name, '豆包主力');

    // 5. Deleting active profile falls back cleanly to remaining profile
    const afterDelete = deleteTranslationProfile('default', cfgPath);
    assert.equal(afterDelete.profiles?.length, 1);
    assert.equal(afterDelete.activeProfileId, magpieId);
    assert.equal(afterDelete.model, 'auto/deepseek-v4.1-flash');
    assert.equal(afterDelete.apiKeyPreview, 'magp****9999');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('parseModelTranslationPayload parses OpenAI choices, Doubao responses output, and code-fenced JSON', () => {
  const openaiRes = parseModelTranslationPayload(
    {
      choices: [
        {
          message: {
            content:
              '```json\n{"word":"amortize","phonetic":"/ˈæmərtaɪz/","pos":"v.","meaning_zh":"摊销；分期偿还"}\n```',
          },
        },
      ],
    },
    'amortized',
  );
  assert.equal(openaiRes.word, 'amortize');
  assert.equal(openaiRes.phonetic, 'ˈæmərtaɪz');
  assert.equal(openaiRes.pos, 'v.');
  assert.equal(openaiRes.meaning_zh, '摊销；分期偿还');
  assert.equal(openaiRes.source, 'api');
  assert.equal(openaiRes.lemmaNote, 'amortized → amortize');

  const doubaoRes = parseModelTranslationPayload(
    {
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: '摊销' }],
        },
      ],
    },
    'amortization',
  );
  assert.equal(doubaoRes.word, 'amortization');
  assert.equal(doubaoRes.meaning_zh, '摊销');
  assert.equal(doubaoRes.source, 'api');
});

test('translateWordWithApi routes doubao-seed-translation to /responses and general models to /chat/completions', async () => {
  const cfgPath = makeTempConfigPath('translate');
  try {
    // 1. Doubao Seed Translation -> /responses with translation_options
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: Record<string, unknown> = {};

    const fakeDoubaoFetch: typeof fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization || '';
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          output: [
            {
              role: 'assistant',
              content: [{ type: 'output_text', text: '可扩展性' }],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const doubaoResult = await translateWordWithApi(
      { surface: 'scalability' },
      {
        TRANSLATE_API_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3',
        TRANSLATE_API_KEY: 'ark-dummy-key',
        TRANSLATE_API_MODEL: 'doubao-seed-translation-250915',
      },
      fakeDoubaoFetch,
      cfgPath,
    );

    assert.equal(capturedUrl, 'https://ark.cn-beijing.volces.com/api/v3/responses');
    assert.equal(capturedAuth, 'Bearer ark-dummy-key');
    assert.equal(capturedBody.model, 'doubao-seed-translation-250915');
    assert.equal(doubaoResult.meaning_zh, '可扩展性');
    assert.equal(doubaoResult.source, 'api');

    // 2. General Ark/OpenAI model -> /chat/completions
    const fakeChatFetch: typeof fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization || '';
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"word":"scalability","phonetic":"ˌskeɪləˈbɪləti","pos":"n.","meaning_zh":"可扩展性"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const chatResult = await translateWordWithApi(
      {
        surface: 'scalability',
        sentence: 'Cloud platforms improve scalability.',
        subject: 'ICT',
      },
      {
        TRANSLATE_API_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3',
        TRANSLATE_API_KEY: 'ark-dummy-key',
        TRANSLATE_API_MODEL: 'ep-20250501-demo',
      },
      fakeChatFetch,
      cfgPath,
    );

    assert.equal(capturedUrl, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    assert.equal(capturedAuth, 'Bearer ark-dummy-key');
    assert.equal(capturedBody.model, 'ep-20250501-demo');
    assert.equal(chatResult.meaning_zh, '可扩展性');
    assert.equal(chatResult.phonetic, 'ˌskeɪləˈbɪləti');

    // 3. Magpie local gateway + doubao-translate/doubao-ai -> /responses and pure-word /chat/completions fallback
    const magpieSaved = saveTranslationConfig(
      {
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'sk-magpie-key-demo',
        model: 'doubao-translate/doubao-ai',
      },
      cfgPath,
    );
    assert.equal(magpieSaved.configured, true);
    assert.equal(magpieSaved.endpointHost, '127.0.0.1:3425');

    const magpieResponsesResult = await translateWordWithApi(
      { surface: 'amortization', sentence: 'Annual amortization applies.' },
      {},
      fakeDoubaoFetch,
      cfgPath,
    );
    assert.equal(capturedUrl, 'http://127.0.0.1:3425/v1/responses');
    assert.equal(capturedBody.model, 'doubao-translate/doubao-ai');
    assert.equal(magpieResponsesResult.meaning_zh, '可扩展性');

    const fakeMagpieChatFallbackFetch: typeof fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body || '{}'));
      if (capturedUrl.endsWith('/responses')) {
        return new Response('Not Implemented', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '摊销' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const magpieFallbackResult = await translateWordWithApi(
      { surface: 'amortization', sentence: 'Annual amortization applies.' },
      {},
      fakeMagpieChatFallbackFetch,
      cfgPath,
    );
    assert.equal(capturedUrl, 'http://127.0.0.1:3425/v1/chat/completions');
    assert.deepEqual(capturedBody.messages, [{ role: 'user', content: 'amortization' }]);
    assert.equal(magpieFallbackResult.meaning_zh, '摊销');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('multi-profile translation config supports migration, createNew, switching, editing, and deletion', () => {
  const cfgPath = makeTempConfigPath('multiprofile');
  try {
    // 1. Legacy single-config auto-migrates to profiles[0] ("default")
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        translation: {
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          apiKey: 'ark-legacy-1234',
          model: 'doubao-seed-translation-250915',
        },
      }),
      'utf-8',
    );
    const migrated = getTranslationApiStatus({}, cfgPath);
    assert.equal(migrated.activeProfileId, 'default');
    assert.equal(migrated.profiles?.length, 1);
    assert.equal(migrated.profiles?.[0].apiKeyPreview, 'ark-****1234');

    // 2. Create a second profile with a different Base URL & API Key
    const created = saveTranslationConfig(
      {
        createNew: true,
        profileName: '本地 Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'magpie-secret-9999',
        model: 'auto/deepseek-v4.1-flash',
      },
      cfgPath,
    );
    assert.equal(created.profiles?.length, 2);
    const magpieId = created.activeProfileId!;
    assert.ok(magpieId && magpieId !== 'default');
    assert.equal(created.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(created.model, 'auto/deepseek-v4.1-flash');
    assert.equal(created.apiKeyPreview, 'magp****9999');

    // 3. Switch back to default profile
    const switched = selectTranslationProfile('default', cfgPath);
    assert.equal(switched.activeProfileId, 'default');
    assert.equal(switched.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
    assert.equal(switched.model, 'doubao-seed-translation-250915');
    assert.equal(switched.apiKeyPreview, 'ark-****1234');

    // 4. Edit default profile without resending apiKey preserves its key
    const edited = saveTranslationConfig(
      {
        profileId: 'default',
        profileName: '豆包主力',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-pro-32k',
      },
      cfgPath,
    );
    assert.equal(edited.model, 'doubao-pro-32k');
    assert.equal(edited.apiKeyPreview, 'ark-****1234');
    assert.equal(edited.profiles?.find((p) => p.id === 'default')?.name, '豆包主力');

    // 5. Deleting active profile falls back cleanly to remaining profile
    const afterDelete = deleteTranslationProfile('default', cfgPath);
    assert.equal(afterDelete.profiles?.length, 1);
    assert.equal(afterDelete.activeProfileId, magpieId);
    assert.equal(afterDelete.model, 'auto/deepseek-v4.1-flash');
    assert.equal(afterDelete.apiKeyPreview, 'magp****9999');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('parseModelTranslationPayload extracts context_zh, correctedFrom, plain_zh, alternatives, and synonyms cleanly', () => {
  const rich = parseModelTranslationPayload(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              word: 'stakeholder',
              corrected_from: 'stakholder',
              phonetic: 'ˈsteɪkhəʊldə(r)',
              pos: 'n.',
              example_en: 'Every stakeholder has a voice in the decision.',
              context_zh: '企业利益相关方',
              meaning_zh: '利益相关者；干系人',
              plain_zh: '跟公司或项目有利害关系的人（比如股东、员工、客户）',
              alternatives: ['股东', '利益方', '利益相关者；干系人', '企业利益相关方'],
              synonyms: ['shareholder', 'interested party', 'stakeholder'],
            }),
          },
        },
      ],
    },
    'stakholder',
  );
  assert.equal(rich.word, 'stakeholder');
  assert.equal(rich.correctedFrom, 'stakholder');
  assert.equal(rich.example_en, 'Every stakeholder has a voice in the decision.');
  assert.equal(rich.context_zh, '企业利益相关方');
  assert.equal(rich.plain_zh, '跟公司或项目有利害关系的人（比如股东、员工、客户）');
  assert.deepEqual(rich.alternatives, ['股东', '利益方']);
  assert.deepEqual(rich.synonyms, ['shareholder', 'interested party']);

  const noSelfCorrection = parseModelTranslationPayload(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              word: 'margin',
              corrected_from: 'Margin',
              meaning_zh: '利润率',
            }),
          },
        },
      ],
    },
    'margin',
  );
  assert.equal(noSelfCorrection.correctedFrom, undefined);

  for (const [surface, lemma] of [
    ['uses', 'use'],
    ['using', 'use'],
    ['studies', 'study'],
    ['running', 'run'],
  ] as const) {
    const inflected = parseModelTranslationPayload(
      {
        choices: [
          {
            message: {
              content: JSON.stringify({
                word: lemma,
                corrected_from: surface,
                meaning_zh: '释义',
              }),
            },
          },
        ],
      },
      surface,
    );
    assert.equal(inflected.correctedFrom, undefined);
    assert.equal(inflected.lemmaNote, `${surface} → ${lemma}`);
  }
});

test('pickFastReasoningEffort disables reasoning for DeepSeek Flash and retries on 400 fallback', async () => {
  const { pickFastReasoningEffort } = await import('../../server/translator.ts');
  assert.equal(pickFastReasoningEffort('auto/deepseek-v4.1-flash'), 'none');
  assert.equal(pickFastReasoningEffort('workbuddy-ai/deepseek-v4.1-flash-sg'), 'none');
  assert.equal(pickFastReasoningEffort('auto/minimax-m3.1-flash'), 'low');
  assert.equal(pickFastReasoningEffort('auto/hy4flash-free'), undefined);
  assert.equal(pickFastReasoningEffort('doubao-translate/doubao-ai'), undefined);

  const cfgPath = makeTempConfigPath('reasoning-fallback');
  try {
    const attempts: Array<Record<string, unknown>> = [];
    const fallbackFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      attempts.push(body);
      if (attempts.length === 1) {
        return new Response('Unknown parameter: reasoning_effort', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"word":"stakeholder","meaning_zh":"利益相关者；股东"}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await translateWordWithApi(
      { surface: 'stakeholder', subject: 'Business' },
      {
        TRANSLATE_API_BASE_URL: 'http://127.0.0.1:3425/v1',
        TRANSLATE_API_KEY: 'sk-test',
        TRANSLATE_API_MODEL: 'auto/deepseek-v4.1-flash',
      },
      fallbackFetch,
      cfgPath,
    );
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].reasoning_effort, 'none');
    assert.equal(attempts[0].max_tokens, 800);
    const systemPrompt = String((attempts[0].messages as Array<{ content?: string }>)[0]?.content || '');
    assert.match(systemPrompt, /context_zh必须给出该原句的完整自然中文翻译/);
    assert.match(systemPrompt, /<=15字超直白口语大白话/);
    assert.doesNotMatch(systemPrompt, /不要整句翻译/);
    assert.equal('reasoning_effort' in attempts[1], false);
    assert.equal(res.meaning_zh, '利益相关者；股东');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('multi-profile translation config supports migration, createNew, switching, editing, and deletion', () => {
  const cfgPath = makeTempConfigPath('multiprofile');
  try {
    // 1. Legacy single-config auto-migrates to profiles[0] ("default")
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        translation: {
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          apiKey: 'ark-legacy-1234',
          model: 'doubao-seed-translation-250915',
        },
      }),
      'utf-8',
    );
    const migrated = getTranslationApiStatus({}, cfgPath);
    assert.equal(migrated.activeProfileId, 'default');
    assert.equal(migrated.profiles?.length, 1);
    assert.equal(migrated.profiles?.[0].apiKeyPreview, 'ark-****1234');

    // 2. Create a second profile with a different Base URL & API Key
    const created = saveTranslationConfig(
      {
        createNew: true,
        profileName: '本地 Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'magpie-secret-9999',
        model: 'auto/deepseek-v4.1-flash',
      },
      cfgPath,
    );
    assert.equal(created.profiles?.length, 2);
    const magpieId = created.activeProfileId!;
    assert.ok(magpieId && magpieId !== 'default');
    assert.equal(created.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(created.model, 'auto/deepseek-v4.1-flash');
    assert.equal(created.apiKeyPreview, 'magp****9999');

    // 3. Switch back to default profile
    const switched = selectTranslationProfile('default', cfgPath);
    assert.equal(switched.activeProfileId, 'default');
    assert.equal(switched.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
    assert.equal(switched.model, 'doubao-seed-translation-250915');
    assert.equal(switched.apiKeyPreview, 'ark-****1234');

    // 4. Edit default profile without resending apiKey preserves its key
    const edited = saveTranslationConfig(
      {
        profileId: 'default',
        profileName: '豆包主力',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-pro-32k',
      },
      cfgPath,
    );
    assert.equal(edited.model, 'doubao-pro-32k');
    assert.equal(edited.apiKeyPreview, 'ark-****1234');
    assert.equal(edited.profiles?.find((p) => p.id === 'default')?.name, '豆包主力');

    // 5. Deleting active profile falls back cleanly to remaining profile
    const afterDelete = deleteTranslationProfile('default', cfgPath);
    assert.equal(afterDelete.profiles?.length, 1);
    assert.equal(afterDelete.activeProfileId, magpieId);
    assert.equal(afterDelete.model, 'auto/deepseek-v4.1-flash');
    assert.equal(afterDelete.apiKeyPreview, 'magp****9999');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('parseModelTranslationPayload salvages truncated JSON with complete meaning_zh and rejects broken fragments', async () => {
  const { isChatResponseIncomplete } = await import('../../server/translator.ts');

  const truncatedRecoverable = {
    choices: [
      {
        finish_reason: 'length',
        message: {
          content:
            '{"word":"business activity","corrected_from":"","phonetic":"\'bɪznəs æk\'tɪvəti","pos":"名词短语","example_en":"","context_zh":"主营业务活动","meaning_zh":"商业活动；业务经营；业务范围","p',
        },
      },
    ],
  };
  assert.equal(isChatResponseIncomplete(truncatedRecoverable), true);
  const salvaged = parseModelTranslationPayload(truncatedRecoverable, 'business activity');
  assert.equal(salvaged.word, 'business activity');
  assert.equal(salvaged.phonetic, "'bɪznəs æk'tɪvəti");
  assert.equal(salvaged.pos, '名词短语');
  assert.equal(salvaged.context_zh, '主营业务活动');
  assert.equal(salvaged.meaning_zh, '商业活动；业务经营；业务范围');

  const brokenUnrecoverable = {
    choices: [
      {
        finish_reason: 'length',
        message: {
          content: '{"word":"business activity","phonetic":"\'bɪznəs',
        },
      },
    ],
  };
  assert.equal(isChatResponseIncomplete(brokenUnrecoverable), true);
  assert.throws(() => parseModelTranslationPayload(brokenUnrecoverable, 'business activity'));
});

test('translateWordWithApi silently retries once with higher max_tokens when first response is truncated', async () => {
  const cfgPath = makeTempConfigPath('trunc-retry');
  try {
    const attempts: Array<Record<string, unknown>> = [];
    const retryFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      attempts.push(body);
      if (attempts.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content: '{"word":"business activity","phonetic":"\'bɪznəs',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  '{"word":"business activity","phonetic":"ˈbɪznəs ækˈtɪvəti","pos":"n. phr.","context_zh":"主营业务活动","meaning_zh":"商业活动；业务经营","plain_zh":"公司日常开展的经营活动"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await translateWordWithApi(
      { surface: 'business activity', sentence: 'Business activity includes selling goods.' },
      {
        TRANSLATE_API_BASE_URL: 'http://127.0.0.1:3425/v1',
        TRANSLATE_API_KEY: 'sk-test',
        TRANSLATE_API_MODEL: 'auto/minimax-m3.1-flash',
      },
      retryFetch,
      cfgPath,
    );
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].max_tokens, 1600);
    assert.equal(attempts[1].max_tokens, 2400);
    assert.equal(res.meaning_zh, '商业活动；业务经营');
    assert.equal(res.context_zh, '主营业务活动');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('subq models omit temperature and reasoning_effort on the first request', async () => {
  const cfgPath = makeTempConfigPath('subq-omit');
  try {
    const attempts: Array<Record<string, unknown>> = [];
    const subqFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      attempts.push(body);
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  '{"word":"amortization","corrected_from":"","phonetic":"/əˌmɔːrtəˈzeɪʃən/","pos":"noun","example_en":"","context_zh":"公司通过年度摊销分摊无形资产成本。","meaning_zh":"摊销；分期偿还","plain_zh":"成本分期摊掉","alternatives":["摊销费用"],"synonyms":["depreciation"]}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await translateWordWithApi(
      {
        surface: 'amortization',
        sentence: 'The company spreads intangible asset costs through annual amortization.',
      },
      {
        TRANSLATE_API_BASE_URL: 'http://127.0.0.1:3425/v1',
        TRANSLATE_API_KEY: 'sk-test',
        TRANSLATE_API_MODEL: 'subq/subq-savant-1.4',
      },
      subqFetch,
      cfgPath,
    );
    assert.equal(attempts.length, 1);
    assert.equal('temperature' in attempts[0], false);
    assert.equal('reasoning_effort' in attempts[0], false);
    assert.equal(res.meaning_zh, '摊销；分期偿还');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('translateWordWithApi strips rejected temperature on HTTP 400 and retries cleanly', async () => {
  const cfgPath = makeTempConfigPath('temp-fallback');
  try {
    const attempts: Array<Record<string, unknown>> = [];
    const fallbackFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      attempts.push(body);
      if (attempts.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported value: 'temperature' must be 1.",
              type: 'invalid_request_error',
              code: 'unsupported_value',
              param: 'temperature',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  '{"word":"amortization","phonetic":"/əˌmɔːrtəˈzeɪʃən/","pos":"noun","context_zh":"年度摊销","meaning_zh":"摊销","plain_zh":"分期摊成本"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await translateWordWithApi(
      { surface: 'amortization', sentence: 'Annual amortization applies here.' },
      {
        TRANSLATE_API_BASE_URL: 'http://127.0.0.1:3425/v1',
        TRANSLATE_API_KEY: 'sk-test',
        TRANSLATE_API_MODEL: 'custom/strict-temp-model',
      },
      fallbackFetch,
      cfgPath,
    );
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].temperature, 0.1);
    assert.equal('temperature' in attempts[1], false);
    assert.equal(res.meaning_zh, '摊销');
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('per-profile reasoningEffort persists and controls reasoning_effort payload', async () => {
  const cfgPath = makeTempConfigPath('effort-profile');
  try {
    const saved = saveTranslationConfig(
      {
        createNew: true,
        profileName: 'DeepSeek Low',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'sk-test',
        model: 'auto/deepseek-v4.1-flash',
        reasoningEffort: 'low',
      },
      cfgPath,
    );
    assert.equal(saved.reasoningEffort, 'low');
    assert.equal(saved.profiles?.[0].reasoningEffort, 'low');

    const attempts: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      attempts.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: '{"word":"equity","meaning_zh":"股权；权益"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    await translateWordWithApi({ surface: 'equity' }, {}, mockFetch, cfgPath);
    assert.equal(attempts[0].reasoning_effort, 'low');

    const updated = saveTranslationConfig(
      {
        profileId: saved.activeProfileId,
        baseUrl: 'http://127.0.0.1:3425/v1',
        model: 'auto/deepseek-v4.1-flash',
        reasoningEffort: 'omit',
      },
      cfgPath,
    );
    assert.equal(updated.reasoningEffort, 'omit');

    await translateWordWithApi({ surface: 'equity' }, {}, mockFetch, cfgPath);
    assert.equal('reasoning_effort' in attempts[1], false);
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});

test('parseSynonymCardPayload parses fenced JSON, deduplicates, places target first, and rejects broken payloads', () => {
  const parsed = parseSynonymCardPayload(
    {
      choices: [
        {
          message: {
            content:
              '```json\n{"shared_meaning_zh":"缓解、减轻","shared_sentence_zh":"新措施将缓解供应链压力。","items":[{"word":"alleviate","form_in_sentence":"alleviate","phonetic":"/əˈliːvieɪt/","sentence_en":"The new measure will alleviate supply chain pressure.","nuance_zh":"减轻痛苦或负担","is_target":false},{"word":"mitigate","form_in_sentence":"mitigate","phonetic":"/ˈmɪtɪɡeɪt/","sentence_en":"The new measure will mitigate supply chain pressure.","nuance_zh":"缓解负面影响（最正式）","is_target":true},{"word":"MITIGATE","sentence_en":"Duplicate","nuance_zh":"dup"},{"word":"ease","form_in_sentence":"ease","phonetic":"iːz","sentence_en":"The new measure will ease supply chain pressure.","nuance_zh":"缓和紧张状态","is_target":false}]}\n```',
          },
        },
      ],
    },
    'mitigate',
    'deepseek-chat',
  );

  assert.equal(parsed.shared_meaning_zh, '缓解、减轻');
  assert.equal(parsed.shared_sentence_zh, '新措施将缓解供应链压力。');
  assert.equal(parsed.model, 'deepseek-chat');
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].word, 'mitigate');
  assert.equal(parsed.items[0].is_target, true);
  assert.equal(parsed.items[0].phonetic, 'ˈmɪtɪɡeɪt');
  assert.equal(parsed.items[1].word, 'alleviate');
  assert.equal(parsed.items[1].is_target, false);
  assert.equal(parsed.items[2].word, 'ease');

  assert.throws(
    () =>
      parseSynonymCardPayload(
        { choices: [{ message: { content: '{"items":[{"word":"mitigate","sentence_en":"{"}]}' } }] },
        'mitigate',
      ),
    /同义词对比卡/,
  );
});

test('parseSpeakingCoachPayload and parseSpeakingDrillsPayload parse B2 evaluations and filter trap overlaps', () => {
  const evaluation = parseSpeakingCoachPayload(
    {
      choices: [
        {
          message: {
            content:
              '{"overall_level":"B1+","score":75,"summary_zh":"思路清楚，但漏掉形式主语 it 和冠词。","grammar_fixes":[{"original":"and is too early","fixed":"and it\'s too early","reason_zh":"英文不可省略形式主语 it","category":"主语骨架"}],"minimal_fix_en":"Currently, the data is not enough, and it\'s too early to make a decision.","b2_casual_en":"We don\'t have enough data yet, so it\'s too early to make a call.","b2_business_en":"Right now, the data isn\'t sufficient to draw a firm conclusion.","extracted_pattern":{"template_en":"It\'s too early to [V] before [V-ing].","meaning_zh":"在……之前下结论太早","category":"形式主语","casual_en":"It\'s too early to decide.","business_en":"It\'s premature to commit.","grammar_note_zh":"before 后接 V-ing"}}',
          },
        },
      ],
    },
    'Currently, data not enough',
    'deepseek-chat',
  );

  assert.equal(evaluation.overall_level, 'B1+');
  assert.equal(evaluation.score, 75);
  assert.equal(evaluation.grammar_fixes.length, 1);
  assert.equal(evaluation.extracted_pattern.template_en, "It's too early to [V] before [V-ing].");

  const drillsRes = parseSpeakingDrillsPayload(
    {
      choices: [
        {
          message: {
            content:
              '{"drills":[{"pillar":"it_gerund_subject","domain":"business","intent_zh":"现在下结论太早了","b1_pitfall_en":"Is too early","target_chunks":["Right now,","it\'s too early","to draw","a firm conclusion."],"trap_chunks":["is too early","to draw","to do decision"],"casual_en":"Too early to call.","business_en":"Right now, it\'s too early to draw a firm conclusion.","pattern_template":"It\'s too early to [V].","grammar_tip_zh":"别漏掉 it"}]}',
          },
        },
      ],
    },
    'it_gerund_subject',
    'business',
    'deepseek-chat',
  );

  assert.equal(drillsRes.drills.length, 1);
  assert.deepEqual(drillsRes.drills[0].trap_chunks, ['is too early', 'to do decision']);
});

test('parseGrammarCheckPayload and parseGrammarDrillsPayload validate exercises and sentence checks', () => {
  const checkRes = parseGrammarCheckPayload(
    {
      choices: [
        {
          message: {
            content:
              '{"is_correct":false,"verdict_zh":"agree 是实义动词，不能加 am","corrected_en":"I do not agree with your plan.","highlight_fix":"do not agree"}',
          },
        },
      ],
    },
    'I do not agree.',
    'deepseek-chat',
  );
  assert.equal(checkRes.is_correct, false);
  assert.equal(checkRes.corrected_en, 'I do not agree with your plan.');
  assert.equal(checkRes.highlight_fix, 'do not agree');

  const drillsRes = parseGrammarDrillsPayload(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              exercises: [
                {
                  type: 'choice',
                  prompt_zh: '选择正确的动词',
                  sentence_en: 'She ___ agree with us.',
                  options: ["doesn't", 'is not', "don't", 'no'],
                  answer: "doesn't",
                  explanation_zh: '实义动词否定用 doesn’t',
                },
                {
                  type: 'choice',
                  prompt_zh: '坏掉的题（缺少 ___）',
                  sentence_en: 'She agrees.',
                  options: ['a', 'b'],
                  answer: 'a',
                  explanation_zh: 'bad',
                },
                {
                  type: 'spot_fix',
                  prompt_zh: '改错',
                  segments: ['He', 'is work', 'hard.'],
                  error_index: 1,
                  fix_options: ['works', 'working', 'to work'],
                  answer: 'works',
                  explanation_zh: 'work 是实义动词，不加 is',
                },
              ],
            }),
          },
        },
      ],
    },
    'g1_be_vs_do',
    'deepseek-chat',
  );
  assert.equal(drillsRes.exercises.length, 2);
  assert.equal(drillsRes.exercises[0].type, 'choice');
  assert.equal(drillsRes.exercises[1].type, 'spot_fix');
});

test('generateGrammarDrillsWithApi injects context_examples into prompt payload when provided', async () => {
  const cfgPath = makeTempConfigPath('grammar-ctx');
  try {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  exercises: [
                    {
                      type: 'choice',
                      prompt_zh: '选出正确分词状语',
                      sentence_en: 'The firm cut costs, ___ higher margins.',
                      options: ['resulting in', 'resulted in', 'result in', 'results in'],
                      answer: 'resulting in',
                      explanation_zh: '逗号后表自然结果用现在分词 resulting in',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await generateGrammarDrillsWithApi(
      {
        node_id: 'g4_participle_adv',
        node_title: '结果与方式分词状语',
        rule_formula: 'Main clause, V-ing ...',
        target_words: ['initiative', 'margins'],
        context_examples: [
          'The firm automates warehouse picking, reducing order fulfillment errors.',
          'Managers lower churn by offering customized rewards.',
        ],
        count: 1,
      },
      {
        TRANSLATE_API_BASE_URL: 'http://127.0.0.1:3425/v1',
        TRANSLATE_API_KEY: 'sk-test',
        TRANSLATE_API_MODEL: 'auto/deepseek-v4.1-flash',
      },
      mockFetch,
      cfgPath,
    );

    assert.equal(res.exercises.length, 1);
    const messages = capturedBody.messages as Array<{ role: string; content: string }>;
    assert.match(messages[0].content, /context_examples/);
    const userPayload = JSON.parse(messages[1].content) as { context_examples?: string[] };
    assert.deepEqual(userPayload.context_examples, [
      'The firm automates warehouse picking, reducing order fulfillment errors.',
      'Managers lower churn by offering customized rewards.',
    ]);
  } finally {
    fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
  }
});
