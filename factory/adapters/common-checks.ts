// The checks every adapter shares (agent-adapters.md, "Environment checks": Common): Git version, free disk above
// `disk.minFreeGb`, project repository path exists, clock offset against the server below `clock.maxSkew`.
// Each check is named, answers pass, fail or unknown, is side-effect free and never throws: an exception is `unknown`.
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { CommandRunner, EnvironmentCheck } from "./api.ts";

export interface CommonChecksInput {
	readonly commands: CommandRunner;
	readonly gitPath: string;
	/** Smallest accepted `git --version`, as `major.minor.patch`. */
	readonly minGitVersion: string;
	/** Folder whose volume must have room: the executions root. */
	readonly diskPath: string;
	readonly minFreeGb: number;
	readonly freeDiskBytes: (path: string) => Promise<number>;
	readonly now: () => Date;
	readonly serverTime: () => Promise<Date>;
	/** `clock.maxSkew` in seconds. */
	readonly maxClockSkewSeconds: number;
	readonly repositoryPath?: string | undefined;
}

export const CHECK_GIT = "common.git";
export const CHECK_DISK = "common.disk";
export const CHECK_CLOCK = "common.clock";
export const CHECK_REPOSITORY = "common.repository";

const GIB = 1024 ** 3;

const text = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `git version 2.47.1.windows.1` gives [2, 47, 1]; null when no version is in the text. */
export function parseVersion(output: string): [number, number, number] | null {
	const match = /(\d+)\.(\d+)(?:\.(\d+))?/u.exec(output);
	if (match === null) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3] ?? "0")];
}

export function versionAtLeast(actual: readonly number[], wanted: readonly number[]): boolean {
	for (let i = 0; i < 3; i++) {
		const a = actual[i] ?? 0;
		const w = wanted[i] ?? 0;
		if (a !== w) return a > w;
	}
	return true;
}

const guard = async (name: string, run: () => Promise<EnvironmentCheck>): Promise<EnvironmentCheck> => {
	try {
		return await run();
	} catch (error) {
		return { name, status: "unknown", detail: text(error) };
	}
};

export async function checkGit(input: Pick<CommonChecksInput, "commands" | "gitPath" | "minGitVersion">): Promise<EnvironmentCheck> {
	return guard(CHECK_GIT, async () => {
		const result = await input.commands.run(input.gitPath, ["--version"], { timeoutMs: 10_000 });
		const version = result.code === 0 ? parseVersion(result.stdout) : null;
		if (version === null) return { name: CHECK_GIT, status: "fail", detail: `git --version gave no version (exit ${result.code})` };
		const wanted = parseVersion(input.minGitVersion) ?? [0, 0, 0];
		return versionAtLeast(version, wanted)
			? { name: CHECK_GIT, status: "pass", detail: version.join(".") }
			: { name: CHECK_GIT, status: "fail", detail: `git ${version.join(".")} is older than ${input.minGitVersion}` };
	});
}

export async function checkDisk(input: Pick<CommonChecksInput, "diskPath" | "minFreeGb" | "freeDiskBytes">): Promise<EnvironmentCheck> {
	return guard(CHECK_DISK, async () => {
		const free = await input.freeDiskBytes(input.diskPath);
		const freeGb = free / GIB;
		return freeGb >= input.minFreeGb
			? { name: CHECK_DISK, status: "pass", detail: `${freeGb.toFixed(1)} GB free` }
			: { name: CHECK_DISK, status: "fail", detail: `${freeGb.toFixed(1)} GB free, need ${input.minFreeGb} GB` };
	});
}

export async function checkClock(input: Pick<CommonChecksInput, "now" | "serverTime" | "maxClockSkewSeconds">): Promise<EnvironmentCheck> {
	return guard(CHECK_CLOCK, async () => {
		const server = await input.serverTime();
		const skew = Math.abs(input.now().getTime() - server.getTime()) / 1000;
		return skew <= input.maxClockSkewSeconds
			? { name: CHECK_CLOCK, status: "pass", detail: `offset ${skew.toFixed(1)} s` }
			: { name: CHECK_CLOCK, status: "fail", detail: `offset ${skew.toFixed(1)} s, limit ${input.maxClockSkewSeconds} s` };
	});
}

export async function checkRepository(repositoryPath: string | undefined): Promise<EnvironmentCheck> {
	if (repositoryPath === undefined) return { name: CHECK_REPOSITORY, status: "unknown", detail: "no repository path given" };
	return guard(CHECK_REPOSITORY, async () => {
		const info = await fs.stat(repositoryPath).catch(() => null);
		if (info === null || !info.isDirectory()) return { name: CHECK_REPOSITORY, status: "fail", detail: "repository path does not exist" };
		const git = await fs.stat(path.join(repositoryPath, ".git")).catch(() => null);
		return git === null ? { name: CHECK_REPOSITORY, status: "fail", detail: "no .git in the repository path" } : { name: CHECK_REPOSITORY, status: "pass" };
	});
}

/** The common set, in a fixed order. */
export async function commonChecks(input: CommonChecksInput): Promise<EnvironmentCheck[]> {
	return [await checkGit(input), await checkDisk(input), await checkClock(input), await checkRepository(input.repositoryPath)];
}
