import { Router } from 'express';
import { HttpError } from '../lib/httpError.js';
import { getGameState, getHintProof } from '../lib/reviewData.js';

// Service-to-service routes. The gateway only forwards /api and /api-docs, so
// browsers can't reach these; the AI service calls them for the review tools.
export function internalRouter({ gameStore }) {
  const router = Router();

  async function findFinishedGame(req) {
    const game = await gameStore.get(req.params.gameId);
    if (!game) throw new HttpError(404, `No game found with id ${req.params.gameId}.`);
    // Reviewing a game in progress would hand the player the solver's answers.
    if (game.status !== 'won' && game.status !== 'lost') {
      throw new HttpError(409, 'A review is only available after the game ends.');
    }
    return game;
  }

  router.get('/games/:gameId/state', (req, res, next) => {
    findFinishedGame(req).then((game) => res.json(getGameState(game)), next);
  });

  router.get('/games/:gameId/proof', (req, res, next) => {
    findFinishedGame(req).then((game) => res.json(getHintProof(game)), next);
  });

  return router;
}
