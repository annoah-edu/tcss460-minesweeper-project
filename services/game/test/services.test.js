import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createGame, reveal } from '../lib/board.js';
import { getHint } from '../lib/solver.js';
import { getGameState, getHintProof } from '../lib/reviewData.js';
import { createAiHintExplainer, createRecordNotifier } from '../lib/serviceClients.js';
import { createSaveClient } from '../lib/saveClient.js';
import { createApp } from '../app.js';
// Test-only: the save service's stores, in memory, stand in for HTTP calls to it.
import { createGameStore } from '../../save/lib/gameStore.js';
import { createScoreStore } from '../../save/lib/scoreStore.js';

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

function safeHint() {
  const game = createGame('beginner', { mineIndices: [0, 2] });
  reveal(game, 8, 8);
  return getHint(game);
}

// Starts an app on a random port and returns its URL.
async function listen(app) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://localhost:${server.address().port}` };
}

// ------------------------------------------------- review data (tool results)

test('get_game_state describes the finished board', () => {
  const state = getGameState(lostWithSafeMove().game);
  assert.equal(state.result, 'lost');
  assert.equal(state.explodedCell, 'row 1, column 1');
  assert.equal(state.elapsedSeconds, 12.5);
  assert.equal(state.board.rows.length, 9);
  assert.match(state.board.rows[0], /^row 1: X#\*/);
});

test('after a win, get_game_state does not report the automatic flags as player flags', () => {
  const game = createGame('beginner', { mineIndices: [0, 1] });
  reveal(game, 8, 8); // clears the whole board
  const state = getGameState(game);
  assert.equal(state.result, 'won');
  assert.equal(state.flagsPlaced, undefined);
  assert.match(state.note, /flags every mine automatically/);
  assert.equal(getGameState(lostWithSafeMove().game).flagsPlaced, 0);
});

test('get_hint_proof finds the safe move the player missed before losing', () => {
  const { game, snapshot } = lostWithSafeMove();
  const expected = getHint(snapshot);
  const proof = getHintProof(game);
  assert.equal(proof.safeMoveExisted, true);
  assert.equal(proof.safeCell, `row ${expected.row + 1}, column ${expected.col + 1}`);
  assert.equal(proof.explanation, expected.explanation);
  // It works on a copy: the stored game is unchanged.
  assert.equal(game.status, 'lost');
  assert.equal(game.explodedIndex, 0);
});

// ----------------------------------------- internal routes for the AI service

const gameStore = createGameStore({ dbPath: ':memory:' });
const scoreStore = createScoreStore(':memory:');
let game;

before(async () => {
  game = await listen(createApp({ gameStore, scoreStore, hintExplainer: async (h) => h, notifyNewRecord() {} }));
});

after(() => {
  game.server.close();
  gameStore.close();
  scoreStore.close();
});

test('internal review routes only answer for finished games', async () => {
  const missing = await fetch(`${game.url}/internal/games/nope/state`);
  assert.equal(missing.status, 404);

  const playing = structuredClone(lostWithSafeMove().game);
  playing.status = 'playing';
  const playingId = gameStore.add(playing);
  for (const tool of ['state', 'proof']) {
    assert.equal((await fetch(`${game.url}/internal/games/${playingId}/${tool}`)).status, 409);
  }

  const lostId = gameStore.add(lostWithSafeMove().game);
  const state = await (await fetch(`${game.url}/internal/games/${lostId}/state`)).json();
  assert.equal(state.explodedCell, 'row 1, column 1');
  const proof = await (await fetch(`${game.url}/internal/games/${lostId}/proof`)).json();
  assert.equal(proof.safeMoveExisted, true);
});

// ------------------------------------------- clients for the other services

test('the hint explainer uses the AI service wording but keeps the solver cell', async () => {
  const ai = express().use(express.json()).post('/internal/explain-hint', (req, res) => {
    res.json({ hint: { ...req.body.hint, row: 0, col: 0, explanation: 'Reworded.', steps: ['A.'], tip: 'T.', explanationSource: 'ai', aiProvider: 'groq' } });
  });
  const { server, url } = await listen(ai);
  try {
    const hint = safeHint();
    const result = await createAiHintExplainer({ baseUrl: url, logger: silent })(hint);
    assert.equal(result.explanation, 'Reworded.');
    assert.equal(result.explanationSource, 'ai');
    assert.equal(result.aiProvider, 'groq');
    assert.equal(result.row, hint.row);
    assert.equal(result.col, hint.col);
  } finally {
    server.close();
  }
});

test('if the AI service is down, the template explanation is used', async () => {
  // Port 9 (discard) has nothing listening, so the request fails at once.
  const hint = safeHint();
  const result = await createAiHintExplainer({ baseUrl: 'http://localhost:9', logger: silent })(hint);
  assert.equal(result.explanationSource, 'template');
  assert.equal(result.explanation, hint.explanation);
});

test('a new record is posted to the integration service', async () => {
  let received;
  const done = new Promise((resolve) => {
    const integration = express().use(express.json()).post('/internal/notify/new-record', (req, res) => {
      received = req.body.score;
      res.json({ delivered: false });
      resolve();
    });
    listen(integration).then(({ server, url }) => {
      createRecordNotifier({ baseUrl: url, logger: silent })({ playerName: 'ana', difficulty: 'beginner', timeSeconds: 9.1 });
      done.finally(() => server.close());
    });
  });
  await done;
  assert.equal(received.playerName, 'ana');
});

test('the notifier never throws when the integration service is down', () => {
  assert.doesNotThrow(() => createRecordNotifier({ baseUrl: 'http://localhost:9', logger: silent })({}));
});

test('the save client turns the save service being down into a 503', async () => {
  const { gameStore } = createSaveClient({ baseUrl: 'http://localhost:9' });
  await assert.rejects(gameStore.get('any'), { status: 503 });
});

test('the save client talks to the real save service routes', async () => {
  // Test-only: the save service app with in-memory stores.
  const { createApp: createSaveApp } = await import('../../save/app.js');
  const memGames = createGameStore({ dbPath: ':memory:' });
  const memScores = createScoreStore(':memory:');
  const { server, url } = await listen(createSaveApp({ gameStore: memGames, scoreStore: memScores }));
  try {
    const { gameStore, scoreStore } = createSaveClient({ baseUrl: url });
    const game = { status: 'ready', hintsUsed: 0 };
    const id = await gameStore.add(game);
    assert.equal(game.id, id);
    game.hintsUsed = 2;
    await gameStore.save(game);
    assert.equal((await gameStore.get(id)).hintsUsed, 2);
    assert.equal(await gameStore.get('missing'), null);
    await assert.rejects(gameStore.save({ id: 'missing' }), { status: 404 });

    const score = await scoreStore.add({ playerName: 'zed', difficulty: 'expert', timeSeconds: 0.1, hintsUsed: 0 });
    assert.equal(score.rank, 1);
    assert.equal((await scoreStore.top('expert', 1))[0].playerName, 'zed');
  } finally {
    server.close();
    memGames.close();
    memScores.close();
  }
});

test('parallel hint requests cannot pass the per-game limit, even with a slow store', async () => {
  const mem = createGameStore({ dbPath: ':memory:' });
  const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
  // Like the save service over HTTP: every read and write takes a moment.
  const slowStore = {
    add: async (g) => { await wait(); return mem.add(g); },
    get: async (id) => { await wait(); return mem.get(id); },
    save: async (g) => { await wait(); return mem.save(g); },
  };
  const app = createApp({ gameStore: slowStore, scoreStore, hintExplainer: async (h) => h, notifyNewRecord() {} });
  const { server, url } = await listen(app);
  try {
    const post = (route, body) => fetch(`${url}/api/games${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    });
    const { gameId } = await (await post('', { difficulty: 'expert' })).json();
    await post(`/${gameId}/reveal`, { row: 8, col: 15 });
    const statuses = await Promise.all(Array.from({ length: 8 }, () => post(`/${gameId}/hint`).then((r) => r.status)));
    assert.equal(statuses.filter((s) => s === 200).length, 3);
    assert.equal(statuses.filter((s) => s === 429).length, 5);
    assert.equal(mem.get(gameId).hintsUsed, 3);
  } finally {
    server.close();
    mem.close();
  }
});
