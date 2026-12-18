// The rule of package 3 in code: the worker calls Git in a task's worktree only after the run's process unit is killed and
// that is verified (security.md T18, "Agent-writable Git configuration"). The config guard of worker/git checks the
// repository's settings before each call, but a live agent can change them between that check and the call. So the activities
// have no way to reach Git except through `GatedGit`, and every call of it goes through `GitGate.guarded`: under the
// worktree's lock it looks at every run the ledger holds for that worktree and lets the call through only when each one is
//   - never started (and no `raf exec` run for it is alive), or
//   - over (exit file, or died): its unit leader is killed by identity and found gone (`ensureUnitDead`).
// A run that is still alive, a state that cannot be read, or a kill that did not take refuses the call. The lock is also
// taken by `StartAgentExecution`, so no run can start on the worktree between the check and the call.
// The gate covers the worktree it is given and nothing else: the repository's config, hooks folder and attributes are shared by
// every worktree, and an agent alive in another task's worktree can rewrite them in the same window. That is closed by the
// invocation itself (worker/git/hardening.ts: inert settings on every call, no repository config for a remote call), not by
// waiting for every agent of the repository, so tasks of one repository do not block each other.
import type { Baseline, BaseCheck, Changes, PublishResult, WorktreeInfo } from "./git/index.ts";
import { decide, endUnit, type RecoveryPorts, type Waiter } from "./recovery.ts";
import type { Ledger, WorktreeEntry } from "./state.ts";
import { samePathKey } from "./state.ts";

export type GateRefusal = "live" | "unverified" | "unclear" | "unknown-worktree";

export class GitGateRefused extends Error {
	readonly refusal: GateRefusal;
	readonly executionId: string | null;
	constructor(refusal: GateRefusal, executionId: string | null, message: string) {
		super(message);
		this.name = "GitGateRefused";
		this.refusal = refusal;
		this.executionId = executionId;
	}
}

export interface GitGate {
	/** Runs `work` with the worktree's lock held, whatever runs exist (the start of a run uses this). */
	exclusive<T>(worktreePath: string, work: () => Promise<T>): Promise<T>;
	/** Runs `work` with the lock held, after every run of the worktree is verified to be over and its unit dead. */
	guarded<T>(worktreePath: string, work: () => Promise<T>): Promise<T>;
}

export interface GateDeps {
	readonly ledger: Ledger;
	readonly recovery: RecoveryPorts;
	readonly wait?: Waiter;
}

export function createGitGate(deps: GateDeps): GitGate {
	const tails = new Map<string, Promise<unknown>>();

	const exclusive = <T>(worktreePath: string, work: () => Promise<T>): Promise<T> => {
		const key = samePathKey(worktreePath);
		const previous = tails.get(key) ?? Promise.resolve();
		const next = previous.then(work, work);
		const settled = next.then(() => undefined, () => undefined);
		tails.set(key, settled);
		void settled.then(() => {
			if (tails.get(key) === settled) tails.delete(key);
		});
		return next;
	};

	const verifyOver = async (entry: WorktreeEntry): Promise<void> => {
		const verdict = await decide(deps.recovery, entry.executionId, entry.provider);
		switch (verdict.action) {
			case "attach":
				throw new GitGateRefused("live", entry.executionId, `run ${entry.executionId} is still alive in the worktree: Git waits for its end`);
			case "unclear":
				throw new GitGateRefused("unclear", entry.executionId, `run ${entry.executionId} cannot be read (${verdict.evidence.join("; ")}): Git waits`);
			case "start":
				// Never started: no unit exists, nothing can change the repository settings.
				return;
			case "collect":
			case "died": {
				const end = await endUnit(deps.recovery, entry.executionId, entry.provider, deps.wait);
				if (!end.dead) throw new GitGateRefused("unverified", entry.executionId, `the process unit of run ${entry.executionId} is not verified dead: ${end.reason}`);
				return;
			}
		}
	};

	return {
		exclusive,
		guarded: (worktreePath, work) =>
			exclusive(worktreePath, async () => {
				for (const entry of await deps.ledger.byWorktree(worktreePath)) await verifyOver(entry);
				return work();
			}),
	};
}

/** The raw Git calls of the activities, with the repository resolved by the URL the server named. Nothing outside git-gate.ts holds one. */
export interface GitOps {
	/** Where the worktree of `key` is (no Git, no I/O). */
	worktreePathFor(key: string): string;
	/** `detached`: the own worktree of a read-only role, at the commit `baseRef` names (a full commit id), on no branch. */
	prepare(repoUrl: string, request: { key: string; branch: string; baseRef: string; detached?: boolean }): Promise<WorktreeInfo>;
	baseline(repoUrl: string, worktreePath: string): Promise<Baseline>;
	changes(repoUrl: string, worktreePath: string, baseline: Baseline): Promise<Changes>;
	/** Commits what an implementer left uncommitted in its task worktree; nothing to commit changes nothing. */
	commitLeftovers(repoUrl: string, request: { worktreePath: string; message: string; allowProtected?: readonly string[] }): Promise<{ committed: boolean; head: string; refused?: readonly string[] }>;
	publish(repoUrl: string, request: { worktreePath: string; branch: string; target: string }): Promise<PublishResult>;
	/** Do the branch's commits merge onto the tip of the branch `target` of the default remote? A read: no worktree, branch or remote changes. */
	checkBase(repoUrl: string, request: { worktreePath: string; branch: string; target: string }): Promise<BaseCheck>;
	cleanup(repoUrl: string, worktreePath: string): Promise<{ status: "removed" } | { status: "kept" }>;
	/** The remote a branch of this repository is published to when nothing else is named. */
	defaultTarget(repoUrl: string): string;
}

/** What the activities see: the same calls, each behind the gate, the repository found from the worktree's ledger entry. */
export interface GatedGit {
	prepare(repoUrl: string, request: { key: string; branch: string; baseRef: string; detached?: boolean }): Promise<WorktreeInfo>;
	baseline(worktreePath: string): Promise<Baseline>;
	changes(worktreePath: string, baseline: Baseline): Promise<Changes>;
	/** `allowProtected`: the protected paths the task's brief lets this run change (`change_protected_path` rights); a change to any other protected path is `refused` and nothing is committed. */
	commitLeftovers(worktreePath: string, message: string, allowProtected?: readonly string[]): Promise<{ committed: boolean; head: string; refused?: readonly string[] }>;
	publish(worktreePath: string, branch: string, target?: string): Promise<PublishResult>;
	/** `target` is the branch the work is meant for (the base of the pull request), checked on the repository's default remote. */
	checkBase(worktreePath: string, branch: string, target: string): Promise<BaseCheck>;
	cleanup(worktreePath: string): Promise<{ status: "removed" } | { status: "kept" }>;
}

export function createGatedGit(ops: GitOps, gate: GitGate, ledger: Ledger): GatedGit {
	const repoOf = async (worktreePath: string): Promise<string> => {
		const entry = (await ledger.byWorktree(worktreePath))[0];
		if (entry === undefined) throw new GitGateRefused("unknown-worktree", null, `${worktreePath} is not a worktree this worker prepared`);
		return entry.repoUrl;
	};
	return {
		prepare: (repoUrl, request) => gate.guarded(ops.worktreePathFor(request.key), () => ops.prepare(repoUrl, request)),
		baseline: (worktreePath) => gate.guarded(worktreePath, async () => ops.baseline(await repoOf(worktreePath), worktreePath)),
		changes: (worktreePath, baseline) => gate.guarded(worktreePath, async () => ops.changes(await repoOf(worktreePath), worktreePath, baseline)),
		commitLeftovers: (worktreePath, message, allowProtected) => gate.guarded(worktreePath, async () => ops.commitLeftovers(await repoOf(worktreePath), { worktreePath, message, ...(allowProtected === undefined ? {} : { allowProtected }) })),
		publish: (worktreePath, branch, target) =>
			gate.guarded(worktreePath, async () => {
				const repoUrl = await repoOf(worktreePath);
				return ops.publish(repoUrl, { worktreePath, branch, target: target ?? ops.defaultTarget(repoUrl) });
			}),
		checkBase: (worktreePath, branch, target) => gate.guarded(worktreePath, async () => ops.checkBase(await repoOf(worktreePath), { worktreePath, branch, target })),
		cleanup: (worktreePath) => gate.guarded(worktreePath, async () => ops.cleanup(await repoOf(worktreePath), worktreePath)),
	};
}
