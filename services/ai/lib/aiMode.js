// AI_MODE picks where AI text comes from, for both hints and game reviews:
//   live (default) - the AI provider below, when its key is set; otherwise the template
//   mock           - a scripted stand-in, no API call or key (for demos and grading)
//   off            - always the template
export const AI_MODES = ['live', 'mock', 'off'];

// AI_PROVIDER picks which API live mode calls:
//   claude (default) - Anthropic's Claude API, needs ANTHROPIC_API_KEY
//   groq             - Groq's API (free tier), needs GROQ_API_KEY
export const AI_PROVIDERS = ['claude', 'groq'];

function fromEnv(name, allowed, fallback) {
  const value = (process.env[name] || fallback).trim().toLowerCase();
  if (allowed.includes(value)) return value;
  console.warn(`Unknown ${name} "${process.env[name]}"; using "${fallback}". Choose one of: ${allowed.join(', ')}.`);
  return fallback;
}

export const modeFromEnv = () => fromEnv('AI_MODE', AI_MODES, 'live');
export const providerFromEnv = () => fromEnv('AI_PROVIDER', AI_PROVIDERS, 'claude');
