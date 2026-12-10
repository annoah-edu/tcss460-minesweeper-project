const TITLES = {
  safe: 'Safe move found',
  'first-move': 'Getting started',
  none: 'No guaranteed safe move',
};

const PROVIDER_NAMES = { claude: 'Claude', groq: 'Groq' };

const SOURCE_LABELS = {
  ai: '✨ Explained by AI, checked against the solver',
  mock: '🧪 AI mock mode (no API call)',
  template: 'Standard explanation',
};

export default function HintPanel({ game, hint, onGetHint, busy }) {
  const playing = game && (game.status === 'ready' || game.status === 'playing');
  const outOfHints = game && game.status === 'playing' && game.hintsRemaining <= 0;

  return (
    <section className="panel hint-panel" aria-label="AI hint">
      <h2>💡 AI Hint</h2>
      <button type="button" className="primary" onClick={onGetHint} disabled={!playing || busy || outOfHints}>
        Get Hint
      </button>
      {game && (
        <span className="muted hint-count">
          {game.hintsRemaining} of {game.hintsUsed + game.hintsRemaining} hints left
        </span>
      )}

      <div className="hint-box" role="status">
        {hint ? (
          <>
            <strong>{TITLES[hint.type]}</strong>
            <p>{hint.explanation}</p>
            {/* AI and mock hints arrive as structured JSON: steps and a tip. */}
            {hint.steps?.length > 0 && (
              <ol className="hint-steps">
                {hint.steps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
            )}
            {hint.tip && (
              <p className="hint-tip">
                <span className="hint-tip-label">Remember:</span> {hint.tip}
              </p>
            )}
            {hint.type === 'safe' && (
              <span className={`hint-source hint-source--${hint.explanationSource}`}>
                {hint.explanationSource === 'ai' && PROVIDER_NAMES[hint.aiProvider]
                  ? `✨ Explained by AI (${PROVIDER_NAMES[hint.aiProvider]}), checked against the solver`
                  : SOURCE_LABELS[hint.explanationSource] ?? SOURCE_LABELS.template}
              </span>
            )}
          </>
        ) : (
          <p className="muted">
            {game
              ? 'Stuck? A hint highlights a square that is probably safe and explains why.'
              : 'Start a game to use hints.'}
          </p>
        )}
      </div>
    </section>
  );
}
