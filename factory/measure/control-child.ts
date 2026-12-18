// The real Control Worker process (control/main.ts) on the measuring stack, as the stop-order phase needs it: it serves the workflow
// `MachineOrderWorkflow` on queue `control`, which carries a stop order to the machine's queue as StopExecution. Its machine file names no
// real program (tests/engineer-machine-fixture.ts: every path is a placeholder and nothing is run), and the settings it needs are the
// stack's own rows written by `writeStackSettings`; the values of those rows are placeholders of the trial stack, never the measured ones.
import type { ChildProcess } from "node:child_process";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { READY_LINE, STOP_MESSAGE } from "../control/main.ts";
import { ENGINEER_TEST_MODEL, writeMachineFile } from "../tests/engineer-machine-fixture.ts";
import { stubSettings } from "../tests/temporal/task-stub.ts";
import type { ChildWatch } from "./evidence.ts";
import type { MachineWorld } from "./machine-world.ts";
import type { MeasureStack } from "./stack.ts";

const MAIN = fileURLToPath(new URL("../control/main.ts", import.meta.url));

/** Placeholder values for every start-required key of the TRIAL stack (not the measured ones): 7 s everywhere, below the 10 s bound of a local activity. */
export const writeStackSettings = async (stack: MeasureStack): Promise<void> => {
	const values = { ...stubSettings(), "stop.orderSeconds": 600, "chiefEngineer.model": ENGINEER_TEST_MODEL, "chiefEngineer.maxSeconds": 600 };
	for (const [key, value] of Object.entries(values)) await stack.admin`INSERT INTO settings (key, value, source) VALUES (${key}, ${JSON.stringify(value)}::text::jsonb, 'trial-stack-placeholder') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
};

export interface ControlChild {
	readonly pid: number | undefined;
	stop(): Promise<void>;
}

export const startControlChild = async (stack: MeasureStack, world: MachineWorld, watch?: ChildWatch): Promise<ControlChild> => {
	const root = join(world.root, "control-root");
	await mkdir(root, { recursive: true });
	await writeMachineFile(root, world.root);
	const child: ChildProcess = spawn(process.execPath, [MAIN, "--factory-root", root, "--release-dir", join(world.root, "release")], {
		env: { ...process.env, AF_SECRETS_DIR: stack.info.secretsDir, AF_PG_PORT: String(stack.info.port), AF_TEMPORAL_PORT: String(stack.temporalPort), AF_TEMPORAL_NAMESPACE: stack.namespace },
		stdio: ["ignore", "pipe", "pipe", "ipc"],
		windowsHide: true,
	});
	watch?.track("control", child);
	let output = "";
	child.stderr?.on("data", (chunk) => { output += chunk; });
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	await new Promise<void>((resolve, reject) => {
		createInterface({ input: child.stdout! }).on("line", (line) => { output += `${line}\n`; if (line.includes(READY_LINE)) resolve(); });
		void exited.then(() => reject(new Error(`the Control Worker ended before it was ready: ${output}`)));
	});
	return {
		pid: child.pid,
		stop: async () => {
			if (child.exitCode !== null) return;
			watch?.expectExit("control");
			// The supervisor message of control/main.ts (Windows cannot deliver a signal): no stop file, so nothing depends on the folder still existing.
			child.send(STOP_MESSAGE);
			await exited;
		},
	};
};
