import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import { DIFFICULTIES, GameOverError } from './lib/board.js';
import { HttpError } from './lib/httpError.js';
import { createGameStore } from './lib/gameStore.js';
import { createScoreStore } from './lib/scoreStore.js';
import { createHintExplainer } from './lib/hintExplainer.js';
import { createGameReviewer } from './lib/gameReview.js';
import { gamesRouter } from './routes/games.js';
import { leaderboardRouter } from './routes/leaderboard.js';
import { reviewRouter } from './routes/review.js';

// The OpenAPI files live in backend/openapi/. They are split across several
// files with $refs, and Swagger UI loads them over HTTP from /api-docs/spec.
const OPENAPI_DIR = fileURLToPath(new URL('./openapi/', import.meta.url));

// Every error leaves the API as { error: { status, message } }.
function errorHandler(err, req, res, next) {
  let status = 500;
  let message = 'Something went wrong on the server.';

  if (err instanceof HttpError) {
    ({ status, message } = err);
  } else if (err instanceof GameOverError) {
    status = 409;
    message = err.message;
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

export function createApp({
  gameStore = createGameStore(),
  scoreStore = createScoreStore(),
  hintExplainer = createHintExplainer(),
  gameReviewer = createGameReviewer(),
} = {}) {
  const app = express();

  app.use(cors({ origin: process.env.CORS_ORIGIN || 'http://localhost:5173' }));
  app.use(express.json({ limit: '10kb' }));

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/difficulties', (req, res) => {
    const difficulties = Object.entries(DIFFICULTIES).map(([id, config]) => ({ id, ...config }));
    res.json({ difficulties });
  });

  // OpenAPI specifications are exposed at /api-docs/spec/openapi.yaml, and Swagger UI is at /api-docs.
  app.use('/api-docs/spec', express.static(OPENAPI_DIR));
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(null, {
    customSiteTitle: 'MineMentor API Docs',
    swaggerOptions: { url: '/api-docs/spec/openapi.yaml' },
  }));

  app.use('/api/games', gamesRouter({ gameStore, scoreStore, hintExplainer }));
  app.use('/api/games', reviewRouter({ gameStore, gameReviewer }));
  app.use('/api/leaderboard', leaderboardRouter({ scoreStore }));

  app.use('/api', (req, res, next) => {
    next(new HttpError(404, `No API route for ${req.method} ${req.originalUrl}.`));
  });
  app.use(errorHandler);

  return app;
}
