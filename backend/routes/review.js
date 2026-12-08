import { Router } from 'express';
import { HttpError } from '../lib/httpError.js';

// POST /api/games/:gameId/review: the post-game AI review (see lib/gameReview.js).
export function reviewRouter({ gameStore, gameReviewer }) {
  const router = Router();

  router.post('/:gameId/review', async (req, res, next) => {
    try {
      const game = gameStore.get(req.params.gameId);
      if (!game) throw new HttpError(404, `No game found with id ${req.params.gameId}.`);
      // Reviewing a game in progress would hand the player the solver's answers.
      if (game.status !== 'won' && game.status !== 'lost') {
        throw new HttpError(409, 'A review is only available after the game ends.');
      }

      // AI reviews are saved with the game so asking again doesn't cost another LLM call.
      if (game.review) return res.json(game.review);
      const review = await gameReviewer(game);
      if (review.source === 'ai') {
        game.review = review;
        gameStore.save(game);
      }
      res.json(review);
    } catch (err) {
      next(err); // Express 4 does not catch errors from async handlers by itself.
    }
  });

  return router;
}
