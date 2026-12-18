import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LEDGER_ENV, spawnHidden } from "../src/hidden-process.js";
import { removeWithRetry, withIsolatedHome } from "./helpers/isolated-home.js";

// The factory starts every agent run through `raf exec start bash`, and the worker's raf is a compiled program (`bun build --compile`). The
// compiled raf starts its exec runner as itself; given the path of cli.ts it read it as an unknown command and the run died before it began
// (the first live measurement of 2 Dec). This test compiles src/cli.ts with `bun build --compile` and runs a shell command through the
// program, the call the worker's launcher makes.
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const runnable = process.platform !== "win32" || existsSync(GIT_BASH);
// Bun compiles this program in about 0.3 s on the dev machine; a cold disk and an antivirus scan are the room.
const BUILD_BOUND_MS = 60_000;
// The runner is a second process start behind the first (a cold compiled program, then Git Bash).
const RUN_BOUND_MS = 30_000;
const POLL_MS = 25;
const TEMP_HOME_PREFIX = "rig-compiled-home-";
const MARK = "hello-from-compiled-rig";

let buildDirectory = "";
let program = "";

// The program must not see the guarded run's process ledger: it would record the runner it detaches and close it when the program exits (the
// runner is meant to outlive `raf exec start`); the test's own start of the program is recorded by the helper, and the runner ends by itself.
const environment = (): NodeJS.ProcessEnv => {
	const { [LEDGER_ENV]: _ledger, ...rest } = process.env;
	return rest;
};

const execute = (command: string, args: readonly string[], input: string): Promise<{ code: number; output: string }> => new Promise((resolve, reject) => {
	const child = spawnHidden(command, [...args], { env: environment(), stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
	child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
	child.on("error", reject);
	child.on("close", (code) => resolve({ code: code ?? -1, output }));
	child.stdin?.end(input);
});

beforeAll(async () => {
	if (!runnable) return;
	buildDirectory = await mkdtemp(join(tmpdir(), "rig-compiled-"));
	program = join(buildDirectory, process.platform === "win32" ? "raf.exe" : "raf");
	// The command line, not the Bun.build API: only the command line makes cli.ts the main file (`import.meta.main`), so only it builds a working raf.
	const built = await execute(process.execPath, ["build", "--compile", CLI, "--outfile", program], "");
	if (built.code !== 0) throw new Error(`the compiled program was not built: ${built.output}`);
}, BUILD_BOUND_MS);

afterAll(async () => {
	// The 144 MB program that just ran is held for a moment after its processes ended (the scanner): the folder was removable 0.1 to 0.2 s after
	// the EPERM in 8 of 17 runs, with no live process holding it (Bun's own maxRetries did not retry). The helper retries a transient refusal.
	if (buildDirectory !== "") await removeWithRetry(buildDirectory, (target) => rm(target, { recursive: true, force: true }), { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
});

test.skipIf(!runnable)("a compiled raf starts a run's runner, and the shell command runs and ends", async () => {
	await withIsolatedHome(TEMP_HOME_PREFIX, async (home) => {
		const started = await execute(program, ["exec", "start", "bash", "--cwd", home], `echo ${MARK}\n`);
		expect(started.code).toBe(0);
		const id = (JSON.parse(started.output) as { id: string }).id;
		const folder = join(home, ".raf", "exec", id);
		const deadline = Date.now() + RUN_BOUND_MS;
		while (!existsSync(join(folder, "exit.json")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		expect(existsSync(join(folder, "exit.json"))).toBe(true);
		expect(JSON.parse(await readFile(join(folder, "exit.json"), "utf8"))).toMatchObject({ kind: "exit", code: 0 });
		expect(await readFile(join(folder, "log"), "utf8")).toContain(MARK);
	});
}, RUN_BOUND_MS + RUN_BOUND_MS);
