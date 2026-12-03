import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnswerBlock } from '../control/activities/answer-block.ts';
import { ChooseBlockHandler } from '../control/activities/block-handler.ts';
import { blockKinds } from '../contracts/states.ts';
import type { Repo } from '../db/repo/index.ts';
import { blockHandler, checkBlockSaid, engineerChoices, engineerNeedsOwner, parseBlockSaid, physicalDecisionRoute, routinePhysicalDecisions } from '../rights/blocks.ts';
import { DANGEROUS_OPERATIONS } from '../rights/chief-engineer.ts';

// The owner's decision of 1 Dec (governance.md "Blocks and questions"): the chief engineer answers every non-dangerous block and
// agent question; the operations of security.md "Dangerous operations" are the owner's alone.
const dangerous = DANGEROUS_OPERATIONS.filter((entry) => entry.dangerous).flatMap((entry) => entry.actions.map((action) => ({ entry: entry.id, action })));

test('block handler assigns each kind and owner causes', () => {
  for (const kind of blockKinds) {
    assert.equal(blockHandler(kind), kind === 'quarantine' ? 'owner' : 'chief_engineer', kind);
    // The owner's own credential or a cost (the workflow's fact) is the owner's; a usage limit follows its own rule.
    assert.equal(blockHandler(kind, { needsOwner: true }), kind === 'usage_limit' ? 'chief_engineer' : 'owner', kind);
  }
  assert.equal(blockHandler('usage_limit', { noEnabledAgentCanRun: true }), 'owner');
  assert.equal(blockHandler('usage_limit', { noEnabledAgentCanRun: false }), 'chief_engineer');
  assert.equal(blockHandler('usage_limit', { needsOwner: true, noEnabledAgentCanRun: false }), 'chief_engineer');
});

test('scope and agent_question are the chief engineer\'s first, not the owner\'s', () => {
  assert.equal(blockHandler('scope'), 'chief_engineer');
  assert.equal(blockHandler('agent_question'), 'chief_engineer');
});

test('a dangerous operation of the list always goes to the owner, in every kind of block', () => {
  assert.ok(dangerous.length > 30, 'the list is read, not an empty table');
  for (const kind of blockKinds) {
    if (kind === 'usage_limit') continue; // a usage limit is not asked for an operation; its rule is above
    for (const { entry, action } of dangerous) assert.equal(blockHandler(kind, { operation: { action, target: 'main' } }), 'owner', `${kind} / ${entry} / ${action}`);
  }
  // Routine operations (the engineer's) and unknown ones that are not on the list stay with the engineer.
  for (const operation of [{ action: 'push', target: 'working_branch' }, { action: 'delete', target: 'temporary_files' }, { action: 'read', target: 'docs' }, { action: 'retry', target: 'task' }]) {
    assert.equal(blockHandler('execution', { operation }), 'chief_engineer', JSON.stringify(operation));
  }
  // The owner's part of publications and deletions is the owner's too.
  assert.equal(blockHandler('agent_question', { operation: { action: 'push', target: 'main' } }), 'owner');
});

test('the handler activity routes the same way and notifies the owner only of an owner block', () => {
  for (const kind of blockKinds) {
    const decision = ChooseBlockHandler({ kind, engineerAvailable: true });
    assert.deepEqual([decision.handler, decision.notifyOwner, decision.waiting], kind === 'quarantine' ? ['owner', true, false] : ['chief_engineer', false, false], kind);
  }
  const waiting = ChooseBlockHandler({ kind: 'agent_question', raisedByQuestion: true, engineerAvailable: false });
  assert.deepEqual([waiting.handler, waiting.notifyOwner, waiting.waiting, waiting.viaGate], ['chief_engineer', false, true, true]);
  assert.equal(ChooseBlockHandler({ kind: 'scope', cause: { operation: { action: 'merge', target: 'main' } }, engineerAvailable: true }).notifyOwner, true);
});

test('the engineer\'s choices cover every kind, and only the kind\'s own choices are an answer', () => {
  assert.deepEqual(Object.keys(engineerChoices).sort(), [...blockKinds].sort());
  for (const kind of blockKinds) {
    const choices = engineerChoices[kind];
    for (const choice of choices) {
      const said = { choice, reason: 'r', clauseIds: [] };
      const verdict = checkBlockSaid(kind, said, null);
      // A choice that raises a limit is the owner's except on rework_limit, the same rule as the API's owner_only.
      if (choice === 'raise_limit' && kind !== 'rework_limit') assert.deepEqual(verdict, { ok: false, step: 'code', reason: 'raises a budget or does a dangerous operation' }, `${kind}/${choice}`);
      else assert.deepEqual(verdict, { ok: true, choice, answer: null }, `${kind}/${choice}`);
    }
    assert.deepEqual(checkBlockSaid(kind, { choice: 'no_such_choice', reason: 'r', clauseIds: [] }, null), kind === 'quarantine' ? { ok: false, step: 'code', reason: 'owner list' } : { ok: 'unusable' }, kind);
    assert.deepEqual(checkBlockSaid(kind, { choice: 'call_owner', reason: 'why', clauseIds: [] }, null), kind === 'quarantine' ? { ok: false, step: 'code', reason: 'owner list' } : { ok: false, step: 'engineer', reason: 'why' }, kind);
    const text = checkBlockSaid(kind, { answer: 'some text', reason: 'r', clauseIds: [] }, null);
    assert.deepEqual(text, choices.length === 0 && kind !== 'quarantine' ? { ok: true, choice: null, answer: 'some text' } : kind === 'quarantine' ? { ok: false, step: 'code', reason: 'owner list' } : { ok: 'unusable' }, kind);
  }
});

test('an answer that names an operation of the list is replaced by the code, whatever else it says', () => {
  for (const { entry, action } of dangerous) {
    assert.deepEqual(checkBlockSaid('agent_question', { answer: 'go ahead', reason: 'r', clauseIds: [], operation: { action, target: 'main' } }, null), { ok: false, step: 'code', reason: 'owner list' }, `${entry} / ${action}`);
  }
  assert.deepEqual(checkBlockSaid('agent_question', { answer: 'go ahead', reason: 'r', clauseIds: [], operation: { action: 'read', target: 'docs' } }, null), { ok: true, choice: null, answer: 'go ahead' });
});

test('the engineer\'s answer is one JSON object; anything else is no answer', () => {
  assert.deepEqual(parseBlockSaid('{"choice":"retry","reason":"r","clause_ids":["A","a"]}'), { choice: 'retry', reason: 'r', clauseIds: ['a'] });
  for (const text of ['retry', '[]', '{"choice":"retry"}', '{"reason":"r","extra":1}', '{"reason":""}', '']) assert.equal(parseBlockSaid(text), undefined, text);
});

test('engineerNeedsOwner: a budget raise or a dangerous word in the answer, in text or in JSON, is the owner\'s', () => {
  for (const answer of ['raise_budget', 'Raise-Cost', { choice: 'raise_limit' }, ['x', { max_tokens: 1 }], 'publish', 'rewrite_history']) assert.equal(engineerNeedsOwner(answer, 'execution'), true, JSON.stringify(answer));
  assert.equal(engineerNeedsOwner('raise_limit', 'rework_limit'), false);
  assert.equal(engineerNeedsOwner('Use the existing helper.', 'agent_question'), false);
});

test('a physical decision is the engineer\'s only when it is routine and not an operation of the list', () => {
  for (const decision of routinePhysicalDecisions) assert.equal(physicalDecisionRoute({ decision }), 'chief_engineer', decision);
  for (const decision of ['call_owner', 'start', 'anything_else', '']) assert.equal(physicalDecisionRoute({ decision }), 'owner', decision);
  // People in the zone, a release from quarantine, a safety limit and the rest of the list stay the owner's, whatever the decision is called.
  for (const decision of routinePhysicalDecisions) {
    for (const { entry, action } of dangerous) assert.equal(physicalDecisionRoute({ decision, operation: { action, target: 'robot' } }), 'owner', `${decision} / ${entry} / ${action}`);
  }
  assert.equal(physicalDecisionRoute({ decision: 'assign', operation: { action: 'robot_start', target: 'zone' } }), 'owner');
  assert.equal(physicalDecisionRoute({ decision: 'release', operation: { action: 'release_quarantine', target: 'robot' } }), 'owner');
  assert.equal(physicalDecisionRoute({ decision: 'qualify', operation: { action: 'read', target: 'docs' } }), 'chief_engineer');
});

test('AnswerBlock asks nobody about a block that is not the engineer\'s: not blocked, handled by the owner, or a kind of the owner\'s list', async () => {
  const taskOf = (task: Record<string, unknown>) => ({ tasks: { get: async () => task } }) as unknown as Repo;
  const asked = async (task: Record<string, unknown>) => AnswerBlock(taskOf(task), {} as never, undefined, { taskId: 't' }, new Date(0));
  assert.deepEqual(await asked({ status: 'RUNNING', blockKind: null }), { outcome: 'none', reason: 'not_blocked' });
  assert.deepEqual(await asked({ status: 'BLOCKED', blockKind: 'execution', blockHandler: 'owner' }), { outcome: 'none', reason: 'owner_handled' });
  // The kind itself is on the list (quarantine): the engineer is not asked even when a row names it as the handler.
  assert.deepEqual(await asked({ status: 'BLOCKED', blockKind: 'quarantine', blockHandler: 'chief_engineer' }), { outcome: 'none', reason: 'owner_kind' });
});
