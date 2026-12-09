import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';
import { createGameStore } from '../lib/gameStore.js';
import { createScoreStore } from '../lib/scoreStore.js';

const gameStore = createGameStore({ dbPath: ':memory:' });
const scoreStore = createScoreStore(':memory:');
let server;
let url;

before(async () => {
  server = createApp({ gameStore, scoreStore }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://localhost:${server.address().port}/internal`;
});

after(() => {
  server.close();
  gameStore.close();
  scoreStore.close();
});

async function call(method, route, body) {
  const res = await fetch(url + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

test('a game can be created, read back and updated', async () => {
  const created = await call('POST', '/games', { game: { difficulty: 'beginner', status: 'ready', hintsUsed: 0 } });
  assert.equal(created.status, 201);
  const { gameId } = created.body;
  assert.ok(gameId);

  let res = await call('GET', `/games/${gameId}`);
  assert.equal(res.body.game.status, 'ready');
  assert.equal(res.body.game.id, gameId);

  res = await call('PUT', `/games/${gameId}`, { game: { ...res.body.game, status: 'playing', hintsUsed: 1 } });
  assert.equal(res.status, 204);
  res = await call('GET', `/games/${gameId}`);
  assert.equal(res.body.game.status, 'playing');
  assert.equal(res.body.game.hintsUsed, 1);
});

test('unknown games get a 404 and bad bodies a 400', async () => {
  assert.equal((await call('GET', '/games/nope')).status, 404);
  assert.equal((await call('PUT', '/games/nope', { game: {} })).status, 404);
  assert.equal((await call('POST', '/games', { game: 'x' })).status, 400);
  assert.equal((await call('POST', '/scores', { score: { playerName: 'a', difficulty: 'hard', timeSeconds: 1 } })).status, 400);
  assert.equal((await call('GET', '/scores?difficulty=beginner&limit=0')).status, 400);
});

test('scores are saved with their rank and listed fastest first', async () => {
  const fast = await call('POST', '/scores', { score: { playerName: 'quick', difficulty: 'expert', timeSeconds: 0.5, hintsUsed: 0 } });
  assert.equal(fast.status, 201);
  assert.equal(fast.body.score.rank, 1);

  const { body } = await call('GET', '/scores?difficulty=expert&limit=5');
  assert.equal(body.scores[0].playerName, 'quick');
  const times = body.scores.map((s) => s.timeSeconds);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});
