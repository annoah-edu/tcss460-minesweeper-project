import express from 'express';
import { HttpError } from './lib/httpError.js';
import { createGameStore } from './lib/gameStore.js';
import { createScoreStore } from './lib/scoreStore.js';

// The save service: the only service that reads or writes the SQLite database.
// The game service calls these routes; the gateway never forwards /internal.
//   POST /internal/games          { game } -> { gameId, createdAt }
//   GET  /internal/games/:gameId  -> { game }
//   PUT  /internal/games/:gameId  { game } -> 204
//   POST /internal/scores         { score } -> { score } with its leaderboard rank
//   GET  /internal/scores?difficulty=beginner&limit=10 -> { scores }

const DIFFICULTIES = ['beginner', 'intermediate', 'expert'];

function requireGame(body) {
  const game = body?.game;
  if (!game || typeof game !== 'object' || Array.isArray(game)) throw new HttpError(400, 'Body must be { game }.');
  return game;
}

function requireScore(body) {
  const score = body?.score;
  const valid = score && typeof score.playerName === 'string' && DIFFICULTIES.includes(score.difficulty)
    && Number.isFinite(score.timeSeconds) && Number.isInteger(score.hintsUsed ?? 0);
  if (!valid) throw new HttpError(400, 'Body must be { score } with playerName, difficulty, timeSeconds and hintsUsed.');
  const { playerName, difficulty, timeSeconds, hintsUsed = 0 } = score;
  return { playerName, difficulty, timeSeconds, hintsUsed };
}

function errorHandler(err, req, res, next) {
  let status = 500;
  let message = 'Something went wrong in the save service.';
  if (err instanceof HttpError) {
    ({ status, message } = err);
  } else if (err.type === 'entity.parse.failed') {
    status = 400;
    message = 'Request body must be valid JSON.';
  } else if (err.type === 'entity.too.large') {
    status = 413;
    message = 'Request body is too large.';
  } else {
    console.error(err);
  }
  res.status(status).json({ error: { status, message } });
}

export function createApp({ gameStore = createGameStore(), scoreStore = createScoreStore() } = {}) {
  const app = express();
  // An Expert game's full state (480 cells) is a few KB of JSON.
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', service: 'save' });
  });

  app.post('/internal/games', (req, res) => {
    const game = requireGame(req.body);
    gameStore.add(game);
    res.status(201).json({ gameId: game.id, createdAt: game.createdAt });
  });

  app.get('/internal/games/:gameId', (req, res) => {
    const game = gameStore.get(req.params.gameId);
    if (!game) throw new HttpError(404, `No game found with id ${req.params.gameId}.`);
    res.json({ game });
  });

  app.put('/internal/games/:gameId', (req, res) => {
    const game = requireGame(req.body);
    game.id = req.params.gameId;
    if (!gameStore.save(game)) throw new HttpError(404, `No game found with id ${req.params.gameId}.`);
    res.status(204).end();
  });

  app.post('/internal/scores', (req, res) => {
    res.status(201).json({ score: scoreStore.add(requireScore(req.body)) });
  });

  app.get('/internal/scores', (req, res) => {
    const { difficulty } = req.query;
    const limit = Number(req.query.limit ?? 10);
    if (!DIFFICULTIES.includes(difficulty) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new HttpError(400, 'difficulty must be beginner, intermediate or expert, and limit 1-100.');
    }
    res.json({ scores: scoreStore.top(difficulty, limit) });
  });

  app.use((req, res, next) => {
    next(new HttpError(404, `No save service route for ${req.method} ${req.originalUrl}.`));
  });
  app.use(errorHandler);
  return app;
}
