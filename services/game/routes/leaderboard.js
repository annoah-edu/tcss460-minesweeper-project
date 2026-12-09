import { Router } from 'express';
import { validateDifficulty, validateLimit } from '../lib/validate.js';

export function leaderboardRouter({ scoreStore }) {
  const router = Router();

  // GET /api/leaderboard?difficulty=beginner&limit=10
  router.get('/', async (req, res, next) => {
    try {
      const difficulty = validateDifficulty(req.query.difficulty ?? 'beginner');
      const limit = validateLimit(req.query.limit);
      res.json({ difficulty, scores: await scoreStore.top(difficulty, limit) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
