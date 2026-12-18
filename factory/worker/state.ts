// What the worker itself remembers on disk, beside the runner's execution folders: the results of activities by their
// idempotency key (so a repeat after a restart returns the stored answer and does nothing again) and the ledger of worktrees
// (which run holds which worktree, and the baseline Git had before the agent started). Plain JSON files written whole and
// atomically; nothing here is deleted by the worker, and nothing here is a secret.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

import { writeFileExclusive } from "../deploy/owned-write.ts";
import { PROVIDERS } from "../contracts/providers.ts";
import { MACHINE_RUN_ROLES, type MachineRunRole } from "../contracts/run-roles.ts";

const isAbsent = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

async function readJsonFile(path: string): Promise<unknown | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch (error) {
		if (isAbsent(error)) return undefined;
		throw error;
	}
}

// ------------------------------------------------------------------------------------------------ results by key

export interface ResultStore {
	/** The stored output of `name` under `key`, or undefined. A file that cannot be read is an error, never "none". */
	get(name: string, key: string): Promise<unknown | undefined>;
	/** Stores the first output under the key; a second one is ignored (the first answer stands). */
	put(name: string, key: string, output: unknown): Promise<void>;
}

const fileOfKey = (key: string): string => `${createHash("sha256").update(key).digest("hex")}.json`;

export function createResultStore(root: string): ResultStore {
	return {
		async get(name, key) {
			const stored = (await readJsonFile(join(root, name, fileOfKey(key)))) as { key?: unknown; output?: unknown } | undefined;
			if (stored === undefined) return undefined;
			// The file name is a hash; the key inside is compared, so a collision or a foreign file is never an answer.
			if (stored.key !== key) throw new Error(`the stored result of ${name} does not belong to its key`);
			return stored.output;
		},
		async put(name, key, output) {
			await mkdir(join(root, name), { recursive: true });
			await writeFileExclusive(join(root, name, fileOfKey(key)), JSON.stringify({ key, output }));
		},
	};
}

// ------------------------------------------------------------------------------------------------ worktree ledger

const baselineSchema = z.object({ head: z.string(), branch: z.string().nullable(), porcelain: z.array(z.string()), untracked: z.array(z.string()) });

export const WorktreeEntrySchema = z.object({
	executionId: z.string().min(1),
	worktreePath: z.string().min(1),
	branch: z.string().min(1),
	repoUrl: z.string().min(1),
	provider: z.enum(PROVIDERS),
	role: z.enum(MACHINE_RUN_ROLES),
	runId: z.string().min(1),
	taskId: z.string().min(1),
	/** Git's state of the worktree before the agent started: the changes of a run are computed against it. */
	baseline: baselineSchema,
	registeredAt: z.string(),
});
export type WorktreeEntry = z.output<typeof WorktreeEntrySchema> & { readonly role: MachineRunRole };

export interface Ledger {
	/** Records the run once, before the agent is launched. A repeat of the same execution keeps the first record. */
	register(entry: WorktreeEntry): Promise<WorktreeEntry>;
	get(executionId: string): Promise<WorktreeEntry | null>;
	all(): Promise<WorktreeEntry[]>;
	byWorktree(worktreePath: string): Promise<WorktreeEntry[]>;
	/** Newest first. */
	byBranch(branch: string): Promise<WorktreeEntry[]>;
}

/** The same path in two spellings (case on Windows, separators, a trailing slash) is one worktree. */
export const samePathKey = (path: string): string => {
	const resolved = resolve(path);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

export function createLedger(root: string): Ledger {
	const fileOf = (executionId: string): string => {
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(executionId)) throw new Error("an execution id is a plain name");
		return join(root, `${executionId}.json`);
	};
	const read = async (path: string): Promise<WorktreeEntry | null> => {
		const raw = await readJsonFile(path);
		if (raw === undefined) return null;
		const parsed = WorktreeEntrySchema.safeParse(raw);
		if (!parsed.success) throw new Error(`the worktree ledger entry ${path} is not valid`);
		return parsed.data;
	};
	const all = async (): Promise<WorktreeEntry[]> => {
		let names: string[];
		try {
			names = await readdir(root);
		} catch (error) {
			if (isAbsent(error)) return [];
			throw error;
		}
		const entries: WorktreeEntry[] = [];
		for (const name of names.filter((n) => n.endsWith(".json"))) {
			const entry = await read(join(root, name));
			if (entry !== null) entries.push(entry);
		}
		return entries.sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
	};
	return {
		async register(entry) {
			await mkdir(root, { recursive: true });
			await writeFileExclusive(fileOf(entry.executionId), JSON.stringify(WorktreeEntrySchema.parse(entry)));
			const stored = await read(fileOf(entry.executionId));
			if (stored === null) throw new Error("the ledger entry vanished");
			return stored;
		},
		get: (executionId) => read(fileOf(executionId)),
		all,
		byWorktree: async (worktreePath) => (await all()).filter((entry) => samePathKey(entry.worktreePath) === samePathKey(worktreePath)),
		byBranch: async (branch) => (await all()).filter((entry) => entry.branch === branch),
	};
}
