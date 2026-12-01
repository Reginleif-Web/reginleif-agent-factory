// The busy regime (plan section 5): production runs beside agents, so the rules use timings taken while two processes spin on a CPU
// core each and a third writes to the stack's PostgreSQL as fast as it can (measure/spin.mjs). The number of spinners is
// min(2, cores - 2): at least two cores stay free (the rule of never taking the whole machine), and the measured processes get the rest.
import type { ChildProcess } from "node:child_process";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { systemProcessControl } from "../runner/identity.ts";

const SPIN = fileURLToPath(new URL("./spin.mjs", import.meta.url));

export interface Load {
	readonly pids: readonly number[];
	stop(): Promise<void>;
}

export const spinnerCount = (cores: number = cpus().length): number => Math.max(0, Math.min(2, cores - 2));

/** Starts the busy-regime load; `stop` kills each process by its pid (never by image name). */
export const startLoad = (options: { pgUrl: string; cores?: number }): Load => {
	const children: ChildProcess[] = [];
	for (let i = 0; i < spinnerCount(options.cores); i++) children.push(spawn(process.execPath, [SPIN], { stdio: "ignore", windowsHide: true }));
	children.push(spawn(process.execPath, [SPIN, "--pg", options.pgUrl], { stdio: "ignore", windowsHide: true }));
	const pids = children.map((child) => child.pid).filter((pid): pid is number => pid !== undefined);
	return {
		pids,
		stop: async () => {
			await Promise.all(pids.map((pid) => systemProcessControl.killTree(pid).catch(() => undefined)));
			await Promise.all(children.map((child) => (child.exitCode !== null ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve())))));
		},
	};
};
