// UploadResults and RunAutomatedChecks (temporal.md, Activities), plus RunGpuJob (phase 5) and ReconcileMachine.
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ActivityError, MACHINE_CONTRACTS, type ActivityHeartbeat } from "../../contracts/machine-activities.ts";
import { maskKnownValues } from "../../lib/secret-scan.ts";
import { stableId } from "../../workflows/stable-id.ts";
import { WorkerApiRefused } from "../client.ts";
import { defineActivity, type ActivityFn } from "./wrap.ts";
import type { MachineDeps } from "./deps.ts";

const sha256 = (bytes: Buffer): string => `sha256-${createHash("sha256").update(bytes).digest("hex")}`;

interface Candidate {
	readonly name: string;
	readonly type: "log" | "result";
	readonly path: string;
}

export function resultActivities(deps: MachineDeps): {
	UploadResults: ActivityFn<"UploadResults">;
	RunAutomatedChecks: ActivityFn<"RunAutomatedChecks">;
	RunGpuJob: ActivityFn<"RunGpuJob">;
	ReconcileMachine: ActivityFn<"ReconcileMachine">;
} {
	return {
		// Key: execution id + file hash. A file hash names one file of the execution folder; the execution id itself names the
		// standard set (both output streams and the result record). Until the server confirms, the files stay in the folder.
		UploadResults: defineActivity("UploadResults", deps, async (input) => {
			const entry = await deps.ledger.get(input.executionId);
			if (entry === null) throw new ActivityError("ApiUnavailable", `no run of this machine is recorded for ${input.executionId}`);
			const folder = deps.open(input.executionId).folder;
			const candidates: Candidate[] = [
				{ name: "stdout.log", type: "log", path: folder.outputPath("stdout") },
				{ name: "stderr.log", type: "log", path: folder.outputPath("stderr") },
				{ name: "result.json", type: "result", path: folder.resultPath },
			];
			const loaded: { candidate: Candidate; bytes: Buffer; checksum: string; originalChecksum: string }[] = [];
			const secrets = (await deps.knownSecrets?.()) ?? [];
			for (const candidate of candidates) {
				const info = await stat(candidate.path).catch(() => null);
				if (info === null) continue;
				// security.md T12: every known secret value is cut out before upload. The checksum sent is that of the redacted bytes; the API
				// verifies it against what it receives and then masks the scan patterns itself. A file that holds no secret is sent untouched.
				const original = await readFile(candidate.path);
				const text = original.toString("utf8");
				const redacted = maskKnownValues(text, secrets);
				const bytes = redacted === text ? original : Buffer.from(redacted, "utf8");
				loaded.push({ candidate, bytes, checksum: sha256(bytes), originalChecksum: sha256(original) });
			}
			const wholeSet = input.fileHash === input.executionId;
			const named = (checksum: string): boolean => checksum === input.fileHash || checksum === `sha256-${input.fileHash}`;
			const chosen = wholeSet ? loaded : loaded.filter((file) => named(file.checksum) || named(file.originalChecksum));
			if (chosen.length === 0 && !wholeSet) throw new ActivityError("ApiUnavailable", `no file of ${input.executionId} has the hash ${input.fileHash}`);
			for (const file of chosen) {
				try {
					await deps.api.uploadArtifact(entry.runId, {
						artifactType: file.candidate.type,
						bytes: file.bytes,
						checksum: file.checksum,
						// The same file of the same run is the same upload: a repeat returns the same row (api.md).
						clientUploadId: stableId("upload", input.executionId, file.candidate.name, file.checksum),
						metadata: { name: file.candidate.name },
					});
				} catch (error) {
					// The server's `artifacts.maxBytes` (a setting the worker is not told) is the authority: a file over it is never skipped and
					// never retried (the same bytes are refused again); the run is blocked `execution` with the file named (temporal.md, UploadResults).
					if (error instanceof WorkerApiRefused && error.status === 413) {
						throw new ActivityError("ValidationError", `${file.candidate.name} of ${input.executionId} is over the artifact size limit (${file.bytes.length} bytes): the server refused it with 413`);
					}
					throw error;
				}
			}
			const uploadedHash = wholeSet ? input.executionId : (chosen[0]?.checksum ?? input.fileHash);
			return { uploadedHash };
		}),

		// Key: execution id + check id. The command is the server's (the project's policy), run with no shell and an allowlisted
		// environment in the worktree, after the run's unit is verified dead (the Git rule covers the files too: no agent writes meanwhile).
		RunAutomatedChecks: defineActivity("RunAutomatedChecks", deps, async (input) => {
			const entry = await deps.ledger.get(input.executionId);
			if (entry === null) throw new ActivityError("HeartbeatTimeout", `no run of this machine is recorded for ${input.executionId}`);
			const brief = await deps.api.brief(input.executionId);
			const check = brief.checks.find((item) => item.checkId === input.checkId);
			const logRef = `${input.executionId}/checks/${input.checkId}`;
			if (check === undefined) return { checkId: input.checkId, status: "not_run" as const, exitCode: null, logRef };
			const logPath = join(deps.layout.checks, input.executionId, `${input.checkId}.log`);
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.checkId)) throw new ActivityError("HeartbeatTimeout", "a check id is a plain name");
			await mkdir(dirname(logPath), { recursive: true });
			const runtime = deps.runtime();
			const beat: ActivityHeartbeat<"RunAutomatedChecks"> = { executionId: input.executionId, checkId: input.checkId };
			MACHINE_CONTRACTS.RunAutomatedChecks.heartbeat.parse(beat);
			const exit = await deps.gate.guarded(entry.worktreePath, () =>
				deps.runCheck({
					command: check.command,
					args: check.args,
					cwd: entry.worktreePath,
					logPath,
					timeoutMs: (check.timeoutSeconds ?? deps.settings.checkTimeoutSeconds) * 1000,
					heartbeatMs: deps.settings.checkHeartbeatMs,
					onBeat: () => runtime.heartbeat(beat),
				}),
			);
			if (exit.kind === "not-found") return { checkId: input.checkId, status: "not_run" as const, exitCode: null, logRef };
			if (exit.kind === "timeout") return { checkId: input.checkId, status: "failed" as const, exitCode: null, logRef };
			return { checkId: input.checkId, status: exit.code === 0 ? ("passed" as const) : ("failed" as const), exitCode: exit.code, logRef };
		}),

		// GPU jobs are phase 5 (`F/worker/gpu.ts`, the generator adapters). The queue is polled so that a call is answered, not left to time out.
		RunGpuJob: defineActivity("RunGpuJob", deps, async () => {
			throw new ActivityError("ValidationError", "RunGpuJob is not supported by this executor yet: the generator adapters arrive with phase 5");
		}),

		// At worker start, before polling: registration with the API. A machine whose contract is outside the server's range is `outdated`.
		ReconcileMachine: defineActivity("ReconcileMachine", deps, async () => {
			const registered = await deps.register();
			return { registered: registered.status === "online" };
		}),
	};
}
