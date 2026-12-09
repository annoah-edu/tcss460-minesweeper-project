import { HttpError } from './httpError.js';

// The game service keeps no database of its own: games and scores are read and
// written through the save service over HTTP. These objects have the same
// methods the routes used before the split (add, get, save, top), but async.

const SAVE_URL = process.env.SAVE_SERVICE_URL || 'http://localhost:3004';
const TIMEOUT_MS = 5000;

export function createSaveClient({ baseUrl = SAVE_URL } = {}) {
  async function call(method, route, body) {
    let res;
    try {
      res = await fetch(`${baseUrl}/internal${route}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(503, 'The save service is not responding. Please try again in a moment.');
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(502, `The save service answered ${res.status}.`);
    return res.status === 204 ? true : res.json();
  }

  const gameStore = {
    async add(game) {
      const { gameId, createdAt } = await call('POST', '/games', { game });
      game.id = gameId;
      game.createdAt = createdAt;
      return gameId;
    },
    async get(id) {
      const found = await call('GET', `/games/${encodeURIComponent(id)}`);
      return found?.game ?? null;
    },
    async save(game) {
      if (!(await call('PUT', `/games/${encodeURIComponent(game.id)}`, { game }))) {
        throw new HttpError(404, `No game found with id ${game.id}.`);
      }
    },
  };

  const scoreStore = {
    async add(score) {
      return (await call('POST', '/scores', { score })).score;
    },
    async top(difficulty, limit) {
      const params = new URLSearchParams({ difficulty, limit: String(limit) });
      return (await call('GET', `/scores?${params}`)).scores;
    },
  };

  return { gameStore, scoreStore };
}
