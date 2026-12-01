// Who creates the first owner and the machine rows, and how a new machine proves it belongs (owner's decision of 1 Dec; api.md "Joining a
// machine", deployment.md "Setting up the server and joining machines", security.md "Secrets and rotation"). Three steps, one module, so the
// API route and the two server-side commands cannot drift apart:
//   provisionServer  `raf factory install --server`: the first owner with its owner token, and the server machine's own worker row with its
//                    worker token. Repeated with the same names it creates nothing a second time and issues no second owner token.
//   addMachine       `raf factory machine add <name>`: a worker row with no machine (`disabled`) and a one-time join code, shown once.
//   joinMachine      `POST /workers/join`: the code is consumed, the machine is bound by the same registration write as `POST /workers/register`
//                    (so the one-machine guard applies), and the worker token is issued. All in one transaction: a refusal leaves the code unused.
// The two server-side steps run on the server with the API's own database account (`af_api`), not through the HTTP API, because nothing
// can authenticate yet: no owner and no token exist. Every step writes its audit rows in the same transaction; no secret goes into one.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { contractRange, isContractSupported } from '../contracts/contract-range.ts';
import type { Repo } from '../db/repo/index.ts';
import { MachineRegistrationRefused, type MachineRefusal } from '../db/repo/workers.ts';
import { secretToken } from './handlers/shared.ts';

/** How long a join code works. The owner's decision of 1 Dec: one hour. */
export const JOIN_CODE_TTL_SECONDS = 3600;
export const JOIN_CODE_PREFIX = 'afj_';
/** The bytes of a code: 192 bits, so a code cannot be guessed within its hour; the failed-attempt limit of the API is the second guard. */
const JOIN_CODE_BYTES = 24;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export const newJoinCode = (): string => `${JOIN_CODE_PREFIX}${randomBytes(JOIN_CODE_BYTES).toString('base64url')}`;
/** What the database keeps of a code: its sha-256. The code itself is shown once and never stored. */
export const hashJoinCode = (code: string): string => createHash('sha256').update(code).digest('hex');
export const isMachineName = (name: string): boolean => NAME.test(name);

export type ProvisioningRefusal = 'no_owner' | 'machine_exists' | 'worker_name_taken' | 'owner_telegram_conflict' | 'certificate_conflict' | 'invalid_name' | 'confirmation_mismatch';
export class ProvisioningRefused extends Error {
	readonly code: ProvisioningRefusal;
	constructor(code: ProvisioningRefusal) { super(code); this.name = 'ProvisioningRefused'; this.code = code; }
}

export interface IssuedToken { readonly id: string; readonly secret: string }

type Tx = Pick<Repo, 'audit' | 'owners' | 'workers' | 'tokens' | 'outbox'>;

const audit = (tx: Tx, actorId: string | null, action: string, targetType: string, targetId: string | null, details: Record<string, unknown> = {}, outcome = 'ok') =>
	tx.audit.append({ id: randomUUID(), actorId, principal: null, requestId: null, action, targetType, targetId, outcome,
		requestHash: createHash('sha256').update(JSON.stringify([action, targetId])).digest('hex'), details });

/** A worker or owner token. The secret is returned to the caller once; the database keeps its hash. */
const issueToken = async (tx: Tx, input: { name: string; role: 'owner' | 'worker'; ownerId: string | null; workerId: string | null; createdBy: string }): Promise<IssuedToken> => {
	const secret = secretToken();
	const created = await tx.tokens.create({ id: randomUUID(), name: input.name, role: input.role, ownerId: input.ownerId, workerId: input.workerId, sessionRef: null, runId: null,
		prefix: secret.prefix, tokenHash: secret.tokenHash, createdBy: input.createdBy, expiresAt: null });
	await audit(tx, input.createdBy, 'token.create', 'token', created.id, { name: input.name, role: input.role, worker_id: input.workerId });
	return { id: created.id, secret: `afk_${secret.prefix}_${secret.secret}` };
};

// ---- the server's own setup --------------------------------------------------------------------------------------------

export interface ServerSetupInput {
	/** The owner's name: as the person gave it, or (when `ownerNameGiven` is false) a default taken from the account name. */
	readonly ownerName: string;
	/** False for a default name: a server that already has an owner keeps it, and no second owner is made for a guessed name. */
	readonly ownerNameGiven: boolean;
	readonly telegramUserId?: bigint;
	/** The name of this machine's worker row: the `name` of its `worker.json`, or `server` when the file is not there yet. */
	readonly workerName: string;
	readonly platform: string;
	/** The id of the machine's mTLS certificate, when its certificate is in the credential store. */
	readonly certificateId: string | null;
	/** False when the credential store already holds this machine's worker token: no second token is issued. */
	readonly issueWorkerToken: boolean;
	/**
	 * Where a new owner's token goes when no person is there to read it (the supervisor finishing a pending setup). It runs inside the
	 * transaction, so a store that cannot keep the token rolls the owner back instead of leaving an owner nobody has a token for.
	 */
	readonly keepOwnerToken?: (secret: string) => Promise<void>;
}

export interface ServerSetup {
	readonly owner: { readonly id: string; readonly name: string; readonly created: boolean; readonly token: IssuedToken | null };
	readonly worker: { readonly id: string; readonly name: string; readonly created: boolean; readonly token: IssuedToken | null };
}

export const provisionServer = (repo: Repo, input: ServerSetupInput): Promise<ServerSetup> => repo.transaction(async (tx) => {
	if (!isMachineName(input.workerName)) throw new ProvisioningRefused('invalid_name');
	let owner = await tx.owners.activeByName(input.ownerName) ?? (input.ownerNameGiven ? undefined : await tx.owners.firstActive());
	let ownerToken: IssuedToken | null = null;
	const ownerCreated = owner === undefined;
	if (owner === undefined) {
		if (!isMachineName(input.ownerName)) throw new ProvisioningRefused('invalid_name');
		if (input.telegramUserId !== undefined && await tx.owners.byTelegramUserId(input.telegramUserId) !== undefined) throw new ProvisioningRefused('owner_telegram_conflict');
		owner = await tx.owners.create({ id: randomUUID(), name: input.ownerName, telegramUserId: input.telegramUserId ?? null });
		await audit(tx, owner.id, 'owner.create', 'owner', owner.id, { name: input.ownerName });
		ownerToken = await issueToken(tx, { name: `owner:${input.ownerName}`, role: 'owner', ownerId: owner.id, workerId: null, createdBy: owner.id });
	}
	let worker = await tx.workers.byName(input.workerName);
	// A row `machine add` made for a machine that has not joined yet is not this machine's: the name is taken, not shared.
	if (worker !== undefined && worker.joinCreatedBy !== null) throw new ProvisioningRefused('worker_name_taken');
	const workerCreated = worker === undefined;
	if (worker === undefined) {
		if (input.certificateId !== null && await tx.workers.byCertificateId(input.certificateId) !== undefined) throw new ProvisioningRefused('certificate_conflict');
		worker = await tx.workers.create({ id: randomUUID(), name: input.workerName, platform: input.platform, status: 'offline', concurrencyLimit: 1, certificateId: input.certificateId, joinCreatedBy: null });
		await audit(tx, owner.id, 'worker.create', 'worker', worker.id, { name: input.workerName });
	}
	const workerToken = input.issueWorkerToken
		? await issueToken(tx, { name: `worker:${input.workerName}`, role: 'worker', ownerId: null, workerId: worker.id, createdBy: owner.id })
		: null;
	// Last, so nothing after it can still fail and roll the owner back while the kept token stays behind.
	if (ownerToken !== null) await input.keepOwnerToken?.(ownerToken.secret);
	return {
		owner: { id: owner.id, name: owner.name ?? input.ownerName, created: ownerCreated, token: ownerToken },
		worker: { id: worker.id, name: input.workerName, created: workerCreated, token: workerToken },
	};
});

// ---- `machine add` ------------------------------------------------------------------------------------------------------

export interface MachineAdded { readonly workerId: string; readonly name: string; readonly code: string; readonly expiresAt: Date; readonly created: boolean }

/**
 * A worker row for a machine that is not there yet, and the code it joins with. A name that already has an unbound row of this command gets a
 * new code on the same row (the old code stops working), so asking twice never leaves two rows; a name of a machine that has joined, or of a
 * row this command did not make, is refused.
 */
export const addMachine = (repo: Repo, input: { readonly name: string; readonly now: Date }): Promise<MachineAdded> => repo.transaction(async (tx) => {
	if (!isMachineName(input.name)) throw new ProvisioningRefused('invalid_name');
	const owner = await tx.owners.firstActive();
	if (owner === undefined) throw new ProvisioningRefused('no_owner');
	const code = newJoinCode();
	const expiresAt = new Date(input.now.getTime() + JOIN_CODE_TTL_SECONDS * 1000);
	let worker = await tx.workers.byName(input.name);
	const created = worker === undefined;
	if (worker === undefined) {
		worker = await tx.workers.create({ id: randomUUID(), name: input.name, platform: null, status: 'disabled', concurrencyLimit: 1, certificateId: null, joinCreatedBy: owner.id });
		await audit(tx, owner.id, 'worker.create', 'worker', worker.id, { name: input.name });
	} else if (worker.machineId !== null || worker.joinCreatedBy === null) throw new ProvisioningRefused('machine_exists');
	const issued = await tx.workers.issueJoinCode(worker.id, { hash: hashJoinCode(code), expiresAt, createdBy: owner.id });
	if (issued === null) throw new ProvisioningRefused('machine_exists');
	await audit(tx, owner.id, 'worker.join_code', 'worker', worker.id, { expires_at: expiresAt.toISOString() });
	return { workerId: worker.id, name: input.name, code, expiresAt, created };
});

// ---- `owner token` ------------------------------------------------------------------------------------------------------

export interface OwnerTokenReissued { readonly ownerId: string; readonly ownerName: string; readonly token: IssuedToken; readonly revokedTokenIds: readonly string[] }

export interface OwnerTokenPreview { readonly ownerName: string; readonly liveTokens: readonly Date[] }

/** What the reissue would revoke: the owner's name and the creation time of each live owner token (no secret, no change). */
export const previewOwnerTokenReissue = async (repo: Repo): Promise<OwnerTokenPreview> => {
	const owner = await repo.owners.firstActive();
	if (owner === undefined) throw new ProvisioningRefused('no_owner');
	return { ownerName: owner.name ?? 'owner', liveTokens: await repo.tokens.liveCreatedForOwner(owner.id) };
};

/**
 * A new owner token for the first active owner, when the one-time token of the install is lost (security.md "Secrets and rotation": the
 * old token is revoked, the plain value shown once). The operation is dangerous, and with no token left there is no API call to confirm
 * it, so its second press is the owner's decision of 1 Dec: typing the owner's name on the server. `confirmedName` is what was typed;
 * anything but the owner's exact name is refused (`confirmation_mismatch`) before a token is touched, and there is no way around it.
 * All the owner's live tokens are revoked first, in the same transaction that issues the new one, so a failure leaves the old tokens
 * valid. One audit row `owner.token_reissue` and one `notify` outbox row (the relay raises the owner's notice `owner_token_issued`);
 * the secret is in neither.
 */
export const reissueOwnerToken = (repo: Repo, confirmedName: string): Promise<OwnerTokenReissued> => repo.transaction(async (tx) => {
	const owner = await tx.owners.firstActive();
	if (owner === undefined) throw new ProvisioningRefused('no_owner');
	const ownerName = owner.name ?? 'owner';
	if (confirmedName !== ownerName) throw new ProvisioningRefused('confirmation_mismatch');
	const revokedTokenIds = await tx.tokens.revokeForOwner(owner.id);
	const token = await issueToken(tx, { name: `owner:${ownerName}`, role: 'owner', ownerId: owner.id, workerId: null, createdBy: owner.id });
	const auditId = randomUUID();
	await tx.audit.append({ id: auditId, actorId: owner.id, principal: null, requestId: null, action: 'owner.token_reissue', targetType: 'owner', targetId: owner.id, outcome: 'ok',
		requestHash: createHash('sha256').update(JSON.stringify(['owner.token_reissue', auditId])).digest('hex'), details: { token_id: token.id, revoked_token_ids: revokedTokenIds } });
	await tx.outbox.create({ id: randomUUID(), kind: 'notify', taskId: null, decisionId: null, state: 'pending', attempts: 0,
		payload: { event: 'owner_token_issued', dedup_key: `owner_token_issued:${auditId}`, audit_id: auditId, owner_id: owner.id, token_id: token.id } });
	return { ownerId: owner.id, ownerName, token, revokedTokenIds };
});

// ---- `POST /workers/join` -----------------------------------------------------------------------------------------------

export interface JoinRequest {
	readonly code: string;
	readonly machineId: string;
	readonly name: string;
	readonly platform: string;
	readonly capabilities: unknown;
	readonly version: string;
	readonly contractVersion: number;
	readonly certificateId?: string;
}

export type JoinOutcome =
	| { readonly kind: 'joined'; readonly workerId: string; readonly status: 'online' | 'outdated'; readonly token: IssuedToken; readonly range: { min: string; max: string } }
	| { readonly kind: 'code_refused' }
	| { readonly kind: 'machine_refused'; readonly code: MachineRefusal };

class CodeRefused extends Error {}

export const joinMachine = async (repo: Repo, request: JoinRequest, options: { now: Date; queueGatewayEnabled: boolean; contractVersion: number }): Promise<JoinOutcome> => {
	const codeHash = hashJoinCode(request.code);
	const status = isContractSupported(request.contractVersion, options.contractVersion) ? 'online' : 'outdated';
	try {
		return await repo.transaction(async (tx) => {
			// One UPDATE takes the code only while it is unused, unexpired and its worker has no machine (db/repo/workers.ts consumeJoinCode).
			const worker = await tx.workers.consumeJoinCode(codeHash, options.now);
			if (worker === null) throw new CodeRefused();
			// The registration write of `POST /workers/register`: it binds the machine, holds the one-machine guard, and may refuse. A refusal
			// throws and rolls the consumed code back with it, so a refused join leaves the code usable.
			const registered = await tx.workers.register({
				id: worker.id, machineId: request.machineId, name: request.name, platform: request.platform, capabilities: request.capabilities,
				version: request.version, contractVersion: request.contractVersion, status, certificateId: request.certificateId ?? null,
			}, { allowSecondMachine: options.queueGatewayEnabled });
			if (registered === null) throw new CodeRefused();
			const token = await issueToken(tx, { name: `worker:${request.name}`, role: 'worker', ownerId: null, workerId: worker.id, createdBy: worker.joinCreatedBy ?? worker.id });
			await audit(tx, worker.joinCreatedBy, 'worker.join', 'worker', worker.id, { machine_id: request.machineId, certificate_id: request.certificateId ?? null, token_id: token.id });
			const range = contractRange(options.contractVersion);
			return { kind: 'joined', workerId: worker.id, status, token, range: { min: String(range.min), max: String(range.max) } } as const;
		});
	} catch (error) {
		if (error instanceof CodeRefused) {
			await audit(repo, null, 'worker.join', 'worker', null, { reason: 'code' }, 'denied');
			return { kind: 'code_refused' };
		}
		if (error instanceof MachineRegistrationRefused) {
			await audit(repo, null, 'worker.join', 'worker', null, { reason: error.code, machine_id: request.machineId }, 'denied');
			return { kind: 'machine_refused', code: error.code };
		}
		throw error;
	}
};
