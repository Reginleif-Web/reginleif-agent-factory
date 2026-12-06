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

// Settings of every git call of the map. The map reads the repository as it is on this machine: it never goes to the network, and
// what git prints does not depend on the user's configuration.
//   GIT_NO_LAZY_FETCH: a partial clone (`--filter=blob:none`) leaves old file contents on the remote, and a command that needs one
//     downloads it. Off, the command fails at once instead (git 2.44 and newer). GIT_ALLOW_PROTOCOL names no protocol, so a git
//     older than that fails the same way instead of connecting. GIT_TERMINAL_PROMPT: never wait for a user name or a password.
//   Configuration (git 2.31 and newer reads it from the environment, above every configuration file): no colour whatever
//     `color.ui` says, paths as they are (no octal escapes), no signature check output in `log`, the hunks of `diff` as written.
const GIT_CONFIGURATION: readonly (readonly [string, string])[] = [
	["color.ui", "false"],
	["color.diff", "false"],
	["core.quotepath", "false"],
	["log.showSignature", "false"],
	["i18n.logOutputEncoding", "utf-8"],
	["diff.interHunkContext", "0"],
];
const GIT_ENVIRONMENT: Readonly<Record<string, string>> = {
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "none",
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_COUNT: String(GIT_CONFIGURATION.length),
	...Object.fromEntries(GIT_CONFIGURATION.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
};

// Git's failure text when a partial clone lacks an object it needs and fetching is off.
const MISSING_OBJECT = /could not fetch [0-9a-f]{7,64} from promisor remote|unable to read [0-9a-f]{40,64}/iu;
// `:<mode> <mode> <object> <object> <status>` NUL `<path>` NUL: one file of `git log -z --raw`.
const RAW_FILE = /:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ [A-Z]\d*\0([^\0]*)\0/gu;

// What `git log --numstat` says when the contents are not on this machine: the files each commit changed from its trees, with their
// line counts unknown (`-`, as git itself prints them for a binary file). Null when the call is not such a `log`.
const withoutLineCounts = (args: readonly string[]): string[] | null =>
	args[0] === "log" && args.includes("--numstat") ? ["log", "--raw", "--no-renames", ...args.slice(1).filter((arg) => arg !== "--numstat" && arg !== "-M")] : null;

// Runs git through the runtime's hidden process runner. A non-zero exit is the failure text git printed. A `log --numstat` that
// fails for want of a file content a partial clone does not hold is read again without line counts, so the history is still built.
export const runGit = async (runtime: MapRuntime, cwd: string, args: readonly string[]): Promise<ApiResult<string>> => {
	const messages = messagesFor(runtime.language).map;
	const run = async (list: readonly string[]): Promise<{ result: ApiResult<string>; missing: boolean }> => {
		const output = await runtime.process.run("git", list, { cwd, environment: { ...GIT_ENVIRONMENT } });
		if (!output.ok) return { result: apiFail(MAP_GIT_FAILED, messages.gitFailed(output.error)), missing: false };
		if (output.value.exitCode !== PROCESS_SUCCESS_EXIT_CODE) {
			const text = (output.value.stderr || output.value.stdout).trim();
			if (output.value.exitCode === GIT_FATAL_EXIT_CODE && /not a git repository/iu.test(text)) return { result: apiFail(MAP_NOT_GIT_REPOSITORY, messages.notGitRepository(cwd)), missing: false };
			return { result: apiFail(MAP_GIT_FAILED, messages.gitFailed(text)), missing: MISSING_OBJECT.test(text) };
		}
		return { result: apiOk(output.value.stdout), missing: false };
	};
	const first = await run(args);
	const degraded = first.missing ? withoutLineCounts(args) : null;
	if (degraded === null) return first.result;
	const second = await run(degraded);
	return second.result.ok ? apiOk(second.result.value.replace(RAW_FILE, "-\t-\t$1\0")) : first.result;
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
