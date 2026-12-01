import type { RuntimePorts } from "./ports.js";
import type { ApiResult } from "./output.js";

import { hashBytes } from "./content-hash.js";
import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";
import { apiFail, apiOk, FACTORY_CORRUPT, FACTORY_GIT, FACTORY_INSTALL, FACTORY_NODE, FACTORY_NOT_INSTALLED, FACTORY_NO_PREVIOUS, FACTORY_UNPINNED } from "./output.js";
import { readState } from "./state.js";

// The factory executor is a Node package (factory/package.json `engines.node`), not a Bun one.
export const FACTORY_NODE_MAJOR = 24;
// `npm ci` downloads the locked production tree once per release; ten minutes covers a slow link, and a hung registry
// must not hold the command forever.
const NPM_CI_TIMEOUT_MS = 10 * 60 * 1000;
// Folders of the source tree that never belong to a release: dependencies of the working copy, tests, scratch.
const SOURCE_EXCLUDED = new Set(["node_modules", "tests", ".tmp"]);
// In a release folder only the installed dependencies are skipped when listing what is there.
const RELEASE_EXCLUDED = new Set(["node_modules"]);
// Written by `npm ci`; its presence tells the dependencies were installed completely.
const NODE_MODULES_MARKER = "factory/node_modules/.package-lock.json";
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
// Security T22: the compose files listed here must name every image by tag and sha256 digest; other compose files and
// Dockerfiles only refuse a floating image (no tag, `latest`, a variable).
const DIGEST_PINNED_FILES = new Set(["deploy/compose.yml"]);
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/u;
const DIGEST_IMAGE = /^\S+?:([A-Za-z0-9_][A-Za-z0-9_.-]*)@sha256:[0-9a-f]{64}$/u;
const DIGEST_ONLY = /@sha256:[0-9a-f]{64}$/u;
const FLOATING_TAG = "latest";

// The host processes of a machine and the three files Rig keeps for each: the identity (pid plus creation time), the stop request and the
// last bytes of stderr. `executor` is the worker; `api` and `control` are the server's, and run only where `server.json` exists. The names
// are the contract of factory/deploy/process-contract.ts (tests/factory-process-contract.test.ts compares the two).
export type HostProcessName = "executor" | "api" | "control";
export const HOST_PROCESS_NAMES: readonly HostProcessName[] = ["executor", "api", "control"];
export type ProcessFiles = { identity: string; stop: string; stderr: string };

export type FactoryLayout = {
	root: string;
	releases: string;
	current: string;
	executor: string;
	stop: string;
	stderr: string;
	executions: string;
	reports: string;
	launcher: string;
	// The file that makes this machine a server: where the secrets are and the settings of the API and the Control Worker.
	server: string;
	processes: Record<HostProcessName, ProcessFiles>;
	// The supervisor `raf factory start` leaves running (src/factory-supervisor.ts): it is Rig's own process, not a host process of the
	// release, so it has the same three files but no place in HOST_PROCESS_NAMES (which the factory's process contract compares), plus
	// the file of its state (`supervisor-report.json`, what `raf factory status` shows), and the lock that serializes starting a process.
	supervisor: ProcessFiles;
	supervisorState: string;
	processLock: string;
	// A server setup (owner and this machine's worker) that `install --server` could not finish because the database was not up: what it
	// would have run with, for the supervisor to finish (src/factory-provision.ts). No secret in it.
	setupPending: string;
	// The marker that an owner token waits in the credential store for `raf factory status` to show once; no secret in it (the name is the
	// factory's, factory/deploy/process-contract.ts, and tests/factory-process-contract.test.ts compares the two).
	ownerTokenFlag: string;
};

export type Pointer = { commit: string; previous: string | null };
export type Manifest = { commit: string; files: Record<string, string> };
export type InstallOutcome = { commit: string; previous: string | null; changed: boolean; releaseDir: string };

export const layoutOf = (runtime: RuntimePorts): FactoryLayout => {
	const root = joinPath(runtime.dataRoot, "factory");
	const filesOf = (name: HostProcessName | "supervisor"): ProcessFiles => ({ identity: joinPath(root, `${name}.json`), stop: joinPath(root, `${name}.stop`), stderr: joinPath(root, `${name}.stderr`) });
	return {
		root,
		releases: joinPath(root, "releases"),
		current: joinPath(root, "current.json"),
		executor: joinPath(root, "executor.json"),
		stop: joinPath(root, "executor.stop"),
		stderr: joinPath(root, "executor.stderr"),
		executions: joinPath(root, "executions"),
		reports: joinPath(root, "reports"),
		launcher: joinPath(root, "executor-start.cmd"),
		server: joinPath(root, "server.json"),
		processes: { executor: filesOf("executor"), api: filesOf("api"), control: filesOf("control") },
		supervisor: filesOf("supervisor"),
		supervisorState: joinPath(root, "supervisor-report.json"),
		processLock: joinPath(root, "processes.lock"),
		setupPending: joinPath(root, "setup-pending.json"),
		ownerTokenFlag: joinPath(root, "owner-token.pending"),
	};
};

export const releaseDirOf = (layout: FactoryLayout, commit: string): string => joinPath(layout.releases, commit);

// ---- pin check (security T22) -------------------------------------------------------------------------------------

export type FactoryFiles = Record<string, string>;

const imageViolation = (file: string, reference: string, strict: boolean): string | null => {
	if (reference.includes("$")) return `${file}:variable-image:${reference}`;
	if (strict) {
		const match = DIGEST_IMAGE.exec(reference);
		if (match === null) return `${file}:unpinned-image:${reference}`;
		return match[1] === FLOATING_TAG ? `${file}:latest-image:${reference}` : null;
	}
	if (DIGEST_ONLY.test(reference)) return null;
	const lastSegment = reference.slice(reference.lastIndexOf("/") + 1);
	const colon = lastSegment.indexOf(":");
	if (colon < 0) return `${file}:untagged-image:${reference}`;
	return lastSegment.slice(colon + 1) === FLOATING_TAG ? `${file}:latest-image:${reference}` : null;
};

const composeViolations = (file: string, text: string): string[] => {
	const found: string[] = [];
	for (const line of text.split(/\r?\n/u)) {
		const match = /^\s*image:\s*["']?([^\s"'#]+)/u.exec(line);
		if (match === null) continue;
		const violation = imageViolation(file, match[1]!, DIGEST_PINNED_FILES.has(file));
		if (violation !== null) found.push(violation);
	}
	return found;
};

const dockerfileViolations = (file: string, text: string): string[] => {
	const found: string[] = [];
	const stages = new Set<string>(["scratch"]);
	for (const line of text.split(/\r?\n/u)) {
		const match = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/iu.exec(line);
		if (match === null) continue;
		const reference = match[1]!;
		if (!stages.has(reference.toLowerCase())) {
			const violation = imageViolation(file, reference, false);
			if (violation !== null) found.push(violation);
		}
		if (match[2] !== undefined) stages.add(match[2].toLowerCase());
	}
	return found;
};

type PackageJson = { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
type PackageLock = { packages?: Record<string, { version?: string }> };

const parseObject = (text: string): Record<string, unknown> | null => {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
	} catch {
		return null;
	}
};

const dependencyViolations = (files: FactoryFiles): string[] => {
	const packageText = files["package.json"];
	if (packageText === undefined) return ["package.json:missing"];
	const manifest = parseObject(packageText) as PackageJson | null;
	if (manifest === null) return ["package.json:invalid"];
	const lockText = files["package-lock.json"];
	const lock = lockText === undefined ? null : parseObject(lockText) as PackageLock | null;
	const found: string[] = [];
	if (lockText === undefined) found.push("package-lock.json:missing");
	else if (lock === null) found.push("package-lock.json:invalid");
	// devDependencies are not installed into a release (`npm ci --omit=dev`), so only these two groups are pinned.
	for (const group of [manifest.dependencies ?? {}, manifest.optionalDependencies ?? {}]) {
		for (const [name, spec] of Object.entries(group)) {
			if (!EXACT_VERSION.test(spec)) { found.push(`package.json:range:${name}@${spec}`); continue; }
			if (lock !== null && lock.packages?.[`node_modules/${name}`]?.version !== spec) found.push(`package-lock.json:mismatch:${name}`);
		}
	}
	return found;
};

// Every violation is one token `<file>:<rule>[:<detail>]`, so a list of them is data, not prose.
export const checkPins = (files: FactoryFiles): string[] => {
	const found = dependencyViolations(files);
	for (const [file, text] of Object.entries(files)) {
		const base = file.slice(file.lastIndexOf("/") + 1);
		if (/^(docker-)?compose.*\.ya?ml$/iu.test(base)) found.push(...composeViolations(file, text));
		else if (/^Dockerfile/iu.test(base)) found.push(...dockerfileViolations(file, text));
	}
	return found;
};

// ---- release folder -----------------------------------------------------------------------------------------------

const tree = async (runtime: RuntimePorts, root: string, skip: ReadonlySet<string>): Promise<string[]> => {
	const found: string[] = [];
	const walk = async (directory: string, prefix: string): Promise<void> => {
		let entries: { name: string; directory: boolean }[];
		try { entries = await runtime.fs.listDirectory(directory); }
		catch { return; }
		for (const entry of entries) {
			if (skip.has(entry.name)) continue;
			const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.directory) await walk(joinPath(directory, entry.name), relative);
			else found.push(relative);
		}
	};
	await walk(root, "");
	return found.sort();
};

export const readManifest = async (runtime: RuntimePorts, dir: string): Promise<Manifest | null> => {
	let text: string;
	try { text = await runtime.fs.readText(joinPath(dir, "manifest.json")); }
	catch { return null; }
	const value = parseObject(text);
	const files = value?.files;
	if (value === null || typeof value.commit !== "string" || typeof files !== "object" || files === null) return null;
	return { commit: value.commit, files: files as Record<string, string> };
};

// Every difference between a release folder and its manifest, as single tokens. Empty means the release is intact.
// The worker repeats this check at its start (security T15); the manifest format is part of the worker contract.
export const verifyRelease = async (runtime: RuntimePorts, dir: string): Promise<string[]> => {
	const manifest = await readManifest(runtime, dir);
	if (manifest === null) return ["manifest:missing"];
	const found: string[] = [];
	if (!dir.endsWith(`/${manifest.commit}`)) found.push("manifest:commit");
	for (const [relative, expected] of Object.entries(manifest.files)) {
		const read = await runtime.assetFs.readFile(joinPath(dir, relative));
		if (!read.ok) found.push(`missing:${relative}`);
		else if (hashBytes(read.value.bytes) !== expected) found.push(`changed:${relative}`);
	}
	for (const relative of await tree(runtime, joinPath(dir, "factory"), RELEASE_EXCLUDED)) {
		if (manifest.files[`factory/${relative}`] === undefined) found.push(`extra:factory/${relative}`);
	}
	if (!(await runtime.assetFs.readFile(joinPath(dir, NODE_MODULES_MARKER))).ok) found.push("nodeModules:missing");
	return found;
};

export const readPointer = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<Pointer | null> => {
	let text: string;
	try { text = await runtime.fs.readText(layout.current); }
	catch { return null; }
	const value = parseObject(text);
	if (value === null || typeof value.commit !== "string" || !COMMIT_PATTERN.test(value.commit)) return null;
	const previous = typeof value.previous === "string" && COMMIT_PATTERN.test(value.previous) ? value.previous : null;
	return { commit: value.commit, previous };
};

// The commits the host processes run (or were last started) from: the worker, and on a server the API and the Control Worker. A switch
// never prunes a release one of them runs from.
const runningCommits = async (runtime: RuntimePorts, layout: FactoryLayout): Promise<(string | null)[]> => {
	const commits: (string | null)[] = [];
	for (const name of HOST_PROCESS_NAMES) {
		try {
			const value = parseObject(await runtime.fs.readText(layout.processes[name].identity));
			commits.push(typeof value?.commit === "string" ? value.commit : null);
		} catch {
			commits.push(null);
		}
	}
	return commits;
};

const writePointer = async (runtime: RuntimePorts, layout: FactoryLayout, pointer: Pointer): Promise<ApiResult<null>> => {
	const messages = messagesFor(runtime.language);
	const written = await atomicWrite(runtime.fs, layout.current, `${JSON.stringify(pointer)}\n`, messages);
	return written.ok ? apiOk(null) : apiFail(FACTORY_INSTALL, messages.factory.installFailed(written.error));
};

const removeQuietly = async (runtime: RuntimePorts, path: string): Promise<void> => {
	try { await runtime.fs.removeDirectoryTree(path); }
	catch { /* the folder is already gone or cannot be removed; the next install rebuilds or prunes it */ }
};

const prune = async (runtime: RuntimePorts, layout: FactoryLayout, keep: ReadonlySet<string | null>): Promise<void> => {
	let entries: { name: string; directory: boolean }[];
	try { entries = await runtime.fs.listDirectory(layout.releases); }
	catch { return; }
	for (const entry of entries) {
		if (entry.directory && !keep.has(entry.name)) await removeQuietly(runtime, joinPath(layout.releases, entry.name));
	}
};

const nodeMajor = (text: string): number | null => {
	const match = /^v?(\d+)\./u.exec(text.trim());
	return match === null ? null : Number(match[1]);
};

const checkNode = async (runtime: RuntimePorts): Promise<ApiResult<null>> => {
	const messages = messagesFor(runtime.language).factory;
	const probe = await runtime.process.run("node", ["--version"]);
	if (!probe.ok || probe.value.exitCode !== 0) return apiFail(FACTORY_NODE, messages.nodeMissing());
	const major = nodeMajor(probe.value.stdout);
	if (major === null) return apiFail(FACTORY_NODE, messages.nodeMissing());
	return major < FACTORY_NODE_MAJOR ? apiFail(FACTORY_NODE, messages.nodeTooOld(probe.value.stdout.trim(), FACTORY_NODE_MAJOR)) : apiOk(null);
};

const git = async (runtime: RuntimePorts, repo: string, args: string[]): Promise<{ ok: true; text: string } | { ok: false; detail: string }> => {
	const run = await runtime.process.run("git", ["-C", repo, ...args]);
	if (!run.ok) return { ok: false, detail: run.error };
	if (run.value.exitCode !== 0) return { ok: false, detail: run.value.stderr.trim() };
	return { ok: true, text: run.value.stdout.trim() };
};

// Installs the factory/ folder of the Rig repository at HEAD as release <commit>, then switches `current` to it.
// Order: checks first, then a folder built apart, verified against its own manifest, and only then the atomic switch.
export const installRelease = async (runtime: RuntimePorts): Promise<ApiResult<InstallOutcome>> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const state = await readState(runtime.fs, runtime.dataRoot, messagesFor(runtime.language));
	if (!state.ok) return apiFail(FACTORY_GIT, messages.gitFailed(state.error));
	const repo = state.value.paths.repo;

	const node = await checkNode(runtime);
	if (!node.ok) return node;
	const head = await git(runtime, repo, ["rev-parse", "HEAD"]);
	if (!head.ok) return apiFail(FACTORY_GIT, messages.gitFailed(head.detail));
	if (!COMMIT_PATTERN.test(head.text)) return apiFail(FACTORY_GIT, messages.gitFailed(head.text));
	const commit = head.text;
	const dirty = await git(runtime, repo, ["status", "--porcelain", "--", "factory"]);
	if (!dirty.ok) return apiFail(FACTORY_GIT, messages.gitFailed(dirty.detail));
	if (dirty.text !== "") return apiFail(FACTORY_GIT, messages.factoryDirty());

	const dir = releaseDirOf(layout, commit);
	const pointer = await readPointer(runtime, layout);
	const intact = (await verifyRelease(runtime, dir)).length === 0;
	const nextPrevious = pointer === null || pointer.commit === commit ? pointer?.previous ?? null : pointer.commit;
	if (intact) {
		if (pointer?.commit === commit) return apiOk({ commit, previous: pointer.previous, changed: false, releaseDir: dir });
		const switched = await writePointer(runtime, layout, { commit, previous: nextPrevious });
		if (!switched.ok) return switched;
		await prune(runtime, layout, new Set([commit, nextPrevious, ...await runningCommits(runtime, layout)]));
		return apiOk({ commit, previous: nextPrevious, changed: true, releaseDir: dir });
	}
	// A partial or damaged folder of this commit is never reused.
	await removeQuietly(runtime, dir);

	const source = joinPath(repo, "factory");
	const relatives = await tree(runtime, source, SOURCE_EXCLUDED);
	const contents = new Map<string, Uint8Array>();
	const texts: FactoryFiles = {};
	for (const relative of relatives) {
		const read = await runtime.assetFs.readFile(joinPath(source, relative));
		if (!read.ok) return apiFail(FACTORY_INSTALL, messages.installFailed(read.error));
		contents.set(relative, read.value.bytes);
		texts[relative] = new TextDecoder().decode(read.value.bytes);
	}
	const violations = checkPins(texts);
	if (violations.length > 0) return apiFail(FACTORY_UNPINNED, messages.pinViolations(violations.join(",")));

	const files: Record<string, string> = {};
	for (const relative of relatives) {
		const target = `factory/${relative}`;
		const written = await runtime.assetFs.writeFileAtomic(joinPath(dir, target), { bytes: contents.get(relative)!, executable: false });
		if (!written.ok) { await removeQuietly(runtime, dir); return apiFail(FACTORY_INSTALL, messages.installFailed(written.error)); }
		files[target] = hashBytes(contents.get(relative)!);
	}

	const npm = await runtime.process.run(runtime.platform === "windows" ? "npm.cmd" : "npm", ["ci", "--omit=dev"], { cwd: joinPath(dir, "factory"), timeoutMs: NPM_CI_TIMEOUT_MS });
	if (!npm.ok || npm.value.exitCode !== 0) {
		await removeQuietly(runtime, dir);
		return apiFail(FACTORY_INSTALL, messages.installFailed(npm.ok ? npm.value.stderr.trim() : npm.error));
	}
	// The manifest is written last: a folder without it is an unfinished install.
	const manifest: Manifest = { commit, files };
	const wrote = await atomicWrite(runtime.fs, joinPath(dir, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`, messagesFor(runtime.language));
	if (!wrote.ok) { await removeQuietly(runtime, dir); return apiFail(FACTORY_INSTALL, messages.installFailed(wrote.error)); }
	const problems = await verifyRelease(runtime, dir);
	if (problems.length > 0) { await removeQuietly(runtime, dir); return apiFail(FACTORY_CORRUPT, messages.releaseCorrupt(problems.join(","))); }

	const switched = await writePointer(runtime, layout, { commit, previous: nextPrevious });
	if (!switched.ok) return switched;
	await prune(runtime, layout, new Set([commit, nextPrevious, ...await runningCommits(runtime, layout)]));
	return apiOk({ commit, previous: nextPrevious, changed: true, releaseDir: dir });
};

// Swaps `current` and `previous`; the previous release must still match its checksums.
export const rollbackRelease = async (runtime: RuntimePorts): Promise<ApiResult<InstallOutcome>> => {
	const messages = messagesFor(runtime.language).factory;
	const layout = layoutOf(runtime);
	const pointer = await readPointer(runtime, layout);
	if (pointer === null) return apiFail(FACTORY_NOT_INSTALLED, messages.notInstalled());
	if (pointer.previous === null) return apiFail(FACTORY_NO_PREVIOUS, messages.noPreviousRelease());
	const dir = releaseDirOf(layout, pointer.previous);
	const problems = await verifyRelease(runtime, dir);
	if (problems.length > 0) return apiFail(FACTORY_CORRUPT, messages.releaseCorrupt(problems.join(",")));
	const switched = await writePointer(runtime, layout, { commit: pointer.previous, previous: pointer.commit });
	if (!switched.ok) return switched;
	return apiOk({ commit: pointer.previous, previous: pointer.commit, changed: true, releaseDir: dir });
};
