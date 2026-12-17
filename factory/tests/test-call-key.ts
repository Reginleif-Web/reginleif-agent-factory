import { CallKey } from '../rights/call-key.ts';

// The key of the call digest in tests (rights/call-key.ts): a fixed test-only secret, never the API's. A test that builds the rights handlers
// passes it, as api/main.ts passes the key derived from the API's secret.
export const TEST_CALL_KEY = CallKey.fromSecret('test-only-rights-call-key-0123456789');
