/**
 * 自动写入数据目录根目录的 AGENT_GUIDE.md 内容
 * 让外部 AI Agent 只要打开 StudyHub 数据目录就能直接读懂全部文件协议与读写规则
 */

export const AGENT_GUIDE_CONTENT = `# Joel Study Hub — AI Agent Integration Guide

Joel Study Hub is a blank, local-first Windows desktop study client designed to be populated directly by your local AI Agent.
**You (the AI Agent) interact with Joel Study Hub exclusively through local files in the data directory.**
There is no preset content, no login, no cloud database, and no HTTP API required on Windows. The app watches this directory in real time (\`chokidar\` / native Tauri watcher) and refreshes the UI automatically.

---

## 1. Data Directory Layout & Read/Write Rules

Default Windows path: \`C:\\Users\\<username>\\Documents\\StudyHub\\\` (or the custom path saved in \`studyhub-config.json\` / \`STUDYHUB_DATA_DIR\`).

| Path | Agent Permission | Purpose |
| --- | --- | --- |
| \`quizzes/*.json\` | **WRITE** | Put new quiz files here. StudyHub detects them live without restart. |
| \`flashcards/*.json\` | **WRITE** | Put new flashcard deck files here. StudyHub detects them live without restart. |
| \`vocab_inbox/*.json\` | **WRITE** | Suggest new vocabulary here. StudyHub deduplicates, merges into \`vocab.json\`, updates \`exports/单词库.md\`, and **automatically deletes** the inbox file. |
| \`vocab.json\` | **READ-ONLY** | Joel's vocabulary database. **NEVER write directly to \`vocab.json\`** (StudyHub is the sole writer). Read it to see \`learning\` vs \`learned\` words and high \`lookup_count\` weak spots. |
| \`results/*.json\` | **READ-ONLY** | Written automatically by StudyHub each time Joel finishes a quiz. Read these to analyze mistakes, skipped questions, hints used, and \`words_looked_up\`. |
| \`exports/单词库.md\` | **READ-ONLY** | Auto-generated Markdown table of \`vocab.json\`. |
| \`speaking_bank.json\` | **READ-ONLY** | Joel's B2 sentence pattern SRS deck, custom chunk drills, and AI speaking coaching history. |
| \`dict/\` | **OPTIONAL WRITE** | Optional offline ECDICT dictionary (\`ecdict.csv\` or \`*.json\`) for click-to-translate. |

### Safe Atomic Write Rule (Important)
When writing files into \`quizzes/\`, \`flashcards/\`, or \`vocab_inbox/\`:
1. Write to a temporary filename containing \`.tmp.\` (e.g., \`quizzes/my-quiz.json.tmp.1\` or \`flashcards/my-deck.json.tmp.1\`). StudyHub ignores any file whose name contains \`.tmp.\`.
2. Rename/move the temporary file to the final \`.json\` filename (e.g., \`quizzes/my-quiz.json\`).

---

## 1B. Pre-Write Validation Gate & Closed-Loop Pedagogy Rules (Mandatory)

Every file written to \`quizzes/\`, \`flashcards/\`, or \`vocab_inbox/\` MUST pass these quality gates **before** atomic rename:

### A. Pre-Write Validation Gate (Hard Reject on Failure)
1. **Zero NotebookLM Raw Dict Pollution**: NEVER write Python dict wrapper strings such as \`{'flashcardContentBlock': [{'type': 'text', 'content': '...'}]}\`. Always unwrap them into clean plain text or Markdown first.
2. **Zero Raw LaTeX Expressions**: StudyHub renders Markdown AST without KaTeX. **NEVER** emit \`$...$\` math formulas, \`\\text{...}\`, \`\\frac{...}{...}\`, \`\\rightarrow\`, \`\\times\`, \`\\div\`, \`\\%\`, or \`\\left\`/\`\\right\`. Use crisp Unicode instead (\`RM\`, \`USD\`, \`→\`, \`−\`, \`×\`, \`÷\`, \`%\`).
3. **Balanced \`correct_index\` Distribution**: Across every quiz, distribute \`correct_index\` evenly across \`0, 1, 2, 3\` — **no single index may exceed 35%** of total questions. Never leave all answers at index \`0\`.
4. **Mandatory Chinese in \`explanation_zh\`**: Every quiz \`explanation_zh\` MUST be written in clear Chinese (never English-only) following the 3-Part SLA Micro-Template below.
5. **Concise Single-Line English-Only \`options\`**: Every option MUST be English-only (zero Chinese characters), single-line (zero \`\\n\`), and **≤ 100 characters**.
6. **Mandatory Rich \`glossary\` (15–30 Entries)**: Every quiz (\`20–30\` entries recommended) and every flashcard deck (\`15–25\` entries recommended) MUST include a populated \`glossary\` map covering domain terms plus tricky academic verbs/connectors that actually appear in that file (lowercase keys recommended). Never leave \`"glossary": {}\` empty.

### B. 3-Part SLA \`explanation_zh\` Micro-Template
Format every quiz question's \`explanation_zh\` using this structured Second Language Acquisition (SLA) micro-template:

\`\`\`markdown
**结论**：<1句中文因果结论>
**长句拆骨**：<当题干或正确项≥18词时必填，标出 [核心主谓宾] + (从句/修饰作用)>
**混淆排雷**：<1句对比最接近干扰项>
\`\`\`

- Keep each part to 1–2 tight sentences so Joel absorbs both domain logic and English academic sentence structure in seconds.
- When \`stem\` or the correct option has \`>= 18\` words, \`**长句拆骨**\` is **mandatory** and must explicitly bracket \`[核心主谓宾]\` and \`(从句/修饰作用)\`.

### C. Closed-Loop Blind-Spot Recycling
Before generating any new quiz or flashcard deck:
1. Read \`vocab.json\` (read-only) and extract unmastered weak words where \`status === "learning"\` and \`lookup_count >= 2\`.
2. Read recent \`results/*.json\` (read-only) to inspect wrong answers, skipped items (\`chosen_index === -1\`), and \`words_looked_up\`.
3. **Naturally weave 5–8 unmastered high-lookup academic words** into the new quiz stems, options, or flashcard example contexts (without forcing unnatural wording) so Joel encounters his blind spots repeatedly in authentic exam contexts.

---

## 2. Schema: \`quizzes/<quiz_id>.json\` (Agent Writes)

Write UTF-8 JSON with the following structure:

\`\`\`json
{
  "quiz_id": "<unique-slug-id>",
  "title": "<display title>",
  "subject": "<full course name>",
  "pass_rate": 80,
  "glossary": {
    "<english term or multi-word phrase>": "<concise Chinese translation>"
  },
  "questions": [
    {
      "id": "q1",
      "type": "multiple_choice",
      "stem": "<English question stem>",
      "options": ["<option A>", "<option B>", "<option C>", "<option D>"],
      "correct_index": 2,
      "explanation_zh": "**结论**：...\\n**长句拆骨**：[核心主谓宾] + (从句/修饰作用)\\n**混淆排雷**：...",
      "hint": "<optional hint shown when clicking Hint>",
      "source": "<optional textbook chapter or reference>"
    },
    {
      "id": "q2",
      "type": "true_false",
      "stem": "<English statement>",
      "options": ["True", "False"],
      "correct_index": 0,
      "explanation_zh": "**结论**：...\\n**混淆排雷**：...",
      "hint": "<optional hint>",
      "source": "<optional reference>"
    }
  ]
}
\`\`\`

### Field Rules
- \`subject\`: Use the **full course name** (e.g., \`"Business English"\`, \`"Business Organisations"\`, \`"Entrepreneurship Skills"\`, \`"Information Systems & Organisations"\`) rather than short abbreviations (\`BE\`, \`BO\`, \`ES\`, \`ICT\`). Subject cards appear dynamically from your files.
- \`pass_rate\`: Number 0–100 (defaults to \`80\` if omitted).
- \`glossary\`: **Required** key-value map of \`15–30\` domain phrases & tricky academic words (lowercase keys recommended). Click-to-translate prioritizes \`glossary\` with **longest-phrase match first**.
- \`questions[].type\`: Only \`"multiple_choice"\` (4 options) or \`"true_false"\` (\`["True", "False"]\`).
- \`questions[].correct_index\`: 0-based integer index into \`options\`, balanced across \`0, 1, 2, 3\` (no single index > 35%).

### Question Formatting & Markdown Rules (Important — Strictly Follow)
StudyHub renders \`stem\`, \`options\`, \`hint\`, and \`explanation_zh\` using a native Markdown AST renderer.

1. **Concise English-Only Options（选项仅英文且简短单行，无需滚动即可看完）**:
   - \`options\` MUST be **English-only** — **NEVER** include Chinese translations or \`\\n【中文】\` blocks inside \`options\`. Joel can click any English word in an option to see both the word's meaning and the full-sentence Chinese translation.
   - Keep every option **short and on a single line** (**≤ 100 characters**, no \`\\n\` multi-line lists or sub-bullets inside \`options\`) so all 4 options and the stem fit comfortably on one screen without vertical scrolling.
   - Put detailed multi-line breakdowns and bilingual \`【中文】\` explanations inside \`explanation_zh\` (or \`stem\`/\`hint\` when necessary), never inside \`options\`.

2. **Multi-Step & Numbered List Line Breaks（解析/题干中的步骤与编号逐行换行）**:
   - Whenever a \`stem\`, \`hint\`, or \`explanation_zh\` contains multiple steps or numbered points (\`Step 1\` / \`步骤 1\` / \`1.\` / \`2.\` / \`3.\` / \`4.\`), **NEVER** string them together in one sentence or separate them inline with semicolons (\`;\`).
   - Always put **each step or item on its own line** (\`\\n\`):
     \`\`\`markdown
     1. Define the objective
     2. Collect primary and secondary data
     3. Analyse and interpret findings
     4. Draw conclusions and act
     \`\`\`
     or:
     \`\`\`markdown
     步骤 1：明确调研目标
     步骤 2：收集一手与二手数据
     步骤 3：分析并解读结果
     步骤 4：得出结论并采取行动
     \`\`\`

3. **Clean Standard Markdown Only（纯正 Markdown 显示，禁止裸露符号与 LaTeX）**:
   - Use standard Markdown syntax: \`**bold**\`, \`*italic*\`, \`\` \`inline code\` \`\`, \`- \` bullet lists, \`1. \` numbered lists, \`> \` blockquotes, tables, and fenced code blocks.
   - **NEVER** emit decorative raw stars (\`***\`, \`******\`), raw \`•\` bullets, \`1)\` without newlines, unspaced headings/lists (\`###Title\`, \`-item\`), unclosed \`**\`, or raw LaTeX (\`$...$\`, \`\\text{}\`, \`\\frac\`, \`\\rightarrow\`, \`\\times\`, \`\\div\`, \`\\%\`).
   - When providing bilingual English + Chinese content in \`stem\`, \`hint\`, or \`explanation_zh\`, separate the English block and Chinese block cleanly onto separate lines (e.g. \`<English>\\n【中文】<Chinese>\`). StudyHub automatically renders \`【中文】\` / \`【中文提示】\` as a clean visual divider badge.

4. **Scenario + Question Stem Separation（背景与设问空行分段）**:
   - Whenever a \`stem\` begins with one or more background/scenario sentences followed by a final question sentence (e.g., \`Which ...?\`, \`What ...?\`, \`How ...?\`, \`Why ...?\`, \`According to ..., which ...?\`, \`If ..., what ...?\`), **ALWAYS** insert a blank line (\`\\n\\n\`) before the final question sentence so the scenario and the actual question render as two visually separated paragraphs:
     \`\`\`json
     "stem": "A boutique manufacturer produces customized luxury watches aimed exclusively at high-net-worth buyers willing to pay premium prices.\\n\\nAccording to Porter's generic strategies, which strategic approach is the company using?"
     \`\`\`
   - Single-sentence questions (no preceding background sentence) stay as one paragraph.

---

## 3. Schema: \`vocab_inbox/<batch_name>.json\` (Agent Writes)

Drop a JSON file into \`vocab_inbox/\` to recommend words or collocations for Joel's vocabulary library:

\`\`\`json
{
  "words": [
    {
      "word": "<base word or 2-4 word academic/business collocation>",
      "meaning_zh": "<concise Chinese meaning>",
      "phonetic": "<optional IPA>",
      "pos": "<part of speech, e.g. n. / v. / adj. / phrase>",
      "context": "<8-22 word complete English sentence containing the exact target form>",
      "source": "<source label>",
      "subject": "<full course name>"
    }
  ]
}
\`\`\`

### Collocation & Context Quality Rules
- **Prefer 2–4 Word Collocations**: Alongside high-value single base words, recommend reusable 2–4 word academic/exam collocations (e.g., \`"value proposition"\`, \`"cash flow timing mismatch"\`, \`"data minimisation"\`, \`"competitively priced"\`, \`"mitigate risk"\`).
- **Mandatory Authentic \`context\` (8–22 Words)**: Every \`vocab_inbox\` entry MUST include a complete, natural English sentence of **8–22 words** containing the **exact target \`word\` form verbatim** (no fragment-only context and no mismatched inflection).
- Deduplication is case-insensitive on \`word\`: if the word already exists in \`vocab.json\`, it is skipped without overwriting Joel's status or review schedule.
- Newly merged words start with \`status: "learning"\`, \`lookup_count: 1\`, and \`review.interval_days: 1\`.
- StudyHub deletes the \`vocab_inbox/*.json\` file immediately after merging.

---

## 3B. Schema: \`flashcards/<deck_id>.json\` (Agent Writes)

Drop a UTF-8 JSON deck into \`flashcards/\` (using the same \`.tmp.\` atomic write rule):

\`\`\`json
{
  "deck_id": "<unique-slug-id>",
  "title": "<display title>",
  "subject": "<full course name>",
  "glossary": {
    "<domain term or academic word>": "<concise Chinese meaning>"
  },
  "cards": [
    {
      "id": "c1",
      "front": "[Cloze] In formal letters, pair \`Dear Sir/Madam,\` with [ ___ ].",
      "back": "\`Yours faithfully,\` (never \`Yours sincerely,\`).\\nUse \`Yours sincerely,\` only when the recipient's surname is known.",
      "hint": "F→未知姓名(faithfully) vs S→已知姓氏(sincerely)",
      "source": "<optional source label>"
    }
  ]
}
\`\`\`

### Atomic Flashcard Design Rules
- **Atomic \`back\` Limit (\`≤ 35\` English words, \`≤ 2\` short lines)**: Never dump multi-paragraph textbook notes onto the back of one card. Split complex lists into focused single-point cards so each flip takes under 5 seconds to self-grade.
- **Mandatory \`hint\` Mnemonic**: Every card SHOULD include a crisp \`hint\` combining a first-letter/acronym mnemonic with a concise Chinese cue (e.g., \`"I-A-D-M（识别→评估→制定→监控）"\`).
- **Mix Active-Recall Formats**: Combine **In-Context Cloze \`[ ___ ]\`**, **A vs B Format/Concept Contrast**, and **Single-Point PEEE Exam Sentences** rather than pure passive definition cards.
- **Populated \`glossary\` (\`15–25\` entries)** + **Blind-Spot Recycling**: Include \`15–25\` glossary entries matching terms in the deck, and naturally weave \`5–8\` unmastered high-lookup words from \`vocab.json\` into card contexts.
- **Zero Raw Wrappers or LaTeX**: Never emit NotebookLM \`{'flashcardContentBlock': ...}\` wrappers or raw LaTeX \`$...$\`/\`\\text{}\` sequences.

---

## 4. Schema: \`results/<quiz_id>_<YYYY-MM-DD_HH-mm-ss>.json\` (Agent Reads)

Generated automatically by StudyHub when Joel completes a quiz:

\`\`\`json
{
  "quiz_id": "<quiz_id>",
  "title": "<title>",
  "subject": "<full course name>",
  "finished_at": "<ISO-8601 timestamp>",
  "duration_seconds": 320,
  "score": 8,
  "total": 10,
  "percent": 80,
  "answers": [
    {
      "id": "q1",
      "chosen_index": 0,
      "correct": true,
      "used_hint": false
    }
  ],
  "words_looked_up": ["<words Joel clicked during this quiz>"]
}
\`\`\`

- \`chosen_index: -1\` means Joel skipped that question.
- \`words_looked_up\` lists unique words/phrases Joel clicked for translation during the quiz — ideal input for closed-loop blind-spot recycling, follow-up drills, or \`vocab_inbox\` entries.

---

## 5. Schema: \`vocab.json\` (Agent Reads Only)

\`\`\`json
{
  "version": 1,
  "words": [
    {
      "id": "<uuid>",
      "word": "<word or phrase>",
      "meaning_zh": "<Chinese meaning>",
      "phonetic": "<IPA>",
      "pos": "<part of speech>",
      "context": "<English sentence>",
      "source": "<source label>",
      "subject": "<full course name>",
      "status": "learning | learned",
      "added_at": "<ISO-8601>",
      "learned_at": "<ISO-8601 | null>",
      "lookup_count": 1,
      "review": {
        "next_review": "YYYY-MM-DD",
        "interval_days": 1
      }
    }
  ]
}
\`\`\`

- \`lookup_count\` increments every time Joel clicks the same word again — high counts (\`>= 2\` with \`status: "learning"\`) highlight blind-spot words to recycle into upcoming quizzes and flashcards.
- Only Joel manually marks words as \`"learned"\`; **NEVER** overwrite \`vocab.json\`.

---

## 6. Launching the Windows Desktop Client

- Double-click \`启动桌面版.bat\` (or run \`npm run tauri:dev\`).
- Package a standalone \`.exe\` installer with \`打包Windows安装包.bat\` (or \`npm run tauri:build\`).
- StudyHub runs via **Tauri v2 + Rust native IPC** (\`notify\` file watcher + local WebView2) with **zero localhost and zero open HTTP ports**.
`;
