import { createHash } from "node:crypto";

import type { ApiResult } from "../output.js";
import type { MapRuntime } from "./runtime.js";

import { toSlashPath } from "../file-system.js";
import { messagesFor } from "../messages.js";
import { apiFail, apiOk } from "../output.js";
import { PROCESS_SUCCESS_EXIT_CODE } from "../ports.js";

export const MAP_NOT_GIT_REPOSITORY = "map-not-git-repository";
export const MAP_GIT_FAILED = "map-git-failed";

// 16 hex digits = 64 bits of a sha256: a key names a folder, and a collision needs billions of repositories on one machine.
const KEY_HEX_LENGTH = 16;
const KEY_NAME_MAX_LENGTH = 40;
// git's exit code for "not a git repository" and other fatal errors.
const GIT_FATAL_EXIT_CODE = 128;

export type RepoIdentity = {
	// The worktree root (`git rev-parse --show-toplevel`), slash form.
	root: string;
	// The common git directory, shared by every worktree of the repository, slash form.
	commonDir: string;
	// Names the repository folder under `<dataRoot>/maps/`: a readable name and a hash of the common git directory path.
	repoKey: string;
	// Names one worktree inside the database: a hash of its root path.
	worktreeKey: string;
};

const trimSlash = (path: string): string => toSlashPath(path).replace(/\/+$/u, "");

// Windows paths are compared case-insensitively, so they key the same whatever case git or the caller spelled them in.
const keyText = (runtime: MapRuntime, path: string): string => (runtime.platform === "windows" ? trimSlash(path).toLowerCase() : trimSlash(path));

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, KEY_HEX_LENGTH);

const readableName = (commonDir: string): string => {
	const parts = trimSlash(commonDir).split("/").filter((part) => part !== "");
	const last = parts.at(-1) ?? "";
	// `<project>/.git` is named after the project; a bare or separate git directory after itself.
	const name = last === ".git" ? (parts.at(-2) ?? "repo") : last.replace(/\.git$/u, "");
	return name.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, KEY_NAME_MAX_LENGTH) || "repo";
};

// Runs git through the runtime's hidden process runner. A non-zero exit is the failure text git printed.
export const runGit = async (runtime: MapRuntime, cwd: string, args: readonly string[]): Promise<ApiResult<string>> => {
	const messages = messagesFor(runtime.language).map;
	const result = await runtime.process.run("git", args, { cwd });
	if (!result.ok) return apiFail(MAP_GIT_FAILED, messages.gitFailed(result.error));
	if (result.value.exitCode !== PROCESS_SUCCESS_EXIT_CODE) {
		const text = (result.value.stderr || result.value.stdout).trim();
		if (result.value.exitCode === GIT_FATAL_EXIT_CODE && /not a git repository/iu.test(text)) return apiFail(MAP_NOT_GIT_REPOSITORY, messages.notGitRepository(cwd));
		return apiFail(MAP_GIT_FAILED, messages.gitFailed(text));
	}
	return apiOk(result.value.stdout);
};

// The repository of `cwd`, or a failure with code map-not-git-repository outside one (a bare repository has no worktree and counts as outside).
export const discoverRepository = async (runtime: MapRuntime, cwd: string): Promise<ApiResult<RepoIdentity>> => {
	const messages = messagesFor(runtime.language).map;
	const output = await runGit(runtime, cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
	if (!output.ok) {
		// `--show-toplevel` fails in a bare repository and inside the .git folder with an ordinary "fatal" text.
		return output.error.code === MAP_NOT_GIT_REPOSITORY ? output : apiFail(MAP_NOT_GIT_REPOSITORY, messages.notGitRepository(cwd));
	}
	const [root, commonDir] = output.value.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
	if (root === undefined || commonDir === undefined) return apiFail(MAP_NOT_GIT_REPOSITORY, messages.notGitRepository(cwd));
	return apiOk({
		root: trimSlash(root),
		commonDir: trimSlash(commonDir),
		repoKey: `${readableName(commonDir)}-${hashOf(keyText(runtime, commonDir))}`,
		worktreeKey: hashOf(keyText(runtime, root)),
	});
};
