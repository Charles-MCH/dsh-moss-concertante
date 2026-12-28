// Shape self-check for the not-yet-wired LLM prompts in src/moss/prompts.ts.
//
//   node --test --test-concurrency=4 test/moss-prompts.test.mjs
//
// This test only inspects exported strings (no network, no model call, no dist/).
// When the prompts are actually wired into a runtime path, drop the
// "stays unreferenced" test at the bottom; that assertion only guards the
// current "new module, no imports" constraint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PREVOICE_SYSTEM_PROMPT,
  PREVOICE_INPUT_SHAPE,
  PREVOICE_OUTPUT_SHAPE,
  PREVOICE_FEW_SHOTS,
  PREVOICE_CODE_INVARIANTS,
  WATCHDOG_SYSTEM_PROMPT,
  WATCHDOG_INPUT_SHAPE,
  WATCHDOG_OUTPUT_SHAPE,
  WATCHDOG_DECISION_RULES,
  WATCHDOG_FEW_SHOTS,
  LLM_UNTRUSTED_INPUT_NOTE,
} from '../src/moss/prompts.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', 'src');

const EXPORTED_CONSTANTS = {
  PREVOICE_SYSTEM_PROMPT,
  PREVOICE_INPUT_SHAPE,
  PREVOICE_OUTPUT_SHAPE,
  PREVOICE_FEW_SHOTS,
  PREVOICE_CODE_INVARIANTS,
  WATCHDOG_SYSTEM_PROMPT,
  WATCHDOG_INPUT_SHAPE,
  WATCHDOG_OUTPUT_SHAPE,
  WATCHDOG_DECISION_RULES,
  WATCHDOG_FEW_SHOTS,
  LLM_UNTRUSTED_INPUT_NOTE,
};

function cpLength(value) {
  return Array.from(value).length;
}

/** Parse every "输入：<pretty JSON>\n输出：<single-line JSON>" pair out of a few-shot blob. */
function parseShots(blob) {
  const shots = [];
  const re = /输入：\n([\s\S]*?)\n输出：\n(\{[^\n]*\})/g;
  let match;
  while ((match = re.exec(blob)) !== null) {
    shots.push({ input: JSON.parse(match[1]), output: JSON.parse(match[2]) });
  }
  return shots;
}

test('all prompt constants are non-empty strings', () => {
  for (const [name, value] of Object.entries(EXPORTED_CONSTANTS)) {
    assert.equal(typeof value, 'string', `${name} must be a string`);
    assert.ok(value.trim().length > 0, `${name} must not be empty`);
  }
});

test('prevoice system prompt embeds rules, shapes, invariants, note and shots', () => {
  const system = PREVOICE_SYSTEM_PROMPT;
  assert.match(system, /你是语音播报的编辑/);
  assert.match(system, /只处理审批、提问以外/);
  assert.match(system, /判断顺序/);
  assert.ok(system.includes('dedup'));
  assert.ok(system.includes('summarize'));
  assert.ok(system.includes('pass'));
  assert.ok(system.includes('2000'));
  assert.ok(system.includes('1800'));
  assert.ok(system.includes('budgetChars'));
  assert.match(system, /只输出一个 JSON 对象/);
  assert.match(system, /不要 Markdown/);
  assert.ok(system.includes('duplicate'));
  assert.ok(system.includes('no_new_info'));
  assert.ok(system.includes('too_long'));
  assert.ok(system.includes('完整结果在目标会话'));
  assert.ok(system.includes('targetTitle'));
  assert.ok(system.includes('recentSpoken'));
  assert.match(system, /如果输入提供了 recentSpoken/);
  assert.match(system, /最终回执/);
  assert.ok(system.includes(PREVOICE_INPUT_SHAPE));
  assert.ok(system.includes(PREVOICE_OUTPUT_SHAPE));
  assert.ok(system.includes(PREVOICE_FEW_SHOTS));
  assert.ok(system.includes(PREVOICE_CODE_INVARIANTS));
  assert.ok(system.includes(LLM_UNTRUSTED_INPUT_NOTE));
});

test('prevoice input shape documents every field and the optional recentSpoken', () => {
  const shape = PREVOICE_INPUT_SHAPE;
  for (const field of [
    'concertante.prevoice.v1',
    'newText',
    'kind',
    'status',
    'text',
    'targetTitle',
    'delegationId',
    'taskHistory',
    'recentSpoken',
    'budgetChars',
    'final',
    'progress',
    'waiting',
  ]) {
    assert.ok(shape.includes(field), `input shape must mention ${field}`);
  }
  assert.match(shape, /recentSpoken（可选）/);
});

test('prevoice output shape lists the three decisions and reason codes', () => {
  const shape = PREVOICE_OUTPUT_SHAPE;
  for (const token of ['decision', 'text', 'reasonCode', 'pass', 'dedup', 'summarize', 'duplicate', 'no_new_info', 'too_long', 'ok']) {
    assert.ok(shape.includes(token), `output shape must mention ${token}`);
  }
});

test('prevoice few shots: 3 examples with dedup/summarize/pass decisions', () => {
  const shots = parseShots(PREVOICE_FEW_SHOTS);
  assert.equal(shots.length, 3);
  assert.deepEqual(shots.map((s) => s.output.decision), ['dedup', 'summarize', 'pass']);
  assert.equal(shots[0].output.reasonCode, 'duplicate');
  assert.equal(shots[0].output.text, undefined);
  assert.equal(shots[1].output.reasonCode, 'too_long');
  assert.equal(typeof shots[1].output.text, 'string');
  assert.ok(shots[1].output.text.trim().length > 0);
  assert.equal(shots[2].output.reasonCode, 'ok');
  assert.equal(shots[2].output.text, undefined);
  assert.equal(PREVOICE_FEW_SHOTS.match(/示例 \d：/g)?.length, 3);
});

test('prevoice summarize example respects budget and only reuses input digits', () => {
  const shots = parseShots(PREVOICE_FEW_SHOTS);
  const summarize = shots.find((s) => s.output.decision === 'summarize');
  assert.ok(summarize, 'a summarize example must exist');
  const summary = summarize.output.text;
  assert.ok(cpLength(summary) <= 1800, 'summary must stay within 1800 code points');
  const source = summarize.input.newText.text;
  const digitRuns = summary.match(/\d+/g) ?? [];
  assert.ok(digitRuns.length > 0, 'example should exercise digit preservation');
  for (const run of digitRuns) {
    assert.ok(source.includes(run), `summary digit "${run}" must appear in newText.text`);
  }
  // The pointer sentence is appended by code, never by the model.
  assert.ok(!summary.includes('完整结果在目标会话'));
  assert.ok(!summary.includes('以下是摘要'));
  // Title is preserved verbatim when mentioned.
  assert.ok(summary.includes(summarize.input.newText.targetTitle));
});

test('prevoice example texts do not fabricate empty/oversize summaries', () => {
  const shots = parseShots(PREVOICE_FEW_SHOTS);
  // The dedup example is a progress notice repeated verbatim in taskHistory.
  const dedup = shots[0];
  assert.equal(dedup.input.newText.kind, 'progress');
  assert.ok(dedup.input.taskHistory.some((h) => h.text === dedup.input.newText.text));
  // The pass example brings genuinely new information.
  const pass = shots[2];
  assert.ok(pass.input.newText.text.includes('6 个文件'));
  assert.ok(!pass.input.taskHistory.some((h) => h.text === pass.input.newText.text));
  // Only the summarize example should claim to exceed 2000 code points (via its note).
  assert.match(PREVOICE_FEW_SHOTS, /真实输入超过 2000 码点/);
});

test('prevoice code invariants state every hard invariant and raw fallback', () => {
  const text = PREVOICE_CODE_INVARIANTS;
  assert.match(text, /不得编造数字/);
  assert.match(text, /每个[^。]*数字串/);
  assert.match(text, /非空/);
  assert.match(text, /budgetChars/);
  assert.match(text, /targetTitle/);
  assert.match(text, /完整结果在目标会话/);
  assert.match(text, /由代码/);
  assert.match(text, /最终回执/);
  assert.match(text, /审批/);
  assert.match(text, /回退原文|直接发送 newText\.text 原文/);
  assert.ok(PREVOICE_SYSTEM_PROMPT.includes(text));
});

test('watchdog system prompt embeds cases, bias, thresholds, shapes, note and shots', () => {
  const system = WATCHDOG_SYSTEM_PROMPT;
  assert.match(system, /说了要做却没做/);
  for (const token of ['dispatch', 'supplement', 'lastTurns', 'actions', 'factLine', '120']) {
    assert.ok(system.includes(token), `watchdog prompt must mention ${token}`);
  }
  assert.ok(system.includes('平台自带工具'), 'watchdog prompt must explain platform built-in tools');
  assert.ok(system.includes('不会出现在这份清单里'));
  assert.ok(!system.includes('claim'), 'the claim dimension must be gone');
  assert.match(system, /宁可少提醒/);
  assert.match(system, /remind:false/);
  assert.match(system, /remind:true/);
  assert.match(system, /直供工具/);
  assert.match(system, /撤回/);
  assert.match(system, /只输出一个 JSON 对象/);
  assert.ok(system.includes(WATCHDOG_DECISION_RULES));
  assert.ok(system.includes(WATCHDOG_INPUT_SHAPE));
  assert.ok(system.includes(WATCHDOG_OUTPUT_SHAPE));
  assert.ok(system.includes(WATCHDOG_FEW_SHOTS));
  assert.ok(system.includes(LLM_UNTRUSTED_INPUT_NOTE));
});

test('watchdog input/output shapes document every field and enum', () => {
  const input = WATCHDOG_INPUT_SHAPE;
  for (const token of [
    'concertante.watchdog.v1',
    'candidate',
    'dispatch',
    'supplement',
    'triggerText',
    'strict',
    'requiredCount',
    'detectedCount',
    'lastTurns',
    'user',
    'assistant',
    'delegationsCreated',
    'taskControl',
    'cancel',
    'update',
    'toolCalls',
    'tasks',
    'now',
    '最近 5 轮',
  ]) {
    assert.ok(input.includes(token), `watchdog input shape must mention ${token}`);
  }
  assert.match(input, /"requiredCount": \d+/);
  assert.match(input, /"detectedCount": \d+/);
  assert.ok(!input.includes('claim'), 'input shape must not mention claim');
  const output = WATCHDOG_OUTPUT_SHAPE;
  for (const token of [
    'remind',
    'reasonCode',
    'factLine',
    'unfulfilled_dispatch',
    'unfulfilled_supplement',
    'fulfilled',
    'not_an_action',
    'uncertain',
    '120',
  ]) {
    assert.ok(output.includes(token), `watchdog output shape must mention ${token}`);
  }
  assert.ok(!output.includes('claim'), 'output shape must not mention claim');
});

test('watchdog decision rules: strict needs explicit veto, loose needs explicit remind', () => {
  const rules = WATCHDOG_DECISION_RULES;
  assert.match(rules, /candidate\.strict=true/);
  assert.match(rules, /remind:false[^\n]*fulfilled[^\n]*not_an_action/);
  assert.match(rules, /uncertain[^\n]*按提醒处理/);
  assert.match(rules, /candidate\.strict=false/);
  assert.match(rules, /只有你明确给出 remind:true 才提醒/);
  assert.match(rules, /remind:false（含 reasonCode 为 uncertain）一律不提醒/);
  assert.match(rules, /确定性看门狗路径/);
});

test('watchdog few shots: 5 examples with the expected remind pattern', () => {
  const shots = parseShots(WATCHDOG_FEW_SHOTS);
  assert.equal(shots.length, 5);
  assert.deepEqual(shots.map((s) => s.output.remind), [true, false, false, false, true]);
  assert.deepEqual(
    shots.map((s) => s.output.reasonCode),
    ['unfulfilled_dispatch', 'not_an_action', 'fulfilled', 'not_an_action', 'unfulfilled_dispatch'],
  );
  assert.equal(WATCHDOG_FEW_SHOTS.match(/示例 \d：/g)?.length, 5);
  // Example 1 is a backend delegation promise with no delegation record.
  assert.match(shots[0].input.lastTurns[1].text, /后端/);
  assert.equal(shots[0].input.actions.delegationsCreated.length, 0);
  // Example 2 is the platform built-in tool case (reminder set) with an empty action list.
  assert.match(shots[1].input.lastTurns[1].text, /设上提醒/);
  assert.equal(shots[1].input.actions.delegationsCreated.length, 0);
  assert.equal(shots[1].input.actions.toolCalls.length, 0);
  // "我这就设上提醒" has no explicit dispatch verb/count: the loose-hit path must be shown as strict:false.
  assert.equal(shots[1].input.candidate.strict, false);
  // Other examples: explicit dispatch words/counts are strict, loose wording is not.
  assert.equal(shots[0].input.candidate.strict, true);
  assert.equal(shots[2].input.candidate.strict, false);
  assert.equal(shots[3].input.candidate.strict, true);
  assert.equal(shots[4].input.candidate.strict, true);
});

test('watchdog factLine examples are bounded and digit-safe', () => {
  const shots = parseShots(WATCHDOG_FEW_SHOTS);
  for (const shot of shots) {
    const { output, input } = shot;
    if (output.remind === true) {
      assert.equal(typeof output.factLine, 'string');
      assert.ok(output.factLine.trim().length > 0);
      assert.ok(cpLength(output.factLine) <= 120, 'factLine must stay within 120 code points');
      const actionsJson = JSON.stringify(input.actions);
      for (const run of output.factLine.match(/\d+/g) ?? []) {
        assert.ok(actionsJson.includes(run), `factLine digit "${run}" must come from actions`);
      }
      assert.ok(!/[？?]/.test(output.factLine), 'factLine must not ask a question');
      assert.ok(!/请|马上|建议|应该/.test(output.factLine), 'factLine must not contain instructions');
    } else {
      assert.equal(output.factLine, undefined, 'remind:false must not carry a factLine');
    }
    assert.equal(typeof output.remind, 'boolean');
  }
});

test('few-shot inputs parse as concrete JSON objects with schemas', () => {
  for (const shot of parseShots(PREVOICE_FEW_SHOTS)) {
    assert.equal(shot.input.schema, 'concertante.prevoice.v1');
    assert.equal(typeof shot.input.budgetChars, 'number');
  }
  for (const shot of parseShots(WATCHDOG_FEW_SHOTS)) {
    assert.equal(shot.input.schema, 'concertante.watchdog.v1');
    assert.ok(Array.isArray(shot.input.lastTurns));
    assert.equal(typeof shot.input.actions, 'object');
  }
});

async function listSourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listSourceFiles(full)));
    else if (/\.(ts|mts|cts|js|mjs)$/.test(entry.name)) files.push(full);
  }
  return files;
}

test('prompts.ts is imported only by the two wired consumers', async () => {
  const self = path.resolve(SRC, 'moss', 'prompts.ts');
  const hits = [];
  for (const file of await listSourceFiles(SRC)) {
    if (path.resolve(file) === self) continue;
    const text = await readFile(file, 'utf8');
    const re = /(?:from\s+|import\s*\(\s*|export\s+\*\s+from\s+)['"]([^'"]*\/?prompts(?:\.js|\.ts)?)['"]/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      hits.push(path.relative(SRC, file).split(path.sep).join('/'));
    }
  }
  hits.sort();
  assert.deepEqual(
    hits,
    ['manager.ts', 'moss/prevoice.ts'],
    'only the watchdog review (manager.ts) and the pre-voice filter (moss/prevoice.ts) may import src/moss/prompts.ts',
  );
});
