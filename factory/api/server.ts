import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { routes, type Route } from '../contracts/routes.ts';
import { databaseUnavailable, RepositoryNotFoundError, StaleVersionError } from '../db/repo/errors.ts';
import { createLogger, type Logger } from '../lib/log.ts';
import { requestScope } from '../lib/request-scope.ts';
import { SecretRefusedError } from '../lib/secret-scan.ts';
import { BadCursorError } from './cursor.ts';
import { ConfirmationSettingError } from './second-press.ts';

type Identity = { id: string; role: string | null; prefix: string | null; tokenHash: string | null; workerId: string | null; ownerId?: string | null; runId?: string | null; revokedAt: Date | null; expiresAt: Date | null; validUntil: Date | null };
type AuthorizeScope = (context: { identity: Identity; route: Route; params: Record<string, string>; body: unknown; scope: string }) => Promise<boolean>;
type DeviceAuth = {
  deviceSessions: {
    byTokenHash(hash: string): Promise<{ id: string; deviceId: string | null; prefix: string | null; tokenHash: string | null; revokedAt: Date | null; expiresAt: Date | null } | undefined>;
    touch(id: string, now?: Date): Promise<unknown>;
  };
  devices: { get(id: string): Promise<{ ownerId?: string | null; revokedAt: Date | null } | undefined> };
};
type Dependencies = { tokens: { byHash(hash: string): Promise<Identity | undefined> }; deviceSessions?: DeviceAuth['deviceSessions']; devices?: DeviceAuth['devices']; authorizeScope?: AuthorizeScope; logger?: Logger; clock?: () => Date };
type FailedAuthenticationLimit = { limit: number; windowSeconds: number };
// Every route template that has a path parameter names it `{id}`; the router fills it before the handler runs.
export type PathParams = Record<string, string> & { id: string };
export type HandlerContext = { request: IncomingMessage; route: Route; params: PathParams; body: unknown; identity: Identity | null; requestId: string; logger: Logger; now: Date };
export type Handler = (context: HandlerContext) => Promise<{ status: number; body?: unknown; headers?: Record<string, string>; stream?: (signal: AbortSignal) => AsyncIterable<string | Uint8Array> }>;
type Registration = { authorizeScope?: AuthorizeScope; onProblem?: (context: HandlerContext, status: number, code: string) => Promise<void> };
// A refusal of authority (401 or 403), whichever check made it: the server's own (credential, role, worker scope, scope grant) or a
// handler's. `credential` is the kind of what was presented ('none', 'unknown', or the role of the token found), never its text.
// `ownRowWritten` tells whether the handler already wrote a `denied` row inside this request (server-side request state, never the
// client's X-Request-Id), so one refusal is one row.
export type Denial = { context: HandlerContext; status: 401 | 403; code: string; reason: string; credential: string; ownRowWritten: () => boolean };
export type DenialSink = (denial: Denial) => Promise<void>;

const uuid = z.string().uuid();
const matching = routes.map((route) => {
  const names: string[] = [];
  const pattern = route.path.split('/').map((part) => {
    const match = /^\{([^}]+)\}$/.exec(part);
    if (match) { names.push(match[1]!); return '([^/]+)'; }
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return { route, names, regex: new RegExp(`^${pattern}$`), specificity: names.length };
}).sort((a, b) => a.specificity - b.specificity);

export function createApiServer(deps: Dependencies) {
  const handlers = new Map<string, Registration & { handler: Handler }>();
  const logger = deps.logger ?? createLogger();
  const clock = deps.clock ?? (() => new Date());
  const streams = new Set<AbortController>();
  let deviceAuth = deps.devices && deps.deviceSessions ? { devices: deps.devices, deviceSessions: deps.deviceSessions } : undefined;
  let failedAuthSettings: (() => Promise<FailedAuthenticationLimit>) | undefined;
  let denialSink: DenialSink | undefined;
  const failedAuth = new Map<string, { remaining: number; checkedAt: number }>();
  const server = createServer((req, res) => void requestScope.run({ deniedRowWritten: false }, async () => {
    const scope = requestScope.getStore()!;
    const suppliedId = req.headers['x-request-id'];
    const requestId = typeof suppliedId === 'string' && uuid.safeParse(suppliedId).success ? suppliedId : randomUUID();
    const log = logger.child({ correlation_id: requestId });
    res.setHeader('X-Request-Id', requestId);
    let context: HandlerContext | undefined;
    let registered: (Registration & { handler: Handler }) | undefined;
    let credential = 'none';
    let reason: string | undefined;
    const problem = async (status: number, code: string, detail: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      // The one place every refusal of authority passes (api.md "Audit"): no route can refuse without the row.
      if (context && denialSink && (status === 401 || status === 403)) {
        try { await denialSink({ context, status, code, reason: reason ?? code, credential, ownRowWritten: () => scope.deniedRowWritten }); }
        catch { log.info('API denial audit failed'); }
      }
      if (context && registered?.onProblem && status !== 503) {
        try { await registered.onProblem(context, status, code); }
        catch { log.info('API request audit failed'); }
      }
      log.info('API request failed');
      res.writeHead(status, { ...headers, 'content-type': 'application/problem+json' });
      res.end(JSON.stringify({ ...extra, type: 'about:blank', title: code, status, code, detail, request_id: requestId, errors: [] }));
    };
    try {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      const match = matching.find((item) => item.route.method === req.method && item.regex.test(pathname));
      if (!match) { await problem(404, 'not_found', 'Route not found'); return; }
      const route = match.route;
      const now = clock();
      registered = handlers.get(`${route.method} ${route.path}`);
      context = { request: req, route, params: {} as PathParams, body: undefined, identity: null, requestId, logger: log, now };
      const values = match.regex.exec(pathname)!;
      let params: PathParams;
      try { params = Object.fromEntries(match.names.map((name, i) => [name, decodeURIComponent(values[i + 1]!) ])) as PathParams; }
      catch { await problem(422, 'validation_failed', 'Invalid path parameter'); return; }
      context.params = params;
      const source = req.socket.remoteAddress ?? '';
      const failureRate = async (record: boolean): Promise<boolean> => {
        if (!failedAuthSettings) return false;
        const { limit, windowSeconds } = await failedAuthSettings();
        const time = now.getTime();
        const existing = failedAuth.get(source);
        const replenishPerMs = limit / (windowSeconds * 1000);
        const elapsed = existing ? Math.max(0, time - existing.checkedAt) : 0;
        const available = existing ? Math.min(limit, existing.remaining + elapsed * replenishPerMs) : limit;
        const allowed = available >= 1;
        const remaining = record && allowed ? available - 1 : available;
        if (record) failedAuth.set(source, { remaining, checkedAt: time });
        const reset = Math.ceil((1 - Math.min(1, remaining)) / replenishPerMs / 1000);
        res.setHeader('RateLimit-Limit', limit);
        res.setHeader('RateLimit-Remaining', Math.floor(remaining));
        res.setHeader('RateLimit-Reset', reset);
        if (!allowed) await problem(429, 'rate_limited', 'Too many failed authentication attempts', {}, { 'Retry-After': String(reset) });
        return !allowed;
      };
      const refuseAuthentication = async (code = 'unauthenticated') => {
        if (!await failureRate(true)) await problem(401, code, 'Authentication required');
      };
      // The two routes a one-time code opens (a device's enrolment, a machine's join) share the failed-attempt limit.
      const enrolling = route.path === '/devices/enroll' || route.path === '/workers/join';
      if (enrolling && await failureRate(false)) return;
      let identity: Identity | null = null;
      if (!route.roles.includes('none')) {
        const bearer = /^Bearer afk_([^_\s]+)_([^\s]+)$/.exec(req.headers.authorization ?? '');
        if (!bearer) { reason = req.headers.authorization === undefined ? 'no_credential' : 'malformed_credential'; credential = req.headers.authorization === undefined ? 'none' : 'malformed'; await refuseAuthentication(); return; }
        credential = 'unknown';
        reason = 'unknown_credential';
        const digest = createHash('sha256').update(bearer[2]!).digest('hex');
        identity = await deps.tokens.byHash(digest) ?? null;
        context.identity = identity;
        if (!identity && deviceAuth) {
          const session = await deviceAuth.deviceSessions.byTokenHash(digest);
          const device = session?.deviceId ? await deviceAuth.devices.get(session.deviceId) : undefined;
          if (session && device) identity = { id: session.id, ownerId: device.ownerId, role: 'device', prefix: session.prefix, tokenHash: session.tokenHash, workerId: null, revokedAt: session.revokedAt ?? device.revokedAt, expiresAt: session.expiresAt, validUntil: null };
          context.identity = identity;
        }
        const stored = identity?.tokenHash;
        const validHash = typeof stored === 'string' && /^[0-9a-f]{64}$/.test(stored) && timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(stored, 'hex'));
        if (!identity || !validHash || identity.prefix !== bearer[1]) { await refuseAuthentication(); return; }
        credential = identity.role ?? 'unknown';
        if (identity.revokedAt || (identity.expiresAt && identity.expiresAt <= now) || (identity.validUntil && identity.validUntil <= now)) {
          reason = identity.revokedAt ? 'credential_revoked' : 'credential_expired';
          await refuseAuthentication(identity.role === 'device' && identity.revokedAt ? 'device_revoked' : 'unauthenticated'); return;
        }
        if (!identity.role || !route.roles.some((role) => role.split(':')[0] === identity!.role)) {
          reason = 'role_not_allowed';
          await problem(403, identity.role === 'device' ? 'device_not_allowed' : 'forbidden', 'Access denied'); return;
        }
        if (identity.role === 'device' && deviceAuth && !await deviceAuth.deviceSessions.touch(identity.id, now)) { reason = 'credential_revoked'; await refuseAuthentication('device_revoked'); return; }
        reason = undefined;
        if (identity.role === 'worker' && (!identity.workerId || (route.roles.includes('worker:own_id') && params.id !== identity.workerId))) { reason = 'worker_scope'; await problem(403, 'forbidden', 'Access denied'); return; }
      }
      let body: unknown;
      if (route.request instanceof z.ZodType || route.request === 'none') {
        const chunks: Buffer[] = [];
        let unexpectedBody = false;
        for await (const chunk of req) {
          if (route.request === 'none') unexpectedBody = true;
          else chunks.push(Buffer.from(chunk));
        }
        if (unexpectedBody) { await problem(422, 'validation_failed', 'Unexpected request body'); return; }
        if (route.request instanceof z.ZodType && (chunks.length || !route.requestOptional)) {
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { await problem(422, 'validation_failed', 'Invalid request body'); return; }
          const parsed = route.request.safeParse(body);
          if (!parsed.success) { await problem(422, 'validation_failed', 'Invalid request body'); return; }
          body = parsed.data;
        }
      }
      context.body = body;
      if (identity) {
        const grants = route.roles.filter((role) => role.split(':')[0] === identity!.role);
        if (!grants.includes(identity.role!) && !(await Promise.all(grants.map(async (grant) => {
          if (grant === 'worker:own_id') return params.id === identity!.workerId;
          const context = { identity: identity!, route, params, body, scope: grant.split(':')[1]! };
          if (registered?.authorizeScope && !await registered.authorizeScope(context)) return false;
          return deps.authorizeScope ? deps.authorizeScope(context) : Boolean(registered?.authorizeScope);
        }))).some(Boolean)) { reason = 'scope_refused'; await problem(403, 'forbidden', 'Access denied'); return; }
      }
      reason = undefined;
      if (!registered) { await problem(501, 'not_implemented', 'Route is not implemented'); return; }
      const result = await registered.handler(context);
      if (result.status >= 400) {
        const body = result.body && typeof result.body === 'object' ? result.body as Record<string, unknown> : {};
        const code = typeof body.code === 'string' && route.errors[result.status]?.includes(body.code) ? body.code : 'internal';
        if (code === 'internal') { await problem(500, code, 'Request failed'); return; }
        if (enrolling && result.status === 401 && await failureRate(true)) return;
        // A handler may name why it refused in `reason` (internal: it is not in the answer, only in the audit row).
        reason = typeof body.reason === 'string' ? body.reason : undefined;
        const fields = ['current_row_version', 'retry_after'];
        if (code === 'confirmation_required') fields.push('confirmation_id', 'nonce', 'expires_at');
        if (code === 'guard_conflict') fields.push('conflicts_with');
        if (code === 'poll_closed') fields.push('answered_via', 'answered_at');
        const extra = Object.fromEntries(fields.filter(field => Object.hasOwn(body, field)).map(field => [field, body[field]]));
        await problem(result.status, code, 'Request failed', extra, result.headers);
        return;
      }
      log.info('API request completed');
      if (result.stream) {
        res.writeHead(result.status, { ...(result.body === undefined ? {} : { 'content-type': 'application/json' }), ...result.headers });
        const controller = new AbortController();
        streams.add(controller);
        res.once('close', () => controller.abort());
        try {
          if (res.destroyed) controller.abort();
          res.flushHeaders();
          for await (const chunk of result.stream(controller.signal)) {
            if (controller.signal.aborted) break;
            if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
          }
        } finally {
          streams.delete(controller);
          res.end();
        }
      } else {
        const contentType = result.headers?.['content-type'] ?? '';
        const text = typeof result.body === 'string' && (contentType.startsWith('text/') || contentType.includes('application/octet-stream'));
        res.writeHead(result.status, text || result.body === undefined ? result.headers : { 'content-type': 'application/json', ...result.headers });
        res.end(result.body === undefined ? undefined : text ? result.body as string : JSON.stringify(result.body));
      }
    } catch (error) {
      // A malformed or foreign cursor is the caller's mistake (api.md:385, :667), whichever handler read the stream.
      if (res.headersSent) res.destroy();
      else if (error instanceof BadCursorError) await problem(400, 'bad_cursor', 'Invalid cursor');
      else if (error instanceof StaleVersionError) await problem(409, 'version_conflict', 'If-Match does not match row_version', error.currentVersion === undefined ? {} : { current_row_version: Number(error.currentVersion) });
      else if (error instanceof RepositoryNotFoundError) await problem(404, 'not_found', 'Resource not found');
      // history.md rule (b): a write of the registry or the audit whose text holds a secret is refused by the repository, whichever
      // handler made it; the answer names no text (the same 422 as the history routes).
      else if (error instanceof SecretRefusedError) await problem(422, 'secret_detected', 'The text matches a secret pattern');
      else if (error instanceof ConfirmationSettingError) await problem(503, 'unavailable', 'Confirmation setting unavailable');
      else if (databaseUnavailable(error)) await problem(503, 'unavailable', 'Database unavailable', { retry_after: 1 }, { 'Retry-After': '1' });
      else await problem(500, 'internal', 'Request failed');
    }
  }));
  return {
    useDeviceAuthentication(auth: DeviceAuth) { deviceAuth = auth; },
    useFailedAuthenticationLimit(settings: () => Promise<FailedAuthenticationLimit>) { failedAuthSettings = settings; },
    useDenialAudit(sink: DenialSink) { denialSink = sink; },
    register(method: Route['method'], path: string, handler: Handler, options?: Registration) {
      if (!routes.some((route) => route.method === method && route.path === path)) throw new Error('Unknown route');
      handlers.set(`${method} ${path}`, { handler, ...options });
    },
    listen(port: number): Promise<AddressInfo> { return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address() as AddressInfo); }); }); },
    close(): Promise<void> {
      for (const stream of streams) stream.abort();
      return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
