import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  createGameReviewer, createGameServiceTools, createMockClaude, templateReview, TOOL_DEFINITIONS,
} from '../lib/gameReview.js';
import { HttpError } from '../lib/httpError.js';
import { createApp } from '../app.js';
import { createHintExplainer } from '../lib/hintExplainer.js';

const silent = { warn() {} };

// What the game service returns for a lost game where a safe move existed.
const LOST = {
  state: {
    result: 'lost', difficulty: 'beginner', elapsedSeconds: 12.5, hintsUsed: 0, flagsPlaced: 0,
    explodedCell: 'row 1, column 1', board: { legend: '...', rows: ['row 1: X#*'] },
  },
  proof: {
    safeMoveExisted: true, safeCell: 'row 1, column 2', rule: 'satisfied',
    explanation: 'The 1 at row 2, column 3 already touches its mine, so row 1, column 2 is safe.',
  },
};
const WON = {
  state: { result: 'won', difficulty: 'beginner', elapsedSeconds: 42.2, hintsUsed: 0, explodedCell: null },
  proof: { safeMoveExisted: false, note: 'The player cleared the board.' },
};

// A stand-in for the game service: records which tools were fetched.
function fakeTools(game) {
  const calls = [];
  const runTool = async (name, gameId) => {
    calls.push([name, gameId]);
    return name === 'get_game_state' ? game.state : game.proof;
  };
  return { calls, runTool };
}

// A fake Anthropic client that replays scripted responses and records requests.
function fakeClient(responses) {
  const requests = [];
  return {
    requests,
    messages: {
      async create(params) {
        requests.push(structuredClone(params));
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };
}

const toolCall = (id, name) => ({ type: 'tool_use', id, name, input: {} });
const textReply = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

async function listen(app) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://localhost:${server.address().port}` };
}

test('without an API key the template review is built from the game service data', async () => {
  const review = await createGameReviewer({ mode: 'live', provider: 'claude', client: null, runTool: fakeTools(LOST).runTool })('g1');
  assert.equal(review.source, 'template');
  assert.match(review.review, /row 1, column 1/);
  assert.match(review.review, /provably safe/);

  const won = await createGameReviewer({ mode: 'live', provider: 'claude', client: null, runTool: fakeTools(WON).runTool })('g2');
  assert.match(won.review, /cleared the beginner board in 42\.2s using 0 hints/);
});

test('the AI calls both tools, which fetch from the game service, and its review is used', async () => {
  const tools = fakeTools(LOST);
  const client = fakeClient([
    { stop_reason: 'tool_use', content: [toolCall('t1', 'get_game_state'), toolCall('t2', 'get_hint_proof')] },
    textReply('You hit the mine at row 1, column 1, but row 1, column 2 was provably safe.'),
  ]);

  const review = await createGameReviewer({ mode: 'live', provider: 'claude', client, runTool: tools.runTool, logger: silent })('game-7');
  assert.equal(review.source, 'ai');
  assert.deepEqual(review.toolsUsed, ['get_game_state', 'get_hint_proof']);
  // Each tool is fetched once for the right game, even though the state is also checked up front.
  assert.deepEqual(tools.calls, [['get_game_state', 'game-7'], ['get_hint_proof', 'game-7']]);

  assert.deepEqual(client.requests[0].tools.map((t) => t.name), TOOL_DEFINITIONS.map((t) => t.name));
  const [, assistant, results] = client.requests[1].messages;
  assert.equal(assistant.role, 'assistant');
  assert.deepEqual(results.content.map((r) => r.tool_use_id), ['t1', 't2']);
  assert.equal(JSON.parse(results.content[0].content).explodedCell, 'row 1, column 1');
  assert.equal(JSON.parse(results.content[1].content).safeMoveExisted, true);
});

test('an unknown tool gets an error result instead of crashing', async () => {
  const client = fakeClient([
    { stop_reason: 'tool_use', content: [toolCall('t1', 'get_game_state'), toolCall('t2', 'toString')] },
    textReply('Review text.'),
  ]);
  const review = await createGameReviewer({ mode: 'live', provider: 'claude', client, runTool: fakeTools(LOST).runTool, logger: silent })('g');
  assert.equal(review.source, 'ai');
  assert.equal(client.requests[1].messages[2].content[1].is_error, true);
});

test('falls back to the template when the AI skips the tools, fails, or never finishes', async () => {
  const cases = [
    [textReply('Great game!')], // answered without looking at the game
    [new Error('network down')],
    [{ stop_reason: 'refusal', content: [] }],
    Array.from({ length: 4 }, (_, i) => ({ stop_reason: 'tool_use', content: [toolCall(`t${i}`, 'get_game_state')] })),
  ];
  for (const responses of cases) {
    const reviewer = createGameReviewer({ mode: 'live', provider: 'claude', client: fakeClient(responses), runTool: fakeTools(LOST).runTool, logger: silent });
    const review = await reviewer('g');
    assert.equal(review.source, 'template');
    assert.equal(review.review, templateReview(LOST.state, LOST.proof).review);
  }
});

test('game service errors reach the player and no LLM call is made', async () => {
  const client = fakeClient([]);
  const runTool = async () => { throw new HttpError(409, 'A review is only available after the game ends.'); };
  await assert.rejects(createGameReviewer({ mode: 'live', provider: 'claude', client, runTool, logger: silent })('g'), { status: 409 });
  assert.equal(client.requests.length, 0);
});

// ----------------------------------------------------------------- mock mode

test('AI_MODE=mock runs the real tool loop with a scripted Claude and no API call', async () => {
  const tools = fakeTools(LOST);
  const review = await createGameReviewer({ mode: 'mock', runTool: tools.runTool, logger: silent })('lost-1');
  assert.equal(review.source, 'mock');
  assert.deepEqual(review.toolsUsed, ['get_game_state', 'get_hint_proof']);
  assert.deepEqual(tools.calls.map(([name]) => name), ['get_game_state', 'get_hint_proof']);
  // Written from the tool results: the exploded cell, the safe cell and the solver's reasoning.
  assert.match(review.review, /row 1, column 1 after 12\.5s/);
  assert.match(review.review, /row 1, column 2 was safe/);
  assert.ok(review.review.includes(LOST.proof.explanation));
});

test('mock mode only asks for the proof after a loss, and handles a forced guess', async () => {
  const won = await createGameReviewer({ mode: 'mock', runTool: fakeTools(WON).runTool, logger: silent })('w');
  assert.equal(won.source, 'mock');
  assert.deepEqual(won.toolsUsed, ['get_game_state']);
  assert.match(won.review, /42\.2s using no hints/);

  const guess = { state: LOST.state, proof: { safeMoveExisted: false, note: 'Had to guess.' } };
  const lost = await createGameReviewer({ mode: 'mock', runTool: fakeTools(guess).runTool, logger: silent })('g');
  assert.match(lost.review, /came down to a guess/);
});

test('the mock client answers like the Messages API', async () => {
  const first = await createMockClaude().messages.create({ messages: [{ role: 'user', content: 'Review it.' }] });
  assert.equal(first.stop_reason, 'tool_use');
  assert.equal(first.content[0].name, 'get_game_state');
});

test('AI_MODE=off always uses the template, even with a client', async () => {
  const client = fakeClient([]);
  const review = await createGameReviewer({ mode: 'off', client, runTool: fakeTools(LOST).runTool })('g');
  assert.equal(review.source, 'template');
  assert.equal(client.requests.length, 0);
});

// ------------------------------ the real HTTP tools against a fake game service

let gameService;
before(async () => {
  const app = express();
  app.get('/internal/games/:id/:tool', (req, res) => {
    const fail = { playing: 409, missing: 404, broken: 500 }[req.params.id];
    if (fail) return res.status(fail).json({ error: { status: fail, message: `Failed with ${fail}.` } });
    res.json(req.params.tool === 'state' ? LOST.state : LOST.proof);
  });
  gameService = await listen(app);
});
after(() => gameService.server.close());

test('the tools fetch from the game service and pass on its 404 and 409 errors', async () => {
  const runTool = createGameServiceTools({ baseUrl: gameService.url });
  assert.equal((await runTool('get_game_state', 'lost')).explodedCell, 'row 1, column 1');
  assert.equal((await runTool('get_hint_proof', 'lost')).safeMoveExisted, true);
  await assert.rejects(runTool('get_game_state', 'playing'), { status: 409 });
  await assert.rejects(runTool('get_game_state', 'missing'), { status: 404 });
  await assert.rejects(runTool('get_game_state', 'broken'), { status: 502 });
  // Nothing listens on port 9, so this is "game service down".
  await assert.rejects(createGameServiceTools({ baseUrl: 'http://localhost:9' })('get_game_state', 'x'), { status: 502 });
});

test('POST /api/games/:id/review works end to end in mock mode and checks the game is over', async () => {
  const { server, url } = await listen(createApp({
    hintExplainer: createHintExplainer({ mode: 'off', client: null }),
    gameReviewer: createGameReviewer({ mode: 'mock', runTool: createGameServiceTools({ baseUrl: gameService.url }), logger: silent }),
  }));
  try {
    assert.equal((await fetch(`${url}/api/games/playing/review`, { method: 'POST' })).status, 409);
    const done = await fetch(`${url}/api/games/lost/review`, { method: 'POST' });
    assert.equal(done.status, 200);
    const body = await done.json();
    // Mock mode end to end: both tools were real HTTP calls to the (fake) game service.
    assert.equal(body.source, 'mock');
    assert.deepEqual(body.toolsUsed, ['get_game_state', 'get_hint_proof']);
    assert.match(body.review, /row 1, column 2 was safe/);
  } finally {
    server.close();
  }
});

test('POST /internal/explain-hint rejects a malformed hint', async () => {
  const { server, url } = await listen(createApp({
    hintExplainer: createHintExplainer({ mode: 'mock', client: null }),
    gameReviewer: async () => ({}),
  }));
  const post = (body) => fetch(`${url}/internal/explain-hint`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ hint: { type: 'safe', explanation: 'x', row: 1, col: 1 } })).status, 400);
    const ok = await post({ hint: { type: 'none', explanation: 'You may need to guess.' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).hint.explanationSource, 'template');
  } finally {
    server.close();
  }
});
