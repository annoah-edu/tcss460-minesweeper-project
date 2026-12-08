import Anthropic from '@anthropic-ai/sdk';
import { boardView, elapsedSeconds, flagsPlaced } from './board.js';
import { getHint } from './solver.js';

// Phase III: post-game AI review with tool calling.
//
// When a game ends, the LLM writes a short review for the player. Instead of
// being handed a finished summary, it gets two tools and decides which to call:
//   get_game_state  -> the final board, result, time, hints and flags
//   get_hint_proof  -> asks our solver whether a provably safe move existed
//                      just before the game ended (for a loss: before the
//                      losing click), with the solver's proof
// The facts always come from the game and the solver; the LLM only interprets
// them. Reviews are only given once a game is over, so the tools never reveal
// anything the player could still use. If no API key is set, the call fails,
// or the reply is unusable, a template review built from the same tool data is
// returned instead, so the feature always works.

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
- If the player won, congratulate them and mention their time and hints used.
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

const toCell = (game, index) => ({ row: Math.floor(index / game.cols), col: index % game.cols });
const cellLabel = ({ row, col }) => `row ${row + 1}, column ${col + 1}`;

const SYMBOLS = { hidden: '#', flag: 'F', mine: '*', exploded: 'X', 'wrong-flag': 'W' };
const BOARD_LEGEND =
  '# hidden, F flag, * mine, X the mine that exploded, W wrong flag, . empty, 1-8 adjacent mine count. ' +
  'Columns are numbered left to right starting at 1.';

// Tool 1: what the finished game looks like.
export function getGameState(game) {
  const rows = boardView(game).map((cells, r) =>
    `row ${r + 1}: ${cells.map((v) => (v === 0 ? '.' : SYMBOLS[v] ?? String(v))).join('')}`);
  return {
    result: game.status,
    difficulty: game.difficulty,
    rows: game.rows,
    cols: game.cols,
    mines: game.mines,
    elapsedSeconds: elapsedSeconds(game),
    hintsUsed: game.hintsUsed,
    flagsPlaced: flagsPlaced(game),
    explodedCell: game.explodedIndex === null ? null : cellLabel(toCell(game, game.explodedIndex)),
    safeCellsLeftUnrevealed: game.rows * game.cols - game.mines - game.revealedCount,
    board: { legend: BOARD_LEGEND, rows },
  };
}

// Tool 2: was there a safe move just before the game ended? The losing click
// only revealed the mine it hit, so hiding that cell again gives back the
// board the player was looking at when they made the click.
export function getHintProof(game) {
  if (game.status === 'won') {
    return { safeMoveExisted: false, note: 'The player cleared the board, so there was nothing left to prove.' };
  }

  const before = structuredClone(game);
  if (before.explodedIndex !== null) {
    before.revealed[before.explodedIndex] = false;
    before.explodedIndex = null;
  }
  before.status = 'playing';
  before.endedAt = null;

  const hint = getHint(before);
  if (hint.type !== 'safe') {
    return {
      safeMoveExisted: false,
      note: 'From the numbers showing just before the last click, no cell could be proved safe. The player had to guess.',
    };
  }
  return {
    safeMoveExisted: true,
    safeCell: cellLabel(hint),
    rule: hint.proof.rule,
    numbersUsed: hint.proof.numbers.map((n) => `the ${n.value} at ${cellLabel(n)}`),
    explanation: hint.explanation,
  };
}

// Used when the LLM is off or fails: the same facts, written by a template.
export function templateReview(game) {
  const state = getGameState(game);
  const hints = `${state.hintsUsed} hint${state.hintsUsed === 1 ? '' : 's'}`;
  let review;
  if (state.result === 'won') {
    review = `You cleared the ${state.difficulty} board in ${state.elapsedSeconds}s using ${hints}. Nice work!`;
  } else {
    const proof = getHintProof(game);
    review = `You hit the mine at ${state.explodedCell} after ${state.elapsedSeconds}s.`;
    review += proof.safeMoveExisted
      ? ` Before that click, ${proof.safeCell} was provably safe. ${proof.explanation}`
      : ' Before that click, no square could be proved safe from the numbers, so it came down to a guess.';
  }
  return { review, source: 'template', toolsUsed: [] };
}

function clientFromEnv() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });
}

// `client` can be replaced in tests; pass null to always use the template.
export function createGameReviewer({
  client = clientFromEnv(),
  model = process.env.REVIEW_MODEL || DEFAULT_MODEL,
  logger = console,
} = {}) {
  return async function reviewGame(game) {
    if (!client) return templateReview(game);

    const tools = { get_game_state: getGameState, get_hint_proof: getHintProof };
    const toolsUsed = [];
    const messages = [{ role: 'user', content: 'My game just ended. Please review it.' }];

    try {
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
          const text = response.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join(' ')
            .trim();
          // A review written without looking at the game would be made up.
          if (!toolsUsed.includes('get_game_state')) {
            logger.warn('Review LLM answered without checking the game; using the template.');
            return templateReview(game);
          }
          if (!text || text.length > MAX_LENGTH) {
            logger.warn('Review LLM reply was empty or too long; using the template.');
            return templateReview(game);
          }
          return { review: text, source: 'ai', toolsUsed };
        }

        if (response.stop_reason !== 'tool_use') {
          logger.warn(`Review LLM stopped with "${response.stop_reason}"; using the template.`);
          return templateReview(game);
        }

        // Send back the whole assistant turn (thinking blocks included), then
        // one user message with a result for every tool call.
        messages.push({ role: 'assistant', content: response.content });
        const results = response.content
          .filter((block) => block.type === 'tool_use')
          .map((block) => {
            const run = tools[block.name];
            if (!run) {
              return { type: 'tool_result', tool_use_id: block.id, content: `Unknown tool: ${block.name}`, is_error: true };
            }
            if (!toolsUsed.includes(block.name)) toolsUsed.push(block.name);
            return { type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(run(game)) };
          });
        messages.push({ role: 'user', content: results });
      }

      logger.warn(`Review LLM did not finish within ${MAX_TURNS} turns; using the template.`);
      return templateReview(game);
    } catch (err) {
      logger.warn(`Review LLM call failed (${err.status ?? err.name}); using the template.`);
      return templateReview(game);
    }
  };
}
