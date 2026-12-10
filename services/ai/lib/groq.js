// A small client for Groq's chat completions API (OpenAI-compatible format).
// https://console.groq.com/docs/structured-outputs
// https://console.groq.com/docs/tool-use
//
// Used when AI_PROVIDER=groq. Groq has a free tier, and the gpt-oss models
// support both strict JSON output (hints) and tool calling (game reviews),
// though not in the same request.

const API_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

export class GroqError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GroqError';
    this.status = status;
  }
}

// `fetchImpl` can be replaced in tests so they never reach Groq.
export function createGroqClient({ apiKey, timeoutMs, fetchImpl = fetch }) {
  return {
    async chat(body) {
      const res = await fetchImpl(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        // 429 is the free tier's rate limit; 401 is a bad or deleted key.
        throw new GroqError(res.status, `Groq answered ${res.status}`);
      }
      return res.json();
    },
  };
}

export function groqClientFromEnv(timeoutMs) {
  if (!process.env.GROQ_API_KEY) return null;
  return createGroqClient({ apiKey: process.env.GROQ_API_KEY, timeoutMs });
}
