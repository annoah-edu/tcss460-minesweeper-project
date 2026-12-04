import Anthropic from '@anthropic-ai/sdk';

// Phase III: the LLM rewords the solver's explanation for a safe-cell hint.
//
// The solver still decides every hint. The LLM only sees the proof (the
// numbers it used and the mines it deduced), never the hidden mine layout, so
// it cannot leak mines. Its reply is checked before it is used: it must name
// the hinted cell and no cell outside the proof. If the reply fails that check,
// the call fails or times out, or no API key is set, the template explanation
// from the solver is used instead, so a hint is never wrong.

const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEOUT_MS = 6000;
const MAX_LENGTH = 600;

const SYSTEM_PROMPT = `You are a friendly Minesweeper coach inside a game called MineMentor.
A rule-based solver has already proved that one hidden cell is safe. Rewrite its explanation so a beginner can follow it and learn the pattern.

Rules:
- Name the safe cell exactly as "row R, column C" using the numbers given.
- Only mention cells that appear in the proof. Do not guess about any other cell.
- Do not change the logic or add new claims. Keep every fact from the solver's explanation.
- Two to four short sentences, plain text, no lists or markdown, under 500 characters.
- Speak to the player as "you".`;

const cellLabel = ({ row, col }) => `row ${row + 1}, column ${col + 1}`;

function buildPrompt(hint) {
  const { proof } = hint;
  const lines = [
    `Safe cell: ${cellLabel(hint)}`,
    `Rule used: ${proof.rule}`,
    `Numbers used: ${proof.numbers.map((n) => `the ${n.value} at ${cellLabel(n)}`).join('; ')}`,
    `Mines deduced: ${proof.knownMines.length ? proof.knownMines.map(cellLabel).join('; ') : 'none'}`,
    '',
    `Solver's explanation: ${hint.explanation}`,
  ];
  return lines.join('\n');
}

// Accepts the reply only if it names the hinted cell and every
// "row R, column C" it mentions is part of the proof.
export function isValidExplanation(text, hint) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_LENGTH) return false;

  const allowed = new Set([hint, ...hint.proof.numbers, ...hint.proof.knownMines].map(cellLabel));
  const mentioned = [...trimmed.matchAll(/row\s+(\d+),?\s+column\s+(\d+)/gi)]
    .map((m) => `row ${Number(m[1])}, column ${Number(m[2])}`);

  return mentioned.includes(cellLabel(hint)) && mentioned.every((label) => allowed.has(label));
}

function clientFromEnv() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });
}

// `client` can be replaced in tests; pass null to always use the template.
export function createHintExplainer({
  client = clientFromEnv(),
  model = process.env.HINT_MODEL || DEFAULT_MODEL,
  logger = console,
} = {}) {
  const template = (hint) => ({ ...hint, explanationSource: 'template' });

  return async function explainHint(hint) {
    // Only safe-cell hints have a proof to reword.
    if (!client || hint.type !== 'safe') return template(hint);

    try {
      const response = await client.messages.create({
        model,
        max_tokens: 1024,
        output_config: { effort: 'low' },
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: buildPrompt(hint) }],
      });

      if (response.stop_reason !== 'end_turn') {
        logger.warn(`Hint LLM stopped with "${response.stop_reason}"; using the template.`);
        return template(hint);
      }
      const text = response.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(' ')
        .trim();

      if (!isValidExplanation(text, hint)) {
        logger.warn('Hint LLM reply failed the safety check; using the template.');
        return template(hint);
      }
      return { ...hint, explanation: text, explanationSource: 'ai' };
    } catch (err) {
      logger.warn(`Hint LLM call failed (${err.status ?? err.name}); using the template.`);
      return template(hint);
    }
  };
}
