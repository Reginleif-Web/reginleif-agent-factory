// Real implementations of the small ports an adapter takes (api.ts: CommandRunner, Clock; common-checks: disk).
// The child of `CommandRunner` gets an allowlisted environment, never the worker's own: the worker's secrets (its
// certificate paths, a Git credential, hub or provider variables) never reach a program an adapter only asks a question.
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import * as fs from "node:fs/promises";

import type { Clock, CommandRunner } from "./api.ts";

/** What `claude`, `raf` and `git` need to find themselves and the owner's own login folder; nothing that names a credential. */
const ENV_ALLOW = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "SystemDrive", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "LANG", "LC_ALL", "TERM", "TZ"];

export function questionEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const name of ENV_ALLOW) {
		const value = base[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

const MAX_CAPTURE = 1 << 20;

export const nodeCommandRunner: CommandRunner = {
	run: (file, args, options = {}) =>
		new Promise((resolve) => {
			let stdout = "";
			let stderr = "";
			let done = false;
			const finish = (code: number): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve({ code, stdout, stderr });
			};
			const child = spawn(file, [...args], { cwd: options.cwd, env: questionEnv(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
			const timer = setTimeout(() => {
				stderr += "timed out";
				child.kill();
				finish(-1);
			}, options.timeoutMs ?? 15_000);
			child.stdout.on("data", (chunk: Buffer) => {
				if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
			});
			child.stderr.on("data", (chunk: Buffer) => {
				if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
			});
			child.on("error", (error) => {
				stderr += error.message;
				finish(-1);
			});
			child.on("close", (code) => finish(code ?? -1));
		}),
};

export const systemClock: Clock = {
	now: () => new Date(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Free bytes on the volume that holds `path` (available to this user). */
export async function freeDiskBytes(path: string): Promise<number> {
	const stats = await fs.statfs(path);
	return Number(stats.bavail) * Number(stats.bsize);
}
