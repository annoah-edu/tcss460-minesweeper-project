import { test } from 'node:test';
import assert from 'node:assert/strict';
// Test-only: the game service's board and solver generate real hints to check.
// The AI service code itself never imports from another service.
import { createGame, reveal } from '../../game/lib/board.js';
import { getHint } from '../../game/lib/solver.js';
import {
  createHintExplainer, isValidExplanation, mockStructured, validateStructured,
} from '../lib/hintExplainer.js';

// The same board as the solver proof test: mines at (0,0) and (0,2). The hint
// is the safe cell row 1, column 2, proved by the 1 at row 1, column 4 (which
// makes row 1, column 3 a mine) and the 1 at row 2, column 3.
function safeHint() {
  const game = createGame('beginner', { mineIndices: [0, 2] });
  reveal(game, 8, 8);
  const hint = getHint(game);
  assert.equal(hint.type, 'safe');
  return hint;
}

// Plays random games and calls check(hint) on every safe-cell hint.
function forEachRandomHint(games, check) {
  let count = 0;
  for (let run = 0; run < games; run++) {
    const game = createGame(['beginner', 'intermediate', 'expert'][run % 3]);
    reveal(game, Math.floor(game.rows / 2), Math.floor(game.cols / 2));
    while (game.status === 'playing') {
      const hint = getHint(game);
      if (hint.type !== 'safe') break;
      check(hint);
      reveal(game, hint.row, hint.col);
      count++;
    }
  }
  return count;
}

// A stand-in for the Anthropic client that records each request.
function fakeClient(reply) {
  const calls = [];
  return {
    calls,
    messages: {
      async create(request) {
        calls.push(request);
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
}

const textReply = (text, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text }] });
const jsonReply = (output, stop_reason) => textReply(JSON.stringify(output), stop_reason);
const quietLogger = { warn() {} };
// mode is passed explicitly so an AI_MODE in your shell can't change the tests.
const liveExplainer = (client) => createHintExplainer({ mode: 'live', provider: 'claude', client, logger: quietLogger });

const goodOutput = {
  explanation: 'Row 1, column 2 is safe to reveal.',
  steps: [
    'The 1 at row 1, column 4 has only one hidden neighbor left, so row 1, column 3 must be a mine.',
    'The 1 at row 2, column 3 already touches that mine, so its other hidden neighbors are safe.',
  ],
  tip: 'When a number already touches all of its mines, the rest of its hidden neighbors are safe.',
};

// ---------------------------------------------------------------- live mode

test('a valid structured reply is used, and the solver still picks the cell', async () => {
  const hint = safeHint();
  const result = await liveExplainer(fakeClient(jsonReply(goodOutput)))(hint);
  assert.equal(result.explanationSource, 'ai');
  assert.equal(result.explanation, goodOutput.explanation);
  assert.deepEqual(result.steps, goodOutput.steps);
  assert.equal(result.tip, goodOutput.tip);
  assert.equal(result.row, hint.row);
  assert.equal(result.col, hint.col);
});

test('the request asks for JSON matching the schema', async () => {
  const client = fakeClient(jsonReply(goodOutput));
  await liveExplainer(client)(safeHint());
  const { format } = client.calls[0].output_config;
  assert.equal(format.type, 'json_schema');
  assert.deepEqual(format.schema.required, ['explanation', 'steps', 'tip']);
  assert.equal(format.schema.additionalProperties, false);
});

test('the prompt contains the proof but not the hidden mine layout', async () => {
  const client = fakeClient(jsonReply(goodOutput));
  await liveExplainer(client)(safeHint());
  const prompt = client.calls[0].messages[0].content;
  assert.match(prompt, /Safe cell: row 1, column 2/);
  assert.match(prompt, /row 1, column 3 \(from the 1 at row 1, column 4\)/);
  assert.match(prompt, /Solver's explanation:/);
  // (0,0) is a mine the solver never deduced, so it must not be sent.
  assert.doesNotMatch(prompt, /row 1, column 1\b/);
});

test('falls back to the template when any field fails the safety check', async () => {
  const hint = safeHint();
  const bad = [
    { ...goodOutput, explanation: 'Click row 1, column 1. It is safe.' }, // wrong cell
    { ...goodOutput, steps: ['Row 1, column 3 is safe too.'] }, // calls the mine safe
    { ...goodOutput, steps: [...goodOutput.steps, 'And row 9, column 9 looks clear.'] }, // cell outside the proof
    { ...goodOutput, tip: 'Next time, start at row 1, column 2.' }, // the tip names a cell
    { ...goodOutput, steps: [] }, // no steps
    { explanation: goodOutput.explanation, steps: goodOutput.steps }, // missing tip
  ];
  for (const output of bad) {
    const result = await liveExplainer(fakeClient(jsonReply(output)))(hint);
    assert.equal(result.explanationSource, 'template', JSON.stringify(output));
    assert.equal(result.explanation, hint.explanation);
    assert.equal(result.steps, undefined);
  }
});

test('one field cannot finish a claim started in another', () => {
  // "...and so is" + "row 1, column 3" would read as one sentence if the fields were glued together.
  const output = { ...goodOutput, explanation: 'Row 1, column 2 is safe, and so is', steps: ['row 1, column 3.'] };
  assert.equal(validateStructured(output, safeHint()), null);
});

test('falls back to the template when the API call fails, is cut off, or returns bad JSON', async () => {
  const hint = safeHint();
  for (const reply of [new Error('timeout'), jsonReply(goodOutput, 'max_tokens'), textReply('not json')]) {
    assert.equal((await liveExplainer(fakeClient(reply))(hint)).explanationSource, 'template');
  }
});

test('without an API key, in AI_MODE=off, or for non-proof hints, nothing is called', async () => {
  const hint = safeHint();
  assert.equal((await liveExplainer(null)(hint)).explanationSource, 'template');

  const client = fakeClient(jsonReply(goodOutput));
  const off = createHintExplainer({ mode: 'off', client, logger: quietLogger });
  assert.equal((await off(hint)).explanationSource, 'template');

  const live = liveExplainer(client);
  assert.equal((await live({ type: 'first-move', row: 4, col: 4, explanation: 'Start here.' })).explanationSource, 'template');
  assert.equal((await live({ type: 'none', explanation: 'You may need to guess.' })).explanationSource, 'template');
  assert.equal(client.calls.length, 0);
});

// ---------------------------------------------------------------- mock mode

test('AI_MODE=mock returns a structured explanation without calling the API', async () => {
  const client = fakeClient(new Error('must not be called'));
  const explain = createHintExplainer({ mode: 'mock', client, logger: quietLogger });
  const hint = safeHint();
  const result = await explain(hint);

  assert.equal(result.explanationSource, 'mock');
  assert.match(result.explanation, /row 1, column 2/i);
  assert.ok(result.steps.length >= 1);
  assert.ok(result.tip.length > 0);
  assert.equal(client.calls.length, 0);
});

test('mock output passes the safety check in 300 random games', () => {
  const checked = forEachRandomHint(300, (hint) => {
    assert.ok(validateStructured(mockStructured(hint), hint), `mock rejected: ${hint.explanation}`);
  });
  assert.ok(checked > 1000, `expected many hints, got ${checked}`);
});

// --------------------------------------------------------- the safety check

test('a reply that repeats the solver explanation passes the check (300 random games)', () => {
  const checked = forEachRandomHint(300, (hint) => {
    assert.ok(isValidExplanation(hint.explanation, hint), `template rejected: ${hint.explanation}`);
  });
  assert.ok(checked > 1000, `expected many hints, got ${checked}`);
});

test('isValidExplanation rejects empty and overly long replies', () => {
  const hint = safeHint();
  assert.equal(isValidExplanation('', hint), false);
  assert.equal(isValidExplanation(`Row 1, column 2 is safe. ${'x'.repeat(700)}`, hint), false);
  assert.equal(isValidExplanation('ROW 1, COLUMN 2 is safe.', hint), true);
});

test('rejects replies that call a deduced mine safe or say it is not a mine', () => {
  const hint = safeHint(); // safe: row 1, column 2; deduced mine: row 1, column 3
  for (const reply of [
    'Row 1, column 2 is safe, and so is row 1, column 3.',
    'Row 1, column 2 and row 1, column 3 are safe.',
    'Row 1, column 3 is not a mine, so row 1, column 2 is safe.',
    'Click row 1, column 3 and then row 1, column 2.',
  ]) {
    assert.equal(isValidExplanation(reply, hint), false, reply);
  }
  assert.equal(isValidExplanation('Since row 1, column 3 is a mine, row 1, column 2 is safe.', hint), true);
});

test('rejects replies that call the hinted cell a mine', () => {
  assert.equal(isValidExplanation('Row 1, column 2 is a mine.', safeHint()), false);
});

test('rejects cells written in forms the check would otherwise miss', () => {
  const hint = safeHint();
  for (const reply of [
    'Row 1, column 2 is safe; row 9,column 9 is too.',
    'Row 1, column 2 is safe, so is column 5, row 4.',
    'Row 1, column 2 is safe and (4, 5) too.',
    'Row 1, column 2 and 3 are safe.',
    'Row 1, column 2 is safe, and row 7 looks clear.',
  ]) {
    assert.equal(isValidExplanation(reply, hint), false, reply);
  }
});
