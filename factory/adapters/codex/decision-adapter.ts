// Native Codex for the internal decision role only. Coding-job repository rules are untouched.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { OwnedFolder } from "../../deploy/owned-write.ts";
import { assertExecutionId } from "../../runner/execution-folder.ts";
import { answerInstructions } from "../../contracts/role-answers.ts";
import { AdapterError, StartInputSchema, type AgentAdapter, type CommandRunner, type UsageReport } from "../api.ts";
import { fromFinalMessage } from "../claude/outcome.ts";
import type { ExecutionStore, ProcessKiller, RunnerLauncher } from "../runner-boundary.ts";
import { decisionCatalog, DECISION_CODEX_VERSION } from "./decision-config.ts";

export interface CodexDecisionSettings {
	readonly codexPath: string;
	readonly modelsCachePath: string;
	readonly allowedModels: readonly string[];
	readonly model: string;
}
const SUBDIR = "codex-decision";
const LEDGER = "run.json";
// Matches the other adapter's bounded report input; an oversized stream is unusable, never partially accepted.
const MAX_OUTPUT = 64 << 20;

export function createCodexDecisionAdapter(deps: {
	readonly settings: CodexDecisionSettings;
	readonly nodePath: string;
	readonly releaseDir: string;
	readonly commands: CommandRunner;
	readonly openFolder: (id: string) => ExecutionStore;
	readonly launcher: RunnerLauncher;
	readonly killer: ProcessKiller;
}): AgentAdapter {
	const folderOf = (id: string) => deps.openFolder(assertExecutionId(id));
	const tails = new Map<string, Promise<unknown>>();
	const usage = (): UsageReport => ({ provider: "openai", model: deps.settings.model, source: "estimated", startedAt: null, endedAt: null, wallSeconds: null });
	const readRecord = async (id: string): Promise<{ role: "decide_right" | "decide_block" }> => {
		try {
			const parsed = JSON.parse(await readFile(join(folderOf(id).dir, SUBDIR, LEDGER), "utf8"));
			if (parsed.role !== "decide_right" && parsed.role !== "decide_block") throw new Error("wrong role");
			return parsed;
		} catch {
			// Provider inputs are removed after collection. The immutable runner intent retains the role for retrying the same outcome.
			const spec = await folderOf(id).readSpec();
			const role = spec.kind === "ok" ? spec.value.env.RAF_CHIEF_ENGINEER_ROLE : undefined;
			if (role === "decide_right" || role === "decide_block") return { role };
			throw new AdapterError("Unclear", `Codex decision record cannot be read for ${id}`);
		}
	};
	const validateEnvironment: AgentAdapter["validateEnvironment"] = async (request) => {
		const result = await deps.commands.run(deps.settings.codexPath, ["--version"]);
		const version = result.code === 0 && result.stdout.trim() === `codex-cli ${DECISION_CODEX_VERSION}`;
		const model = request?.model ?? deps.settings.model;
		let catalog = false;
		try { decisionCatalog(await readFile(deps.settings.modelsCachePath, "utf8"), model); catalog = true; } catch { /* check remains failed */ }
		return [
			{ name: "codex.decision-version", status: version ? "pass" : "fail", detail: `requires audited codex-cli ${DECISION_CODEX_VERSION}` },
			{ name: "codex.decision-model", status: deps.settings.allowedModels.includes(model) ? "pass" : "fail" },
			{ name: "codex.decision-catalog", status: catalog ? "pass" : "fail" },
		];
	};
	const start: AgentAdapter["start"] = (raw) => {
		const before = tails.get(raw.executionId) ?? Promise.resolve();
		const next = before.catch(() => undefined).then(async () => {
			const input = StartInputSchema.parse(raw);
			if ((input.role !== "decide_right" && input.role !== "decide_block") || input.rights.length > 0 || input.extraNetworkHosts.length > 0) {
				throw new AdapterError("PermissionDenied", "the native Codex decision adapter accepts only engineer roles with no rights or tools");
			}
			const store = folderOf(input.executionId);
			const existing = await store.readSpec();
			if (existing.kind !== "absent" && existing.kind !== "ok") throw new AdapterError("Unclear", "Codex decision intent cannot be read");
			if (existing.kind === "ok") {
				await readRecord(input.executionId);
				const launch = await deps.launcher.probe(input.executionId);
				const state = await store.classify();
				// An existing intent is never relaunched: an absent probe after a crash is uncertain, not permission for a second call.
				if (launch || state.state !== "not-started") return { launchId: launch?.launchId ?? (await store.readLaunchId()) ?? input.executionId, profileRights: [], droppedRights: [] };
				throw new AdapterError("Unclear", "Codex decision launch intent exists but its launch cannot be established");
			}
			const checks = await validateEnvironment({ model: input.model });
			if (checks.some((check) => check.status !== "pass")) throw new AdapterError("EnvironmentFailed", checks.filter((check) => check.status !== "pass").map((check) => check.name).join(", "));
			const dir = join(store.dir, SUBDIR);
			const folder = await OwnedFolder.create(dir, LEDGER);
			await folder.write("catalog.json", decisionCatalog(await readFile(deps.settings.modelsCachePath, "utf8"), input.model));
			await folder.write("prompt.txt", `${answerInstructions(input.role)}\n\n${input.prompt}`);
			await folder.writeLedger({ role: input.role, model: input.model });
			await store.writeSpec({ executionId: input.executionId, command: deps.nodePath,
				args: [join(deps.releaseDir, "factory", "adapters", "codex", "decision-main.ts"), deps.settings.codexPath, input.model, join(dir, "catalog.json"), join(dir, "prompt.txt")],
				cwd: input.worktreePath, env: { RAF_CHIEF_ENGINEER_ROLE: input.role }, envAllow: ["CODEX_HOME"], maxSeconds: input.maxSeconds });
			const launchId = await deps.launcher.launch(input.executionId);
			await store.writeLaunchId(launchId);
			return { launchId, profileRights: [], droppedRights: [] };
		});
		tails.set(raw.executionId, next);
		void next.finally(() => { if (tails.get(raw.executionId) === next) tails.delete(raw.executionId); }).catch(() => undefined);
		return next;
	};
	const attach: AgentAdapter["attach"] = async (id) => {
		const state = await folderOf(id).classify();
		return state.state === "finished" ? "collect" : state.state === "running" ? "attach" : state.state === "died" ? "died" : state.state === "unclear" ? "unclear" : "start";
	};
	return {
		getCapabilities: async () => ({ roles: [], tools: [], kinds: ["decide_right", "decide_block"], resume: true, cancel: true, usage: "estimated", verified: [], unverified: [] }),
		validateEnvironment, start, attach,
		getStatus: async (id) => {
			const store = folderOf(id);
			const state = await store.classify();
			if (state.state === "unclear") throw new AdapterError("Unclear", state.reason);
			return { state: state.state === "finished" ? "exited" : state.state === "running" ? "running" : state.state === "died" ? "lost" : "starting",
				outputBytes: await store.outputSize("stdout"), usage: usage(), lastOutputAt: (await store.outputModifiedAt("stdout"))?.toISOString() ?? null };
		},
		streamOutput: async (id, offset) => {
			if (!Number.isSafeInteger(offset) || offset < 0) throw new AdapterError("BadInput", "invalid output offset");
			const result = await folderOf(id).readOutput("stdout", offset);
			if (result.kind === "unreadable") throw new AdapterError("Unclear", result.error);
			return result.kind === "absent" ? { chunks: [], nextOffset: offset } : { chunks: [{ offset, text: result.bytes.toString("utf8") }], nextOffset: result.nextOffset };
		},
		cancel: async (id) => {
			const store = folderOf(id);
			await store.requestStop();
			const launch = await store.readLaunchId();
			if (launch) await deps.launcher.stop(launch);
			const leader = await store.unitLeader();
			if (leader) await deps.killer.killTree(leader);
			const state = await store.classify();
			return { endConfirmed: state.state === "finished" || state.state === "died" };
		},
		collectResult: async (id) => {
			const store = folderOf(id);
			const record = await readRecord(id);
			const state = await store.classify();
			if (state.state !== "finished") throw new AdapterError("Unclear", "Codex decision has no confirmed exit");
			if (state.exit.reason !== "exited" || state.exit.exitCode !== 0) return { outcome: { status: "died", reason: "Codex decision did not exit successfully" }, usage: usage() };
			if (await store.outputSize("stdout") > MAX_OUTPUT) return { outcome: { status: "schemaFinding", findings: ["Codex decision output exceeded the adapter limit"] }, usage: usage() };
			const output = await store.readOutput("stdout", 0, MAX_OUTPUT);
			if (output.kind !== "ok") throw new AdapterError("Unclear", "Codex decision output cannot be read");
			let final = "";
			let completed = false;
			for (const line of output.bytes.toString("utf8").split(/\r?\n/u).filter(Boolean)) {
				let event: { type?: unknown; item?: { type?: unknown; text?: unknown } };
				try { event = JSON.parse(line); if (!event || typeof event !== "object") throw new Error("not an object"); }
				catch { throw new AdapterError("Unclear", "Codex decision event is invalid"); }
				if (event.type === "turn.failed" || event.type === "error") return { outcome: { status: "died", reason: "Codex decision turn failed" }, usage: usage() };
				if (event.type === "turn.completed") completed = true;
				if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") final = event.item.text;
				if (typeof event.type === "string" && event.type.startsWith("item.") && !["agent_message", "reasoning"].includes(String(event.item?.type))) {
					throw new AdapterError("PermissionDenied", "Codex emitted a tool item in a no-tools decision run");
				}
			}
			if (!completed) return { outcome: { status: "schemaFinding", findings: ["Codex decision stream has no completed turn"] }, usage: usage() };
			return { outcome: fromFinalMessage(record.role, final, null), usage: usage() };
		},
		cleanup: async (id) => {
			const state = await folderOf(id).classify();
			if (state.state !== "finished" && state.state !== "died") throw new AdapterError("Unclear", "Codex decision is not confirmed stopped");
			const problems = await OwnedFolder.remove(join(folderOf(id).dir, SUBDIR), LEDGER);
			if (problems.length) throw new AdapterError("Unclear", problems.join("; "));
		},
	};
}
