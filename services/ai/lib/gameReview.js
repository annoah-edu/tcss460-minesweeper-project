import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from './httpError.js';
import { modeFromEnv, providerFromEnv } from './aiMode.js';
import { DEFAULT_GROQ_MODEL, groqClientFromEnv } from './groq.js';

// Phase III: post-game AI review with tool calling.
//
// When a game ends, the LLM writes a short review for the player. Instead of
// being handed a finished summary, it gets two tools and decides which to call.
// The game service owns the games and the solver, so each tool is an HTTP call
// to it (see createGameServiceTools):
//   get_game_state  -> the final board, result, time, hints and flags
//   get_hint_proof  -> asks our solver whether a provably safe move existed
//                      just before the game ended (for a loss: before the
//                      losing click), with the solver's proof
// The facts always come from the game and the solver; the LLM only interprets
// them. Reviews are only given once a game is over, so the tools never reveal
// anything the player could still use. If no API key is set, the call fails,
// or the reply is unusable, a template review built from the same tool data is
// returned instead, so the feature always works as long as the game service is up.

const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEOUT_MS = 15000;
// Haiku thinks before it answers and that counts toward max_tokens, so leave room.
const MAX_TOKENS = 4096;
// Two tools plus a final answer fit in three turns; one spare in case it repeats a call.
const MAX_TURNS = 4;
const MAX_LENGTH = 1200;

const SYSTEM_PROMPT = `You are a friendly Minesweeper coach inside a game called MineMentor.
The player's game has just ended. Write a short review that helps them improve.

You have two tools:
- get_game_state: the final board and the result. Always call this first.
- get_hint_proof: asks the solver whether a provably safe move existed just before the game ended. Call it when the player lost, to find out whether the losing click was a forced guess or a mistake.

Rules:
- Only state facts that come from the tool results. Do not guess about cells or moves the tools did not report.
- Name cells exactly as "row R, column C".
- If the player lost and a safe move existed, name that cell and explain the solver's reasoning simply. If no safe move existed, tell them the loss came down to a guess.
- If the player won, congratulate them and mention their time and hints used. The tools can't tell whether the player guessed or how they placed flags, so don't comment on either.
- Three to five short sentences, plain text, no lists or markdown, under 900 characters.
- Speak to the player as "you".`;

export const TOOL_DEFINITIONS = [
  {
    name: 'get_game_state',
    description:
      'Returns the finished game: result (won or lost), difficulty, time in seconds, hints used, flags placed, ' +
      'the cell that exploded (if lost), and the final board as text rows with a legend.',
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'get_hint_proof',
    description:
      'Runs the rule-based solver on the board as it was just before the game ended (for a loss, before the ' +
      'losing click). Returns whether a provably safe cell existed and, if so, which cell and the proof.',
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
];

const GAME_URL = process.env.GAME_SERVICE_URL || 'http://localhost:3001';
const TOOL_TIMEOUT_MS = 5000;
const TOOL_PATHS = { get_game_state: 'state', get_hint_proof: 'proof' };

// Runs a tool by asking the game service, which owns the games and the solver:
// GET /internal/games/:gameId/state or /proof. Its 404 (no such game) and 409
// (game not over yet) errors are passed on to the player unchanged.
export function createGameServiceTools({ baseUrl = GAME_URL } = {}) {
  return async function runTool(name, gameId) {
    let res;
    try {
      res = await fetch(`${baseUrl}/internal/games/${encodeURIComponent(gameId)}/${TOOL_PATHS[name]}`, {
        signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(502, 'The game service is not responding, so the game cannot be reviewed.');
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const status = [404, 409].includes(res.status) ? res.status : 502;
      throw new HttpError(status, body?.error?.message ?? 'The game service could not load this game.');
    }
    return body;
  };
}

// Used when the LLM is off or fails: the same facts, written by a template.
export function templateReview(state, proof) {
  const hints = `${state.hintsUsed} hint${state.hintsUsed === 1 ? '' : 's'}`;
  let review;
  if (state.result === 'won') {
    review = `You cleared the ${state.difficulty} board in ${state.elapsedSeconds}s using ${hints}. Nice work!`;
  } else {
    review = `You hit the mine at ${state.explodedCell} after ${state.elapsedSeconds}s.`;
    review += proof.safeMoveExisted
      ? ` Before that click, ${proof.safeCell} was provably safe. ${proof.explanation}`
      : ' Before that click, no square could be proved safe from the numbers, so it came down to a guess.';
  }
  return { review, source: 'template', toolsUsed: [] };
}

// AI_MODE=mock: a scripted stand-in for Claude with the same messages.create()
// shape. It goes through the real tool-calling loop below, so its tools are
// real HTTP calls to the game service; only the writing is scripted. Like
// Claude, it reads the game first, asks for the proof only after a loss, and
// writes the review from the tool results it got back.
export function createMockClaude() {
  const toolUse = (name) => ({
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: `mock_${name}`, name, input: {} }],
  });

  // Every tool result the loop has sent back so far, by tool name.
  function toolResults(messages) {
    const ids = {};
    for (const m of messages) {
      if (m.role === 'assistant') for (const b of m.content) if (b.type === 'tool_use') ids[b.id] = b.name;
    }
    const results = {};
    for (const m of messages) {
      if (m.role === 'user' && Array.isArray(m.content)) {
        for (const r of m.content) if (r.type === 'tool_result' && !r.is_error) results[ids[r.tool_use_id]] = JSON.parse(r.content);
      }
    }
    return results;
  }

  function writeReview(state, proof) {
    const hints = state.hintsUsed === 0 ? 'no hints' : `${state.hintsUsed} hint${state.hintsUsed === 1 ? '' : 's'}`;
    if (state.result === 'won') {
      return `Well played! You cleared the ${state.difficulty} board in ${state.elapsedSeconds}s using ${hints}. ` +
        (state.hintsUsed === 0
          ? 'Doing it without any hints means you are already reading the numbers well. Try the next difficulty up.'
          : 'Next game, try finding one of those safe squares yourself before pressing Get Hint.');
    }
    if (proof?.safeMoveExisted) {
      return `You hit the mine at ${state.explodedCell} after ${state.elapsedSeconds}s, but that click wasn't forced. ` +
        `The solver could prove ${proof.safeCell} was safe: ${proof.explanation} ` +
        'Before guessing, look for a number that already touches all of its mines.';
    }
    return `You hit the mine at ${state.explodedCell} after ${state.elapsedSeconds}s. ` +
      'The solver checked the board just before that click and no square could be proved safe, so it came down ' +
      'to a guess. That loss was bad luck, not a mistake.';
  }

  return {
    messages: {
      async create({ messages }) {
        const results = toolResults(messages);
        if (!results.get_game_state) return toolUse('get_game_state');
        const state = results.get_game_state;
        if (state.result === 'lost' && !results.get_hint_proof) return toolUse('get_hint_proof');
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: writeReview(state, results.get_hint_proof) }] };
      },
    },
  };
}

function clientFromEnv() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });
}

// The same two tools in Groq's (OpenAI-style) format.
const GROQ_TOOLS = TOOL_DEFINITIONS.map(({ name, description, input_schema: parameters }) => ({
  type: 'function',
  function: { name, description, parameters },
}));

// Runs one tool call from the model. Unknown names get an error result, never a crash.
async function runToolCall(name, tool, toolsUsed) {
  if (!Object.hasOwn(TOOL_PATHS, name)) return { content: `Unknown tool: ${name}`, isError: true };
  if (!toolsUsed.includes(name)) toolsUsed.push(name);
  return { content: JSON.stringify(await tool(name)), isError: false };
}

// Claude's tool loop (also used by the mock, which has the same shape).
// Returns { text } when the model finishes, or { failure } to use the template.
async function claudeLoop({ client, model, tool, toolsUsed }) {
  const messages = [{ role: 'user', content: 'My game just ended. Please review it.' }];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      output_config: { effort: 'low' },
      system: SYSTEM_PROMPT,
      tools: TOOL_DEFINITIONS,
      messages,
    });

    if (response.stop_reason === 'end_turn') {
      return { text: response.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ') };
    }
    if (response.stop_reason !== 'tool_use') return { failure: `stopped with "${response.stop_reason}"` };

    // Send back the whole assistant turn (thinking blocks included), then
    // one user message with a result for every tool call.
    messages.push({ role: 'assistant', content: response.content });
    const results = await Promise.all(response.content
      .filter((block) => block.type === 'tool_use')
      .map(async (block) => {
        const { content, isError } = await runToolCall(block.name, tool, toolsUsed);
        return { type: 'tool_result', tool_use_id: block.id, content, ...(isError && { is_error: true }) };
      }));
    messages.push({ role: 'user', content: results });
  }
  return { failure: `did not finish within ${MAX_TURNS} turns` };
}

// Groq's tool loop: OpenAI-style tool_calls, answered with role "tool" messages.
async function groqLoop({ client, model, tool, toolsUsed }) {
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'My game just ended. Please review it.' },
  ];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.chat({
      model,
      max_completion_tokens: MAX_TOKENS,
      ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
      tools: GROQ_TOOLS,
      messages,
    });
    const choice = response.choices?.[0];
    const calls = choice?.message?.tool_calls ?? [];

    if (choice?.finish_reason === 'stop' && calls.length === 0) return { text: choice.message.content ?? '' };
    if (choice?.finish_reason !== 'tool_calls' || calls.length === 0) {
      return { failure: `stopped with "${choice?.finish_reason}"` };
    }

    // Send back the assistant turn with its tool calls, then one "tool" message per call.
    messages.push({ role: 'assistant', content: choice.message.content ?? '', tool_calls: calls });
    for (const call of calls) {
      const { content } = await runToolCall(call.function?.name, tool, toolsUsed);
      messages.push({ role: 'tool', tool_call_id: call.id, name: call.function?.name, content });
    }
  }
  return { failure: `did not finish within ${MAX_TURNS} turns` };
}

// `client`, `runTool`, `mode` and `provider` can be replaced in tests; client: null always uses the template.
// AI_MODE works as it does for hints: live uses AI_PROVIDER (Claude or Groq) when
// its key is set, mock uses the scripted stand-in above, off always uses the template.
export function createGameReviewer({
  mode = modeFromEnv(),
  provider = providerFromEnv(),
  client = {
    live: provider === 'groq' ? () => groqClientFromEnv(TIMEOUT_MS) : clientFromEnv,
    mock: createMockClaude,
    off: () => null,
  }[mode](),
  runTool = createGameServiceTools(),
  model = provider === 'groq' ? process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL : process.env.REVIEW_MODEL || DEFAULT_MODEL,
  logger = console,
} = {}) {
  // The mock speaks Claude's format, whatever the provider.
  const useGroq = mode === 'live' && provider === 'groq';
  const loop = useGroq ? groqLoop : claudeLoop;
  const label = useGroq ? 'Review LLM (Groq)' : 'Review LLM';

  return async function reviewGame(gameId) {
    // Each tool is fetched at most once per review, however often the model asks.
    const results = new Map();
    const tool = (name) => {
      if (!results.has(name)) results.set(name, runTool(name, gameId));
      return results.get(name);
    };
    const fallback = async () => templateReview(await tool('get_game_state'), await tool('get_hint_proof'));

    // Checked before any LLM call: errors here (no such game, game not over,
    // game service down) go back to the player instead of becoming a review.
    await tool('get_game_state');
    if (!client || mode === 'off') return fallback();

    const toolsUsed = [];
    let outcome;
    try {
      outcome = await loop({ client, model, tool, toolsUsed });
    } catch (err) {
      // Game service errors from a tool call still reach the player.
      if (err instanceof HttpError) throw err;
      logger.warn(`${label} call failed (${err.status ?? err.name}); using the template.`);
      return fallback();
    }

    if (outcome.failure) {
      logger.warn(`${label} ${outcome.failure}; using the template.`);
      return fallback();
    }
    const text = outcome.text.trim();
    // A review written without looking at the game would be made up.
    if (!toolsUsed.includes('get_game_state')) {
      logger.warn(`${label} answered without checking the game; using the template.`);
      return fallback();
    }
    if (!text || text.length > MAX_LENGTH) {
      logger.warn(`${label} reply was empty or too long; using the template.`);
      return fallback();
    }
    if (mode === 'mock') return { review: text, source: 'mock', toolsUsed };
    return { review: text, source: 'ai', aiProvider: provider, toolsUsed };
  };
}
