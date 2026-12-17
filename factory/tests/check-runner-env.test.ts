// The environment of an automated check (worker/check-runner.ts): built from the agent allowlist, so a secret in the worker's own
// environment never reaches code of the repository (security T5, T6). Proved with a real child that prints its environment.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { createCheckRunner } from '../worker/check-runner.ts';

const CANARY = 'canary-secret-value';
let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'check-env-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

const environmentOfCheck = async (base: Record<string, string>): Promise<Record<string, string>> => {
  const logPath = join(dir, `log-${Math.random().toString(36).slice(2)}.txt`);
  const exit = await createCheckRunner(base)({
    command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'], cwd: dir, logPath, timeoutMs: 60_000, onBeat: () => undefined, heartbeatMs: 10_000,
  });
  assert.deepEqual(exit, { kind: 'exited', code: 0 });
  return JSON.parse(await readFile(logPath, 'utf8')) as Record<string, string>;
};

test('a check gets the allowlisted names and its constants; the worker secrets are absent', async () => {
  const seen = await environmentOfCheck({
    PATH: process.env.PATH ?? process.env.Path ?? '', SystemRoot: process.env.SystemRoot ?? '', AWS_SECRET_ACCESS_KEY: CANARY, GITHUB_TOKEN: CANARY,
    WORKER_GIT_PASSWORD: CANARY, CLAUDE_CODE_OAUTH_TOKEN: CANARY, ANTHROPIC_API_KEY: CANARY, TELEGRAM_HUB_TOKEN: CANARY,
  });
  assert.equal(seen.CI, '1');
  assert.equal(seen.GIT_TERMINAL_PROMPT, '0');
  assert.ok(!JSON.stringify(seen).includes(CANARY), 'no secret of the worker reaches the check');
});
