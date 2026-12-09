import { Router } from 'express';
import { HttpError } from '../lib/httpError.js';

const isCell = (c) => c && Number.isInteger(c.row) && Number.isInteger(c.col);
const isNumberCell = (n) => isCell(n) && Number.isInteger(n.value);

// The hint must look like the solver's output before the explainer reads it.
function validateHint(hint) {
  if (!hint || typeof hint !== 'object' || typeof hint.type !== 'string' || typeof hint.explanation !== 'string') {
    throw new HttpError(400, 'Body must be { hint } with the solver hint to explain.');
  }
  if (hint.type !== 'safe') return hint;
  const { proof } = hint;
  const valid = isCell(hint) && proof && typeof proof.rule === 'string'
    && Array.isArray(proof.numbers) && proof.numbers.every(isNumberCell)
    && Array.isArray(proof.knownMines) && proof.knownMines.every(isCell)
    && (proof.mineSteps === undefined || (Array.isArray(proof.mineSteps)
      && proof.mineSteps.every((s) => isCell(s?.mine) && Array.isArray(s.numbers) && s.numbers.every(isNumberCell))));
  if (!valid) throw new HttpError(400, 'A safe hint needs a row, column and the solver proof.');
  return hint;
}

// Service-to-service route: the game service sends each solver hint here to be
// explained. The gateway never forwards /internal, so browsers can't call it.
export function internalRouter({ hintExplainer }) {
  const router = Router();

  router.post('/explain-hint', async (req, res, next) => {
    try {
      const hint = validateHint(req.body?.hint);
      res.json({ hint: await hintExplainer(hint) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
