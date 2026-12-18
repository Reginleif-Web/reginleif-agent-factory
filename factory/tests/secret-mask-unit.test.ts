// The masking of text artifacts (security.md T12): known values and the pattern list become `[redacted]`, the text around them is kept,
// and a second pass over the output changes nothing (so the worker/API checksum agreement cannot loop). Invented samples only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REDACTED, maskArtifactText, maskKnownValues, maskSecrets, secretValuesOfEnv, SECRET_PATTERN_NAMES } from '../lib/secret-scan.ts';

const SAMPLES: Record<string, string> = {
  private_key_block: '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END RSA PRIVATE KEY-----',
  aws_access_key_id: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  github_token: 'ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5',
  openai_api_key: 'sk-' + 'proj-Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQ',
  provider_api_key: 'sk-' + 'Qw3rTy7uIo9pAs1dFg5h',
  slack_token: 'xoxb-' + '1234567890-abcdefghij',
  telegram_bot_token: '123456789:' + 'AAH_abcdefghijklmnopqrstuvwxyz01234',
  json_web_token: 'eyJhbGciOiJIUzI1.eyJzdWIiOiIx.c2lnbmF0dXJl',
  factory_token: 'afk_pre_' + 'aB3dE5gH7jK9mN1pQ3sT5v',
  url_with_password: 'https://user:hunter22@example.invalid/x',
  credential_assignment: 'password = ' + 'Zq9xZq9xZq9x',
  random_token: 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN',
};

test('every pattern of the list is masked, named, and the text around it kept', () => {
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...SECRET_PATTERN_NAMES].sort(), 'a sample for every pattern');
  for (const [name, sample] of Object.entries(SAMPLES)) {
    const masked = maskSecrets(`before\n${sample}\nafter`);
    assert.ok(masked.patterns.includes(name), `${name} is named`);
    assert.ok(masked.text.startsWith('before\n') && masked.text.endsWith('\nafter'), `${name}: the text around is kept`);
    assert.ok(masked.text.includes(REDACTED), `${name}: masked`);
    assert.ok(!masked.text.includes(sample), `${name}: the sample does not remain`);
    assert.ok(!masked.text.includes('MIIBOg') && !masked.text.includes('hunter22'), `${name}: key body and url password do not remain`);
    assert.deepEqual(maskSecrets(masked.text), { text: masked.text, patterns: [] }, `${name}: one pass is enough`);
  }
});

test('ordinary text is not changed', () => {
  const text = 'tests passed in 12 ms\nsha256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n';
  assert.deepEqual(maskSecrets(text), { text, patterns: [] });
});

test('known values are cut out, longest first; a value under 4 characters is not a secret to mask', () => {
  assert.equal(maskKnownValues('a plain-secret-1 and plain-secret-1-extended', ['plain-secret-1', 'plain-secret-1-extended']), `a ${REDACTED} and ${REDACTED}`);
  assert.equal(maskKnownValues('abc abc', ['abc']), 'abc abc');
  assert.equal(maskArtifactText('x plain-secret-1 ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5', ['plain-secret-1']).text, `x ${REDACTED} ${REDACTED}`);
});

test('the secret-named variables of an environment are known values', () => {
  assert.deepEqual(secretValuesOfEnv({ MY_API_TOKEN: 'long-enough-value', PATH: '/usr/bin/long-path', DB_PASSWORD: 'short', EMPTY_SECRET: undefined }), ['long-enough-value']);
});
