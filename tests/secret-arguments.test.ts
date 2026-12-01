import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runCli } from "../src/cli.js";
import { factoryArgumentsValid, FACTORY_ACTIONS, FACTORY_SECRET_FLAGS, FACTORY_VALUE_FLAGS } from "../src/commands/factory.js";
import { messagesFor } from "../src/messages.js";
import { createMemoryRuntime } from "./fakes/memory-runtime.js";

// A secret must not appear in process arguments or shell history (owner's decision of 1 Dec). Every option of a raf command (and of the
// factory's own deploy scripts) that is named like a secret is either one whose value is asked for (hidden on a terminal, else standard
// input: FACTORY_SECRET_FLAGS in src/commands/factory.ts) or is listed here with the reason it holds no secret. A new option named like a
// secret that is neither fails this test, so it cannot be added as `--thing <value>` by habit.
const ROOT = join(import.meta.dir, "..");
const SCANNED_FOLDERS = ["src", "factory/deploy"];
const SECRET_WORDS = new Set(["token", "password", "passwd", "secret", "secrets", "key", "keys", "code", "credential", "credentials", "pass", "passphrase", "auth", "join", "otp", "pin"]);
// Options named like a secret that hold none. The reason is the evidence; a stale entry (its option gone) fails too.
const NOT_A_SECRET: Record<string, string> = {
	"--secrets-dir": "the folder where the secret files are (a path); the passwords stay in the files",
	"--secrets": "the same folder, for the backup restore script",
	"--no-password": "a switch of the pg_restore program that restore-check starts: it never asks for a password, so none is given",
	"--keep-owner-token":"a switch with no value: the supervisor's setup keeps the owner token in the credential store instead of printing it",
};

const sources = (): string[] => SCANNED_FOLDERS.flatMap((folder) => readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })
	.map((entry) => `${folder}/${entry.split("\\").join("/")}`)
	.filter((entry) => entry.endsWith(".ts") && !entry.includes("node_modules")));

const FLAG = /(?<![\w-])(--[a-z][a-z0-9]*(?:-[a-z0-9]+)*)/gu;
const isSecretNamed = (flag: string): boolean => flag.slice(2).split("-").some((word) => SECRET_WORDS.has(word));
const registered = (): Set<string> => new Set(Object.values(FACTORY_SECRET_FLAGS).flat());

describe("options named like a secret", () => {
	const found = new Map<string, string[]>();
	for (const file of sources()) {
		for (const match of readFileSync(join(ROOT, file), "utf8").matchAll(FLAG)) {
			if (isSecretNamed(match[1]!)) found.set(match[1]!, [...(found.get(match[1]!) ?? []), file]);
		}
	}

	test("every one is a secret option whose value is asked for, or is listed with the reason it holds no secret", () => {
		const unhandled = [...found.keys()].filter((flag) => !registered().has(flag) && !(flag in NOT_A_SECRET));
		expect(unhandled).toEqual([]);
	});

	test("the secret options are really read by the code, and the list of non-secrets has no stale entry", () => {
		for (const flag of registered()) expect(found.has(flag), `${flag} is registered but not used by any source`).toBe(true);
		for (const [flag, reason] of Object.entries(NOT_A_SECRET)) {
			expect(found.has(flag), `${flag} is listed as no secret but no source uses it: drop it`).toBe(true);
			expect(reason.length).toBeGreaterThan(20);
			expect(registered().has(flag)).toBe(false);
		}
	});

	test("a secret option is never one that must be given a value in the command line", () => {
		for (const action of FACTORY_ACTIONS) {
			for (const flag of FACTORY_SECRET_FLAGS[action]) expect(FACTORY_VALUE_FLAGS[action]).not.toContain(flag);
		}
	});

	test("each secret option is accepted with no value, with a value (a warning follows), and only once", () => {
		for (const action of FACTORY_ACTIONS) {
			for (const flag of FACTORY_SECRET_FLAGS[action]) {
				expect(factoryArgumentsValid(action, [flag]), `${action} ${flag}`).toBe(true);
				expect(factoryArgumentsValid(action, [flag, "a-value"]), `${action} ${flag} value`).toBe(true);
				expect(factoryArgumentsValid(action, [flag, "a-value", flag]), `${action} ${flag} twice`).toBe(false);
				expect(factoryArgumentsValid(action, [flag, ""]), `${action} ${flag} empty`).toBe(false);
			}
		}
	});

	test("the usage texts show a secret only as an optional value of a registered option, in every language", async () => {
		const lines: string[] = [];
		await runCli(["help"], (line) => lines.push(line), createMemoryRuntime().runtime);
		const usage = [...(JSON.parse(lines[0]!) as { usage: string[] }).usage, messagesFor("en").factory.usage(), messagesFor("ru").factory.usage()];
		const secretPlaceholder = (text: string): boolean => text.split(/[^\p{L}]+/u).some((word) => SECRET_WORDS.has(word.toLowerCase()) || word.toLowerCase() === "\u043a\u043e\u0434");
		for (const text of usage) {
			for (const match of text.matchAll(/(?:(--[a-z][a-z0-9-]*)\s+)?(\[?)<([^>]+)>/gu)) {
				const [, flag, optional, placeholder] = match;
				if (!secretPlaceholder(placeholder!)) continue;
				expect(flag !== undefined && registered().has(flag), `a secret <${placeholder}> in the usage must follow a registered secret option: ${text}`).toBe(true);
				expect(optional, `the secret value of ${flag} is optional in the usage`).toBe("[");
			}
		}
	});
});
