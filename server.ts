/**
 * StudyHub 本地后端与 Vite 开发/生产服务器入口
 * - 端口固定 3000，供浏览器或 Electron 窗口加载
 * - 提供本地文件读写 API 与 SSE 实时推送
 */

import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { StudyHubStorage, type StorageChangeEvent } from './server/storage.ts';
import {
  analyzePageTextWithApi,
  checkGrammarSentenceWithApi,
  coachSpeakingWithApi,
  deleteTranslationProfile,
  fetchAvailableModels,
  generateGrammarDrillsWithApi,
  generateSpeakingDrillsWithApi,
  generateSynonymCardWithApi,
  getTranslationApiStatus,
  saveTranslationConfig,
  selectTranslationProfile,
  translateWordWithApi,
} from './server/translator.ts';
import { fetchTtsAudio } from './server/tts.ts';

function readCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const PORT = Number(readCliArg('--port') || process.env.PORT || 3000);
const HOST = readCliArg('--host') || process.env.HOST || '0.0.0.0';

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const storage = new StudyHubStorage();

  app.use(express.json({ limit: '50mb' }));

  // ==================== SSE 实时推送 ====================
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const onChange = (event: StorageChangeEvent) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    storage.on('change', onChange);
    // 心跳保持连接
    const timer = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(timer);
      storage.off('change', onChange);
    });
  });

  // ==================== 状态与设置 ====================
  app.get('/api/status', (_req, res) => {
    res.json(storage.getStatus());
  });

  app.post('/api/settings/data-dir', (req, res) => {
    try {
      const { dataDir } = req.body as { dataDir?: string };
      if (!dataDir || typeof dataDir !== 'string') {
        res.status(400).json({ error: '请提供有效的数据目录路径' });
        return;
      }
      const status = storage.setDataDir(dataDir);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '修改目录失败' });
    }
  });

  // ==================== 离线词典查询与导入 ====================
  app.post('/api/dict/lookup', (req, res) => {
    const { surface, glossary, matchedGlossaryKey } = req.body as {
      surface?: string;
      glossary?: Record<string, string>;
      matchedGlossaryKey?: string;
    };
    if (!surface || typeof surface !== 'string') {
      res.status(400).json({ error: '缺少待查询单词' });
      return;
    }
    const result = storage.lookup(surface, { glossary, matchedGlossaryKey });
    res.json(result);
  });

  app.post('/api/dict/import-csv', (req, res) => {
    try {
      const { filename, content } = req.body as { filename?: string; content?: string };
      if (!content || typeof content !== 'string') {
        res.status(400).json({ error: 'CSV 内容为空' });
        return;
      }
      const status = storage.saveExternalDictCsv(filename || 'ecdict.csv', content);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '导入词典失败' });
    }
  });

  // ==================== 外部翻译模型 API 代理 ====================
  app.get('/api/translate/status', (_req, res) => {
    res.json(getTranslationApiStatus());
  });

  app.post('/api/translate/config', (req, res) => {
    try {
      const body = (req.body || {}) as {
        baseUrl?: unknown;
        apiKey?: unknown;
        clearApiKey?: unknown;
        model?: unknown;
        profileId?: unknown;
        profileName?: unknown;
        createNew?: unknown;
        reasoningEffort?: unknown;
      };
      const status = saveTranslationConfig({
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        clearApiKey: Boolean(body.clearApiKey),
        model: typeof body.model === 'string' ? body.model : '',
        profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
        profileName: typeof body.profileName === 'string' ? body.profileName : undefined,
        createNew: Boolean(body.createNew),
        reasoningEffort:
          typeof body.reasoningEffort === 'string'
            ? (body.reasoningEffort as import('./src/types/studyhub.ts').ReasoningEffortSetting)
            : undefined,
      });
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存翻译配置失败' });
    }
  });

  app.post('/api/translate/profiles/select', (req, res) => {
    try {
      const body = (req.body || {}) as { profileId?: unknown };
      const profileId = typeof body.profileId === 'string' ? body.profileId : '';
      res.json(selectTranslationProfile(profileId));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '切换模型配置失败' });
    }
  });

  app.delete('/api/translate/profiles/:id', (req, res) => {
    try {
      res.json(deleteTranslationProfile(req.params.id));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '删除模型配置失败' });
    }
  });

  app.post('/api/translate/models', async (req, res) => {
    try {
      const body = (req.body || {}) as { baseUrl?: unknown; apiKey?: unknown; profileId?: unknown };
      const result = await fetchAvailableModels({
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '侦测模型列表失败' });
    }
  });

  app.post('/api/dict/translate', async (req, res) => {
    try {
      const { surface, sentence, subject } = (req.body || {}) as {
        surface?: unknown;
        sentence?: unknown;
        subject?: unknown;
      };
      if (typeof surface !== 'string' || !surface.trim()) {
        res.status(400).json({ error: '缺少待翻译的单词或短语' });
        return;
      }
      const translated = await translateWordWithApi({
        surface,
        sentence: typeof sentence === 'string' ? sentence : '',
        subject: typeof subject === 'string' ? subject : '',
      });
      res.json(translated);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用翻译接口失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/dict/analyze-page', async (req, res) => {
    try {
      const { blocks, subject } = (req.body || {}) as {
        blocks?: unknown;
        subject?: unknown;
      };
      if (!Array.isArray(blocks) || blocks.length === 0) {
        res.status(400).json({ error: '缺少待分析的页面文本块' });
        return;
      }
      const normalizedBlocks = blocks
        .filter((b): b is { id: string; text: string } => {
          if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
          const rec = b as Record<string, unknown>;
          return typeof rec.id === 'string' && typeof rec.text === 'string';
        })
        .map((b) => ({ id: b.id, text: b.text }));
      const analyzed = await analyzePageTextWithApi({
        blocks: normalizedBlocks,
        subject: typeof subject === 'string' ? subject : '',
      });
      res.json(analyzed);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用页面预译接口失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/dict/synonym-card', async (req, res) => {
    try {
      const { word, meaning_zh, pos, context, subject, existing_synonyms } = (req.body ||
        {}) as {
        word?: unknown;
        meaning_zh?: unknown;
        pos?: unknown;
        context?: unknown;
        subject?: unknown;
        existing_synonyms?: unknown;
      };
      if (typeof word !== 'string' || !word.trim()) {
        res.status(400).json({ error: '缺少待生成同义词卡的英文单词' });
        return;
      }
      const card = await generateSynonymCardWithApi({
        word,
        meaning_zh: typeof meaning_zh === 'string' ? meaning_zh : undefined,
        pos: typeof pos === 'string' ? pos : undefined,
        context: typeof context === 'string' ? context : undefined,
        subject: typeof subject === 'string' ? subject : undefined,
        existing_synonyms: Array.isArray(existing_synonyms)
          ? existing_synonyms.filter((s): s is string => typeof s === 'string')
          : undefined,
      });
      res.json(card);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用同义词卡生成接口失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/tts', async (req, res) => {
    try {
      const { text, accent, provider, voice } = (req.body || {}) as {
        text?: unknown;
        accent?: unknown;
        provider?: unknown;
        voice?: unknown;
      };
      if (typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: '缺少待朗读的英文单词' });
        return;
      }
      const audio = await fetchTtsAudio({
        text,
        accent: accent === 'en-GB' ? 'en-GB' : 'en-US',
        provider: provider === 'youdao' ? 'youdao' : 'edge',
        voice: typeof voice === 'string' ? voice : undefined,
      });
      res.json(audio);
    } catch (err) {
      const message = err instanceof Error ? err.message : '获取词典发音失败';
      const statusCode = message.includes('缺少') ? 400 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  // ==================== 单词库 CRUD 与导出 ====================
  app.get('/api/vocab', (_req, res) => {
    res.json(storage.readVocabFile());
  });

  app.post('/api/vocab', (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body.word !== 'string' || !body.word.trim()) {
        res.status(400).json({ error: '单词不能为空' });
        return;
      }
      const result = storage.addVocab({
        word: body.word,
        meaning_zh: typeof body.meaning_zh === 'string' ? body.meaning_zh : '',
        phonetic: typeof body.phonetic === 'string' ? body.phonetic : '',
        pos: typeof body.pos === 'string' ? body.pos : '',
        context: typeof body.context === 'string' ? body.context : '',
        source: typeof body.source === 'string' ? body.source : '',
        subject: typeof body.subject === 'string' ? body.subject : '其他',
        ai_cache:
          body.ai_cache && typeof body.ai_cache === 'object' && !Array.isArray(body.ai_cache)
            ? body.ai_cache
            : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存单词失败' });
    }
  });

  app.patch('/api/vocab/:id', (req, res) => {
    try {
      const { id } = req.params;
      const updated = storage.updateVocab(id, req.body || {});
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '更新单词失败' });
    }
  });

  app.delete('/api/vocab/:id', (req, res) => {
    try {
      const { id } = req.params;
      const updated = storage.deleteVocab(id);
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '删除单词失败' });
    }
  });

  app.post('/api/vocab/review/:id', (req, res) => {
    try {
      const { id } = req.params;
      const { remembered } = req.body as { remembered?: boolean };
      const updated = storage.recordReview(id, Boolean(remembered));
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '记录复习失败' });
    }
  });

  app.get('/api/vocab/export-markdown', (_req, res) => {
    const md = storage.exportMarkdown();
    res.json({ markdown: md, path: storage.getStatus().exportPath });
  });

  app.post('/api/inbox/import', (req, res) => {
    try {
      const { filename, data } = req.body as { filename?: string; data?: { words: unknown[] } };
      if (!data || !Array.isArray(data.words)) {
        res.status(400).json({ error: 'vocab_inbox JSON 必须包含 words 数组' });
        return;
      }
      const result = storage.dropInboxFile(filename || 'inbox.json', data as never);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '导入 vocab_inbox 失败' });
    }
  });

  // ==================== 测验与结果 ====================
  app.get('/api/quizzes', (_req, res) => {
    res.json({ quizzes: storage.listQuizzes() });
  });

  app.get('/api/flashcards', (_req, res) => {
    res.json({ decks: storage.listFlashcards() });
  });

  app.post('/api/quizzes/import', (req, res) => {
    try {
      const { filename, quiz } = req.body;
      const saved = storage.importQuiz(filename || 'quiz.json', quiz);
      res.json({ quiz: saved, quizzes: storage.listQuizzes() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '导入测验失败' });
    }
  });

  app.get('/api/results', (_req, res) => {
    res.json({ results: storage.listResults() });
  });

  app.post('/api/results', (req, res) => {
    try {
      const { filename, result } = req.body;
      if (!filename || !result || !result.quiz_id) {
        res.status(400).json({ error: '测验结果数据不完整' });
        return;
      }
      const saved = storage.saveQuizResult(filename, result);
      res.json({ result: saved });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存测验结果失败' });
    }
  });

  app.get('/api/translation-cache', (_req, res) => {
    res.json(storage.readTranslationCache());
  });

  app.put('/api/translation-cache', (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: '缓存格式无效' });
        return;
      }
      storage.writeTranslationCache(body as Record<string, unknown>);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存翻译缓存失败' });
    }
  });

  app.get('/api/quiz-progress', (_req, res) => {
    res.json(storage.readQuizProgress());
  });

  app.put('/api/quiz-progress', (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: '测验进度格式无效' });
        return;
      }
      storage.writeQuizProgress(body as Record<string, unknown>);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存测验进度失败' });
    }
  });

  app.get('/api/page-analysis-cache', (_req, res) => {
    res.json(storage.readPageAnalysisCache());
  });

  app.put('/api/page-analysis-cache', (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: '页面预译缓存格式无效' });
        return;
      }
      storage.writePageAnalysisCache(body as Record<string, unknown>);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存页面预译缓存失败' });
    }
  });

  // ==================== B2 句构与口语工坊 ====================
  app.get('/api/speaking/bank', (_req, res) => {
    res.json(storage.readSpeakingBank());
  });

  app.put('/api/speaking/bank', (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: '句构口语数据格式无效' });
        return;
      }
      storage.writeSpeakingBank(body as Record<string, unknown>);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存句构口语数据失败' });
    }
  });

  app.post('/api/speaking/coach', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        domain?: unknown;
        situation_zh?: unknown;
        user_text?: unknown;
        framework?: unknown;
        target_words?: unknown;
      };
      if (typeof body.user_text !== 'string' || !body.user_text.trim()) {
        res.status(400).json({ error: '请先输入或说出你的英文句子' });
        return;
      }
      const evaluation = await coachSpeakingWithApi({
        domain:
          body.domain === 'daily' || body.domain === 'college' || body.domain === 'business'
            ? body.domain
            : 'business',
        situation_zh: typeof body.situation_zh === 'string' ? body.situation_zh : '',
        user_text: body.user_text,
        framework:
          body.framework === 'prep' ||
          body.framework === 'what_so_what' ||
          body.framework === 'ack_bridge'
            ? body.framework
            : undefined,
        target_words: Array.isArray(body.target_words)
          ? body.target_words.filter((w): w is string => typeof w === 'string')
          : undefined,
      });
      res.json(evaluation);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用 AI 口语语法批改失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/speaking/generate-drills', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        pillar?: unknown;
        domain?: unknown;
        target_words?: unknown;
        count?: unknown;
      };
      const result = await generateSpeakingDrillsWithApi({
        pillar: typeof body.pillar === 'string' ? (body.pillar as never) : undefined,
        domain:
          body.domain === 'daily' || body.domain === 'college' || body.domain === 'business'
            ? body.domain
            : undefined,
        target_words: Array.isArray(body.target_words)
          ? body.target_words.filter((w): w is string => typeof w === 'string')
          : undefined,
        count: typeof body.count === 'number' ? body.count : undefined,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用 AI 句骨闯关生成失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/grammar/check', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        node_id?: unknown;
        node_title?: unknown;
        rule_formula?: unknown;
        target_zh?: unknown;
        reference_en?: unknown;
        user_sentence?: unknown;
      };
      if (typeof body.user_sentence !== 'string' || !body.user_sentence.trim()) {
        res.status(400).json({ error: '请先输入你的英文造句' });
        return;
      }
      const result = await checkGrammarSentenceWithApi({
        node_id: typeof body.node_id === 'string' ? body.node_id : '',
        node_title: typeof body.node_title === 'string' ? body.node_title : '',
        rule_formula: typeof body.rule_formula === 'string' ? body.rule_formula : '',
        target_zh: typeof body.target_zh === 'string' ? body.target_zh : '',
        reference_en: typeof body.reference_en === 'string' ? body.reference_en : '',
        user_sentence: body.user_sentence,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用 AI 语法造句批改失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  app.post('/api/grammar/drills', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        node_id?: unknown;
        node_title?: unknown;
        rule_formula?: unknown;
        target_words?: unknown;
        count?: unknown;
      };
      const result = await generateGrammarDrillsWithApi({
        node_id: typeof body.node_id === 'string' ? body.node_id : 'g1_svo_core',
        node_title: typeof body.node_title === 'string' ? body.node_title : '',
        rule_formula: typeof body.rule_formula === 'string' ? body.rule_formula : '',
        target_words: Array.isArray(body.target_words)
          ? body.target_words.filter((w): w is string => typeof w === 'string')
          : undefined,
        count: typeof body.count === 'number' ? body.count : undefined,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '调用 AI 语法加练题生成失败';
      const statusCode = message.includes('尚未完成') ? 503 : 502;
      res.status(statusCode).json({ error: message });
    }
  });

  // ==================== 前端静态资源 / Vite 中间件 ====================
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(path.join(distDir, 'index.html'));

  if (isProd) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: hmrDisabled ? false : undefined,
        hmr: hmrDisabled ? false : { server: httpServer },
        watch: hmrDisabled ? null : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, HOST, () => {
    console.log(`[StudyHub] 服务已启动: http://localhost:${PORT}`);
    console.log(`[StudyHub] 数据目录: ${storage.getDataDir()}`);
  });

  const shutdown = () => {
    void storage.close().finally(() => {
      httpServer.close(() => process.exit(0));
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('[StudyHub] 启动失败:', err);
  process.exit(1);
});
