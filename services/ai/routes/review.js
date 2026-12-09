import { Router } from 'express';

// How many AI reviews to keep. Games are deleted after 24 hours anyway.
const MAX_SAVED_REVIEWS = 500;

// POST /api/games/:gameId/review: the post-game AI review (see lib/gameReview.js).
// The gateway sends this one route here; every other /api/games route goes to the game service.
export function reviewRouter({ gameReviewer }) {
  const router = Router();
  // AI reviews are saved so asking again doesn't cost another LLM call.
  const saved = new Map();

  router.post('/:gameId/review', async (req, res, next) => {
    try {
      const { gameId } = req.params;
      if (saved.has(gameId)) return res.json(saved.get(gameId));

      // The game service checks the game exists and is over (404 / 409 otherwise).
      const review = await gameReviewer(gameId);
      if (review.source === 'ai') {
        if (saved.size >= MAX_SAVED_REVIEWS) saved.delete(saved.keys().next().value);
        saved.set(gameId, review);
      }
      res.json(review);
    } catch (err) {
      next(err); // Express 4 does not catch errors from async handlers by itself.
    }
  });

  return router;
}
