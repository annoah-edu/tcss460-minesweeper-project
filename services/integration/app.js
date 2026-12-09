import express from 'express';
import { HttpError } from './lib/httpError.js';
import { createDiscordNotifier } from './lib/discord.js';

// The integration service: MineMentor's connection to an outside, non-AI API (Discord).
//   POST /internal/notify/new-record   called by the game service when a best time is beaten
//   GET  /api/notifications            the latest announcements (through the gateway)

const DIFFICULTIES = ['beginner', 'intermediate', 'expert'];
const PLAYER_NAME = /^[A-Za-z0-9 _-]{1,20}$/;
const KEEP_RECENT = 20;

function validateScore(score) {
  const valid = score && typeof score === 'object'
    && typeof score.playerName === 'string' && PLAYER_NAME.test(score.playerName)
    && DIFFICULTIES.includes(score.difficulty)
    && Number.isFinite(score.timeSeconds) && score.timeSeconds >= 0
    && Number.isInteger(score.hintsUsed) && score.hintsUsed >= 0;
  if (!valid) throw new HttpError(400, 'Body must be { score } with playerName, difficulty, timeSeconds and hintsUsed.');
  const { playerName, difficulty, timeSeconds, hintsUsed } = score;
  return { playerName, difficulty, timeSeconds, hintsUsed };
}

function errorHandler(err, req, res, next) {
  let status = 500;
  let message = 'Something went wrong in the integration service.';
  if (err instanceof HttpError) {
    ({ status, message } = err);
  } else if (err.type === 'entity.parse.failed') {
    status = 400;
    message = 'Request body must be valid JSON.';
  } else {
    console.error(err);
  }
  res.status(status).json({ error: { status, message } });
}

export function createApp({ discord = createDiscordNotifier() } = {}) {
  const app = express();
  app.use(express.json({ limit: '10kb' }));
  const recent = [];

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', service: 'integration', discordConfigured: discord.configured });
  });

  app.post('/internal/notify/new-record', async (req, res, next) => {
    try {
      const score = validateScore(req.body?.score);
      const result = await discord.announce(score);
      recent.unshift({ ...score, ...result, at: new Date().toISOString() });
      recent.length = Math.min(recent.length, KEEP_RECENT);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/notifications', (req, res) => {
    res.json({ discordConfigured: discord.configured, notifications: recent });
  });

  app.use((req, res, next) => {
    next(new HttpError(404, `No integration service route for ${req.method} ${req.originalUrl}.`));
  });
  app.use(errorHandler);
  return app;
}
