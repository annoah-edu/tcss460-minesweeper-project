// HTTP clients for the other services the game service calls.
// Both are optional: if a service is down, the game keeps working.

const AI_URL = process.env.AI_SERVICE_URL || 'http://localhost:3002';
const INTEGRATION_URL = process.env.INTEGRATION_SERVICE_URL || 'http://localhost:3003';
// The AI service gives Claude 8 seconds, so wait a little longer than that.
const AI_TIMEOUT_MS = 10000;
const NOTIFY_TIMEOUT_MS = 5000;

async function postJson(url, body, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

// Sends a solver hint to the AI service to be explained. If the AI service
// can't be reached, the solver's own (template) explanation is used.
export function createAiHintExplainer({ baseUrl = AI_URL, logger = console } = {}) {
  return async function explainHint(hint) {
    if (hint.type !== 'safe') return { ...hint, explanationSource: 'template' };
    try {
      const { hint: explained } = await postJson(`${baseUrl}/internal/explain-hint`, { hint }, AI_TIMEOUT_MS);
      // Only the wording comes from the AI service; the cell and proof stay the solver's.
      const { explanation, steps, tip, explanationSource, aiProvider } = explained ?? {};
      if (typeof explanation !== 'string' || !['ai', 'mock', 'template'].includes(explanationSource)) {
        throw new Error('the AI service sent an unexpected reply');
      }
      return {
        ...hint, explanation, steps, tip, explanationSource,
        ...(['claude', 'groq'].includes(aiProvider) && { aiProvider }),
      };
    } catch (err) {
      logger.warn(`AI service unavailable (${err.message}); using the template explanation.`);
      return { ...hint, explanationSource: 'template' };
    }
  };
}

// Tells the integration service about a new best time so it can post it to
// Discord. It runs in the background: the player's response never waits for it.
export function createRecordNotifier({ baseUrl = INTEGRATION_URL, logger = console } = {}) {
  return function notifyNewRecord(score) {
    postJson(`${baseUrl}/internal/notify/new-record`, { score }, NOTIFY_TIMEOUT_MS)
      .catch((err) => logger.warn(`Integration service unavailable (${err.message}); record not announced.`));
  };
}
