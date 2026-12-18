import { GRANT_SCOPES, type GrantScope } from '../contracts/grant-scopes.ts';
import type { Right } from './check.ts';
import { isDangerousOperation } from './chief-engineer.ts';
import { resolveScope, type PathBound, type ResolvedScope } from './grant-scope.ts';
import { maskTokens, redactRight } from './redact.ts';

// What the code reads from the raw call of a request, at the moment the API receives it (governance.md "A secret in a call"). The raw call is
// never stored, and the request row holds only its masked form; but the decisions taken later, when the chief engineer answers, are decisions
// about the call that will run: the owner's list and the width a grant may have. So the API reads them from the raw call in memory and stores
// the result with the request (`right_requests.call_reading`), and the later steps use it instead of reading the masked row again.
//
//   ownerList  the call is on the owner's list (security.md "Dangerous operations"), read on the raw action and target;
//   plainName  the action and the target hold no secret: the masked row names them as they are, so a clause can be compared with them;
//   widths     for every width wider than `exact`, what `resolveScope` makes of the raw call: the width a grant may have, its key, and why it
//              was narrowed. A key the mask would change holds a secret and is never stored: that width is `exact`.
//
// A request stored before the reading existed has none: it is judged on its stored row for the owner's list, and granted `exact` only.

export type WidthReading = { scope: GrantScope; key: string | null; narrowedBecause?: string };
export type CallReading = { ownerList: boolean; plainName: boolean; widths: Partial<Record<GrantScope, WidthReading>> };

const exact = (narrowedBecause: string): WidthReading => ({ scope: 'exact', key: null, narrowedBecause });

const stored = (resolved: ResolvedScope): WidthReading => {
  if (resolved.key !== null && maskTokens(resolved.key) !== resolved.key) return exact('the width key holds a secret');
  return { scope: resolved.scope, key: resolved.key, ...(resolved.narrowedBecause === undefined ? {} : { narrowedBecause: maskTokens(resolved.narrowedBecause) }) };
};

/**
 * The reading of the raw call. Call it on the call as received, never on a stored or masked one. `bound` is the worktree of the run that asks
 * (`task_runs.workspace_id` -> `workspaces.worktree_path`), the same bound the check passes to `grantCovers`; `{}` for a session with none.
 */
export async function readCall(raw: Right, bound: PathBound): Promise<CallReading> {
  const masked = redactRight(raw);
  const widths: Partial<Record<GrantScope, WidthReading>> = {};
  for (const scope of GRANT_SCOPES) if (scope !== 'exact') widths[scope] = stored(await resolveScope(raw, scope, bound));
  return { ownerList: isDangerousOperation(raw), plainName: masked.action === raw.action && masked.target === raw.target, widths };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The stored reading of a request row, or null for a row without one (or one that is not readable: it is treated as missing, never trusted). */
export function readingOf(value: unknown): CallReading | null {
  if (!isObject(value) || typeof value.ownerList !== 'boolean' || typeof value.plainName !== 'boolean' || !isObject(value.widths)) return null;
  const widths: Partial<Record<GrantScope, WidthReading>> = {};
  for (const [scope, width] of Object.entries(value.widths)) {
    if (!(GRANT_SCOPES as readonly string[]).includes(scope) || !isObject(width) || !(GRANT_SCOPES as readonly string[]).includes(String(width.scope))) return null;
    if (!(width.key === null || typeof width.key === 'string') || (width.scope === 'exact') !== (width.key === null)) return null;
    widths[scope as GrantScope] = { scope: width.scope as GrantScope, key: width.key, ...(typeof width.narrowedBecause === 'string' ? { narrowedBecause: width.narrowedBecause } : {}) };
  }
  return { ownerList: value.ownerList, plainName: value.plainName, widths };
}

/** Whether a request is the owner's: by the reading of its raw call, and by its stored row too (the stricter of the two). */
export function onOwnerList(request: { action: string | null; target: string | null; callReading?: unknown }): boolean {
  return isDangerousOperation({ action: request.action ?? '', target: request.target ?? '' }) || readingOf(request.callReading)?.ownerList === true;
}

/** The width a grant of the request may have for the width the engineer chose: from the reading of the raw call, `exact` without one. */
export function widthFor(reading: CallReading | null, chosen: GrantScope | undefined): ResolvedScope {
  if (chosen === undefined || chosen === 'exact') return { scope: 'exact', key: null };
  if (!reading) return exact('the request was stored before its call was read whole');
  return reading.widths[chosen] ?? exact(`no reading of the width ${chosen}`);
}
