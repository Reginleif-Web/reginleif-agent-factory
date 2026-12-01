// Proving checks of the adapter's half of `env-allowlist` and `secret-canary` (modules.md, Phase 4; security.md T5, T6, T12),
// the launch command line, and the network allowlist text. The runner builds the agent's environment from an allowlist
// of its own; what is proven here is what the adapter hands it: constants only, no name copied from the parent, no value on
// the command line or in a file the agent can read. A test program (a node script) stands in for `claude`.
import assert from "node:assert/strict";
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { AGENT_ENV, AGENT_ENV_ALLOW, sessionIdOf } from "../adapters/claude/launch.ts";
import { DEFAULT_NETWORK_GROUPS, hostAllowed, hostOfReference, hostsInText, networkAllowlistText, networkHosts } from "../adapters/claude/network.ts";
import { nodeCommandRunner, questionEnv } from "../adapters/node-ports.ts";
import type { LaunchSpec } from "../adapters/runner-boundary.ts";
import { makeWorld, startInput } from "./adapters-claude-helpers.ts";

const CANARY_NAMES = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "WORKER_GIT_PASSWORD", "TEMPORAL_API_KEY", "AWS_SECRET_ACCESS_KEY", "FACTORY_MY_SECRET"];

/** Sets canary secrets in this process's environment; `restore` puts every name back as it was. */
const plantCanaries = (): { values: Map<string, string>; restore: () => void } => {
	const values = new Map<string, string>();
	const before = new Map<string, string | undefined>();
	for (const name of CANARY_NAMES) {
		before.set(name, process.env[name]);
		const value = `canary-${randomUUID()}-${name}`;
		values.set(name, value);
		process.env[name] = value;
	}
	return {
		values,
		restore: () => {
			for (const [name, old] of before) {
				if (old === undefined) delete process.env[name];
				else process.env[name] = old;
			}
		},
	};
};

const DENIED_PREFIXES = ["CLAUDE", "ANTHROPIC_", "TELEGRAM_HUB_"];
const BASE_NAMES = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "TERM", "TZ"]);

/** What the runner builds from its own environment and the spec: its base allowlist, the spec's extra names and literals; the denied families never. */
const environmentFor = (parent: NodeJS.ProcessEnv, spec: LaunchSpec): NodeJS.ProcessEnv => {
	const wanted = new Set([...BASE_NAMES, ...spec.envAllow.map((name) => name.toUpperCase())]);
	const out: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(parent)) {
		const upper = name.toUpperCase();
		if (value !== undefined && wanted.has(upper) && !DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix))) out[name] = value;
	}
	return { ...out, ...spec.env };
};

const runScript = (script: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> =>
	new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", () => resolve(out));
	});

test("secret-canary: a secret in the parent environment reaches neither the agent's environment, nor its command line, nor any file it reads", async () => {
	const world = await makeWorld();
	const canaries = plantCanaries();
	try {
		await world.adapter.start(startInput(world, { prompt: "Fix the bug in the parser." }));
		const store = world.store("exec-1");
		const spec = store.spec;
		assert.ok(spec);
		const files = await Promise.all(["task.md", "profile.json", "settings.json", "run.json"].map((name) => fs.readFile(path.join(store.dir, "claude", name), "utf8")));
		const everything = [JSON.stringify(spec), ...files, world.commands.calls.join("\n")].join("\n");
		for (const [name, value] of canaries.values) assert.ok(!everything.includes(value), `${name} leaked into the spec, a file or a command`);
		for (const name of CANARY_NAMES) assert.ok(!spec.envAllow.map((item) => item.toUpperCase()).includes(name), `${name} is allowed through`);

		// A test program in the place of `claude`: it reports the environment and the arguments it was started with.
		const script = path.join(world.root, "fake-claude.mjs");
		await fs.writeFile(script, "process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(2) }));\n");
		const seen = await runScript(script, spec.args, environmentFor(process.env, spec));
		for (const [name, value] of canaries.values) {
			assert.ok(!seen.includes(value), `${name}'s value reached the agent`);
			assert.ok(!seen.includes(`"${name}"`), `${name} exists in the agent's environment`);
		}
		const parsed = JSON.parse(seen) as { env: Record<string, string>; argv: string[] };
		assert.equal(parsed.env.GIT_TERMINAL_PROMPT, "0", "the adapter's own constants do arrive");
	} finally {
		canaries.restore();
		await world.dispose();
	}
});

test("env-allowlist: the adapter hands over constants only and copies no name from the parent", () => {
	assert.deepEqual([...AGENT_ENV_ALLOW], []);
	for (const [name, value] of Object.entries(AGENT_ENV)) {
		assert.ok(!DENIED_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix)), `${name} is in a denied family`);
		assert.ok(!/key|token|secret|password|credential/iu.test(name), `${name} looks like a credential`);
		assert.ok(value.length < 20 && !/\s/u.test(value), `${name} holds more than a flag`);
	}
});

test("env-allowlist: the environment of a program the adapter only asks a question is an allowlist too, never the worker's own", async () => {
	const world = await makeWorld();
	const canaries = plantCanaries();
	try {
		const script = path.join(world.root, "env-names.mjs");
		await fs.writeFile(script, "process.stdout.write(JSON.stringify(Object.keys(process.env)));\n");
		const answer = await nodeCommandRunner.run(process.execPath, [script], { timeoutMs: 20_000 });
		assert.equal(answer.code, 0, answer.stderr);
		const names = JSON.parse(answer.stdout) as string[];
		for (const name of CANARY_NAMES) assert.ok(!names.includes(name), `${name} reached a question program`);
		assert.ok(!Object.keys(questionEnv()).some((name) => /token|secret|key|password/iu.test(name)));
	} finally {
		canaries.restore();
		await world.dispose();
	}
});

test("nodeCommandRunner: a missing program is code -1, never an exception; a hung program is stopped by its timeout", async () => {
	const world = await makeWorld();
	try {
		const missing = await nodeCommandRunner.run(path.join(world.root, "no-such-program.exe"), []);
		assert.equal(missing.code, -1);
		const script = path.join(world.root, "hang.mjs");
		await fs.writeFile(script, "setInterval(() => {}, 1000);\n");
		const hung = await nodeCommandRunner.run(process.execPath, [script], { timeoutMs: 300 });
		assert.equal(hung.code, -1);
		assert.match(hung.stderr, /timed out/u);
	} finally {
		await world.dispose();
	}
});

test("launch: the prompt sits right after -p, the task text is in a file, the session id is fixed per execution, the hook is in the settings", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world, { prompt: "UNIQUE-TASK-TEXT-123" }));
		const store = world.store("exec-1");
		const spec = store.spec;
		assert.ok(spec);
		assert.equal(spec.args[0], "-p");
		assert.ok(!spec.args[1]?.startsWith("-"), "the prompt is a plain value");
		assert.ok(!spec.args.some((arg) => arg.includes("UNIQUE-TASK-TEXT-123")));
		assert.ok(spec.args[1]?.includes("task.md"));
		assert.equal(spec.args[spec.args.indexOf("--output-format") + 1], "stream-json");
		assert.equal(spec.args[spec.args.indexOf("--permission-mode") + 1], "default");
		assert.equal(spec.args[spec.args.indexOf("--model") + 1], "model-a");
		assert.equal(spec.args[spec.args.indexOf("--session-id") + 1], sessionIdOf("exec-1"));
		assert.notEqual(sessionIdOf("exec-1"), sessionIdOf("exec-2"));
		assert.ok(spec.args.includes("--strict-mcp-config"));
		// the variadic rule lists come last, so they cannot swallow another argument
		const rules = spec.args.slice(spec.args.indexOf("--allowedTools") + 1);
		assert.ok(rules.length > 0 && rules.every((rule) => !rule.startsWith("--")));
		assert.ok(spec.args.indexOf("--disallowedTools") < spec.args.indexOf("--allowedTools"));
		assert.ok(spec.args.slice(spec.args.indexOf("--disallowedTools") + 1, spec.args.indexOf("--allowedTools")).includes("WebSearch"));

		const settings = JSON.parse(await fs.readFile(path.join(store.dir, "claude", "settings.json"), "utf8")) as { hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] } };
		const hook = settings.hooks.PreToolUse[0];
		assert.equal(hook?.matcher, "*");
		const command = hook?.hooks[0]?.command ?? "";
		assert.ok(command.includes("permission-hook.ts") && command.includes("profile.json") && !command.includes("\\"), command);
		assert.equal(spec.args[spec.args.indexOf("--settings") + 1], path.join(store.dir, "claude", "settings.json"));
	} finally {
		await world.dispose();
	}
});

test("network allowlist text names the owner's three registries and says everything else is closed", () => {
	const text = networkAllowlistText();
	for (const host of ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "github.com", "api.github.com", "raw.githubusercontent.com"]) assert.ok(text.includes(host), `${host} missing`);
	assert.match(text, /npm: /u);
	assert.match(text, /PyPI: /u);
	assert.match(text, /GitHub: /u);
	assert.match(text, /Everything else is closed/u);
	assert.deepEqual(DEFAULT_NETWORK_GROUPS.map((group) => group.name), ["npm", "PyPI", "GitHub"]);
	assert.ok(!text.includes("added by the owner"));
	const extended = networkAllowlistText(["Registry.Example.Org", "not a host", "localhost"]);
	assert.match(extended, /added by the owner: registry\.example\.org/u);
	assert.ok(!extended.includes("not a host") && !/\blocalhost\b/u.test(extended), "a name that is not a dotted host is dropped");
});

test("the allowlist is exact: look-alikes and subdomains are other hosts", () => {
	const hosts = networkHosts();
	assert.ok(hostAllowed("github.com", hosts) && hostAllowed("GitHub.com.", hosts));
	for (const other of ["evil-github.com", "github.com.evil.org", "gist.github.com", "npmjs.org", "example.com", "127.0.0.1", ""]) assert.ok(!hostAllowed(other, hosts), other);
	assert.deepEqual(hostsInText("curl https://user:pw@Example.COM:8443/a?b=c && git clone git@github.com:org/repo.git"), ["example.com", "github.com"]);
	assert.equal(hostOfReference("ssh://git@host.example/x"), "host.example");
	assert.equal(hostOfReference("example.org/path"), "example.org");
	assert.equal(hostOfReference("--flag"), null);
});

test("the network text reaches the agent twice: in its system prompt and in its task file", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world, { extraNetworkHosts: ["registry.example.org"] }));
		const store = world.store("exec-1");
		const spec = store.spec;
		assert.ok(spec);
		const expected = networkAllowlistText(["registry.example.org"]);
		assert.equal(spec.args[spec.args.indexOf("--append-system-prompt") + 1], expected);
		assert.ok((await fs.readFile(path.join(store.dir, "claude", "task.md"), "utf8")).includes(expected));
		const profile = JSON.parse(await fs.readFile(path.join(store.dir, "claude", "profile.json"), "utf8")) as { networkHosts: string[] };
		assert.ok(profile.networkHosts.includes("registry.example.org") && profile.networkHosts.includes("pypi.org"));
	} finally {
		await world.dispose();
	}
});
