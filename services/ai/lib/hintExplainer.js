import Anthropic from '@anthropic-ai/sdk';
import { AI_MODES, modeFromEnv, providerFromEnv } from './aiMode.js';
import { DEFAULT_GROQ_MODEL, groqClientFromEnv } from './groq.js';

// Phase III: the LLM rewords the solver's explanation for a safe-cell hint.
//
// The solver still decides every hint. The LLM only sees the proof (the
// numbers it used and the mines it deduced), never the hidden mine layout, so
// it cannot leak mines. It answers in structured JSON:
//   { explanation: one sentence, steps: the reasoning in order, tip: a pattern to remember }
// Every field is checked before it is used (see validateStructured). If the
// reply fails that check, the call fails or times out, or no API key is set,
// the template explanation from the solver is used instead, so a hint is never wrong.
//
// AI_MODE picks where the structured explanation comes from (see aiMode.js):
//   live (default) - the AI_PROVIDER (Claude or Groq), when its key is set; otherwise the template
//   mock           - built from the proof on the server, no API call (for demos and grading)
//   off            - always the template

const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEOUT_MS = 8000;
// Haiku thinks before it answers and that counts toward max_tokens, so leave room.
const MAX_TOKENS = 4096;
const MAX_LENGTH = 600;
// Long proofs list one step per deduced mine, so allow plenty.
const MAX_STEPS = 12;
const MAX_FIELD_LENGTH = { explanation: 300, step: 300, tip: 250 };
export { AI_MODES };

const SYSTEM_PROMPT = `You are a friendly Minesweeper coach inside a game called MineMentor.
A rule-based solver has already proved that one hidden cell is safe. Explain its proof so a beginner can follow it and learn the pattern.

Fill in the JSON fields:
- explanation: one short sentence that names the safe cell and says it is safe.
- steps: the solver's reasoning as 2 to 6 short sentences, in order. Keep every fact from the solver's explanation.
- tip: one sentence with the general pattern to look for next time. Do not mention any cell in the tip.

Rules:
- Name cells exactly as "row R, column C" using the numbers given.
- Only mention cells that appear in the proof. Do not guess about any other cell.
- When you mention a deduced mine, say that it is a mine.
- Do not change the logic or add new claims.
- Plain text in every field, no markdown. Speak to the player as "you".`;

// Structured output: the API guarantees the reply matches this schema.
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    explanation: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' } },
    tip: { type: 'string' },
  },
  required: ['explanation', 'steps', 'tip'],
  additionalProperties: false,
};

const TIPS = {
  satisfied: 'When a number already touches as many mines as it shows, every other hidden cell around it is safe.',
  subset: "Compare two numbers that share hidden cells: if one number's hidden cells all touch the other and both " +
    'still need the same number of mines, the extra cells around the bigger group are safe.',
};

const cellLabel = ({ row, col }) => `row ${row + 1}, column ${col + 1}`;
const mineSteps = (hint) => hint.proof.mineSteps ?? [];
const capitalize = (text) => text[0].toUpperCase() + text.slice(1);

function buildPrompt(hint) {
  const { proof } = hint;
  const lines = [
    `Safe cell: ${cellLabel(hint)}`,
    `Rule used: ${proof.rule}`,
    `Numbers used: ${proof.numbers.map((n) => `the ${n.value} at ${cellLabel(n)}`).join('; ')}`,
    `Mines deduced: ${
      mineSteps(hint).length
        ? mineSteps(hint)
          .map((s) => `${cellLabel(s.mine)} (from ${s.numbers.map((n) => `the ${n.value} at ${cellLabel(n)}`).join(' and ')})`)
          .join('; ')
        : 'none'
    }`,
    '',
    `Solver's explanation: ${hint.explanation}`,
  ];
  return lines.join('\n');
}

// AI_MODE=mock: the same structured shape, built from the proof without an API call.
export function mockStructured(hint) {
  return {
    explanation: `${capitalize(cellLabel(hint))} is safe to reveal.`,
    steps: hint.explanation.split(/(?<=\.)\s+/).filter(Boolean),
    tip: TIPS[hint.proof.rule] ?? TIPS.satisfied,
  };
}

// "row 3, column 4", "row 3 column 4", "row 3,column 4", "row 3 / col 4",
// and the reversed "column 4, row 3". Groups: (row, col) or (col, row).
const CELL_PATTERN =
  /\brow\s*(\d+)\s*[,;/]?\s*(?:and\s+)?col(?:umn)?\s*(\d+)|\bcol(?:umn)?\s*(\d+)\s*[,;/]?\s*(?:and\s+)?row\s*(\d+)/gi;
// Anything that still looks like a cell after the known forms are taken out.
const LEFTOVER_CELL = /\b(?:rows?|col(?:umn)?s?)\b\s*#?\s*\d|\(\s*\d+\s*,\s*\d+\s*\)|\u0000\d+\u0000\s*(?:and|or|&|,)\s*\d/i;
// Splits a sentence into parts so each claim is checked on its own.
const CLAUSE_SPLIT = /[.;:!?,]|\b(?:and|but|so|because|since|while|then|or|which|whereas)\b/i;
const SAYS_SAFE = /\b(?:safe|click|open|reveal|clear|empty)/i;
const NEGATION = /\b(?:not|no|never|none|cannot)\b|n't\b/i;
const SAYS_MINE = /\bmines?\b/i;

const mentionsAnyCell = (text) => new RegExp(CELL_PATTERN.source, 'i').test(text) || LEFTOVER_CELL.test(text);

// Accepts the text only if:
//  - every cell it mentions is in the proof, written in a form we can read,
//  - it names the hinted cell and never calls it a mine, and
//  - every part of a sentence that names a deduced mine says it is a mine
//    (and does not call it safe or say it is not a mine). This also catches
//    "X is safe, and so is <mine>", where "safe" is in another part.
// Replies that fail are replaced by the template, so being strict is safe.
export function isValidExplanation(text, hint, { maxLength } = {}) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  // Long proofs need long explanations, so allow a bit more than the template.
  const limit = maxLength ?? Math.max(MAX_LENGTH, (hint.explanation?.length ?? 0) + 200);
  if (!trimmed || trimmed.length > limit || trimmed.includes('\u0000')) return false;

  const target = cellLabel(hint);
  const mineLabels = new Set(hint.proof.knownMines.map(cellLabel));
  const allowed = new Set([
    target,
    ...hint.proof.numbers.map(cellLabel),
    ...mineLabels,
    ...mineSteps(hint).flatMap((s) => s.numbers.map(cellLabel)),
  ]);

  // Swap each cell mention for a placeholder so commas inside "row R, column C"
  // don't split clauses, and remember which cell each placeholder stands for.
  const mentioned = [];
  const masked = trimmed.replace(CELL_PATTERN, (_m, r1, c1, c2, r2) => {
    const label = `row ${Number(r1 ?? r2)}, column ${Number(c1 ?? c2)}`;
    mentioned.push(label);
    return `\u0000${mentioned.length - 1}\u0000`;
  });

  if (LEFTOVER_CELL.test(masked)) return false;
  if (!mentioned.includes(target) || !mentioned.every((label) => allowed.has(label))) return false;

  for (const clause of masked.split(CLAUSE_SPLIT)) {
    const labels = [...clause.matchAll(/\u0000(\d+)\u0000/g)].map((m) => mentioned[Number(m[1])]);
    const words = clause.replace(/\u0000\d+\u0000/g, ' ');
    if (labels.some((label) => mineLabels.has(label))) {
      if (!SAYS_MINE.test(words) || SAYS_SAFE.test(words) || NEGATION.test(words)) return false;
    }
    if (labels.includes(target) && SAYS_MINE.test(words) && !NEGATION.test(words)) return false;
  }
  return true;
}

const isShortText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;

// Checks a structured reply. The explanation must name the safe cell, the tip
// must not name any cell, and all the text together must pass isValidExplanation.
export function validateStructured(output, hint) {
  if (!output || typeof output !== 'object') return null;
  const { explanation, steps, tip } = output;
  if (!isShortText(explanation, MAX_FIELD_LENGTH.explanation)) return null;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) return null;
  if (!steps.every((step) => isShortText(step, MAX_FIELD_LENGTH.step))) return null;
  if (!isShortText(tip, MAX_FIELD_LENGTH.tip) || mentionsAnyCell(tip)) return null;
  if (!isValidExplanation(explanation, hint, { maxLength: MAX_FIELD_LENGTH.explanation })) return null;

  // Each field is checked as its own sentence so one field's claim can't run into the next.
  const fields = [explanation, ...steps, tip].map((text) => text.trim().replace(/[.!?]*$/, '.'));
  const combinedLimit = Math.max(1200, (hint.explanation?.length ?? 0) + 600);
  if (!isValidExplanation(fields.join(' '), hint, { maxLength: combinedLimit })) return null;

  return { explanation: capitalize(explanation.trim()), steps: steps.map((s) => capitalize(s.trim())), tip: capitalize(tip.trim()) };
}

function clientFromEnv() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });
}

// Groq (OpenAI-style API). Strict JSON schema output is supported on the gpt-oss models.
async function askGroq(client, model, hint, logger) {
  const response = await client.chat({
    model,
    max_completion_tokens: MAX_TOKENS,
    // Only the gpt-oss models accept reasoning_effort.
    ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'hint_explanation', strict: true, schema: OUTPUT_SCHEMA },
    },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildPrompt(hint) },
    ],
  });
  const choice = response.choices?.[0];
  if (choice?.finish_reason !== 'stop') {
    logger.warn(`Hint LLM (Groq) stopped with "${choice?.finish_reason}"; using the template.`);
    return null;
  }
  try {
    return JSON.parse(choice.message.content);
  } catch {
    logger.warn('Hint LLM (Groq) reply was not valid JSON; using the template.');
    return null;
  }
}

async function askClaude(client, model, hint, logger) {
  const response = await client.messages.create({
    model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildPrompt(hint) }],
  });
  if (response.stop_reason !== 'end_turn') {
    logger.warn(`Hint LLM stopped with "${response.stop_reason}"; using the template.`);
    return null;
  }
  const text = response.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
  try {
    return JSON.parse(text);
  } catch {
    logger.warn('Hint LLM reply was not valid JSON; using the template.');
    return null;
  }
}

// `client`, `mode` and `provider` can be replaced in tests; client: null always uses the template.
export function createHintExplainer({
  mode = modeFromEnv(),
  provider = providerFromEnv(),
  client = mode !== 'live' ? null : provider === 'groq' ? groqClientFromEnv(TIMEOUT_MS) : clientFromEnv(),
  model = provider === 'groq' ? process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL : process.env.HINT_MODEL || DEFAULT_MODEL,
  logger = console,
} = {}) {
  const ask = provider === 'groq' ? askGroq : askClaude;
  const template = (hint) => ({ ...hint, explanationSource: 'template' });

  return async function explainHint(hint) {
    // Only safe-cell hints have a proof to explain.
    if (hint.type !== 'safe' || mode === 'off') return template(hint);
    if (mode === 'live' && !client) return template(hint);

    try {
      const raw = mode === 'mock' ? mockStructured(hint) : await ask(client, model, hint, logger);
      if (!raw) return template(hint);

      const checked = validateStructured(raw, hint);
      if (!checked) {
        logger.warn(`Hint ${mode === 'mock' ? 'mock' : 'LLM'} reply failed the safety check; using the template.`);
        return template(hint);
      }
      if (mode === 'mock') return { ...hint, ...checked, explanationSource: 'mock' };
      // aiProvider lets the hint panel say which AI wrote it.
      return { ...hint, ...checked, explanationSource: 'ai', aiProvider: provider };
    } catch (err) {
      logger.warn(`Hint LLM call failed (${err.status ?? err.name}); using the template.`);
      return template(hint);
    }
  };
}
