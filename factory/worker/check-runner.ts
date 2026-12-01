// Runs one automated check: a program (no shell) in the worktree, its output appended to a log file of the worker, an
// environment built from the same allowlist as the agent's (runner/env.ts), so a secret of the worker's own environment never
// reaches code of the repository. A check that passes its time limit is killed with its whole tree.
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { closeSync, openSync } from "node:fs";

import { buildAgentEnv } from "../runner/env.ts";
import { systemProcessControl } from "../runner/identity.ts";
import type { CheckExit, CheckRun, CheckRunner } from "./activities/deps.ts";

/** Constants the check gets besides the allowlist: no prompt can be answered, tools that ask must fail fast. */
const CHECK_ENV: Readonly<Record<string, string>> = { CI: "1", GIT_TERMINAL_PROMPT: "0" };

export function createCheckRunner(base: Readonly<Record<string, string | undefined>> = process.env): CheckRunner {
	return (run: CheckRun) =>
		new Promise<CheckExit>((resolve) => {
			const fd = openSync(run.logPath, "a");
			let settled = false;
			const finish = (exit: CheckExit): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearInterval(beat);
				closeSync(fd);
				resolve(exit);
			};
			const child = spawn(run.command, [...run.args], {
				cwd: run.cwd,
				env: buildAgentEnv({ base, envAllow: [], env: CHECK_ENV }),
				shell: false,
				windowsHide: true,
				stdio: ["ignore", fd, fd],
			});
			const timer = setTimeout(() => {
				if (child.pid !== undefined) void systemProcessControl.killTree(child.pid).catch(() => undefined);
				finish({ kind: "timeout" });
			}, run.timeoutMs);
			const beat = setInterval(run.onBeat, run.heartbeatMs);
			// The program could not be started (absent, not executable): the check did not run, which is not a failed check.
			child.once("error", () => finish({ kind: "not-found" }));
			child.once("close", (code) => finish({ kind: "exited", code: code ?? 1 }));
		});
}
