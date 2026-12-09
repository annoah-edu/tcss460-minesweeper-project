import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscordNotifier, isDiscordWebhook, recordMessage } from '../lib/discord.js';
import { createApp } from '../app.js';

const silent = { warn() {}, log() {} };
const WEBHOOK = 'https://discord.com/api/webhooks/123456/abc-DEF_789';
const SCORE = { playerName: 'ana', difficulty: 'beginner', timeSeconds: 9.1, hintsUsed: 1 };

// A stand-in for fetch that records the request and answers with `status`.
function fakeFetch(status = 204) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (status instanceof Error) throw status;
    return { ok: status < 300, status };
  };
  return { calls, impl };
}

test('the record message names the player, difficulty, time and hints', () => {
  assert.equal(recordMessage(SCORE),
    '🏆 New Beginner record in MineMentor! **ana** cleared the board in **9.1s** using 1 hint.');
  assert.match(recordMessage({ ...SCORE, hintsUsed: 0 }), /using no hints/);
});

test('only real Discord webhook URLs are accepted', () => {
  assert.equal(isDiscordWebhook(WEBHOOK), true);
  assert.equal(isDiscordWebhook('https://evil.example/api/webhooks/1/x'), false);
  assert.equal(isDiscordWebhook('http://discord.com/api/webhooks/1/x'), false);
  assert.equal(isDiscordWebhook(undefined), false);
});

test('a record is posted to the webhook with mentions turned off', async () => {
  const fetch = fakeFetch(204);
  const discord = createDiscordNotifier({ webhookUrl: WEBHOOK, fetchImpl: fetch.impl, logger: silent });
  const result = await discord.announce(SCORE);
  assert.equal(result.delivered, true);
  assert.equal(fetch.calls[0].url, WEBHOOK);
  assert.equal(fetch.calls[0].body.username, 'MineMentor');
  assert.deepEqual(fetch.calls[0].body.allowed_mentions, { parse: [] });
});

test('without a webhook, or when Discord fails, nothing throws', async () => {
  const unset = fakeFetch();
  const off = await createDiscordNotifier({ webhookUrl: '', fetchImpl: unset.impl, logger: silent }).announce(SCORE);
  assert.equal(off.delivered, false);
  assert.equal(unset.calls.length, 0);

  for (const status of [429, 404, new Error('offline')]) {
    const discord = createDiscordNotifier({ webhookUrl: WEBHOOK, fetchImpl: fakeFetch(status).impl, logger: silent });
    assert.equal((await discord.announce(SCORE)).delivered, false);
  }
});

// The service over HTTP.
let server;
let url;
let fetchCalls;
before(async () => {
  const fetch = fakeFetch(204);
  fetchCalls = fetch.calls;
  server = createApp({ discord: createDiscordNotifier({ webhookUrl: WEBHOOK, fetchImpl: fetch.impl, logger: silent }) }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://localhost:${server.address().port}`;
});
after(() => server.close());

const notify = (body) => fetch(`${url}/internal/notify/new-record`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('POST /internal/notify/new-record validates the score and lists it', async () => {
  assert.equal((await notify({})).status, 400);
  assert.equal((await notify({ score: { ...SCORE, playerName: '@everyone <b>' } })).status, 400);
  assert.equal(fetchCalls.length, 0);

  const res = await notify({ score: SCORE });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).delivered, true);

  const list = await (await fetch(`${url}/api/notifications`)).json();
  assert.equal(list.discordConfigured, true);
  assert.equal(list.notifications[0].playerName, 'ana');
});
