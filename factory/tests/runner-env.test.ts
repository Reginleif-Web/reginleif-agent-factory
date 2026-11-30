import assert from 'node:assert/strict';
import test from 'node:test';

import { BASE_ENV_ALLOWLIST, buildAgentEnv, isDeniedEnvName } from '../runner/env.ts';

const CANARY = 'canary-secret-value';

test('only allowlisted names are copied; a canary secret and unknown names are absent', () => {
  const env = buildAgentEnv({
    base: { PATH: '/bin', HOME: '/home/u', AWS_SECRET_ACCESS_KEY: CANARY, GITHUB_TOKEN: CANARY, RANDOM_THING: 'x' },
    envAllow: [],
    env: {},
    caseInsensitive: false,
  });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/u' });
  assert.ok(!Object.values(env).includes(CANARY));
});

test('the denied families never reach the agent: not from the base, not from envAllow, not as literals', () => {
  const base = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: CANARY, ANTHROPIC_API_KEY: CANARY, TELEGRAM_HUB_TOKEN: CANARY };
  const env = buildAgentEnv({
    base,
    envAllow: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'TELEGRAM_HUB_TOKEN'],
    env: { ANTHROPIC_BASE_URL: 'http://x', claude_flag: '1', KEEP: 'yes' },
    caseInsensitive: false,
  });
  assert.deepEqual(env, { PATH: '/bin', KEEP: 'yes' });
});

test('envAllow adds names on top of the base allowlist; a missing name is simply absent', () => {
  const env = buildAgentEnv({
    base: { PATH: '/bin', MY_TOOL_HOME: '/opt/tool' },
    envAllow: ['MY_TOOL_HOME', 'NOT_SET_ANYWHERE'],
    env: {},
    caseInsensitive: false,
  });
  assert.deepEqual(env, { PATH: '/bin', MY_TOOL_HOME: '/opt/tool' });
});

test('a spec literal replaces a copied variable of the same name', () => {
  const env = buildAgentEnv({ base: { PATH: '/bin', HOME: '/home/u' }, envAllow: [], env: { HOME: '/work' }, caseInsensitive: false });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/work' });
});

test('on Windows names match case-insensitively and a literal replaces the differently-cased copy', () => {
  const env = buildAgentEnv({
    base: { Path: 'C:\\bin', SYSTEMROOT: 'C:\\Windows', anthropic_api_key: CANARY },
    envAllow: [],
    env: { PATH: 'D:\\tools' },
    caseInsensitive: true,
  });
  assert.deepEqual(env, { SYSTEMROOT: 'C:\\Windows', PATH: 'D:\\tools' });
});

test('isDeniedEnvName matches the prefixes in any case and nothing else', () => {
  for (const name of ['CLAUDE_X', 'claudecode', 'ANTHROPIC_API_KEY', 'Telegram_Hub_Token']) assert.ok(isDeniedEnvName(name), name);
  for (const name of ['PATH', 'MY_CLAUDE', 'ANTHROPIC', 'TELEGRAM_TOKEN']) assert.ok(!isDeniedEnvName(name), name);
});

test('the base allowlist itself holds no denied name', () => {
  assert.deepEqual(BASE_ENV_ALLOWLIST.filter(isDeniedEnvName), []);
});
