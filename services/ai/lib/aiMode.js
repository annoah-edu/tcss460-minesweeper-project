// AI_MODE picks where AI text comes from, for both hints and game reviews:
//   live (default) - Claude, when ANTHROPIC_API_KEY is set; otherwise the template
//   mock           - a scripted stand-in for Claude, no API call or key (for demos and grading)
//   off            - always the template
export const AI_MODES = ['live', 'mock', 'off'];

export function modeFromEnv() {
  const mode = (process.env.AI_MODE || 'live').trim().toLowerCase();
  if (AI_MODES.includes(mode)) return mode;
  console.warn(`Unknown AI_MODE "${process.env.AI_MODE}"; using "live". Choose one of: ${AI_MODES.join(', ')}.`);
  return 'live';
}
