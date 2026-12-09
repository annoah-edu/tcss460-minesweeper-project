import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createApp } from '../app.js';

// Fake services that report which one answered and what they received.
function fakeService(name) {
  const app = express();
  app.use(express.json());
  app.get('/api/health', (req, res) => res.json({ status: 'ok', service: name }));
  app.all('*', (req, res) => res.json({ answeredBy: name, method: req.method, path: req.originalUrl, body: req.body }));
  return app;
}

async function listen(app) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://localhost:${server.address().port}` };
}

const running = [];
let gateway;

before(async () => {
  const urls = {};
  for (const name of ['game', 'ai', 'integration']) {
    const s = await listen(fakeService(name));
    running.push(s.server);
    urls[name] = s.url;
  }
  urls.save = 'http://localhost:9'; // nothing listens here: the save service is "down"
  gateway = await listen(createApp({ urls }));
  running.push(gateway.server);
});

after(() => running.forEach((s) => s.close()));

const call = async (method, path, body) => {
  const res = await fetch(gateway.url + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

test('each public route reaches the service that owns it, with its body', async () => {
  assert.equal((await call('POST', '/api/games', { difficulty: 'beginner' })).body.answeredBy, 'game');
  const reveal = await call('POST', '/api/games/abc/reveal', { row: 1, col: 2 });
  assert.equal(reveal.body.answeredBy, 'game');
  assert.deepEqual(reveal.body.body, { row: 1, col: 2 });
  assert.equal((await call('POST', '/api/games/abc/hint')).body.answeredBy, 'game');
  assert.equal((await call('GET', '/api/leaderboard?difficulty=expert')).body.path, '/api/leaderboard?difficulty=expert');
  assert.equal((await call('POST', '/api/games/abc/review')).body.answeredBy, 'ai');
  assert.equal((await call('GET', '/api/notifications')).body.answeredBy, 'integration');
});

test('internal service routes are never forwarded', async () => {
  for (const path of ['/internal/explain-hint', '/internal/games/abc/state', '/internal/notify/new-record']) {
    assert.equal((await call('POST', path, {})).status, 404, path);
  }
});

test('health reports every service, and a down service makes it degraded', async () => {
  const { status, body } = await call('GET', '/api/health');
  assert.equal(status, 503);
  assert.equal(body.status, 'degraded');
  const byName = Object.fromEntries(body.services.map((s) => [s.service, s.ok]));
  assert.deepEqual(byName, { game: true, ai: true, integration: true, save: false });
});

test('a service that is down gives a 502 in the usual error format', async () => {
  const down = await listen(createApp({ urls: { game: 'http://localhost:9', ai: 'http://localhost:9', integration: 'http://localhost:9', save: 'http://localhost:9' } }));
  try {
    const res = await fetch(`${down.url}/api/games`, { method: 'POST' });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error.message, /game service is not responding/);
  } finally {
    down.server.close();
  }
});
