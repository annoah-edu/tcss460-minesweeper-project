import { boardView, elapsedSeconds, flagsPlaced } from './board.js';
import { getHint } from './solver.js';

// The facts behind the post-game AI review. The AI service calls these through
// GET /internal/games/:gameId/state and /proof (see routes/internal.js) when
// Claude uses its get_game_state and get_hint_proof tools. They only work once a
// game has ended, so they never reveal anything the player could still use.

const toCell = (game, index) => ({ row: Math.floor(index / game.cols), col: index % game.cols });
const cellLabel = ({ row, col }) => `row ${row + 1}, column ${col + 1}`;

const SYMBOLS = { hidden: '#', flag: 'F', mine: '*', exploded: 'X', 'wrong-flag': 'W' };
const BOARD_LEGEND =
  '# hidden, F flag, * mine, X the mine that exploded, W wrong flag, . empty, 1-8 adjacent mine count. ' +
  'Columns are numbered left to right starting at 1.';

// get_game_state: what the finished game looks like.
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
    // Winning flags every mine automatically (see board.js), so after a win the
    // flags say nothing about how the player played. Leave them out.
    ...(game.status === 'won'
      ? { note: 'Winning flags every mine automatically, so the F cells on this board are not flags the player placed.' }
      : { flagsPlaced: flagsPlaced(game) }),
    explodedCell: game.explodedIndex === null ? null : cellLabel(toCell(game, game.explodedIndex)),
    safeCellsLeftUnrevealed: game.rows * game.cols - game.mines - game.revealedCount,
    board: { legend: BOARD_LEGEND, rows },
  };
}

// get_hint_proof: was there a safe move just before the game ended? The losing
// click only revealed the mine it hit, so hiding that cell again gives back the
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
