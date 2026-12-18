import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StudyHubStorage } from '../../server/storage.ts';
import { BUILTIN_ECDICT_RECORDS } from './ecdictSeed.ts';

const rootDir = process.cwd();

test('Every Tauri invoke command in studyhubApi.ts is registered in src-tauri/src/lib.rs', () => {
  const apiSrc = fs.readFileSync(path.join(rootDir, 'src', 'api', 'studyhubApi.ts'), 'utf-8');
  const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'lib.rs'), 'utf-8');

  const invokedCommands = [...apiSrc.matchAll(/invoke(?:<[^>]+>)?\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(invokedCommands.length >= 20, `Expected >=20 Tauri commands, got ${invokedCommands.length}`);

  const handlerMatch = libRs.match(/tauri::generate_handler!\[([\s\S]*?)\]/);
  assert.ok(handlerMatch, 'Missing tauri::generate_handler![] in src-tauri/src/lib.rs');
  const registered = new Set(
    handlerMatch[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  for (const cmd of invokedCommands) {
    assert.ok(registered.has(cmd), `Missing Rust #[tauri::command] in generate_handler!: ${cmd}`);
  }
});

test('Async Tauri commands in src-tauri/src/lib.rs avoid borrowed State<\'_, _> and return Result', () => {
  const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'lib.rs'), 'utf-8');
  const asyncCommands = [
    ...libRs.matchAll(/#\[tauri::command\]\s*async\s+fn\s+(\w+)\s*\(([\s\S]*?)\)\s*->\s*([^{]+)/g),
  ];
  assert.ok(asyncCommands.length >= 3, 'Expected at least 3 async Tauri commands');
  for (const [, name, params, ret] of asyncCommands) {
    assert.doesNotMatch(
      params,
      /State<|&/,
      `Async command ${name} must not borrow State<'_, _> or references across .await`,
    );
    assert.match(
      ret.trim(),
      /^Result</,
      `Async command ${name} must return Result<..., ...> to satisfy Tauri v2 'static future expansion`,
    );
  }
});

test('Tauri events listened by frontend are emitted by Rust backend', () => {
  const apiSrc = fs.readFileSync(path.join(rootDir, 'src', 'api', 'studyhubApi.ts'), 'utf-8');
  const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'lib.rs'), 'utf-8');
  const syncRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'sync.rs'), 'utf-8');
  const updaterRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'updater.rs'), 'utf-8');
  const rustCombined = `${libRs}\n${syncRs}\n${updaterRs}`;

  const listenedEvents = [...apiSrc.matchAll(/listen(?:<[^>]+>)?\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(
    listenedEvents.sort(),
    ['studyhub:event', 'studyhub:sync-status', 'studyhub:update-status'],
  );

  for (const evt of listenedEvents) {
    assert.ok(rustCombined.includes(`"${evt}"`), `Rust backend must emit event: ${evt}`);
  }
});

test('Tauri v2 config, Cargo.toml, package.json versions, icons, and dictionary seed are in sync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'src-tauri', 'tauri.conf.json'), 'utf-8'),
  );
  const cargoToml = fs.readFileSync(path.join(rootDir, 'src-tauri', 'Cargo.toml'), 'utf-8');
  const cargoVerMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);

  assert.ok(cargoVerMatch, 'Cargo.toml must specify version');
  assert.equal(tauriConf.version, pkg.version, 'tauri.conf.json version must match package.json');
  assert.equal(cargoVerMatch[1], pkg.version, 'Cargo.toml version must match package.json');

  for (const relIcon of tauriConf.bundle.icon as string[]) {
    const absIcon = path.join(rootDir, 'src-tauri', relIcon);
    assert.equal(fs.existsSync(absIcon), true, `Missing required Tauri icon: ${relIcon}`);
    assert.ok(fs.statSync(absIcon).size > 100, `Icon file appears empty: ${relIcon}`);
  }

  const seedJson = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'src-tauri', 'data', 'ecdict_seed.json'), 'utf-8'),
  );
  assert.equal(
    seedJson.length,
    BUILTIN_ECDICT_RECORDS.length,
    'Rust ecdict_seed.json must match TypeScript BUILTIN_ECDICT_RECORDS count',
  );
});

test('GitHub Actions CI and Windows Release workflows verify Rust tests and SHA-256 updater assets', () => {
  const ci = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf-8');
  assert.match(ci, /cargo test/);
  assert.match(ci, /windows-latest/);

  const release = fs.readFileSync(
    path.join(rootDir, '.github', 'workflows', 'release-windows.yml'),
    'utf-8',
  );
  assert.match(release, /node scripts\/sync-version\.mjs/);
  assert.doesNotMatch(release, /node -e "/, 'Avoid inline node -e inside PowerShell due to quote escaping issues');
  assert.match(release, /STUDYHUB_GITHUB_REPO/);
  assert.match(release, /@tauri-apps\/cli@2 build --bundles nsis/);
  assert.match(release, /@tauri-apps\/cli@2 android build --apk --target aarch64/);
  assert.match(release, /StudyHub-Android-/);
  assert.match(release, /checksums\.txt/);
  assert.match(release, /make_latest:\s*true/);
  assert.match(release, /cargo test/);
});

test('scripts/sync-version.mjs cleanly updates package.json, tauri.conf.json and Cargo.toml', async () => {
  const { syncVersion } = await import('../../scripts/sync-version.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studyhub-sync-ver-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src-tauri'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'studyhub', version: '1.0.0' }, null, 2));
    fs.writeFileSync(
      path.join(tmpDir, 'src-tauri', 'tauri.conf.json'),
      JSON.stringify({ productName: 'StudyHub', version: '1.0.0' }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src-tauri', 'Cargo.toml'),
      '[package]\nname = "studyhub"\nversion = "1.0.0"\nedition = "2021"\n',
    );

    const synced = syncVersion(tmpDir, 'v1.2.3');
    assert.equal(synced, '1.2.3');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).version, '1.2.3');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(tmpDir, 'src-tauri', 'tauri.conf.json'), 'utf8')).version,
      '1.2.3',
    );
    assert.match(
      fs.readFileSync(path.join(tmpDir, 'src-tauri', 'Cargo.toml'), 'utf8'),
      /^version = "1\.2\.3"$/m,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fresh StudyHub data directory starts blank and auto-generates AGENT_GUIDE.md', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studyhub-clean-'));
  const prevEnv = process.env.STUDYHUB_DATA_DIR;
  process.env.STUDYHUB_DATA_DIR = tmpDir;

  const store = new StudyHubStorage();
  try {
    assert.equal(store.readVocabFile().words.length, 0);
    assert.equal(store.listQuizzes().length, 0);
    assert.equal(store.listFlashcards().length, 0);
    assert.equal(store.listResults().length, 0);

    const guidePath = path.join(tmpDir, 'AGENT_GUIDE.md');
    assert.equal(fs.existsSync(guidePath), true);

    const inboxRes = store.dropInboxFile('agent_batch.json', {
      words: [{ word: 'latency', meaning_zh: '延迟', subject: 'ICT' }],
    });
    assert.equal(inboxRes.addedCount, 1);
    assert.equal(fs.existsSync(path.join(tmpDir, 'vocab_inbox', 'agent_batch.json')), false);

    fs.writeFileSync(
      path.join(tmpDir, 'flashcards', 'demo-fc.json'),
      JSON.stringify({
        deck_id: 'demo-fc',
        title: 'Demo Flashcards',
        subject: 'Business English',
        cards: [{ id: 'c1', front: 'Block Format', back: 'All elements flush left' }],
      }),
    );
    assert.equal(store.listFlashcards().length, 1);
    assert.equal(store.getStatus().flashcardDeckCount, 1);

    // Quiz progress read/write round-trip
    const defaultProgress = store.readQuizProgress();
    assert.equal(defaultProgress.version, 1);
    const progressPayload = {
      version: 1,
      entries: {
        'q-demo': {
          quiz_id: 'q-demo',
          current_index: 1,
          answers: { q1: { chosen_index: 0, used_hint: false } },
          revealed_hints: [],
          words_looked_up: [],
          started_at: '2026-12-06T01:00:00Z',
          updated_at: '2026-12-06T01:01:00Z',
        },
      },
    };
    store.writeQuizProgress(progressPayload);
    assert.deepEqual(store.readQuizProgress(), progressPayload);

    // Page analysis cache read/write round-trip
    const defaultPageCache = store.readPageAnalysisCache();
    assert.equal(defaultPageCache.version, 1);
    const pageCachePayload = {
      version: 1,
      entries: {
        'model|abcd1234': {
          id: 'b0',
          translation_zh: '波特五力模型',
          phrases: [{ text: "Porter's Five Forces", meaning_zh: '波特五力模型' }],
          words: [],
        },
      },
    };
    store.writePageAnalysisCache(pageCachePayload);
    assert.deepEqual(store.readPageAnalysisCache(), pageCachePayload);

    // listResults sorts by finished_at descending across different quiz_ids
    store.saveQuizResult('z-quiz_20261206_010000.json', {
      quiz_id: 'z-quiz',
      title: 'Z',
      subject: 'ICT',
      finished_at: '2026-12-06T01:00:00Z',
      score: 1,
      total: 2,
      percent: 50,
      answers: [],
      words_looked_up: [],
    });
    store.saveQuizResult('a-quiz_20261206_020000.json', {
      quiz_id: 'a-quiz',
      title: 'A',
      subject: 'ICT',
      finished_at: '2026-12-06T02:00:00Z',
      score: 2,
      total: 2,
      percent: 100,
      answers: [],
      words_looked_up: [],
    });
    const listedResults = store.listResults();
    assert.equal(listedResults.length, 2);
    assert.equal(listedResults[0].quiz_id, 'a-quiz');
    assert.equal(listedResults[1].quiz_id, 'z-quiz');
  } finally {
    await store.close();
    if (prevEnv === undefined) {
      delete process.env.STUDYHUB_DATA_DIR;
    } else {
      process.env.STUDYHUB_DATA_DIR = prevEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Drag-select lookup lifecycle guards against hover overwrite and mid-drag listener teardown', () => {
  const appSrc = fs.readFileSync(path.join(rootDir, 'src', 'App.tsx'), 'utf-8');
  const interactiveSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'InteractiveText.tsx'),
    'utf-8',
  );

  assert.match(appSrc, /shouldIgnoreHoverLookup\(/);
  assert.match(appSrc, /isPinnedLookupOpen/);
  assert.doesNotMatch(
    interactiveSrc,
    /window\.removeEventListener\('mouseup',\s*handleWindowMouseUp\)[\s\S]{0,400}\[[^\]]*onWordClick[^\]]*\]/,
    'Window drag listener effect must not depend on onWordClick or teardown mid-drag sessions on parent re-renders',
  );
});

test('Android QR scanner and LAN sync contracts avoid crashing barcode plugin and enable cleartext HTTP', () => {
  const cargoToml = fs.readFileSync(path.join(rootDir, 'src-tauri', 'Cargo.toml'), 'utf-8');
  const syncRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'sync.rs'), 'utf-8');
  const releaseYml = fs.readFileSync(
    path.join(rootDir, '.github', 'workflows', 'release-windows.yml'),
    'utf-8',
  );
  const androidPatchPy = fs.readFileSync(
    path.join(rootDir, 'scripts', 'patch-android-project.py'),
    'utf-8',
  );
  const indexCss = fs.readFileSync(path.join(rootDir, 'src', 'index.css'), 'utf-8');

  assert.doesNotMatch(cargoToml, /tauri-plugin-barcode-scanner/);
  assert.match(syncRs, /\.no_proxy\(\)/);
  assert.match(syncRs, /build_sync_package_gz/);
  assert.match(syncRs, /import_sync_package_bytes/);
  assert.match(syncRs, /TcpStream::connect_timeout/);
  assert.match(releaseYml, /scripts\/patch-android-project\.py/);
  assert.match(androidPatchPy, /\$\{usesCleartextTraffic\}/);
  assert.match(androidPatchPy, /android\.media\.action\.IMAGE_CAPTURE/);
  assert.match(androidPatchPy, /onPermissionRequest/);
  assert.match(androidPatchPy, /WindowInsetsCompat/);
  assert.match(androidPatchPy, /setOnApplyWindowInsetsListener/);
  assert.match(androidPatchPy, /displayCutout/);
  assert.match(androidPatchPy, /StudyHubAndroidBridge/);
  assert.match(androidPatchPy, /JavascriptInterface/);
  assert.match(androidPatchPy, /webView\.settings\.mediaPlaybackRequiresUserGesture\s*=\s*false/);
  assert.match(indexCss, /@layer utilities\s*\{[\s\S]*\.safe-top[\s\S]*\.safe-bottom[\s\S]*\}/);
  assert.match(indexCss, /--panelo-bg:\s*#f7f7f8/);
  assert.match(indexCss, /\.panelo-hatch/);
  assert.equal(
    fs.existsSync(path.join(rootDir, 'src', 'components', 'ui', 'PaneloPrimitives.tsx')),
    true,
    'PaneloPrimitives.tsx must exist',
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, 'src', 'components', 'ui', 'StudyHubLogo.tsx')),
    true,
    'StudyHubLogo.tsx must exist',
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, 'public', 'logo.svg')),
    true,
    'public/logo.svg must exist',
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, 'assets', 'icon-manifest.json')),
    true,
    'assets/icon-manifest.json must exist',
  );
  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf-8');
  assert.match(indexHtml, /href="\/logo\.svg"/);
  const appSrc = fs.readFileSync(path.join(rootDir, 'src', 'App.tsx'), 'utf-8');
  assert.match(appSrc, /lockDesktopReviewViewport/);
  assert.match(appSrc, /<StudyHubLogo/);
  assert.match(appSrc, /onGenerateSynonymCard/);
  const modelsRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'models.rs'), 'utf-8');
  assert.match(modelsRs, /pub synonym_card: Option<VocabSynonymCardCache>/);
  const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'lib.rs'), 'utf-8');
  assert.match(libRs, /generate_synonym_card_cmd/);
  const serverTs = fs.readFileSync(path.join(rootDir, 'server.ts'), 'utf-8');
  assert.match(serverTs, /\/api\/dict\/synonym-card/);
  const reviewViewTsx = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'ReviewView.tsx'),
    'utf-8',
  );
  assert.match(reviewViewTsx, /data-testid="synonym-review-card"/);
  const popoverSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'WordLookupPopover.tsx'),
    'utf-8',
  );
  assert.doesNotMatch(popoverSrc, /已纠错/);
  assert.match(syncRs, /chosen_syn_card/);
  assert.match(releaseYml, /icon assets\/icon-manifest\.json/);
  assert.match(releaseYml, /--ks-pass "env:KEYSTORE_PW"/);
  assert.doesNotMatch(releaseYml, /--ks-pass "pass:\$\{KEYSTORE_PW\}"/);
  assert.equal(
    fs.existsSync(path.join(rootDir, 'src', 'components', 'SpeakingLabView.tsx')),
    true,
    'SpeakingLabView.tsx must exist',
  );
  assert.match(libRs, /get_speaking_bank/);
  assert.match(libRs, /save_speaking_bank/);
  assert.match(libRs, /coach_speaking_cmd/);
  assert.match(libRs, /generate_speaking_drills_cmd/);
  assert.match(libRs, /check_grammar_sentence_cmd/);
  assert.match(libRs, /generate_grammar_drills_cmd/);
  assert.match(serverTs, /\/api\/speaking\/coach/);
  assert.match(serverTs, /\/api\/speaking\/generate-drills/);
  assert.match(serverTs, /\/api\/grammar\/check/);
  assert.match(serverTs, /\/api\/grammar\/drills/);
  assert.match(androidPatchPy, /RECORD_AUDIO/);
  assert.match(androidPatchPy, /RESOURCE_AUDIO_CAPTURE/);
  assert.match(syncRs, /merge_speaking_bank_values/);
  assert.match(syncRs, /grammar_progress/);
  const studioTsx = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'grammar', 'GrammarLessonStudio.tsx'),
    'utf-8',
  );
  assert.match(studioTsx, /data-testid="grammar-lesson-studio"/);
});

test('Incremental cache IPC commands, compact storage index, and desktop on-demand hydration contracts hold', () => {
  const apiSrc = fs.readFileSync(path.join(rootDir, 'src', 'api', 'studyhubApi.ts'), 'utf-8');
  const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'lib.rs'), 'utf-8');
  const storageRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'storage.rs'), 'utf-8');
  const appSrc = fs.readFileSync(path.join(rootDir, 'src', 'App.tsx'), 'utf-8');

  const incrementalCmds = [
    'lookup_translation_cache_keys',
    'upsert_translation_cache_entries',
    'delete_translation_cache_keys',
    'delete_translation_cache_by_word',
    'get_translation_cache_aliases',
    'get_page_analysis_cache_entries',
    'upsert_page_analysis_cache_entries',
    'delete_page_analysis_cache_entry',
  ];
  for (const cmd of incrementalCmds) {
    assert.ok(apiSrc.includes(`'${cmd}'`), `studyhubApi.ts must wrap ${cmd}`);
    // Ensure command is defined without desktop-only #[cfg] guard right above it
    const cmdDefMatch = libRs.match(new RegExp(`([^\\n]{0,120}\\n)?#\\[tauri::command\\]\\s*(?:async\\s+)?fn\\s+${cmd}\\b`));
    assert.ok(cmdDefMatch, `lib.rs must define #[tauri::command] fn ${cmd}`);
    assert.doesNotMatch(
      cmdDefMatch[0],
      /target_os\s*=\s*"android"/,
      `Incremental cache command ${cmd} must be cross-platform (not desktop-only)`,
    );
  }

  assert.match(storageRs, /TRANSLATION_CACHE_MAX_ENTRIES:\s*usize\s*=\s*1_000_000/);
  assert.match(storageRs, /PAGE_ANALYSIS_CACHE_MAX_ENTRIES:\s*usize\s*=\s*200_000/);
  assert.match(storageRs, /Mutex<CacheIndex>/);
  assert.match(storageRs, /serde_json::to_string\(&payload\)/);

  assert.match(appSrc, /localStorage\.removeItem\(LEGACY_TRANSLATION_CACHE_KEY\)/);
  assert.match(appSrc, /localStorage\.removeItem\(LEGACY_PAGE_ANALYSIS_CACHE_KEY\)/);
  assert.match(appSrc, /getTranslationCacheAliases/);
  assert.match(appSrc, /lookupTranslationCacheKeys/);
  assert.match(appSrc, /getPageAnalysisCacheEntries/);
  assert.match(appSrc, /upsertTranslationCacheEntries/);
  assert.match(appSrc, /upsertPageAnalysisCacheEntries/);
});
