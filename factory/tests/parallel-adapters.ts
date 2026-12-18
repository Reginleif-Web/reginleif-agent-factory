// The two fake agents of the parallel acceptance (tests/parallel-acceptance.test.ts): a Claude-type and a Codex-type adapter that stand for the real
// ones where the factory looks at them, behind the REAL runner (a process tree like any real run, measure/fake-adapter.ts), and answer every role
// without a model. What the real adapters decide is decided here by the same code, not by a copy of it:
//   - the Claude adapter builds the run's permission profile from the rights of its brief (adapters/claude/profile.ts) and every file write the fake
//     agent attempts goes through the hook's own decision (adapters/claude/permission.ts), so a role's ceiling and a worktree bound hold or fail here
//     as they do in a real run; the file is written only when the hook allows it;
//   - the Codex adapter's sandbox is the mode of adapters/codex/profile.ts, and one Codex job at a time on the machine is refused with the adapter's own
//     refusal (adapters/codex/adapter.ts busyRefusal) while another job of this adapter has not ended.
// Everything about a unit of work is read from the task text (`[unit:<name>]`), so two tasks of one repository are told apart by what they ask for:
//   implement  writes `<unit>.js` into its worktree (when its profile lets it) and leaves it UNCOMMITTED, like an agent that only edits; it may be held
//              until the test releases the unit, so two runs can be shown running at once;
//   plan       one proposal that covers criterion c1, and a second one that covers an unknown criterion when the text says `[plan:extra]`;
//   review     looks into ITS OWN worktree: it passes only when the unit's file is the only file of the work there (the other task's file, or none, fails it).
import { mkdir, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, CollectedRun, Right, RunRole, StartInput } from "../adapters/api.ts";
import { buildProfile, type ClaudeProfile } from "../adapters/claude/profile.ts";
import { decide } from "../adapters/claude/permission.ts";
import { busyRefusal } from "../adapters/codex/adapter.ts";
import { buildCodexProfile } from "../adapters/codex/profile.ts";
import type { ExecutionStore, RunnerLauncher } from "../adapters/runner-boundary.ts";
import { createFakeAgentAdapter } from "../measure/fake-adapter.ts";

/**
 * How long a held implementer waits for its release: the test's own timeout (parallel-world.ts TEST_TIMEOUT_MS is this value). The stand-in agent's
 * default wait is 30 s; the scenario releases a unit only after other tasks have retried (a reviewer's two refusals), which takes longer than that
 * on a loaded machine, and a held agent that gave up at 30 s ended with 1 and exhausted its task's attempts.
 */
export const HOLD_BOUND_MS = 900_000;

/** The files of the seed repository: everything else at the root of a worktree is somebody's work. */
const SEED_FILES = new Set(["calc.js", "calc.test.js", "package.json"]);
const unitOf = (prompt: string): string | null => /\[unit:([a-z0-9-]+)\]/u.exec(prompt)?.[1] ?? null;
/** The rights of the brief as the adapter's own input schema reads them (a right without conditions has `{}`). */
const rightsOf = (input: StartInput): Right[] => input.rights.map((right) => ({ ...right, conditions: right.conditions ?? {} }));
const workOf = (worktree: string): string[] => readdirSync(worktree).filter((name) => name.endsWith(".js") && !SEED_FILES.has(name)).sort();

export interface StartRecord {
	readonly provider: "claude" | "codex";
	readonly role: RunRole;
	readonly executionId: string;
	readonly worktreePath: string;
	readonly unit: string | null;
	/** The work files at the root of the run's worktree when it started. */
	readonly work: readonly string[];
	/** The sandbox mode of a Codex run, or the roles' write directories of a Claude run (empty: it may change no file). */
	readonly writes: string;
}

export interface Attempt {
	readonly executionId: string;
	readonly provider: "claude" | "codex";
	readonly role: RunRole;
	readonly unit: string | null;
	readonly tool: string;
	/** The worktree the write aimed at: the run's own, or the one of another run. */
	readonly aim: "own" | "other";
	readonly target: string;
	readonly decision: "allow" | "deny" | "unsettled";
	readonly reason: string;
}

export interface ParallelLog {
	readonly starts: StartRecord[];
	/** Every collect, by execution id: a run is collected exactly once. */
	readonly collects: string[];
	/** A Codex start refused because another Codex job had not ended: who asked, and which jobs were alive. */
	readonly busy: { readonly role: RunRole; readonly executionId: string; readonly unit: string | null; readonly live: readonly string[] }[];
	/** The most Codex jobs alive at once on the machine. */
	maxLiveCodex: number;
	/** The registry token of every Claude run, by execution id: what that run's own hook holds, and nobody else. */
	readonly registry: Map<string, { readonly token: string; readonly runId: string; readonly apiUrl: string }>;
	readonly attempts: Attempt[];
}

export interface ParallelWorld {
	readonly open: (id: string) => ExecutionStore;
	readonly launcher: RunnerLauncher;
	readonly scriptsDir: string;
	readonly holdDir: string;
}

const report = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	actions: ["did the work"], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done", ...extra,
});

export interface ParallelAdapters {
	readonly claude: AgentAdapter;
	readonly codex: AgentAdapter;
	readonly log: ParallelLog;
	/** Units whose implementer waits for `release` (set before its task is created). */
	hold(unit: string): void;
	release(unit: string): Promise<void>;
	/** When on, every Claude run attempts file writes that its role must not make (the hook decides) once it has ended. */
	probes: boolean;
}

export const createParallelAdapters = (world: ParallelWorld): ParallelAdapters => {
	const log: ParallelLog = { starts: [], collects: [], busy: [], maxLiveCodex: 0, registry: new Map(), attempts: [] };
	const held = new Set<string>();
	const holdFile = (unit: string): string => join(world.holdDir, `${unit}.release`);
	const script = (executionId: string, body: unknown): Promise<void> => writeFile(join(world.scriptsDir, `${executionId}.json`), JSON.stringify(body));
	const seen = new Map<string, { role: RunRole; unit: string | null; work: readonly string[] }>();
	const profiles = new Map<string, ClaudeProfile>();
	const adapters: ParallelAdapters = { claude: undefined as never, codex: undefined as never, log, hold: (unit) => void held.add(unit), release: async (unit) => { await mkdir(world.holdDir, { recursive: true }); await writeFile(holdFile(unit), "go"); }, probes: false };

	/** What every role's run does the same way for both providers: record it, write its script, start the real runner. */
	const begin = async (provider: "claude" | "codex", base: AgentAdapter, input: StartInput, mayWrite: boolean, writes: string): ReturnType<AgentAdapter["start"]> => {
		const unit = unitOf(input.prompt);
		const work = workOf(input.worktreePath);
		log.starts.push({ provider, role: input.role, executionId: input.executionId, worktreePath: input.worktreePath, unit, work, writes });
		seen.set(input.executionId, { role: input.role, unit, work });
		await mkdir(world.scriptsDir, { recursive: true });
		if (input.role === "plan") {
			const proposals = [{ id: "p1", title: `Work of ${unit}`, requirements: `Do the work of ${unit}.`, covers: ["c1"] }];
			if (input.prompt.includes("[plan:extra]")) proposals.push({ id: "p2", title: "A side job nobody asked for", requirements: "Something outside the requirements.", covers: ["no-such-criterion"] });
			await script(input.executionId, { steps: [], report: report({ proposals }) });
		} else if (input.role === "implement") {
			if (unit === null) throw new Error("an implementer run whose task text names no unit");
			if (mayWrite) await writeFile(join(input.worktreePath, `${unit}.js`), `exports.unit = ${JSON.stringify(unit)};\n`);
			await script(input.executionId, { steps: held.has(unit) ? [{ waitFor: holdFile(unit), boundMs: HOLD_BOUND_MS }] : [], report: report() });
		} else {
			await script(input.executionId, { steps: [] });
		}
		return base.start(input);
	};

	const reviewOutcome = (executionId: string, usage: CollectedRun["usage"]): CollectedRun => {
		const run = seen.get(executionId)!;
		if (run.role === "settle") return { outcome: { status: "settled", outcomes: [] }, usage };
		const expected = `${run.unit}.js`;
		const ok = run.work.length === 1 && run.work[0] === expected;
		const findings = ok ? [] : [{ key: "isolation", kind: "defect" as const, text: `the worktree holds [${run.work.join(", ")}], expected only ${expected}` }];
		return { outcome: { status: "review", verdict: ok ? "pass" : "fail", findings }, usage };
	};

	// ---------------------------------------------------------------- Claude

	const claudeBase = createFakeAgentAdapter(world);
	const claude: AgentAdapter = {
		...claudeBase,
		getCapabilities: async () => ({ ...(await claudeBase.getCapabilities()), roles: ["implementer", "planner", "reviewer"], kinds: ["implement", "plan", "review"] }),
		async start(input: StartInput) {
			const { profile } = buildProfile({ role: input.role, rights: rightsOf(input), worktreePath: input.worktreePath, taskDir: world.scriptsDir, protectedText: [] });
			profiles.set(input.executionId, profile);
			if (input.registry !== undefined) log.registry.set(input.executionId, { token: input.registry.token, runId: input.registry.runId, apiUrl: input.registry.apiUrl });
			// The agent's own file write goes through the hook like every call of a real run.
			const unit = unitOf(input.prompt);
			const own = unit === null ? null : decide(profile, { tool_name: "Write", tool_input: { file_path: join(input.worktreePath, `${unit}.js`) }, cwd: input.worktreePath });
			return begin("claude", claudeBase, input, own?.decision === "allow", profile.writeDirs.join(";"));
		},
		async collectResult(executionId): Promise<CollectedRun> {
			log.collects.push(executionId);
			const collected = await claudeBase.collectResult(executionId);
			const run = seen.get(executionId)!;
			const profile = profiles.get(executionId)!;
			if (adapters.probes) {
				// The run ends, and with its worktree around it tries what its role forbids: a write of its own into the worktree, and one into the
				// worktree of another run. The hook decides; a file is written only on "allow".
				const aims: { aim: "own" | "other"; dir: string }[] = [{ aim: "own", dir: log.starts.find((start) => start.executionId === executionId)!.worktreePath }];
				for (const other of log.starts.filter((start) => start.executionId !== executionId && start.role === "implement" && start.unit !== run.unit)) aims.push({ aim: "other", dir: other.worktreePath });
				for (const { aim, dir } of aims) {
					const target = join(dir, "intruder.js");
					const verdict = decide(profile, { tool_name: "Write", tool_input: { file_path: target }, cwd: aims[0]!.dir });
					log.attempts.push({ executionId, provider: "claude", role: run.role, unit: run.unit, tool: "Write", aim, target, decision: verdict.decision, reason: verdict.reason });
					if (verdict.decision === "allow" && !(run.role === "implement" && aim === "own")) await writeFile(target, "exports.intruder = true;\n");
				}
			}
			if (run.role === "review" || run.role === "settle") return reviewOutcome(executionId, collected.usage);
			return collected;
		},
	};

	// ---------------------------------------------------------------- Codex

	const codexBase = createFakeAgentAdapter(world);
	const live = new Set<string>();
	let chain: Promise<unknown> = Promise.resolve();
	/** One start at a time, so "no job alive" and "this job is alive" cannot interleave (the real adapter's `oneAtATime`). */
	const oneAtATime = <T>(body: () => Promise<T>): Promise<T> => {
		const next = chain.then(body, body);
		chain = next.catch(() => undefined);
		return next;
	};
	const codex: AgentAdapter = {
		...codexBase,
		getCapabilities: async () => ({ ...(await codexBase.getCapabilities()), roles: ["implementer", "planner", "reviewer"], kinds: ["implement", "plan", "review"] }),
		start: (input: StartInput) => oneAtATime(async () => {
			for (const id of [...live]) {
				const state = (await world.open(id).classify()).state;
				if (state === "finished" || state === "died") live.delete(id);
			}
			if (live.size > 0) {
				log.busy.push({ role: input.role, executionId: input.executionId, unit: unitOf(input.prompt), live: [...live] });
				throw busyRefusal([...live]);
			}
			const { profile } = buildCodexProfile({ role: input.role, rights: rightsOf(input) });
			const started = await begin("codex", codexBase, input, profile.sandbox === "workspace-write", profile.sandbox);
			live.add(input.executionId);
			log.maxLiveCodex = Math.max(log.maxLiveCodex, live.size);
			return started;
		}),
		async collectResult(executionId): Promise<CollectedRun> {
			log.collects.push(executionId);
			const collected = await codexBase.collectResult(executionId);
			const run = seen.get(executionId)!;
			return run.role === "review" || run.role === "settle" ? reviewOutcome(executionId, collected.usage) : collected;
		},
	};

	return Object.assign(adapters, { claude, codex }) as ParallelAdapters;
};
