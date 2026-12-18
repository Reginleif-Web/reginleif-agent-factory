// The answer of every run role is promised in three places: the instruction the adapter writes into the agent's task file, the
// prompt of the role, and the parser that reads the final message back. contracts/role-answers.ts holds one schema per role and the
// first and last are made from it; this file is the check that they stay one thing, with golden samples written by hand (not made
// from the schemas, so a change of a schema that nobody meant shows here). It also replays the real final messages of the live
// run of 2 Dec (fixtures/live-final-messages.json) through the parsers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { StartInputSchema } from "../adapters/api.ts";
import { fromFinalMessage } from "../adapters/claude/outcome.ts";
import { taskDocument as claudeDocument } from "../adapters/claude/launch.ts";
import { extractJsonObject, parseStream } from "../adapters/claude/stream.ts";
import { taskDocument as codexDocument } from "../adapters/codex/launch.ts";
import { buildCodexProfile } from "../adapters/codex/profile.ts";
import { MACHINE_CONTRACTS } from "../contracts/machine-activities.ts";
import { answerInstructions, QuestionAnswer, ROLE_ANSWERS, RightDecision } from "../contracts/role-answers.ts";
import { ENGINEER_RUN_ROLES, MACHINE_RUN_ROLES, RUN_ROLES, type RunRole } from "../contracts/run-roles.ts";
import { runBriefRoles } from "../contracts/schemas/run-brief.ts";
import { buildBlockPrompt } from "../rights/block-answers.ts";
import { blockSaidOf, engineerChoices } from "../rights/blocks.ts";
import { buildEngineerPrompt, engineerAnswerOf } from "../rights/chief-engineer.ts";
const live = JSON.parse(readFileSync(new URL("./fixtures/live-final-messages.json", import.meta.url), "utf8")) as Record<string, { role: string; text: string }>;

// ------------------------------------------------------------------------------------------------ golden facts, by hand

const REPORT_FIELDS = ["actions", "changedFiles", "commits", "testResults", "artifacts", "problems", "uncheckedScenarios", "requirementDeviations", "finalStatus"];
/** The top-level fields of each role's answer; `?` marks an optional one. */
const GOLDEN_FIELDS: Readonly<Record<RunRole, readonly string[]>> = {
	implement: [...REPORT_FIELDS, "findingAnswers?"],
	plan: [...REPORT_FIELDS, "proposals"],
	review: ["verdict", "findings"],
	settle: ["outcomes"],
	generate: ["text", "artifacts", "problems", "finalStatus"],
	decide_right: ["answer", "clause_id", "reason", "right?", "scope?"],
	decide_block: ["choice?", "answer?", "reason", "clause_ids?", "operation?"],
};

const report = { actions: ["did it"], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done" };
const proposals = [{ id: "c1", title: "Child", requirements: "Do a thing", covers: ["r1"] }];
/** A valid final answer of each role, and the outcome status it stands for. */
const SAMPLES: Readonly<Record<RunRole, { readonly answer: unknown; readonly status: string }>> = {
	implement: { answer: report, status: "collected" },
	plan: { answer: { ...report, proposals }, status: "collected" },
	review: { answer: { verdict: "fail", findings: [{ key: "f1", kind: "defect", text: "Off by one." }] }, status: "review" },
	settle: { answer: { outcomes: [{ key: "f1", outcome: "confirmed", reason: "reproduced" }] }, status: "settled" },
	generate: { answer: { text: "A short generated text.", artifacts: [{ kind: "image", path: "out/1.png", hash: "sha256-a" }], problems: [], finalStatus: "done" }, status: "collected" },
	decide_right: { answer: { answer: "refuse", reason: "no clause covers it" }, status: "decision" },
	decide_block: { answer: { choice: "retry", reason: "the fault was a lost link" }, status: "decision" },
};

// ------------------------------------------------------------------------------------------------ the drift check

const fenced = (value: unknown): string => `Done.\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;
const shapeOf = (text: string): string => /```text\n([\s\S]*?)\n```/u.exec(text)?.[1] ?? "";
/** The top-level field names of the first shape block of an instruction, `?` kept for an optional one. */
const fieldsOf = (text: string): string[] => [...new Set([...shapeOf(text).matchAll(/^ {2}"([A-Za-z_]+)"(\??):/gmu)].map((match) => `${match[1]}${match[2]}`))];

/**
 * What an instruction text says that the contract does not, for a role: its fields against the golden list, and whether the
 * golden answer is accepted by the parser the adapters use. Empty when the text and the parser tell the same thing.
 */
function drift(role: RunRole, instruction: string): string[] {
	const found = fieldsOf(instruction);
	const issues: string[] = [];
	for (const name of GOLDEN_FIELDS[role]) if (!found.includes(name)) issues.push(`the instruction does not state ${name}`);
	for (const name of found) if (!GOLDEN_FIELDS[role].includes(name)) issues.push(`the instruction states ${name}, which the contract does not have`);
	const sample = SAMPLES[role];
	const outcome = fromFinalMessage(role, fenced(sample.answer), "session-1");
	if (outcome.status !== sample.status) issues.push(`the parser reads the golden answer as ${outcome.status}, not ${sample.status}`);
	return issues;
}

const claudeFinish = (role: RunRole): string => claudeDocument(role, "TASK TEXT", []);
const codexFinish = (role: RunRole): string => codexDocument(role, "TASK TEXT", buildCodexProfile({ role, rights: [] }).profile);

test("every role has a row in the registry, in the vocabulary, and the lists that name roles agree with it", () => {
	assert.deepEqual([...RUN_ROLES], [...MACHINE_RUN_ROLES, ...ENGINEER_RUN_ROLES]);
	assert.deepEqual(Object.keys(ROLE_ANSWERS).sort(), [...RUN_ROLES].sort());
	assert.deepEqual(Object.keys(GOLDEN_FIELDS).sort(), [...RUN_ROLES].sort());
	assert.deepEqual(StartInputSchema.shape.role.options, [...RUN_ROLES]);
	// the machine contract names the machine roles only: the chief engineer's runs never cross it
	assert.deepEqual(MACHINE_CONTRACTS.StartAgentExecution.input.shape.role.options, [...MACHINE_RUN_ROLES]);
	assert.deepEqual([...runBriefRoles], [...MACHINE_RUN_ROLES]);
});

for (const role of RUN_ROLES) {
	test(`${role}: the instruction, both adapters' task files and the parser tell the same`, () => {
		assert.deepEqual(drift(role, answerInstructions(role)), []);
		// both adapters write the very same instruction, once, and put the task after it
		for (const document of [claudeFinish(role), codexFinish(role)]) {
			assert.ok(document.includes(answerInstructions(role)), "the task file carries the role's instruction as it is");
			assert.equal(document.split("## How to finish").length, 2);
			assert.ok(document.indexOf("## How to finish") < document.indexOf("TASK TEXT"));
			assert.deepEqual(drift(role, document), []);
			// a role that cannot ask is not shown the question shape: it would be a second shape for one answer
			assert.equal(document.includes('"status": "question"'), ROLE_ANSWERS[role].question);
		}
	});

	test(`${role}: an answer of another role, or one with an unknown field, is a schema finding`, () => {
		for (const other of RUN_ROLES) {
			if (other === role) continue;
			const outcome = fromFinalMessage(role, fenced(SAMPLES[other].answer), "session-1");
			// two roles may accept the same object (an implementer's report is no planner's, but a block answer may look like another)
			if (outcome.status !== "schemaFinding") assert.equal(outcome.status, SAMPLES[role].status, `${role} read the answer of ${other} as ${outcome.status}`);
		}
		const withExtra = fromFinalMessage(role, fenced({ ...(SAMPLES[role].answer as object), unknownField: 1 }), "session-1");
		assert.equal(withExtra.status, "schemaFinding");
	});
}

test("the drift check fails when an instruction names a field the contract does not, or leaves one out (mutation)", () => {
	for (const role of RUN_ROLES) {
		const text = answerInstructions(role);
		const first = fieldsOf(text)[0]!.replace("?", "");
		const renamed = text.replace(`"${first}"`, `"${first}Renamed"`);
		assert.notDeepEqual(drift(role, renamed), [], `${role}: a renamed field must be found`);
		const dropped = text.split("\n").filter((line) => !line.startsWith(`  "${first}"`)).join("\n");
		assert.notDeepEqual(drift(role, dropped), [], `${role}: a dropped field must be found`);
		// a text that states no shape at all is found too
		assert.notDeepEqual(drift(role, "Your last message is the answer."), []);
	}
});

test("the prompts of the chief engineer state no shape of their own: the role's instruction is the only one", () => {
	const request = buildEngineerPrompt({ request: { action: "read", target: "doc", conditions: null, reason: "r", tried: "t" }, task: { title: "t" }, role: null, clauses: [] });
	const prompts = [request];
	for (const [kind, choices] of Object.entries(engineerChoices)) {
		const prompt = buildBlockPrompt({ block: { kind: kind as never, reason: "r", choices }, task: { title: null, description: null, requirements: null, acceptanceCriteria: null }, clauses: [] });
		prompts.push(prompt);
		for (const choice of choices) assert.ok(prompt.includes(choice), `the prompt of ${kind} names the choice ${choice}`);
	}
	for (const prompt of prompts) {
		const rules = prompt.slice(0, prompt.indexOf("<DATA>"));
		assert.ok(rules.includes("How to finish"), "the prompt points to the instruction of the role");
		assert.equal(/^\s*[{[]/mu.test(rules), false, "no line of the rules is a JSON shape");
		assert.equal(/"(answer|choice|clause_id|clause_ids|reason)"\s*:/u.test(rules), false);
	}
});

test("the chief engineer's decision: the role's schema, the adapter and the code that reads it accept the same objects", () => {
	const grant = { answer: "grant", clause_id: " ABC ", reason: "covered" };
	const right = fromFinalMessage("decide_right", fenced(grant), null);
	assert.deepEqual(right, { status: "decision", decision: grant });
	assert.deepEqual(engineerAnswerOf((right as { decision: unknown }).decision), { answer: "grant", clauseId: "abc", reason: "covered" });
	assert.deepEqual(engineerAnswerOf({ answer: "call_owner", reason: "needs a person" }), { answer: "call_owner", reason: "needs a person" });
	// The width of a grant (governance.md "The width of a grant"): one of three, optional, and only on a grant.
	const wide = { answer: "grant", clause_id: "abc", reason: "covered", scope: "command" };
	assert.deepEqual(fromFinalMessage("decide_right", fenced(wide), null), { status: "decision", decision: wide });
	assert.deepEqual(engineerAnswerOf(wide), { answer: "grant", clauseId: "abc", reason: "covered", scope: "command" });
	for (const bad of [{ ...wide, scope: "all" }, { ...wide, scope: 1 }, { answer: "refuse", reason: "no", scope: "tool" }]) assert.equal(fromFinalMessage("decide_right", fenced(bad), null).status, "schemaFinding", JSON.stringify(bad));
	for (const bad of [{ answer: "grant", reason: "no clause" }, { answer: "maybe", reason: "x" }, { answer: "refuse" }, { answer: "refuse", reason: "x", extra: 1 }, { choice: "retry", reason: "r" }]) {
		assert.equal(RightDecision.safeParse(bad).success, false, JSON.stringify(bad));
		assert.equal(fromFinalMessage("decide_right", fenced(bad), null).status, "schemaFinding", JSON.stringify(bad));
		assert.equal(engineerAnswerOf(bad), undefined);
	}
	const block = { choice: "retry", reason: "r", clause_ids: ["A", "a"] };
	assert.deepEqual(blockSaidOf((fromFinalMessage("decide_block", fenced(block), null) as { decision: unknown }).decision), { choice: "retry", reason: "r", clauseIds: ["a"] });
	// an engineer has no tools to open an inquiry: a question object is not an answer of its role
	const question = { status: "question", question: "Which one?", inquiryId: "i1", tokenId: "t1" };
	assert.equal(QuestionAnswer.safeParse(question).success, true);
	assert.equal(fromFinalMessage("decide_block", fenced(question), "session-1").status, "schemaFinding");
	assert.equal(fromFinalMessage("implement", fenced(question), "session-1").status, "question");
	// a final message with no decision in it
	assert.equal(fromFinalMessage("decide_right", "I think you should grant it.", null).status, "schemaFinding");
	assert.equal(fromFinalMessage("decide_block", "", null).status, "schemaFinding");
});

test("a generate run's answer is the generated text and the files it made; it reaches the workflow as a collected report with `generatedText`", () => {
	const outcome = fromFinalMessage("generate", fenced(SAMPLES.generate.answer), null);
	assert.equal(outcome.status, "collected");
	assert.equal(outcome.status === "collected" && outcome.report.generatedText, "A short generated text.");
	assert.deepEqual(outcome.status === "collected" && outcome.report.artifacts, [{ kind: "image", path: "out/1.png", hash: "sha256-a" }]);
	// the text may be empty (an image run), but a missing text, an unknown status and a report-shaped answer are findings
	const noText = fromFinalMessage("generate", fenced({ text: "", artifacts: [], problems: [], finalStatus: "failed" }), null);
	assert.equal(noText.status, "collected");
	for (const bad of [{ artifacts: [], problems: [], finalStatus: "done" }, { text: "x", artifacts: [], problems: [], finalStatus: "ok" }, report]) {
		assert.equal(fromFinalMessage("generate", fenced(bad), null).status, "schemaFinding", JSON.stringify(bad));
	}
	// only a generate run fills `generatedText`: the implementer's and the planner's answers do not state it
	assert.equal(fromFinalMessage("implement", fenced({ ...report, generatedText: "x" }), null).status, "schemaFinding");
	assert.equal(fromFinalMessage("plan", fenced({ ...report, proposals, generatedText: "x" }), null).status, "schemaFinding");
});

test("the planner's report states its proposals: none, or an empty list, is a finding with the reason", () => {
	const none = fromFinalMessage("plan", fenced(report), null);
	assert.equal(none.status, "schemaFinding");
	const empty = fromFinalMessage("plan", fenced({ ...report, proposals: [] }), null);
	assert.ok(empty.status === "schemaFinding" && empty.findings.some((finding) => finding.includes("at least one child task")));
	// an implementer proposes no child tasks, a planner answers no findings
	assert.equal(fromFinalMessage("implement", fenced({ ...report, proposals }), null).status, "schemaFinding");
	assert.equal(fromFinalMessage("plan", fenced({ ...report, proposals, findingAnswers: [] }), null).status, "schemaFinding");
});

// ------------------------------------------------------------------------------------------------ the extraction rule

test("extractJsonObject: the documented rule, step by step", () => {
	// 1: the last fenced block that is an object, text around it ignored
	assert.deepEqual(extractJsonObject('Text before.\n```json\n{"a":1}\n```\nText after.'), { a: 1 });
	assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```\nsecond\n```json\n{"a":2}\n```'), { a: 2 });
	assert.deepEqual(extractJsonObject('```\n{"a":3}\n```'), { a: 3 });
	// a last block that is no JSON object (a shell block after the answer) is skipped, the earlier object counts
	assert.deepEqual(extractJsonObject('```json\n{"a":4}\n```\nrun:\n```bash\nls\n```'), { a: 4 });
	assert.deepEqual(extractJsonObject('```json\n[1,2]\n```\n```json\n{"a":5}\n```'), { a: 5 });
	// 2: the whole message
	assert.deepEqual(extractJsonObject('  {"a":6}\n'), { a: 6 });
	// 3: from the first brace to the last
	assert.deepEqual(extractJsonObject('The answer: {"a":7} and that is all.'), { a: 7 });
	// no object: an array, a bare value, two bare objects, nothing
	assert.equal(extractJsonObject("[1,2]"), null);
	assert.equal(extractJsonObject("42"), null);
	assert.equal(extractJsonObject('{"a":1} then {"a":2}'), null);
	assert.equal(extractJsonObject("no json here"), null);
});

// ------------------------------------------------------------------------------------------------ the live run of 2 Dec

type Saved = { readonly role: string; readonly text: string };
const saved = (name: string): Saved => live[name]!;
const replay = (name: string) => fromFinalMessage(saved(name).role as RunRole, saved(name).text, "session-1");

test("live replay: the runs that passed pass, the same way", () => {
	assert.equal(replay("I1").status, "collected");
	assert.equal(replay("R1").status, "review");
	assert.equal(replay("R2").status, "review");
	assert.equal(replay("S1").status, "settled");
});

test("live replay: I2 and I3 (implementer, blocked by a refused write) are collected: an empty logRef on a not_run check is absent", () => {
	// The agent reported an honest failed run, with a check that did not run and an empty log reference.
	for (const name of ["I2", "I3"]) {
		const outcome = replay(name);
		assert.ok(outcome.status === "collected" && outcome.report.finalStatus === "failed", name);
		assert.deepEqual(outcome.report.testResults.map((entry) => [entry.status, "logRef" in entry]), [["not_run", false]]);
	}
});

test("logRef: absent (or empty) for a not_run check, required and not empty for a check that ran; the instruction says so", () => {
	const withCheck = (check: Record<string, unknown>) => fromFinalMessage("implement", fenced({ ...report, testResults: [{ checkId: "unit", command: "node --test", exitCode: 1, ...check }] }), null);
	assert.equal(withCheck({ status: "not_run" }).status, "collected");
	assert.equal(withCheck({ status: "not_run", logRef: "" }).status, "collected");
	assert.equal(withCheck({ status: "not_run", logRef: "the tool is missing" }).status, "collected");
	for (const status of ["passed", "failed"]) {
		for (const logRef of [undefined, ""]) {
			const outcome = withCheck({ status, ...(logRef === undefined ? {} : { logRef }) });
			assert.ok(outcome.status === "schemaFinding" && outcome.findings.some((finding) => finding.startsWith("testResults.0.logRef")), `${status} ${String(logRef)}`);
		}
		assert.equal(withCheck({ status, logRef: "logs/unit.txt" }).status, "collected");
	}
	// the generated instruction states the rule: the field is optional and its description names both cases
	const text = answerInstructions("implement");
	assert.ok(/"logRef"\?: string/u.test(text));
	assert.ok(text.includes('leave it out when status is "not_run"'));
});

test("live replay: P1 (planner) put a sentence where the list of test results goes: a finding that names the field", () => {
	const outcome = replay("P1");
	assert.ok(outcome.status === "schemaFinding");
	assert.deepEqual(outcome.findings, ["testResults: Invalid input: expected array, received string"]);
	// with the list as the instruction states it, the same plan is a plan of two child tasks
	const fixed = { ...(extractJsonObject(saved("P1").text) as object), testResults: [] };
	const again = fromFinalMessage("plan", fenced(fixed), null);
	assert.ok(again.status === "collected" && again.report.proposals?.length === 2);
	assert.deepEqual(again.report.proposals?.[1]?.dependsOn, ["calc-addition"]);
});

test("live replay: C1 (chief engineer) was given a planner's report shape and nested its decision in it; its decision is valid for its own role", () => {
	// The saved final message answered the old, contradictory task file (a decision in the prompt, a planner's report in the
	// adapter's rules). Read as a decision it is refused: it is not one. Its content, the decision it chose, is a valid grant.
	const outcome = replay("C1");
	assert.ok(outcome.status === "schemaFinding");
	const old = extractJsonObject(saved("C1").text) as { artifacts: { decision: unknown }[] };
	assert.equal(RightDecision.safeParse(old.artifacts[0]!.decision).success, true);
	const asked = fromFinalMessage("decide_right", fenced(old.artifacts[0]!.decision), null);
	assert.ok(asked.status === "decision");
	assert.deepEqual(engineerAnswerOf(asked.decision), { answer: "grant", clauseId: "11feed00-0000-4000-8000-000000000005", reason: (old.artifacts[0]!.decision as { reason: string }).reason });
});

test("live replay: the fixtures are the final messages of the stream, read the way the adapter reads them", () => {
	const stream = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: saved("R1").text, session_id: "s" });
	assert.equal(parseStream(stream, true).result?.text, saved("R1").text);
});
