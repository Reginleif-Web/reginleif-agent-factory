import type { Platform } from "./feature.js";

import { channelFlag } from "./channel-approval.js";

// cswap, terminal and tmux are the launcher commands as they were checked: a full path where a lookup found the file,
// null when that launcher is not used. The launch starts exactly these strings.
export type RelayLaunch = { node: string; script: string; home: string; transcript: string | null; claude: string };
type LaunchFacts = { platform: Platform; cwd: string; session: string; account: string; mode: string | null; plugins: string[];
	// The plugins the managed settings approve (channel-approval.ts): an approved plugin starts with `--channels`, any other with the development flag.
	approvedChannels: readonly string[]; cswap: string | null; terminal: string | null; tmux: string | null; relay?: RelayLaunch;
	// The first message of the resumed session (`claude --resume <id> "<prompt>"` sends it as the first turn); absent or null: the session opens and waits.
	prompt?: string | null;
	// How the session id is given to claude: `resume` (the default, `--resume <id>`) reopens an existing session, `new` (`--session-id <id>`) starts a fresh one under the id.
	start?: "resume" | "new";
	// Variables added to the environment of claude. Only a relay launch carries them (the relay merges them into the child's environment, raf-hub terminal/server.mjs); the other launch forms ignore them.
	environment?: Readonly<Record<string, string>> };

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const buildLaunchCommand = (facts: LaunchFacts): string[] | null => {
	const args = [...facts.plugins.flatMap((plugin) => [channelFlag(facts.approvedChannels, plugin), `plugin:${plugin}`]), facts.start === "new" ? "--session-id" : "--resume", facts.session, ...(facts.mode === null ? [] : ["--permission-mode", facts.mode]), ...(facts.prompt ? [facts.prompt] : [])];
	const claude = facts.cswap === null ? [facts.relay?.claude ?? "claude", ...args] : [facts.cswap, "run", ...(facts.account === "" ? [] : [facts.account]), "--share-history", "--", ...args];
	if (facts.relay) {
		const payload = { session: facts.session, cwd: facts.cwd, home: facts.relay.home, transcript: facts.relay.transcript, command: claude[0], args: claude.slice(1), ...(facts.environment === undefined || Object.keys(facts.environment).length === 0 ? {} : { env: facts.environment }) };
		return [facts.relay.node, facts.relay.script, Buffer.from(JSON.stringify(payload)).toString("base64url")];
	}
	// Windows: the cswap path may hold spaces, so it is quoted on the line. Probed with the real wt.exe and a cswap.cmd in
	// a directory with a space: the quoted path alone works (the product's argument quoting turns the line into one
	// quoted argument whose inner quotes keep the outer cmd.exe inside quotes at the `&`); wrapping the line in one more
	// pair of quotes puts that `&` outside quotes, and the probe launch then runs nothing.
	// The prompt is the last argument; on the cmd line it goes inside quotes like the cswap path (the fixed texts hold none of cmd's special characters, tests/station-restore.test.ts).
	if (facts.platform === "windows") return ["cmd.exe", "/c", "start", "", "wt.exe", "-w", "new", "-d", facts.cwd, "cmd.exe", "/c", `${(facts.cswap === null ? claude : [`"${facts.cswap}"`, ...claude.slice(1)]).map((part, index, all) => facts.prompt && index === all.length - 1 ? `"${part}"` : part).join(" ")} & exit /b 0`];
	if (facts.platform === "darwin") return ["osascript", "-e", "on run argv", "-e", "tell application \"Terminal\" to do script (item 1 of argv)", "-e", "end run", "--", `cd -- ${quote(facts.cwd)} && exec ${claude.map(quote).join(" ")}`];
	if (facts.terminal !== null) return [facts.terminal, "-e", "sh", "-c", 'cd -- "$1" && shift && exec "$@"', "sh", facts.cwd, ...claude];
	if (facts.tmux !== null) return [facts.tmux, "new-session", "-d", "-c", facts.cwd, ...claude];
	return null;
};
