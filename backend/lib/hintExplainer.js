import Anthropic from '@anthropic-ai/sdk';

// Phase III: the LLM rewords the solver's explanation for a safe-cell hint.
//
// The solver still decides every hint. The LLM only sees the proof (the
// numbers it used and the mines it deduced), never the hidden mine layout, so
// it cannot leak mines. Its reply is checked before it is used (see
// isValidExplanation). If the reply fails that check, the call fails or times
// out, or no API key is set, the template explanation from the solver is used
// instead, so a hint is never wrong.

const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEOUT_MS = 8000;
// Haiku thinks before it answers and that counts toward max_tokens, so leave room.
const MAX_TOKENS = 4096;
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

const mineSteps = (hint) => hint.proof.mineSteps ?? [];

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

// Accepts the reply only if:
//  - every cell it mentions is in the proof, written in a form we can read,
//  - it names the hinted cell and never calls it a mine, and
//  - every part of a sentence that names a deduced mine says it is a mine
//    (and does not call it safe or say it is not a mine). This also catches
//    "X is safe, and so is <mine>", where "safe" is in another part.
// Replies that fail are replaced by the template, so being strict is safe.
export function isValidExplanation(text, hint) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  // Long proofs need long explanations, so allow a bit more than the template.
  const maxLength = Math.max(MAX_LENGTH, (hint.explanation?.length ?? 0) + 200);
  if (!trimmed || trimmed.length > maxLength || trimmed.includes('\u0000')) return false;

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
        max_tokens: MAX_TOKENS,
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
