import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const DATA_DIR = fileURLToPath(new URL('../data/', import.meta.url));

// In-progress games live in a database. This provides methods to add, get, and save games. Games older than maxAgeMs (24 hours) are automatically pruned from the database.
export function createGameStore({ dbPath = process.env.DB_FILE || path.join(DATA_DIR, "minesweeper.db"), maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  const games = new Map();

  db.exec(`
    CREATE TABLE IF NOT EXISTS games (
      game_id     TEXT PRIMARY KEY,
      created_at  INTEGER NOT NULL,
      state       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_games_created_at ON games (created_at);
  `);

  // Database statements for easier use.
  const insert = db.prepare('INSERT INTO games (game_id, created_at, state) VALUES (?, ?, ?)');
  const update = db.prepare('UPDATE games SET state = ? WHERE game_id = ?');
  const select = db.prepare('SELECT state FROM games WHERE game_id = ?');
  const prune = db.prepare('DELETE FROM games WHERE created_at < ?');

  return {
    add(game, now = Date.now()) {
      prune.run(now - maxAgeMs);
      game.id = randomUUID();
      game.createdAt = now;
      insert.run(game.id, now, JSON.stringify(game));
      return game.id;
    },

    get(id) {
      const row = select.get(id);
      return row ? JSON.parse(row.state) : null;
    },

    // Returns false if the game no longer exists (for example, it was pruned).
    save(game) {
      return update.run(JSON.stringify(game), game.id).changes > 0;
    },

    close() {
      db.close();
    },
  };
}
