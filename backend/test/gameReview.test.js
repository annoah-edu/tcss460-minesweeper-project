import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, reveal } from '../lib/board.js';
import { getHint } from '../lib/solver.js';
import {
  createGameReviewer, getGameState, getHintProof, templateReview, TOOL_DEFINITIONS,
} from '../lib/gameReview.js';
import { createApp } from '../app.js';
import { createGameStore } from '../lib/gameStore.js';
import { createScoreStore } from '../lib/scoreStore.js';
import { createHintExplainer } from '../lib/hintExplainer.js';

const silent = { warn() {} };

// Mines at (0,0) and (0,2). After opening the far corner, the solver can prove
// (0,1) is safe, so clicking the mine at (0,0) instead is a real mistake.
function lostWithSafeMove() {
  const game = createGame('beginner', { mineIndices: [0, 2] });
  reveal(game, 8, 8, { now: 1000 });
  const snapshot = structuredClone(game);
  reveal(game, 0, 0, { now: 13500 });
  return { game, snapshot };
}

// Mines at (0,0) and (0,1): one click in the far corner clears the board.
function wonGame() {
  const game = createGame('beginner', { mineIndices: [0, 1] });
  reveal(game, 8, 8, { now: 1000 });
  game.endedAt = 43200; // pretend it took a while
  return game;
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

test('get_game_state describes the finished board', () => {
  const { game } = lostWithSafeMove();
  const state = getGameState(game);
  assert.equal(state.result, 'lost');
  assert.equal(state.explodedCell, 'row 1, column 1');
  assert.equal(state.elapsedSeconds, 12.5);
  assert.equal(state.board.rows.length, 9);
  assert.match(state.board.rows[0], /^row 1: X#\*/);
});

test('get_hint_proof finds the safe move the player missed before losing', () => {
  const { game, snapshot } = lostWithSafeMove();
  const expected = getHint(snapshot);
  assert.equal(expected.type, 'safe');

  const proof = getHintProof(game);
  assert.equal(proof.safeMoveExisted, true);
  assert.equal(proof.safeCell, `row ${expected.row + 1}, column ${expected.col + 1}`);
  assert.equal(proof.explanation, expected.explanation);
  // The tool works on a copy: the stored game is unchanged.
  assert.equal(game.status, 'lost');
  assert.equal(game.explodedIndex, 0);
});

test('get_hint_proof has nothing to prove after a win', () => {
  assert.equal(getHintProof(wonGame()).safeMoveExisted, false);
});

test('without an API key the template review is used', async () => {
  const { game } = lostWithSafeMove();
  const review = await createGameReviewer({ client: null })(game);
  assert.equal(review.source, 'template');
  assert.match(review.review, /row 1, column 1/);
  assert.match(review.review, /provably safe/);

  const won = await createGameReviewer({ client: null })(wonGame());
  assert.match(won.review, /cleared the beginner board in 42\.2s using 0 hints/);
});

test('the AI calls both tools, gets real results, and its review is used', async () => {
  const { game } = lostWithSafeMove();
  const client = fakeClient([
    { stop_reason: 'tool_use', content: [toolCall('t1', 'get_game_state'), toolCall('t2', 'get_hint_proof')] },
    textReply('You hit the mine at row 1, column 1, but row 1, column 2 was provably safe.'),
  ]);

  const review = await createGameReviewer({ client, logger: silent })(game);
  assert.equal(review.source, 'ai');
  assert.deepEqual(review.toolsUsed, ['get_game_state', 'get_hint_proof']);
  assert.match(review.review, /provably safe/);

  assert.equal(client.requests.length, 2);
  assert.deepEqual(client.requests[0].tools.map((t) => t.name), TOOL_DEFINITIONS.map((t) => t.name));
  // Both tool results go back together in one user message, after the assistant turn.
  const [, assistant, results] = client.requests[1].messages;
  assert.equal(assistant.role, 'assistant');
  assert.equal(results.role, 'user');
  assert.deepEqual(results.content.map((r) => r.tool_use_id), ['t1', 't2']);
  assert.equal(JSON.parse(results.content[0].content).explodedCell, 'row 1, column 1');
  assert.equal(JSON.parse(results.content[1].content).safeMoveExisted, true);
});

test('an unknown tool gets an error result instead of crashing', async () => {
  const { game } = lostWithSafeMove();
  const client = fakeClient([
    { stop_reason: 'tool_use', content: [toolCall('t1', 'get_game_state'), toolCall('t2', 'delete_everything')] },
    textReply('Review text.'),
  ]);
  const review = await createGameReviewer({ client, logger: silent })(game);
  assert.equal(review.source, 'ai');
  const results = client.requests[1].messages[2].content;
  assert.equal(results[1].is_error, true);
});

test('falls back to the template when the AI skips the tools, fails, or never finishes', async () => {
  const cases = [
    [textReply('Great game!')], // answered without looking at the game
    [new Error('network down')],
    [{ stop_reason: 'refusal', content: [] }],
    Array.from({ length: 4 }, (_, i) => ({ stop_reason: 'tool_use', content: [toolCall(`t${i}`, 'get_game_state')] })),
  ];
  for (const responses of cases) {
    const { game } = lostWithSafeMove();
    const review = await createGameReviewer({ client: fakeClient(responses), logger: silent })(game);
    assert.equal(review.source, 'template');
    assert.equal(review.review, templateReview(game).review);
  }
});

// The endpoint, through the real Express app.
const gameStore = createGameStore({ dbPath: ':memory:' });
const scoreStore = createScoreStore(':memory:');
let server;
let baseUrl;

before(async () => {
  const app = createApp({
    gameStore,
    scoreStore,
    hintExplainer: createHintExplainer({ client: null }),
    gameReviewer: createGameReviewer({ client: null }),
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}/api`;
});

after(() => {
  server.close();
  scoreStore.close();
  gameStore.close();
});

async function post(route) {
  const res = await fetch(baseUrl + route, { method: 'POST' });
  return { status: res.status, body: await res.json() };
}

test('POST /games/:id/review only works once the game is over', async () => {
  const missing = await post('/games/not-a-real-game/review');
  assert.equal(missing.status, 404);

  const { game } = lostWithSafeMove();
  const playing = structuredClone(game);
  playing.status = 'playing';
  const playingId = gameStore.add(playing);
  const early = await post(`/games/${playingId}/review`);
  assert.equal(early.status, 409);

  const lostId = gameStore.add(game);
  const done = await post(`/games/${lostId}/review`);
  assert.equal(done.status, 200);
  assert.equal(done.body.source, 'template');
  assert.match(done.body.review, /provably safe/);
});
