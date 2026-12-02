import { BlockDecision } from '../contracts/role-answers.ts';
import type { BlockKind } from '../contracts/states.ts';
import { isDangerousOperation, type Operation } from './chief-engineer.ts';

// Who answers a BLOCKED task and an agent's question (governance.md "Blocks and questions", the owner's decision of 1 Dec):
// the chief engineer answers every non-dangerous block and every non-dangerous agent question at once, so the task never waits
// for the owner; the owner sees each decision and can override it. A dangerous operation (the list of security.md, kept in
// rights/chief-engineer.ts) is the owner's alone, with two presses, and never reaches the engineer.
export type BlockHandler = 'owner' | 'chief_engineer';
export type BlockCause = {
  // The owner's own credential (a login), or a cost: facts the workflow supplies. Requirements and scope are no longer such a cause.
  needsOwner?: boolean;
  noEnabledAgentCanRun?: boolean;
  // The operation the block asks for, when the workflow knows it; the list of security.md decides, never a free text.
  operation?: Operation;
};

// A kind that is itself an operation of the dangerous list: releasing a robot from quarantine is the owner's, two presses
// (security.md, D34). The handler follows the list, so a change of the list changes the handler.
const kindOperation: Partial<Record<BlockKind, Operation>> = {
  quarantine: { action: 'release_quarantine', target: 'robot' },
};

/** The workflow supplies facts about the cause; an agent never chooses the handler. */
export function blockHandler(kind: BlockKind, cause: BlockCause = {}): BlockHandler {
  const own = kindOperation[kind];
  if (own && isDangerousOperation(own)) return 'owner';
  if (kind === 'usage_limit') return cause.noEnabledAgentCanRun ? 'owner' : 'chief_engineer';
  if (cause.needsOwner || (cause.operation && isDangerousOperation(cause.operation))) return 'owner';
  return 'chief_engineer';
}

// ---------------------------------------------------------------------------------------------------------------------
// What the engineer may answer on a block it handles (temporal.md "BLOCKED kinds and exits", the Choices column).

/** The choices of each kind besides `call_owner`, which every block the engineer handles also has. `scope` and `agent_question` are answered with text. */
export const engineerChoices: Readonly<Record<BlockKind, readonly string[]>> = {
  scope: [],
  agent_question: [],
  dependency: ['remove_dependency', 'replace_dependency'],
  execution: ['retry', 'raise_limit'],
  usage_limit: ['retry'],
  check_environment: ['retry'],
  rework_limit: ['raise_limit'],
  safe_stop: ['release_after_check'],
  physical_unknown: ['observe'],
  maintenance: ['finish_maintenance'],
  quarantine: [],
};

/**
 * True when an answer of the engineer to a block raises a cost, token or time budget or does a dangerous operation, which is the
 * owner's (`422 owner_only` on the API, a code `call_owner` in the engineer's activity: one function for both, so the two paths
 * cannot disagree). The answer may be text or JSON; every key and string value is checked.
 */
export function engineerNeedsOwner(answer: unknown, blockKind: unknown): boolean {
  const reserved = /^(?:raise_(?:cost|budget|tokens|time)|(?:max_)?(?:cost|budget|tokens|time|run_seconds)|dangerous(?:_operation)?|publish|merge|release|rewrite_history|delete)$/;
  const ownerChoice = (choice: string) => {
    const name = choice.trim().replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[. -]+/g, '_');
    return reserved.test(name) || (name === 'raise_limit' && blockKind !== 'rework_limit');
  };
  const values = [answer];
  while (values.length) {
    const value = values.pop();
    if (typeof value === 'string' && ownerChoice(value)) return true;
    if (Array.isArray(value)) values.push(...value);
    else if (value && typeof value === 'object') {
      for (const [key, field] of Object.entries(value)) {
        if (ownerChoice(key)) return true;
        values.push(field);
      }
    }
  }
  return false;
}

export type BlockSaid = {
  choice?: string;
  answer?: string;
  reason: string;
  clauseIds: string[];
  // The operation the answer lets the agent do, when it is one of the dangerous list; the model is told to say so, the code does not trust silence.
  operation?: Operation;
};

/** The engineer's answer is one JSON object; anything else is no answer (the block keeps waiting), never a guess. */
export function parseBlockSaid(text: string): BlockSaid | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  return blockSaidOf(value);
}

/**
 * The same, for the object the run's adapter collected. The shape is `BlockDecision` (contracts/role-answers.ts): the schema the
 * engineer's task file describes (the role `decide_block`) and the adapter's parser read, so this reads exactly what was asked for.
 */
export function blockSaidOf(value: unknown): BlockSaid | undefined {
  const parsed = BlockDecision.safeParse(value);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  return {
    reason: data.reason, clauseIds: [...new Set((data.clause_ids ?? []).map(id => id.trim().toLowerCase()))],
    ...(data.choice === undefined ? {} : { choice: data.choice.trim() }), ...(data.answer === undefined ? {} : { answer: data.answer }),
    ...(data.operation === undefined ? {} : { operation: data.operation }),
  };
}

export type BlockVerdict =
  | { ok: true; choice: string | null; answer: string | null }
  // `engineer`: the engineer chose to call the owner; `code`: the code replaced the answer, whatever the model said.
  | { ok: false; step: 'engineer' | 'code'; reason: string }
  | { ok: 'unusable' };

/**
 * The code decides what the engineer's answer counts as, after the model (security.md T31 for blocks): an answer that does a
 * dangerous operation or raises a budget is replaced by a call to the owner; an answer outside the kind's choices is no answer.
 */
export function checkBlockSaid(kind: BlockKind, said: BlockSaid): BlockVerdict {
  const own = kindOperation[kind];
  if (own && isDangerousOperation(own)) return { ok: false, step: 'code', reason: 'owner list' };
  if (said.operation && isDangerousOperation(said.operation)) return { ok: false, step: 'code', reason: 'owner list' };
  if (said.choice === 'call_owner') return { ok: false, step: 'engineer', reason: said.reason };
  if (engineerNeedsOwner({ choice: said.choice, answer: said.answer }, kind)) return { ok: false, step: 'code', reason: 'raises a budget or does a dangerous operation' };
  const choices = engineerChoices[kind];
  if (choices.length === 0) return said.choice === undefined && said.answer !== undefined && said.answer.trim() !== '' ? { ok: true, choice: null, answer: said.answer } : { ok: 'unusable' };
  return said.choice !== undefined && choices.includes(said.choice) ? { ok: true, choice: said.choice, answer: said.answer ?? null } : { ok: 'unusable' };
}

// ---------------------------------------------------------------------------------------------------------------------
// The routine physical decision (database.md "The chief engineer's routine physical decision (D34)").

export const routinePhysicalDecisions = ['assign', 'release', 'admit', 'qualify', 'bookkeeping', 'reenrol'] as const;

/**
 * Who takes a physical decision: the engineer only for a routine one that is not an operation of the dangerous list. People in
 * the working zone, a safety limit, a release from quarantine, an unattended start and the other rows of security.md are the owner's;
 * `call_owner` and any word that is not a routine decision go to the owner too (what the list does not name as routine is the owner's).
 */
export function physicalDecisionRoute(input: { decision: string; operation?: Operation }): BlockHandler {
  if (!(routinePhysicalDecisions as readonly string[]).includes(input.decision)) return 'owner';
  return input.operation && isDangerousOperation(input.operation) ? 'owner' : 'chief_engineer';
}
