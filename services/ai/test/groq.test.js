import { test } from 'node:test';
import assert from 'node:assert/strict';
// Test-only: the game service's board and solver generate a real hint to explain.
import { createGame, reveal } from '../../game/lib/board.js';
import { getHint } from '../../game/lib/solver.js';
import { createGroqClient, GroqError } from '../lib/groq.js';
import { createHintExplainer } from '../lib/hintExplainer.js';
import { createGameReviewer } from '../lib/gameReview.js';

const silent = { warn() {} };

function safeHint() {
  const game = createGame('beginner', { mineIndices: [0, 2] });
  reveal(game, 8, 8);
  return getHint(game);
}

// A stand-in for the Groq client: replays scripted responses and records requests.
function fakeGroq(responses) {
  const requests = [];
  return {
    requests,
    async chat(body) {
      requests.push(structuredClone(body));
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const reply = (content, finish_reason = 'stop') => ({ choices: [{ finish_reason, message: { role: 'assistant', content } }] });
const toolCalls = (...names) => ({
  choices: [{
    finish_reason: 'tool_calls',
    message: {
      role: 'assistant',
      content: null,
      tool_calls: names.map((name, i) => ({ id: `call_${i}_${name}`, type: 'function', function: { name, arguments: '{}' } })),
    },
  }],
});

const goodOutput = {
  explanation: 'Row 1, column 2 is safe to reveal.',
  steps: [
    'The 1 at row 1, column 4 has only one hidden neighbor left, so row 1, column 3 must be a mine.',
    'The 1 at row 2, column 3 already touches that mine, so its other hidden neighbors are safe.',
  ],
  tip: 'When a number already touches all of its mines, the rest of its hidden neighbors are safe.',
};

const groqExplainer = (client) =>
  createHintExplainer({ mode: 'live', provider: 'groq', client, model: 'openai/gpt-oss-120b', logger: silent });

// ------------------------------------------------------------------ the client

test('the Groq client posts to the chat completions API with the key', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => reply('hi') };
  };
  const client = createGroqClient({ apiKey: 'gsk_test', timeoutMs: 1000, fetchImpl });
  await client.chat({ model: 'm', messages: [] });
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer gsk_test');
});

test('a Groq error (such as the free-tier rate limit) becomes a GroqError with its status', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, json: async () => ({}) });
  const client = createGroqClient({ apiKey: 'k', timeoutMs: 1000, fetchImpl });
  await assert.rejects(client.chat({}), (err) => err instanceof GroqError && err.status === 429);
});

// ------------------------------------------------------------------- hints

test('Groq hints use strict JSON output and pass the same safety check', async () => {
  const client = fakeGroq([reply(JSON.stringify(goodOutput))]);
  const hint = safeHint();
  const result = await groqExplainer(client)(hint);
  assert.equal(result.explanationSource, 'ai');
  assert.equal(result.aiProvider, 'groq');
  assert.deepEqual(result.steps, goodOutput.steps);
  assert.equal(result.row, hint.row);

  const request = client.requests[0];
  assert.equal(request.model, 'openai/gpt-oss-120b');
  assert.equal(request.reasoning_effort, 'low');
  assert.equal(request.response_format.type, 'json_schema');
  assert.equal(request.response_format.json_schema.strict, true);
  assert.deepEqual(request.response_format.json_schema.schema.required, ['explanation', 'steps', 'tip']);
  // The prompt has the proof but never the hidden mine at row 1, column 1.
  assert.doesNotMatch(request.messages[1].content, /row 1, column 1\b/);
});

test('Groq hints fall back to the template on a bad reply, a cut-off, bad JSON or an API error', async () => {
  const hint = safeHint();
  const bad = [
    reply(JSON.stringify({ ...goodOutput, steps: ['Row 1, column 3 is safe too.'] })), // calls a mine safe
    reply(JSON.stringify(goodOutput), 'length'),
    reply('not json'),
    new GroqError(429, 'Groq answered 429'),
  ];
  for (const response of bad) {
    const result = await groqExplainer(fakeGroq([response]))(hint);
    assert.equal(result.explanationSource, 'template');
    assert.equal(result.explanation, hint.explanation);
  }
});

test('without GROQ_API_KEY (client: null), Groq hints use the template', async () => {
  const result = await createHintExplainer({ mode: 'live', provider: 'groq', client: null })(safeHint());
  assert.equal(result.explanationSource, 'template');
});

// ------------------------------------------------------------------ reviews

const LOST = {
  state: { result: 'lost', difficulty: 'beginner', elapsedSeconds: 12.5, hintsUsed: 0, explodedCell: 'row 1, column 1' },
  proof: { safeMoveExisted: true, safeCell: 'row 1, column 2', explanation: 'The 1 proves it.' },
};
const runTool = async (name) => (name === 'get_game_state' ? LOST.state : LOST.proof);
const groqReviewer = (client) =>
  createGameReviewer({ mode: 'live', provider: 'groq', client, runTool, model: 'openai/gpt-oss-120b', logger: silent });

test('Groq reviews call the tools one at a time and send results back as tool messages', async () => {
  const client = fakeGroq([
    toolCalls('get_game_state'),
    toolCalls('get_hint_proof'),
    reply('You hit the mine at row 1, column 1, but row 1, column 2 was provably safe.'),
  ]);
  const review = await groqReviewer(client)('g');
  assert.equal(review.source, 'ai');
  assert.equal(review.aiProvider, 'groq');
  assert.deepEqual(review.toolsUsed, ['get_game_state', 'get_hint_proof']);

  assert.deepEqual(client.requests[0].tools.map((t) => t.function.name), ['get_game_state', 'get_hint_proof']);
  assert.equal(client.requests[0].tools[0].type, 'function');
  const turn2 = client.requests[1].messages;
  const [assistant, toolMessage] = turn2.slice(-2);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.tool_calls[0].id, 'call_0_get_game_state');
  assert.equal(toolMessage.role, 'tool');
  assert.equal(toolMessage.tool_call_id, 'call_0_get_game_state');
  assert.equal(JSON.parse(toolMessage.content).explodedCell, 'row 1, column 1');
});

test('Groq reviews give unknown tools an error result and fall back on failures', async () => {
  const unknown = fakeGroq([toolCalls('get_game_state', 'toString'), reply('Review text.')]);
  assert.equal((await groqReviewer(unknown)('g')).source, 'ai');
  assert.match(unknown.requests[1].messages.at(-1).content, /Unknown tool: toString/);

  for (const responses of [
    [reply('Great game!')], // answered without checking the game
    [new GroqError(429, 'rate limited')],
    [reply('cut off', 'length')],
    Array.from({ length: 4 }, () => toolCalls('get_game_state')), // never finishes
  ]) {
    assert.equal((await groqReviewer(fakeGroq(responses))('g')).source, 'template');
  }
});
