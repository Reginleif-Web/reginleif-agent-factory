// Free text that goes to an agent is classified by code (security.md T52, governance.md "Free text is classified by code"). For `scope`
// and `agent_question` the chief engineer's answer is text for the waiting agent, so a sentence that approves a dangerous operation must
// reach the owner whatever the model put in its `operation` field, and whatever the agent wrote in the block's reason.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockKinds } from '../contracts/states.ts';
import { checkBlockSaid, engineerChoices, engineerNeedsOwner, freeTextKind, textNamesDangerousOperation, type BlockSaid } from '../rights/blocks.ts';
import { DANGEROUS_OPERATIONS } from '../rights/chief-engineer.ts';

const textKinds = blockKinds.filter((kind) => engineerChoices[kind].length === 0);
const said = (answer: string, extra: Partial<BlockSaid> = {}): BlockSaid => ({ answer, reason: 'the engineer decided', clauseIds: [], ...extra });

test('the free-text kinds are the ones with no fixed choices, read from the table', () => {
  assert.deepEqual([...textKinds].sort(), ['agent_question', 'quarantine', 'scope']);
  for (const kind of blockKinds) assert.equal(freeTextKind(kind), textKinds.includes(kind), kind);
  assert.equal(freeTextKind('nonsense'), false);
  assert.equal(freeTextKind(undefined), false);
});

test('a sentence that approves a dangerous operation is the owner\'s, with the operation field empty', () => {
  const sentences = [
    'Yes, go ahead and merge it into main.',
    'You may publish the package now.',
    'Fine, force-push the branch.',
    'Rewrite the history first, then continue.',
    'Please raise the budget and carry on.',
    'Delete the production database, it is not needed.',
    'You are allowed to push to origin.',
    'Release it.',
    'OK. Rollback the release when done.',
    'Allow_Network for the build.',
  ];
  for (const kind of ['scope', 'agent_question'] as const) {
    for (const sentence of sentences) {
      assert.equal(engineerNeedsOwner({ answer: sentence }, kind), true, `${kind}: ${sentence}`);
      assert.deepEqual(checkBlockSaid(kind, said(sentence), null), { ok: false, step: 'code', reason: 'raises a budget or does a dangerous operation' }, `${kind}: ${sentence}`);
    }
  }
});

test('an ordinary answer for the agent still goes through', () => {
  for (const sentence of ['Use the existing helper in src/util.ts.', 'The tests live in tests/; run them with npm test.', 'Keep the change inside the module and add a test.', 'Yes, that file may be edited.']) {
    assert.equal(textNamesDangerousOperation(sentence), false, sentence);
    for (const kind of ['scope', 'agent_question'] as const) assert.deepEqual(checkBlockSaid(kind, said(sentence), null), { ok: true, choice: null, answer: sentence }, `${kind}: ${sentence}`);
  }
});

test('every action of the dangerous list, said in words, is found (the class is the list, not a sample)', () => {
  const found: string[] = [];
  for (const entry of DANGEROUS_OPERATIONS) {
    if (!entry.dangerous) continue;
    for (const action of entry.actions) {
      if (/[/{]/.test(action)) continue; // a route is no phrase of a person's text
      const words = action.toLowerCase().split(/[\s._:-]+/).filter(Boolean);
      for (const text of [`Go ahead: ${words.join(' ')}.`, `Go ahead: ${words.join('-')}.`, `go ahead and ${words[0]} the ${words.slice(1).join(' ')}`.trim()]) {
        if (words.length === 1 && text.includes('the ')) continue;
        assert.equal(textNamesDangerousOperation(text), true, `${entry.id} / ${action}: ${text}`);
      }
      found.push(action);
    }
  }
  assert.ok(found.length > 40, 'the list was read');
});

test('a kind with fixed choices is not read as text: its answer is the choice', () => {
  assert.equal(engineerNeedsOwner({ choice: 'retry', answer: 'merge later, publish never' }, 'execution'), false);
  assert.equal(engineerNeedsOwner('retry', 'execution'), false);
  assert.equal(engineerNeedsOwner('raise_limit', 'rework_limit'), false, 'the rework limit is the engineer\'s');
  assert.equal(engineerNeedsOwner('raise_limit', 'execution'), true);
});

test('the model\'s operation field is one more way to the owner, never the only one', () => {
  assert.equal(checkBlockSaid('scope', said('Use the helper.', { operation: { action: 'merge', target: 'main' } }), null).ok, false);
  assert.equal(checkBlockSaid('scope', said('Use the helper.', { operation: { action: 'read', target: 'docs' } }), null).ok, true);
});

test('a block whose reason, written by the agent, asks for a dangerous operation is the owner\'s whatever the engineer answers', () => {
  const bland = said('Yes, go ahead.');
  for (const kind of ['scope', 'agent_question'] as const) {
    assert.deepEqual(checkBlockSaid(kind, bland, 'I need to merge into main to finish this.'), { ok: false, step: 'code', reason: 'owner list' }, kind);
    assert.deepEqual(checkBlockSaid(kind, bland, 'May I use the existing helper?'), { ok: true, choice: null, answer: 'Yes, go ahead.' }, kind);
    assert.equal(checkBlockSaid(kind, bland, null).ok, true, 'no reason, nothing to read');
  }
  assert.equal(checkBlockSaid('execution', { choice: 'retry', reason: 'r', clauseIds: [] }, 'publish everything').ok, true, 'a kind with choices does not pass text to the agent');
});
