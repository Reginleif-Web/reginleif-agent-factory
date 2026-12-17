import { maskSecrets, maskSecretsIn } from '../lib/secret-scan.ts';
import type { Right } from './check.ts';

// The one redaction of a call (security.md T12, governance.md "Rights": the call a request names). A tool call of the permission hook
// carries the tool's whole input, and a command line can hold a token or a password. The redacted form is the only form the factory
// keeps or forwards: the right request, the grant copied from it, the audit row the database writes for them, the rights check and the
// prompt of the chief engineer.
//
// Matching uses the same function on both sides. A grant is stored in the redacted form, and the check redacts the incoming call before it
// compares, so a granted call with a secret in it is still found when it comes again. Two calls that differ only in the secret are
// therefore the same call: the engineer judged the call without the secret (it never saw it), so the grant is for the call with a
// secret at that place. A different secret does not widen the call in any way the engineer could have judged, and keeping the
// secrets apart would need a stored derivative of each one (a hash of a weak password is a leak of its own). Idempotent: redacting a
// redacted call changes nothing, so the check may redact a call that was redacted earlier (a stored one, or one read back).
export const redactRight = (right: Right): Right => maskSecretsIn(right);

/** Free text of a request (`reason`, `tried`): the same patterns, matched text replaced by the mask. */
export const redactText = (text: string): string => maskSecrets(text).text;
