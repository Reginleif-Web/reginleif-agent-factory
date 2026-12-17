import { createHmac } from 'node:crypto';
import { canonicalJson } from '../api/second-press.ts';
import type { Right } from './check.ts';

// The keyed digest of a call (governance.md "A secret in a call", security.md T12). An exact grant is matched by what will actually run: the
// tool and its whole input as the agent sent it, secret included. The factory never stores that call, so it stores the HMAC-SHA256 of its
// canonical JSON under a key only the API holds: the request carries it, the grant copies it, and the check compares the digest of the
// incoming call with it. A bare hash would not do: a call that differs from a stored one only in a weak password could be found by guessing
// the password against the hash; without the key a digest says nothing about the call.
//
// The key is derived from the API's own secret, the password file `af_api` of the secrets directory (deployment.md, `AF_SECRETS_DIR`): the
// API already reads it, nothing else holds it, and no new secret file has to be made, backed up or provisioned. The derivation is an HMAC with
// a fixed label, so the key is not the password and cannot be used as one. A new `af_api` password is a new key: every exact grant made
// before it asks once again (the digests no longer match), which is the safe side.
const LABEL = 'agent-factory rights call digest v1';
const MIN_SECRET_LENGTH = 16; // the factory's own secrets are 43 characters (deploy/setup-secrets.ts, 32 random bytes in base64url)

export class CallKey {
  readonly #key: Buffer;

  private constructor(key: Buffer) {
    this.#key = key;
  }

  static fromSecret(secret: string): CallKey {
    if (secret.length < MIN_SECRET_LENGTH) throw new Error('the call key needs a secret of at least 16 characters');
    return new CallKey(createHmac('sha256', secret).update(LABEL).digest());
  }

  /** The digest of the call exactly as it will run: `{action, target, conditions}` in canonical JSON. */
  digest(call: Right): string {
    return `hmac-sha256:${createHmac('sha256', this.#key).update(canonicalJson({ action: call.action, target: call.target, conditions: call.conditions })).digest('hex')}`;
  }

  // The key never leaves the process in a log line or a JSON body by accident.
  toJSON(): string {
    return '[call key]';
  }
}
