// The Codex adapter's view of `codex-run.py`, the supervisor that owns the job folder (`~/.claude/codex-jobs/<job>/`). The
// adapter never writes that folder: it calls the versioned JSON interface of the script (`--json`, `status`, `cleanup`,
// `check`; JSON_INTERFACE_VERSION in the script) and validates every reply here, so a script that changed its shape is a
// named error and not a guess. Process identity (pid plus creation time) is the script's: `alive` in a reply already means
// "the recorded process, not another one that got its pid".
import { z } from "zod";

import { errorTail } from "../../lib/process-output.ts";
import type { CommandRunner } from "../api.ts";
import type { CodexSettings } from "./settings.ts";

/** The version of the JSON interface this client speaks. A reply of another version is refused. */
export const CODEX_RUN_JSON_VERSION = 1;

export type CodexRunErrorCode = "unreachable" | "bad_reply" | "version" | "refused" | "no_job" | "state_unreadable" | "not_finished" | "busy" | "error";

/** A call of the script failed; `code` is the script's own error code, or one of `unreachable`, `bad_reply`, `version` for a script that did not answer properly. */
export class CodexRunError extends Error {
	readonly code: CodexRunErrorCode;
	constructor(code: CodexRunErrorCode, message: string) {
		super(message);
		this.name = "CodexRunError";
		this.code = code;
	}
}

const identity = z.object({ pid: z.number().nullable(), created: z.number().nullable(), alive: z.boolean() });

const JobViewSchema = z.object({
	job: z.string(),
	/** What the job is now; a job whose supervisor died is `lost` and has the status `wait` would give it. */
	status: z.string(),
	recorded_status: z.string().nullable(),
	terminal: z.boolean(),
	lost: z.boolean(),
	error: z.string().nullable(),
	report_error: z.string().nullable(),
	line: z.string().nullable(),
	slug: z.string().nullable(),
	effort: z.string().nullable(),
	read_only: z.boolean().nullable(),
	cwd: z.string().nullable(),
	job_dir: z.string(),
	tag: z.string().nullable(),
	factory: z.boolean(),
	run_seconds: z.number().nullable(),
	session_id: z.string().nullable(),
	restarts: z.number(),
	exit_code: z.number().nullable(),
	limit_reset: z.string().nullable(),
	limit_reset_epoch: z.number().nullable(),
	created: z.number().nullable(),
	started: z.number().nullable(),
	ended: z.number().nullable(),
	updated: z.number().nullable(),
	supervisor: identity,
	codex: identity,
	last_path: z.string().nullable(),
	events_path: z.string().nullable(),
});

export type JobView = z.output<typeof JobViewSchema>;

const Envelope = z.object({ version: z.number(), ok: z.boolean(), command: z.string() });
const ErrorReply = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const StateReply = z.object({ state: JobViewSchema });
const ListReply = z.object({ jobs: z.array(JobViewSchema), unreadable: z.array(z.string()) });
const CancelReply = z.object({ state: JobViewSchema, end_confirmed: z.boolean() });
const CleanupReply = z.object({ removed: z.boolean() });
const CheckReply = z.object({
	account: z.object({ allowed: z.boolean(), reason: z.string() }),
	models: z.record(z.string(), z.object({ slug: z.string(), efforts: z.array(z.string()) }).nullable()),
	models_error: z.string().nullable(),
	codex_program: z.string().nullable(),
	jobs_dir: z.string(),
	jobs_dir_writable: z.boolean(),
	identity_readable: z.boolean(),
});

export type CheckFacts = z.output<typeof CheckReply>;

export interface StartJobInput {
	readonly line: string;
	readonly effort: string;
	readonly promptFile: string;
	readonly cwd: string;
	readonly readOnly: boolean;
	readonly runSeconds: number;
	/** The execution id: the job is found again by it after a crash between the start and the record of the job id. */
	readonly tag: string;
}

export interface ListFilter {
	/** Every job that has not ended, whoever started it. */
	readonly active?: boolean;
	readonly tag?: string;
}

/** The operations of `codex-run.py` the adapter needs. */
export interface CodexRunClient {
	/** Facts about the machine; changes nothing. */
	check(): Promise<CheckFacts>;
	/** Starts a factory job (no restarts of its own, the run limit as its orphan limit). Never passes `--approved`. */
	start(input: StartJobInput): Promise<JobView>;
	/** Null when the script knows no such job. Reads only. */
	status(job: string): Promise<JobView | null>;
	list(filter: ListFilter): Promise<{ readonly jobs: readonly JobView[]; readonly unreadable: readonly string[] }>;
	cancel(job: string): Promise<{ readonly state: JobView; readonly endConfirmed: boolean }>;
	/** True when the job folder was removed, false when there was none. Throws `busy` while the supervisor of a finished job is still exiting. */
	cleanup(job: string): Promise<boolean>;
}

const TIMEOUT_MS = { read: 30_000, start: 90_000, cancel: 90_000 } as const;

export function createCodexRunClient(deps: { readonly commands: CommandRunner; readonly settings: CodexSettings }): CodexRunClient {
	const { commands, settings } = deps;

	const call = async <T extends z.ZodType>(args: readonly string[], schema: T, timeoutMs: number): Promise<z.output<T>> => {
		const result = await commands.run(settings.pythonPath, ["-I", settings.codexRunPath, ...args], { timeoutMs });
		if (result.code === -1) throw new CodexRunError("unreachable", `codex-run.py could not be run: ${errorTail(result.stderr)}`);
		let parsed: unknown;
		try {
			parsed = JSON.parse(result.stdout.trim());
		} catch {
			throw new CodexRunError("bad_reply", `codex-run.py ${args[0] ?? ""} did not answer with JSON (exit ${result.code})`);
		}
		const envelope = Envelope.safeParse(parsed);
		if (!envelope.success) throw new CodexRunError("bad_reply", `codex-run.py ${args[0] ?? ""} answered with something that is not an interface reply`);
		if (envelope.data.version !== CODEX_RUN_JSON_VERSION) throw new CodexRunError("version", `codex-run.py speaks interface version ${envelope.data.version}, this adapter speaks ${CODEX_RUN_JSON_VERSION}`);
		if (!envelope.data.ok) {
			const failure = ErrorReply.safeParse(parsed);
			if (!failure.success) throw new CodexRunError("bad_reply", "a failed reply of codex-run.py carries no error");
			const known: readonly string[] = ["refused", "no_job", "state_unreadable", "not_finished", "busy"];
			throw new CodexRunError(known.includes(failure.data.error.code) ? (failure.data.error.code as CodexRunErrorCode) : "error", failure.data.error.message.slice(0, 400));
		}
		const body = schema.safeParse(parsed);
		if (!body.success) throw new CodexRunError("bad_reply", `codex-run.py ${args[0] ?? ""}: ${body.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		return body.data;
	};

	return {
		check: () => call(["check", "--codex-path", settings.codexPath], CheckReply, TIMEOUT_MS.read),

		start: async (input) => {
			const reply = await call(
				["start", "--json", "--factory", "--run-seconds", String(input.runSeconds), "--tag", input.tag, "--codex-path", settings.codexPath, "--model", input.line, "--effort", input.effort, "--prompt-file", input.promptFile, "--cwd", input.cwd, ...(input.readOnly ? ["--read-only"] : [])],
				StateReply,
				TIMEOUT_MS.start,
			);
			return reply.state;
		},

		status: async (job) => {
			try {
				return (await call(["status", job], StateReply, TIMEOUT_MS.read)).state;
			} catch (error) {
				if (error instanceof CodexRunError && error.code === "no_job") return null;
				throw error;
			}
		},

		list: async (filter) => {
			const args = ["list", "--json", ...(filter.active === true ? ["--active"] : []), ...(filter.tag !== undefined ? ["--tag", filter.tag] : [])];
			return call(args, ListReply, TIMEOUT_MS.read);
		},

		cancel: async (job) => {
			const reply = await call(["cancel", job, "--json"], CancelReply, TIMEOUT_MS.cancel);
			return { state: reply.state, endConfirmed: reply.end_confirmed };
		},

		cleanup: async (job) => (await call(["cleanup", job], CleanupReply, TIMEOUT_MS.read)).removed,
	};
}
