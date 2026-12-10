import { useState } from 'react';
import { getReview } from '../api.js';
import './GameReview.css';

// Friendly names for the tools the AI called (see services/ai/lib/gameReview.js).
const TOOL_NAMES = { get_game_state: 'your board', get_hint_proof: "the solver's proof" };

// Matches the hint panel: AI, mock (scripted stand-in, no API call) or template.
const PROVIDER_NAMES = { claude: 'Claude', groq: 'Groq' };

const SOURCE_LABELS = {
  ai: (checked, provider) => `✨ Written by AI${provider ? ` (${provider})` : ''} after checking ${checked}`,
  mock: (checked) => `🧪 AI mock mode: checked ${checked} (no API call)`,
  template: () => 'Standard review',
};

// Shown under the board once a game ends. Remount it with key={gameId} so a
// new game starts with a fresh button.
export default function GameReview({ gameId }) {
  const [review, setReview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function handleReview() {
    setLoading(true);
    setError('');
    try {
      setReview(await getReview(gameId));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  const checked = review?.toolsUsed.map((name) => TOOL_NAMES[name] ?? name).join(' and ');

  return (
    <section className="game-review" aria-label="Game review" aria-live="polite">
      {!review && (
        <button type="button" className="primary" onClick={handleReview} disabled={loading}>
          {loading ? 'Reviewing your game…' : '🧠 Review my game'}
        </button>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {review && (
        <>
          <h3>Game review</h3>
          <p>{review.review}</p>
          <span className={`review-source review-source--${review.source}`}>
            {SOURCE_LABELS[review.source]?.(checked, PROVIDER_NAMES[review.aiProvider]) ?? SOURCE_LABELS.template()}
          </span>
        </>
      )}
    </section>
  );
}
