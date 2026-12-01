// The machine file `<factory root>/worker.json` of a server machine, as the tests of the chief engineer's wiring need it: every path is
// absolute and nothing is run (the adapter is built from it, never started, unless a test gives it a fake launcher and fake commands).
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const ENGINEER_TEST_MODEL = "claude-engineer-test";

export const machineSettings = (base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	machineId: "server-machine",
	name: "server",
	api: { baseUrl: "http://127.0.0.1:8787" },
	temporal: { address: "127.0.0.1:7233", namespace: "default", tls: null },
	credentials: {},
	rafHomes: [resolve(base, "raf-home")],
	nodePath: resolve(base, "bin", "node"),
	worktreesRoot: resolve(base, "worktrees"),
	repositories: [{ url: "https://example.test/repo.git", path: resolve(base, "repo"), remotes: { origin: "https://example.test/repo.git" } }],
	claude: {
		claudePath: resolve(base, "bin", "claude"),
		rigPath: resolve(base, "bin", "raf"),
		allowedAccounts: ["owner@example.test"],
		allowedModels: [ENGINEER_TEST_MODEL],
	},
	codex: null,
	...overrides,
});

/** Writes `<root>/worker.json`; the folder is made. */
export const writeMachineFile = async (root: string, base: string, overrides: Record<string, unknown> = {}): Promise<void> => {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "worker.json"), JSON.stringify(machineSettings(base, overrides)));
};
