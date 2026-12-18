import type { ApiResult } from "./output.js";
import type { RuntimePorts } from "./ports.js";

import { joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, SESSION_IO } from "./output.js";
import { errorText } from "./result.js";

const DEFAULT_CONFIG_DIR = ".claude";
const PROJECTS_DIR = "projects";
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const missing = (e: unknown): boolean => object(e) && (e.code === "ENOENT" || e.code === "ENOTDIR");

// Claude Code names a transcript after the session's cwd at its start, but keeps writing to the file where the session
// began after a resume in another cwd. So the transcript of a session is the existing file
// `<config dir>/projects/*/<id>.jsonl`: the named path while that is a file or while no such file exists anywhere
// (a new session), otherwise the existing match (the most recently modified when there are several).
// cswap keeps the config dir of each side account at ~/.claude-swap-backup/sessions/<N>-<name> (base/tools/account-allowlist.py).
const SWAP_PROFILES = [".claude-swap-backup", "sessions"] as const;

// The transcript of the session `id` in any config dir Rig knows: the main login's, each cswap account's and `extra` ones (the config dir of a record).
// Null when none has it. A new session under a given id must never meet an existing conversation, whatever account that ran under.
export const findTranscriptAnywhere = async (r: RuntimePorts, id: string, extra: readonly string[] = []): Promise<ApiResult<string | null>> => {
	const directories = new Set<string>(["", ...extra]);
	try {
		for (const entry of await r.fs.listDirectory(joinPath(r.home, ...SWAP_PROFILES))) if (entry.directory) directories.add(joinPath(r.home, ...SWAP_PROFILES, entry.name));
	} catch (e) {
		if (!missing(e)) return apiFail(SESSION_IO, messagesFor(r.language).session.io(errorText(e)));
	}
	for (const directory of directories) {
		const found = await resolveTranscriptPath(r, id, null, directory);
		if (!found.ok || found.value !== null) return found;
	}
	return apiOk(null);
};

export const resolveTranscriptPath =async (r: RuntimePorts, id: string, named: string | null, configDir: string): Promise<ApiResult<string | null>> => {
	const m = messagesFor(r.language).session;
	try {
		if (named !== null && await r.fs.stat(named) !== null) return apiOk(named);
		const projects = joinPath(configDir === "" ? joinPath(r.home, DEFAULT_CONFIG_DIR) : configDir, PROJECTS_DIR);
		let entries;
		try { entries = await r.fs.listDirectory(projects); }
		catch (e) { if (missing(e)) return apiOk(named); throw e; }
		let best: { path: string; mtimeMs: number } | null = null;
		for (const entry of entries) {
			if (!entry.directory) continue;
			const path = joinPath(projects, entry.name, `${id}.jsonl`);
			const stat = await r.fs.stat(path);
			if (stat !== null && (best === null || stat.mtimeMs > best.mtimeMs)) best = { path, mtimeMs: stat.mtimeMs };
		}
		return apiOk(best === null ? named : best.path);
	} catch (e) { return apiFail(SESSION_IO, m.io(errorText(e))); }
};
