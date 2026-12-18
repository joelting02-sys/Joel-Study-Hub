import test from 'node:test';
import assert from 'node:assert/strict';
import { GRAMMAR_NODES, GRAMMAR_STAGES } from './grammarCurriculum.ts';
import {
  appendCustomGrammarDrills,
  buildGrammarHighlightParts,
  checkChoiceAnswer,
  checkFillAnswer,
  checkSpotFixAnswer,
  evaluateComposeOffline,
  getDueGrammarNodes,
  getGrammarRoadmapStats,
  pickReviewExercisesForNode,
  recordGrammarLessonCompletion,
  recordGrammarNodeReview,
} from './grammarLogic.ts';
import { createEmptySpeakingBank, mergeSpeakingBanks } from './speakingLogic.ts';

test('Grammar curriculum has 4 stages, 19 nodes, 95 valid exercises, and valid contrast rows', () => {
  assert.equal(GRAMMAR_STAGES.length, 4);
  assert.equal(GRAMMAR_NODES.length, 19);

  const nodeIds = new Set<string>();
  const exIds = new Set<string>();
  let totalExercises = 0;

  for (const node of GRAMMAR_NODES) {
    assert.ok(!nodeIds.has(node.id), `Duplicate node id: ${node.id}`);
    nodeIds.add(node.id);
    assert.ok(node.formula_slots.length >= 2, `${node.id} must have >=2 formula slots`);
    assert.equal(node.contrast_rows.length, 3, `${node.id} must have 3 contrast rows`);
    assert.equal(node.contrast_rows[0].kind, 'core');
    assert.equal(node.contrast_rows[1].kind, 'shift');
    assert.equal(node.contrast_rows[2].kind, 'pitfall');

    for (const row of node.contrast_rows) {
      assert.ok(row.sentence_en.trim().length > 0);
      assert.ok(row.note_zh.trim().length > 0);
      assert.ok(
        row.sentence_en.toLowerCase().includes(row.highlight.toLowerCase()),
        `Highlight "${row.highlight}" not found in "${row.sentence_en}" (${node.id})`,
      );
      if (row.kind === 'pitfall') {
        assert.ok((row.wrong_en || '').trim().length > 0, `Missing wrong_en in ${node.id}`);
      }
    }

    assert.equal(node.exercises.length, 5, `${node.id} must have 5 exercises`);
    totalExercises += node.exercises.length;

    for (const ex of node.exercises) {
      assert.ok(!exIds.has(ex.id), `Duplicate exercise id: ${ex.id}`);
      exIds.add(ex.id);
      assert.ok(ex.prompt_zh.trim().length > 0);
      assert.ok(ex.explanation_zh.trim().length > 0);

      if (ex.type === 'choice') {
        assert.ok(ex.sentence_en.includes('___'), `choice ${ex.id} missing ___`);
        assert.equal(new Set(ex.options).size, ex.options.length, `choice ${ex.id} has duplicate options`);
        assert.ok(ex.options.includes(ex.answer), `choice ${ex.id} options missing answer`);
      } else if (ex.type === 'fill') {
        assert.ok(ex.sentence_en.includes('___'), `fill ${ex.id} missing ___`);
        assert.ok(ex.answers.length >= 1, `fill ${ex.id} missing answers`);
      } else if (ex.type === 'spot_fix') {
        assert.ok(ex.error_index >= 0 && ex.error_index < ex.segments.length, `spot_fix ${ex.id} bad index`);
        assert.ok(ex.fix_options.includes(ex.answer), `spot_fix ${ex.id} missing answer in fix_options`);
        assert.notEqual(ex.segments[ex.error_index], ex.answer, `spot_fix ${ex.id} answer equals flawed segment`);
      } else if (ex.type === 'compose') {
        assert.ok(ex.formula_hint.trim().length > 0);
        assert.ok(ex.reference_en.trim().length > 0);
      }
    }
  }

  assert.equal(totalExercises, 95);

  const academicNodes = ['g4_postmod', 'g4_participle_adv', 'g4_academic_contrast'];
  for (let i = 0; i < academicNodes.length; i++) {
    const found = GRAMMAR_NODES.find((n) => n.id === academicNodes[i]);
    assert.ok(found, `Missing academic node ${academicNodes[i]}`);
    assert.equal(found.stage, 'stage4_clauses');
    assert.equal(found.order, 17 + i);
    const composeEx = found.exercises.find((e) => e.type === 'compose');
    assert.ok(composeEx && composeEx.type === 'compose');
    const evalRes = evaluateComposeOffline(composeEx, composeEx.reference_en);
    assert.equal(evalRes.matchedExact, true, `${found.id} reference_en did not match exact`);
    assert.equal(evalRes.matchedKeywords, true, `${found.id} reference_en missing required keywords`);
  }
});

test('Grammar exercise checkers handle contractions, spot-fix, compose offline, and highlight parts', () => {
  const beVsDo = GRAMMAR_NODES.find((n) => n.id === 'g1_be_vs_do')!;
  const choiceEx = beVsDo.exercises[0];
  assert.equal(choiceEx.type, 'choice');
  if (choiceEx.type === 'choice') {
    assert.equal(checkChoiceAnswer(choiceEx, choiceEx.answer), true);
    assert.equal(checkChoiceAnswer(choiceEx, 'am not agree'), false);
  }

  const fillEx = beVsDo.exercises[1];
  assert.equal(fillEx.type, 'fill');
  if (fillEx.type === 'fill') {
    assert.equal(checkFillAnswer(fillEx, "doesn't"), true);
    assert.equal(checkFillAnswer(fillEx, 'does not'), true);
    assert.equal(checkFillAnswer(fillEx, "don't"), false);
  }

  const spotEx = beVsDo.exercises[2];
  assert.equal(spotEx.type, 'spot_fix');
  if (spotEx.type === 'spot_fix') {
    assert.equal(checkSpotFixAnswer(spotEx, spotEx.error_index, spotEx.answer), true);
    assert.equal(checkSpotFixAnswer(spotEx, 0, spotEx.answer), false);
  }

  const composeEx = beVsDo.exercises[4];
  assert.equal(composeEx.type, 'compose');
  if (composeEx.type === 'compose') {
    const exact = evaluateComposeOffline(composeEx, "She doesn't work in the office.");
    assert.equal(exact.matchedExact, true);
    assert.equal(exact.matchedKeywords, true);
  }

  const parts = buildGrammarHighlightParts('She works at a startup.', 'works');
  assert.deepEqual(parts, [
    { text: 'She ', highlighted: false },
    { text: 'works', highlighted: true },
    { text: ' at a startup.', highlighted: false },
  ]);
});

test('Grammar SRS lifecycle schedules 1 -> 3 -> 7 -> 15 -> mastered, prioritizes missed drills, and merges banks', () => {
  let bank = createEmptySpeakingBank();
  bank = recordGrammarLessonCompletion(bank, 'g1_be_vs_do', 80, ['g1_bd_3'], '2026-12-11');
  const prog1 = bank.grammar_progress?.g1_be_vs_do;
  assert.ok(prog1);
  assert.equal(prog1.status, 'learning');
  assert.equal(prog1.review.interval_days, 1);
  assert.equal(prog1.review.next_review, '2026-12-12');
  assert.deepEqual(prog1.missed_exercise_ids, ['g1_bd_3']);

  // Not due on 2026-12-11, due on 2026-12-12
  assert.equal(getDueGrammarNodes(GRAMMAR_NODES, bank.grammar_progress, '2026-12-11').length, 0);
  const dueDec12 = getDueGrammarNodes(GRAMMAR_NODES, bank.grammar_progress, '2026-12-12');
  assert.equal(dueDec12.length, 1);
  assert.equal(dueDec12[0].id, 'g1_be_vs_do');

  // Prioritizes missed exercise id first
  const picked = pickReviewExercisesForNode(dueDec12[0], prog1, undefined, 2);
  assert.equal(picked.length, 2);
  assert.equal(picked[0].id, 'g1_bd_3');

  // Advance 1 -> 3 -> 7 -> 15 -> mastered
  bank = recordGrammarNodeReview(bank, 'g1_be_vs_do', true, '2026-12-12');
  assert.equal(bank.grammar_progress?.g1_be_vs_do?.review.interval_days, 3);
  bank = recordGrammarNodeReview(bank, 'g1_be_vs_do', true, '2026-12-15');
  assert.equal(bank.grammar_progress?.g1_be_vs_do?.review.interval_days, 7);
  bank = recordGrammarNodeReview(bank, 'g1_be_vs_do', true, '2026-12-22');
  assert.equal(bank.grammar_progress?.g1_be_vs_do?.review.interval_days, 15);
  bank = recordGrammarNodeReview(bank, 'g1_be_vs_do', true, '2027-01-06');
  assert.equal(bank.grammar_progress?.g1_be_vs_do?.status, 'mastered');

  // Append custom drills & roadmap stats
  const appended = appendCustomGrammarDrills(bank, 'g1_svo_core', [
    {
      id: 'cg-1',
      type: 'choice',
      prompt_zh: '自定义测试题',
      sentence_en: 'There ___ a meeting at 3.',
      options: ['is', 'are'],
      answer: 'is',
      explanation_zh: '单数用 is',
    },
  ]);
  assert.equal(appended.addedCount, 1);
  bank = appended.bank;

  const stats = getGrammarRoadmapStats(GRAMMAR_NODES, bank.grammar_progress, '2027-01-06');
  assert.equal(stats.totalNodes, 19);
  assert.equal(stats.startedCount, 1);
  assert.equal(stats.masteredCount, 1);
  assert.equal(stats.recommendedNodeId, 'g1_svo_core');

  const remote = recordGrammarLessonCompletion(
    createEmptySpeakingBank(),
    'g1_svo_core',
    100,
    [],
    '2026-12-11',
  );
  const merged = mergeSpeakingBanks(bank, remote);
  assert.equal(merged.grammar_progress?.g1_be_vs_do?.status, 'mastered');
  assert.equal(merged.grammar_progress?.g1_svo_core?.best_score, 100);
  assert.equal(merged.custom_grammar_drills?.g1_svo_core?.length, 1);
});
