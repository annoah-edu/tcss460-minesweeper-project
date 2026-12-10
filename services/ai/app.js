import express from 'express';
import { HttpError } from './lib/httpError.js';
import { createHintExplainer } from './lib/hintExplainer.js';
import { modeFromEnv, providerFromEnv } from './lib/aiMode.js';
import { createGameReviewer } from './lib/gameReview.js';
import { reviewRouter } from './routes/review.js';
import { internalRouter } from './routes/internal.js';

// The AI service: everything that talks to an LLM (Claude or Groq) lives here,
// and it is the only service that holds the API keys.
//   POST /internal/explain-hint      rewords a solver hint (called by the game service)
//   POST /api/games/:gameId/review   post-game review with tool calling (via the gateway)

function errorHandler(err, req, res, next) {
  let status = 500;
  let message = 'Something went wrong in the AI service.';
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

export function createApp({
  hintExplainer = createHintExplainer(),
  gameReviewer = createGameReviewer(),
} = {}) {
  const app = express();
  // Long proofs can be a few KB, so allow more than the game service does.
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'ai',
      aiMode: modeFromEnv(),
      aiProvider: providerFromEnv(),
      claudeConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
      groqConfigured: Boolean(process.env.GROQ_API_KEY),
    });
  });

  app.use('/internal', internalRouter({ hintExplainer }));
  app.use('/api/games', reviewRouter({ gameReviewer }));

  app.use((req, res, next) => {
    next(new HttpError(404, `No AI service route for ${req.method} ${req.originalUrl}.`));
  });
  app.use(errorHandler);
  return app;
}
