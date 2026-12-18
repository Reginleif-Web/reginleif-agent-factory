// The test-program cases of the 8 machine activities whose S is measured without a model (plan section 3.2): each case sets up what one
// real call needs (not timed: the interceptor times only the activity under test) and then makes the call through Temporal to the real
// executor. The setup may itself call other activities of the executor; their samples are told apart by the activity name and the time
// window of the case (program.ts), so they never count as samples of the activity under test.
import { execFileSyncHidden as execFileSync } from "../process-hygiene/hidden-process.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { layoutOf } from "../worker/settings.ts";
import type { MachineWorld } from "./machine-world.ts";
import type { MeasureWorkers } from "./workers.ts";
import { sha256Of } from "./hash.ts";

export interface MachineCase {
	readonly name: string;
	/** Samples per regime. */
	readonly samples: number;
	readonly note: string;
	prepare(): Promise<void>;
	/** Sets up and makes the i-th call. Resolves when the activity under test has answered. */
	run(i: number): Promise<void>;
}

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "measure", GIT_AUTHOR_EMAIL: "m@example.invalid", GIT_COMMITTER_NAME: "measure", GIT_COMMITTER_EMAIL: "m@example.invalid" };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", windowsHide: true }).trim();

/** The sizes of one UploadResults sample: half 1 MB, half 20 MB (plan). */
export const UPLOAD_SIZES = [1 << 20, 20 << 20] as const;
export const SWEEP_FOLDERS = 200;
export const SWEEP_FOLDER_BYTES = 5 << 20;
const STOP_CHILDREN = 3;
/** What the stand-in implementer leaves uncommitted in one CollectResults sample: 20 edited files of the 2,000 and 5 new ones. */
export const COLLECT_CHANGED = 20;
export const COLLECT_NEW = 5;
const COLLECT_REPORT = { actions: ["edited files"], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done" } as const;

export interface MachineCaseOptions {
	/** Scales every case's samples down (tests of the harness itself); 1 for a real measurement. */
	readonly scale?: number;
}

export const machineCases = (world: MachineWorld, workers: MeasureWorkers, options: MachineCaseOptions = {}): MachineCase[] => {
	const scale = options.scale ?? 1;
	const count = (n: number): number => Math.max(1, Math.round(n * scale));
	const layout = layoutOf(world.factoryRoot);
	const call = (activity: string, input: Record<string, unknown>, extra?: { startToCloseSeconds?: number }): Promise<unknown> =>
		workers.machine(world.queue, activity, { contractVersion: CONTRACT_VERSION, ...input }, extra);
	const prepare = async (executionId: string): Promise<{ worktreePath: string; baseCommit: string }> =>
		(await call("PrepareWorkspace", { executionId, repo: "https://example.invalid/measure/repo.git", baseRef: "main" })) as { worktreePath: string; baseCommit: string };
	const pool = (n: number) => { let ids: string[] = []; return { fill: async () => { ids = await world.seedExecutions(n); }, at: (i: number): string => ids[i] as string }; };

	const prepareCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(2 * n + 10);
		return { name: "PrepareWorkspace", samples: n, note: "worktree add on a throwaway repository of 2,000 files, real git", prepare: ids.fill, run: async (i) => { await prepare(ids.at(i)); } };
	};

	const inspectCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(1);
		let worktreePath = "";
		return {
			name: "InspectWorkspace",
			samples: n,
			note: "Git status of a worktree with 50 changed files",
			prepare: async () => {
				await ids.fill();
				worktreePath = (await prepare(ids.at(0))).worktreePath;
				for (let k = 0; k < 50; k++) writeFileSync(join(worktreePath, "d0", `f${k * 40}.txt`), `changed ${k}\n`);
			},
			run: async () => { await call("InspectWorkspace", { worktreePath }); },
		};
	};

	const stopCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(2 * n + 10);
		return {
			name: "StopExecution",
			samples: n,
			note: "kill of the run's process tree by identity and the verification of the end: a stand-in agent with 3 child processes under the real runner",
			prepare: ids.fill,
			run: async (i) => {
				const executionId = ids.at(i);
				const pidFiles = Array.from({ length: STOP_CHILDREN }, (_, k) => join(world.scriptsDir, `${executionId}.child${k}`));
				await world.writeScript(executionId, { steps: [...pidFiles.map((child) => ({ child })), { hang: true }] });
				const { worktreePath } = await prepare(executionId);
				await call("StartAgentExecution", { executionId, worktreePath, role: "implement", agentId: world.base.agentId });
				// The tree is complete when every child has written its pid: only then is the stop a stop of the whole tree.
				const deadline = Date.now() + 60_000;
				while (!pidFiles.every((file) => existsSync(file))) {
					if (Date.now() > deadline) throw new Error(`the stand-in agent of ${executionId} did not start its children`);
					await new Promise<void>((resolve) => setTimeout(resolve, 25));
				}
				const answer = (await call("StopExecution", { executionId })) as { confirmed: boolean };
				if (!answer.confirmed) throw new Error(`the stop of ${executionId} was not confirmed`);
			},
		};
	};

	const uploadCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(1);
		return {
			name: "UploadResults",
			samples: n,
			note: "stdout.log of 1 MB and 20 MB (half each) to the stand-in upload route (the API has no artifact handler yet), checksum verified and written to disk",
			prepare: async () => {
				await ids.fill();
				await prepare(ids.at(0));
				new ExecutionFolder(layout.executions, ids.at(0));
				mkdirSync(join(layout.executions, ids.at(0)), { recursive: true });
			},
			run: async (i) => {
				const executionId = ids.at(0);
				const bytes = randomBytes(UPLOAD_SIZES[i % 2] as number);
				writeFileSync(new ExecutionFolder(layout.executions, executionId).outputPath("stdout"), bytes);
				// A different file each time has a different hash, so the call is a new upload and not a remembered answer.
				await call("UploadResults", { executionId, fileHash: sha256Of(bytes) });
			},
		};
	};

	const publishCase = (): MachineCase => {
		const n = count(50);
		const ids = pool(2 * n + 10);
		return {
			name: "PublishArtifacts",
			samples: n,
			note: "push of a task branch with one commit to a local bare remote; the pull request is not timed (needs a real private GitHub repository)",
			prepare: ids.fill,
			run: async (i) => {
				const { worktreePath } = await prepare(ids.at(i));
				writeFileSync(join(worktreePath, "new-file.txt"), `work ${i}\n`);
				git(worktreePath, "add", "new-file.txt");
				git(worktreePath, "commit", "-q", "-m", `work ${i}`);
				const branch = git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD");
				await call("PublishArtifacts", { branch, target: "origin" });
			},
		};
	};

	const baseCheckCase = (): MachineCase => {
		const n = count(50);
		const ids = pool(2 * n + 10);
		return {
			name: "CheckBaseMerge",
			samples: n,
			note: "the fetch of the target from a local bare remote and the in-memory merge of a task branch with one commit onto it, real git; a network remote adds its own latency (a live sample, not this one)",
			prepare: async () => {
				await ids.fill();
				// The remote of the world is empty: the target branch is there before the first check.
				git(world.repoPath, "push", "-q", "origin", "main");
			},
			run: async (i) => {
				const { worktreePath } = await prepare(ids.at(i));
				writeFileSync(join(worktreePath, "new-file.txt"), `work ${i}\n`);
				git(worktreePath, "add", "new-file.txt");
				git(worktreePath, "commit", "-q", "-m", `work ${i}`);
				const branch = git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD");
				const answer = (await call("CheckBaseMerge", { branch, target: "main" })) as { status: string };
				if (answer.status !== "clean") throw new Error(`the base check of ${branch} answered ${answer.status}`);
			},
		};
	};

	const cleanupCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(2 * n + 10);
		return {
			name: "CleanupWorkspace",
			samples: n,
			note: "git worktree remove of a clean worktree (even samples) and the refusal of a dirty one (odd samples)",
			prepare: ids.fill,
			run: async (i) => {
				const { worktreePath } = await prepare(ids.at(i));
				if (i % 2 === 1) writeFileSync(join(worktreePath, "unpublished.txt"), "work\n");
				await call("CleanupWorkspace", { worktreePath });
			},
		};
	};

	const sweepCase = (): MachineCase => {
		const n = count(15);
		let batch = 0;
		return {
			name: "SweepExecutionFolders",
			samples: n,
			note: `one order of ${SWEEP_FOLDERS} execution folders (the cap) of ${SWEEP_FOLDER_BYTES >> 20} MB each, all ended before the cut`,
			prepare: async () => undefined,
			run: async () => {
				batch += 1;
				const block = randomBytes(SWEEP_FOLDER_BYTES);
				const executionIds: string[] = [];
				for (let k = 0; k < SWEEP_FOLDERS; k++) {
					const executionId = `sweep-${batch}-${k}`;
					const folder = new ExecutionFolder(layout.executions, executionId);
					mkdirSync(join(layout.executions, executionId), { recursive: true });
					writeFileSync(folder.outputPath("stdout"), block);
					writeFileSync(folder.exitPath, JSON.stringify({ executionId, reason: "exited", exitCode: 0, signal: null, endedAt: "2020-01-01T00:00:00.000Z" }));
					executionIds.push(executionId);
				}
				const answer = (await call("SweepExecutionFolders", { executionIds, endedBefore: new Date().toISOString() })) as { folders: { status: string; reason?: string }[] };
				const kept = answer.folders.filter((folder) => folder.status !== "removed");
				if (kept.length > 0) throw new Error(`${kept.length} of ${SWEEP_FOLDERS} folders were not removed: ${kept[0]?.reason ?? kept[0]?.status}`);
			},
		};
	};

	const reconcileCase = (): MachineCase => ({
		name: "ReconcileMachine",
		samples: count(25),
		note: "the registration pass of a worker start with leftover execution folders and worktrees on the machine",
		prepare: async () => undefined,
		run: async () => { await call("ReconcileMachine", {}); },
	});

	const startCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(2 * n + 10);
		return {
			name: "StartAgentExecution",
			samples: n,
			note: "the whole activity: the brief and the run token from the API, the recovery lookup, the worktree lock and the start of the stand-in agent under the real runner (the real Claude adapter's own start is a live sample, not this one)",
			prepare: ids.fill,
			run: async (i) => {
				const executionId = ids.at(i);
				await world.writeScript(executionId, { steps: [] });
				const { worktreePath } = await prepare(executionId);
				await call("StartAgentExecution", { executionId, worktreePath, role: "implement", agentId: world.base.agentId });
			},
		};
	};

	const collectCase = (): MachineCase => {
		const n = count(100);
		const ids = pool(2 * n + 10);
		return {
			name: "CollectResults",
			samples: n,
			note: `the whole activity of an implementer run: the lookup, the Git gate (the unit of the run killed and verified), the adapter's result, the commit of what the agent left (${COLLECT_CHANGED} changed and ${COLLECT_NEW} new files) and the read of changes and commits from real Git`,
			prepare: ids.fill,
			run: async (i) => {
				const executionId = ids.at(i);
				await world.writeScript(executionId, { steps: [{ out: "done\n" }], report: COLLECT_REPORT });
				const { worktreePath } = await prepare(executionId);
				await call("StartAgentExecution", { executionId, worktreePath, role: "implement", agentId: world.base.agentId });
				const folder = new ExecutionFolder(layout.executions, executionId);
				const deadline = Date.now() + 60_000;
				while (!existsSync(folder.exitPath)) {
					if (Date.now() > deadline) throw new Error(`the stand-in agent of ${executionId} did not end`);
					await new Promise<void>((resolve) => setTimeout(resolve, 25));
				}
				// What the agent leaves in its worktree uncommitted: edits of tracked files and new ones.
				for (let k = 0; k < COLLECT_CHANGED; k++) writeFileSync(join(worktreePath, "d0", `f${k * 40}.txt`), `edited ${i} ${k}\n`);
				for (let k = 0; k < COLLECT_NEW; k++) writeFileSync(join(worktreePath, `new-${k}.txt`), `new ${i} ${k}\n`);
				const answer = (await call("CollectResults", { executionId })) as { status: string; reason?: string };
				if (answer.status !== "collected") throw new Error(`the collect of ${executionId} ended as ${answer.status}${answer.reason === undefined ? "" : `: ${answer.reason}`}`);
			},
		};
	};

	return [prepareCase(), inspectCase(), startCase(), collectCase(), stopCase(), uploadCase(), publishCase(), baseCheckCase(), cleanupCase(), sweepCase(), reconcileCase()];
};
