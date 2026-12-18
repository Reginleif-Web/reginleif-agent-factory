import type { runBriefRoles } from './schemas/run-brief.ts';

// The inputs a run's role instructions refer to (api.md `GET /runs/{execution_id}/brief`). An instruction that tells a run to act
// on material must name it as `section "<heading>"`, and the brief must carry that section: the brief builder (api/run-brief.ts)
// fills every input a role declares here from the records or refuses the brief, and tests/run-inputs.test.ts pins the instruction
// text of every role and provider against these declarations. The sections are data and sit inside the `prompt` of the brief, which
// every adapter already hands to the run as data, so no field of the wire, the worker or the adapters changes.
export const RUN_INPUTS = {
  base_ref: 'Base ref',
  findings_to_answer: 'Findings to answer',
  findings_to_settle: 'Disputed findings to settle',
  base_changed: 'Base changed',
} as const;
export type RunInput = keyof typeof RUN_INPUTS;

/** The inputs each role's instructions name. `findings_to_answer` and `base_changed` are present only in a rework run; the instruction says "if". */
export const ROLE_INPUTS: Readonly<Record<(typeof runBriefRoles)[number], readonly RunInput[]>> = {
  implement: ['findings_to_answer', 'base_changed'],
  review: ['base_ref'],
  settle: ['findings_to_settle'],
  plan: [],
  generate: [],
};

/** One labelled data section of the prompt. */
export const inputSection = (input: RunInput, body: string): string => `## ${RUN_INPUTS[input]} (data)\n${body.trim()}`;

/**
 * The body of the section of `input` in a prompt, or null when the prompt has none: from the line `## <heading> (data)` to the next line that
 * starts with `## ` (or the end). For an adapter that must act on the material itself (a model API has no tools to read the base ref with).
 */
export const sectionBody = (prompt: string, input: RunInput): string | null => {
  const lines = prompt.split(/\r?\n/u);
  const start = lines.indexOf(`## ${RUN_INPUTS[input]} (data)`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));
  const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return body === '' ? null : body;
};

/** The headings an instruction text names (`section "<heading>"`), in order. */
export const sectionsNamedIn = (text: string): string[] => [...text.matchAll(/section "([^"]+)"/gu)].map(match => match[1]!);
