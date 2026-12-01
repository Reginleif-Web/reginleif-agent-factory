import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskDocument as claudeDocument } from '../adapters/claude/launch.ts';
import { taskDocument as codexDocument } from '../adapters/codex/launch.ts';
import { ROLE_INPUTS, RUN_INPUTS, sectionsNamedIn, type RunInput } from '../contracts/run-inputs.ts';
import { runBriefRoles } from '../contracts/schemas/run-brief.ts';

// The class: an instruction must not name material the brief does not deliver. Every `section "<heading>"` an instruction text names
// has to be an input the role declares (contracts/run-inputs.ts), and every declared input has to be named, so the run is told about
// what it gets. The brief builder fills the declared inputs from the records (tests/run-brief.test.ts).
const documents = {
  claude: (role: (typeof runBriefRoles)[number]) => claudeDocument(role, '', []),
  codex: (role: (typeof runBriefRoles)[number]) => codexDocument(role, '', { sandbox: 'read-only' } as never),
};

/** What is wrong between an instruction text and the inputs its role declares. */
function problems(text: string, declared: readonly RunInput[]): string[] {
  const headings: string[] = Object.values(RUN_INPUTS);
  const named = sectionsNamedIn(text);
  const wanted = declared.map(input => RUN_INPUTS[input]);
  return [
    ...named.filter(heading => !wanted.includes(heading as never)).map(heading => `names "${heading}", which the role does not declare${headings.includes(heading) ? '' : ' (and no input has that heading)'}`),
    ...wanted.filter(heading => !named.includes(heading)).map(heading => `declares "${heading}" but never tells the run about it`),
  ];
}

for (const [provider, document] of Object.entries(documents)) {
  for (const role of runBriefRoles) {
    test(`${provider} ${role}: the instruction names exactly the inputs the role declares`, () => {
      assert.deepEqual(problems(document(role), ROLE_INPUTS[role]), []);
    });
  }
}

test('the pin fails when an instruction names an input the role does not declare, or an unknown one, or omits a declared one', () => {
  const text = documents.claude('review');
  assert.notDeepEqual(problems(`${text}\nRead the section "Disputed findings to settle".`, ROLE_INPUTS.review), []);
  assert.notDeepEqual(problems(`${text}\nRead the section "Secret notes".`, ROLE_INPUTS.review), []);
  assert.notDeepEqual(problems(text, [...ROLE_INPUTS.review, 'findings_to_settle']), [], 'declared but not named');
  assert.notDeepEqual(problems(text, []), [], 'named but not declared');
});

test('every role has a declaration and every input a distinct heading', () => {
  assert.deepEqual(Object.keys(ROLE_INPUTS).sort(), [...runBriefRoles].sort());
  const headings = Object.values(RUN_INPUTS);
  assert.equal(new Set(headings).size, headings.length);
  for (const input of Object.values(ROLE_INPUTS).flat()) assert.ok(input in RUN_INPUTS, input);
});
