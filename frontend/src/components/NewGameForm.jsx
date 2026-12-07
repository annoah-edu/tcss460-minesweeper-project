import { useState } from 'react';

const STORAGE_KEY = 'minementor:newGame';

// Remembers the last difficulty and name so players don't retype them.
// Storage can be blocked (private mode, disabled site data), so failures are ignored.
function loadSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
  } catch {
    return {};
  }
}

function save(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore: the form still works without storage.
  }
}

export function difficultyLabel(id) {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export default function NewGameForm({ difficulties, onStart, disabled }) {
  const [difficulty, setDifficulty] = useState(() => loadSaved().difficulty ?? 'beginner');
  const [playerName, setPlayerName] = useState(() => loadSaved().playerName ?? '');

  // Fall back to beginner if a saved difficulty no longer exists on the server.
  const selected = difficulties.length === 0 || difficulties.some((d) => d.id === difficulty)
    ? difficulty
    : 'beginner';

  function handleSubmit(event) {
    event.preventDefault();
    const name = playerName.trim();
    save({ difficulty: selected, playerName: name });
    onStart({ difficulty: selected, playerName: name || undefined });
  }

  return (
    <form className="new-game" onSubmit={handleSubmit}>
      <label>
        Difficulty
        <select value={selected}onChange={(e) => setDifficulty(e.target.value)}>
          {difficulties.map((d) => (
            <option key={d.id} value={d.id}>
              {difficultyLabel(d.id)} ({d.rows}×{d.cols}, {d.mines} mines)
            </option>
          ))}
        </select>
      </label>

      <label>
        Name for the leaderboard
        <input
          type="text"
          value={playerName}
          onChange={(e) => setPlayerName(e.target.value)}
          placeholder="Optional"
          maxLength={20}
        />
      </label>

      <button type="submit" className="primary" disabled={disabled || difficulties.length === 0}>
        New Game
      </button>
    </form>
  );
}
