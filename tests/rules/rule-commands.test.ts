// The rules agents read name the command `raf`; `rig` stays only as a compatibility shim on the machine, never in the text.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

import { createFileSystem } from "../../src/commands/real-runtime.js";
import { loadFeatures } from "../../src/feature-graph.js";
import { messagesFor } from "../../src/messages.js";
import { assembleRules } from "../../src/rules/assemble-rules.js";

const MESSAGES = messagesFor("en");
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
// `rig:begin` and `rig:end` are the marks of the managed block inside AGENTS.md; they are file format, not a command.
const RIG_COMMAND = /\brig (session|apply|install|update|check|feature|status|exec|language|info|factory|terminal)\b/;
const RIG_PRODUCT_WORD = /\brig\b(?!:(begin|end))/;

const shippedRuleChunks = async (): Promise<Array<{ owner: string; target: "shared" | "claude"; text: string }>> => {
	const loaded = await loadFeatures(createFileSystem(MESSAGES), REPOSITORY_ROOT.replace(/[\\/]+$/, ""), MESSAGES);
	if (!loaded.ok) throw new Error(loaded.error);
	return loaded.value.flatMap((feature) => feature.rules.map((rule) => {
		const directory = feature.name === "base" ? join(REPOSITORY_ROOT, "base") : join(REPOSITORY_ROOT, "features", feature.name);
		return { owner: feature.name, target: rule.target, text: readFileSync(join(directory, ...rule.path.split("/")), "utf8") };
	}));
};

describe("shipped rule texts speak raf", () => {
	test("no chunk tells an agent to run a `rig` command or names the product rig", async () => {
		const offenders: string[] = [];
		for (const chunk of await shippedRuleChunks()) {
			for (const line of chunk.text.split("\n")) {
				if (RIG_COMMAND.test(line) || RIG_PRODUCT_WORD.test(line)) offenders.push(`${chunk.owner}: ${line.trim()}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	test("the generated CLAUDE.md shows `raf session run`, and the Telegram chunk is part of it", async () => {
		const chunks = await shippedRuleChunks();
		const assembled = assembleRules(chunks.map(({ target, text }) => ({ target, text })), { codex: "" });
		expect(assembled.claude).toContain("`raf session run <session id>`");
		expect(assembled.claude).not.toMatch(RIG_COMMAND);
	});
});
