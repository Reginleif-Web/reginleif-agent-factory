import { AsyncLocalStorage } from 'node:async_hooks';

// Server-side state of one HTTP request, owned by the API server and never derived from anything the client sends (api.md "Audit").
// The audit repository marks `deniedRowWritten` when a `denied` row is appended inside the request, so the server's own refusal row
// (api/denial-audit.ts) is skipped exactly when the handler already wrote one for this very request. It replaces a database lookup
// keyed on the client's X-Request-Id and a time window, which made a repeated id or a skewed clock decide whether a row was written.
export type RequestScope = { deniedRowWritten: boolean };
export const requestScope = new AsyncLocalStorage<RequestScope>();
