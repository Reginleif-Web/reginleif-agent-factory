// hardenedEnv resets the credential helper of every Git child through the environment (git-hardening, T18): config entries given through
// GIT_CONFIG_COUNT cannot be shadowed by the repository's own config, so a `credential.helper` an agent wrote there never runs. Found by the
// mutation check of the Git gateway (docs/reports/git-gateway-mutation-checks.md): no test noticed the reset missing.
import assert from 'node:assert/strict';
import test from 'node:test';

import { hardenedEnv } from '../worker/git/hardening.ts';

const entriesOf = (env: NodeJS.ProcessEnv): [string, string][] =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`] ?? '', env[`GIT_CONFIG_VALUE_${i}`] ?? '']);

test('with no credential the only environment config entry empties credential.helper', () => {
  assert.deepEqual(entriesOf(hardenedEnv(null, {})), [['credential.helper', '']]);
});

test('with a credential the helper is first emptied (any inherited one), then the worker one is set', () => {
  const entries = entriesOf(hardenedEnv({ username: 'u', secret: 's' }, {}));
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], ['credential.helper', '']);
  assert.equal(entries[1]![0], 'credential.helper');
  assert.match(entries[1]![1], /WORKER_GIT_USERNAME/u);
  assert.ok(!entries.some(([, value]) => value.includes('"s"') || value === 's'), 'the secret itself is not in the config entries');
});
