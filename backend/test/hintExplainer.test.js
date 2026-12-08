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

test('a reply that repeats the solver explanation passes the check (300 random games)', () => {
  let checked = 0;
  for (let run = 0; run < 300; run++) {
    const game = createGame(['beginner', 'intermediate', 'expert'][run % 3]);
    reveal(game, Math.floor(game.rows / 2), Math.floor(game.cols / 2));
    while (game.status === 'playing') {
      const hint = getHint(game);
      if (hint.type !== 'safe') break;
      assert.ok(isValidExplanation(hint.explanation, hint), `template rejected: ${hint.explanation}`);
      reveal(game, hint.row, hint.col);
      checked++;
    }
  }
  assert.ok(checked > 1000, `expected many hints, got ${checked}`);
});

test('a faithful rewording that names the mine-proving number is used', async () => {
  const hint = safeHint();
  const reply = 'The 1 at row 1, column 4 has only one hidden neighbor left, so row 1, column 3 must be a mine. ' +
    'The 1 at row 2, column 3 already touches that mine, so you can safely click row 1, column 2.';
  const result = await createHintExplainer({ client: fakeClient(textReply(reply)), logger: quietLogger })(hint);
  assert.equal(result.explanationSource, 'ai');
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

test('the prompt lists which number proves each deduced mine', async () => {
  const hint = safeHint();
  const client = fakeClient(textReply('irrelevant'));
  await createHintExplainer({ client, logger: quietLogger })(hint);
  assert.match(client.calls[0].messages[0].content, /row 1, column 3 \(from the 1 at row 1, column 4\)/);
});
