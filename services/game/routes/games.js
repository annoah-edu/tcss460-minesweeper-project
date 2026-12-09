import { Router } from 'express';
import {
  assertPlayable, boardView, createGame, elapsedSeconds, flagsPlaced, reveal, toggleFlag,
} from '../lib/board.js';
import { HttpError } from '../lib/httpError.js';
import { getHint } from '../lib/solver.js';
import { validateCell, validateDifficulty, validatePlayerName } from '../lib/validate.js';

// Keeps AI cost down: each hint can mean one Claude call in the AI service.
const HINTS_PER_GAME = Number(process.env.HINTS_PER_GAME) || 3;

export function toGameResponse(game) {
  const flags = flagsPlaced(game);
  return {
    gameId: game.id,
    difficulty: game.difficulty,
    playerName: game.playerName,
    rows: game.rows,
    cols: game.cols,
    mines: game.mines,
    flagsPlaced: flags,
    minesRemaining: game.mines - flags,
    status: game.status,
    elapsedSeconds: elapsedSeconds(game),
    hintsUsed: game.hintsUsed,
    hintsRemaining: HINTS_PER_GAME - game.hintsUsed,
    board: boardView(game),
  };
}

// Express 4 does not catch errors from async handlers by itself.
const asyncRoute = (handler) => (req, res, next) => handler(req, res).catch(next);

// Games are loaded from and saved to the save service, so two requests for the
// same game (a double click, say) could both load it before either saves.
// Requests that change a game wait their turn, one game at a time.
function createGameLocks() {
  const queues = new Map();
  return async function withGameLock(gameId, task) {
    const previous = queues.get(gameId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    queues.set(gameId, tail);
    tail.then(() => { if (queues.get(gameId) === tail) queues.delete(gameId); });
    return run;
  };
}

export function gamesRouter({ gameStore, scoreStore, hintExplainer, notifyNewRecord = () => {} }) {
  const router = Router();
  const withGameLock = createGameLocks();

  async function findGame(req) {
    const game = await gameStore.get(req.params.gameId);
    if (!game) throw new HttpError(404, `No game found with id ${req.params.gameId}.`);
    return game;
  }

  // Start a new game. Mines are not placed until the first reveal.
  router.post('/', asyncRoute(async (req, res) => {
    const difficulty = validateDifficulty(req.body?.difficulty);
    const playerName = validatePlayerName(req.body?.playerName);
    const game = createGame(difficulty);
    game.playerName = playerName;
    await gameStore.add(game);
    res.status(201).json(toGameResponse(game));
  }));

  router.get('/:gameId', asyncRoute(async (req, res) => {
    res.json(toGameResponse(await findGame(req)));
  }));

  router.post('/:gameId/reveal', asyncRoute(async (req, res) => {
    const game = await withGameLock(req.params.gameId, async () => {
      const loaded = await findGame(req);
      const { row, col } = validateCell(req.body, loaded);
      reveal(loaded, row, col);
      await gameStore.save(loaded);
      return loaded;
    });

    // The server times the game, so a score can't be faked from the browser.
    let newScore = null;
    if (game.status === 'won' && game.playerName) {
      newScore = await scoreStore.add({
        playerName: game.playerName,
        difficulty: game.difficulty,
        timeSeconds: elapsedSeconds(game),
        hintsUsed: game.hintsUsed,
      });
      // A new best time for this difficulty is announced on Discord by the integration service.
      if (newScore.rank === 1) notifyNewRecord(newScore);
    }
    res.json({ ...toGameResponse(game), newScore });
  }));

  router.post('/:gameId/flag', asyncRoute(async (req, res) => {
    const game = await withGameLock(req.params.gameId, async () => {
      const loaded = await findGame(req);
      const { row, col } = validateCell(req.body, loaded);
      toggleFlag(loaded, row, col);
      await gameStore.save(loaded);
      return loaded;
    });
    res.json(toGameResponse(game));
  }));

  // The rule-based solver picks the hint and proves it. The AI service only
  // rewords the explanation, and the template is used if it fails.
  router.post('/:gameId/hint', asyncRoute(async (req, res) => {
    const { game, hint } = await withGameLock(req.params.gameId, async () => {
      const loaded = await findGame(req);
      assertPlayable(loaded);
      const found = getHint(loaded);
      if (found.type !== 'first-move') {
        if (loaded.hintsUsed >= HINTS_PER_GAME) {
          throw new HttpError(429, `Hint limit reached (${HINTS_PER_GAME} per game).`);
        }
        // Counted and saved before the AI call, so parallel requests can't pass the limit.
        loaded.hintsUsed++;
        await gameStore.save(loaded);
      }
      return { game: loaded, hint: found };
    });
    // The lock is released first: a slow AI reply doesn't hold up the player's clicks.
    const explained = await hintExplainer(hint); // calls the AI service
    res.json({ hint: explained, hintsUsed: game.hintsUsed, hintsRemaining: HINTS_PER_GAME - game.hintsUsed });
  }));

  return router;
}
