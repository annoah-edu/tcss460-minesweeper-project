import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, reveal } from '../lib/board.js';
import { getHint } from '../lib/solver.js';
import { createHintExplainer, isValidExplanation } from '../lib/hintExplainer.js';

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
const quietLogger = { warn() {} };

test('a valid LLM reply replaces the template explanation', async () => {
  const hint = safeHint();
  const target = `row ${hint.row + 1}, column ${hint.col + 1}`;
  const client = fakeClient(textReply(`Look at the 1 next to it: its mine is already found, so ${target} is safe.`));
  const explain = createHintExplainer({ client, logger: quietLogger });

  const result = await explain(hint);
  assert.equal(result.explanationSource, 'ai');
  assert.match(result.explanation, new RegExp(target));
  assert.equal(result.row, hint.row, 'the solver still picks the cell');
  assert.equal(result.col, hint.col);
});

test('the prompt contains the proof but not the hidden mine layout', async () => {
  const hint = safeHint();
  const client = fakeClient(textReply('irrelevant'));
  await createHintExplainer({ client, logger: quietLogger })(hint);

  assert.equal(client.calls.length, 1);
  const prompt = client.calls[0].messages[0].content;
  assert.match(prompt, /Safe cell: row 1, column 2/);
  assert.match(prompt, /Solver's explanation:/);
  // (0,0) is a mine the solver never deduced, so it must not be sent.
  assert.doesNotMatch(prompt, /row 1, column 1\b/);
});

test('falls back to the template when the reply names the wrong cell', async () => {
  const hint = safeHint();
  const client = fakeClient(textReply('Click row 1, column 1. It is safe.'));
  const result = await createHintExplainer({ client, logger: quietLogger })(hint);
  assert.equal(result.explanationSource, 'template');
  assert.equal(result.explanation, hint.explanation);
});

test('falls back to the template when the reply mentions a cell outside the proof', async () => {
  const hint = safeHint();
  const reply = `row ${hint.row + 1}, column ${hint.col + 1} is safe, and so is row 9, column 9.`;
  const result = await createHintExplainer({ client: fakeClient(textReply(reply)), logger: quietLogger })(hint);
  assert.equal(result.explanationSource, 'template');
});

test('falls back to the template when the API call fails or is cut off', async () => {
  const hint = safeHint();
  const failing = createHintExplainer({ client: fakeClient(new Error('timeout')), logger: quietLogger });
  assert.equal((await failing(hint)).explanationSource, 'template');

  const target = `row ${hint.row + 1}, column ${hint.col + 1}`;
  const cutOff = createHintExplainer({ client: fakeClient(textReply(target, 'max_tokens')), logger: quietLogger });
  assert.equal((await cutOff(hint)).explanationSource, 'template');
});

test('without an API key, or for non-proof hints, the LLM is not called', async () => {
  const hint = safeHint();
  assert.equal((await createHintExplainer({ client: null })(hint)).explanationSource, 'template');

  const client = fakeClient(textReply('unused'));
  const explain = createHintExplainer({ client, logger: quietLogger });
  const firstMove = await explain({ type: 'first-move', row: 4, col: 4, explanation: 'Start in the middle.' });
  const none = await explain({ type: 'none', explanation: 'You may need to guess.' });
  assert.equal(firstMove.explanationSource, 'template');
  assert.equal(none.explanationSource, 'template');
  assert.equal(client.calls.length, 0);
});

test('isValidExplanation rejects empty and overly long replies', () => {
  const hint = safeHint();
  const target = `row ${hint.row + 1}, column ${hint.col + 1}`;
  assert.equal(isValidExplanation('', hint), false);
  assert.equal(isValidExplanation(`${target} is safe. ${'x'.repeat(700)}`, hint), false);
  assert.equal(isValidExplanation(`${target.toUpperCase()} is safe.`, hint), true);
});
