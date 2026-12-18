// What the final message of each run role must be, in one place. Three things used to say it separately: the instruction the
// adapter writes into the agent's task file, the prompt of the role (the chief engineer's own prompts), and the parser that reads
// the final message back. They drifted (a planner-shaped report demanded of the chief engineer whose prompt asked for a decision),
// and a run ended in a schema finding that no instruction could have prevented.
//
// Now each role has one schema here. The instruction the agent reads (`answerInstructions`) is generated from it
// (`answer-shape.ts`), and the outcome parser of both adapters reads the final message with the same schema
// (`adapters/claude/outcome.ts` `fromFinalMessage`). A role's prompt states no shape of its own. tests/role-answers.test.ts
// holds the drift check: it fails when an instruction, a prompt or a parser says something the schema does not.
//
// Extraction (the exact rule, `adapters/claude/stream.ts` `extractJsonObject`): the answer is the JSON object of the last
// message; it is found as the last fenced block that parses to an object, else the whole message when it is one, else the text
// between the first `{` and the last `}`. Text around the object is ignored; an array or a bare value is no answer.
import { z } from "zod";

import { NOTATION, renderShape } from "./answer-shape.ts";
import { GRANT_SCOPES } from "./grant-scopes.ts";
import { AgentReport, CollectOutcome, ReviewFinding, RunUsage } from "./machine-activities.ts";
import type { RunRole } from "./run-roles.ts";

// ---------------------------------------------------------------------------------------------------------------------
// The machine roles.

/** An implementer's report: the report of spec 10.1; only a planner proposes child tasks. */
export const ImplementReport = AgentReport.omit({ proposals: true, generatedText: true });

/** A planner's report: the report fields, and the child tasks it proposes, at least one. It answers no findings. */
export const PlanReport = AgentReport.omit({ findingAnswers: true, proposals: true, generatedText: true }).extend({
	proposals: z.array(AgentReport.shape.proposals.unwrap().element).min(1, "a planner run must propose at least one child task").describe("one entry per child task"),
});

/**
 * A generate run's answer: the text it generated and the files it made. The owner accepts the result (a generation task has no
 * second review by a model), so it states only what was made and what went wrong; it reaches the workflow as a collected report whose
 * `generatedText` holds the text (`adapters/claude/outcome.ts`).
 */
export const GenerateReport = AgentReport.pick({ artifacts: true, problems: true, finalStatus: true }).extend({
	text: z.string().describe("the text you generated, whole; an empty string when the task asks for files only"),
});

export const ReviewReport =z.strictObject({
	verdict: z.enum(["pass", "fail", "inconclusive"]).describe('"pass": nothing blocks; "fail": a defect or a needed requirement change; "inconclusive": you could not judge, say why in a finding'),
	findings: z.array(ReviewFinding).describe("every finding, a suggestion included; an empty list when there is none"),
});

export const SettleReport = z.strictObject({
	outcomes: z.array(z.strictObject({
		key: z.string().min(1).describe("the key of the finding, as the section gives it"),
		outcome: z.enum(["confirmed", "dismissed"]).describe('"confirmed": the reviewer is right; "dismissed": the implementer is'),
		reason: z.string(),
	})).describe('one entry for every finding of the section "Disputed findings to settle" of the task data'),
});

/** An agent that cannot go on without the owner's answer opens the inquiry (its instructions say how) and ends with this. */
export const QuestionAnswer = z.strictObject({
	status: z.literal("question"),
	question: z.string().min(1).describe("the question, in plain words"),
	inquiryId: z.string().min(1).describe("the id of the inquiry you opened"),
	tokenId: z.string().min(1).describe("the id of the token the inquiry gave you"),
});

// ---------------------------------------------------------------------------------------------------------------------
// The chief engineer's roles: one decision object, two kinds of question. Code checks every decision afterwards
// (rights/chief-engineer.ts, rights/blocks.ts); the model's answer is data.

const reason = (what: string) => z.string().min(1).max(2000).describe(what);

/** The decision on a right request: grant it with the clause that covers it, refuse it, or call the owner. */
export const RightDecision = z.discriminatedUnion("answer", [
	z.strictObject({
		answer: z.literal("grant"),
		clause_id: z.string().min(1).max(200).describe("the id of the one regulation clause (in DATA) that covers exactly this action"),
		reason: reason("why the clause covers the request"),
		right: z.strictObject({ action: z.string(), target: z.string(), conditions: z.unknown() }).optional().describe("leave it out: the grant is made from the request itself; if you give it, it must be the request exactly, or the grant is refused"),
		scope: z.enum(GRANT_SCOPES).optional().describe("how wide the grant is, as the prompt explains; leave it out for exact. Code makes it exact for any call it judges dangerous or cannot read, whatever you say"),
	}),
	z.strictObject({ answer: z.literal("refuse"), reason: reason("why the request is refused; with no covering clause, refuse") }),
	z.strictObject({ answer: z.literal("call_owner"), reason: reason("why the owner must decide") }),
]);

/** The decision on a blocked task: a choice of the block's kind, or text for the waiting agent, or a call to the owner. */
export const BlockDecision = z.strictObject({
	choice: z.string().min(1).max(100).optional().describe('one of block.choices in DATA, or "call_owner" to hand the block to the owner; leave it out when block.choices is empty'),
	answer: z.string().min(1).max(8000).optional().describe("the answer addressed to the agent or the planner that is waiting; required when block.choices is empty (then give no choice), optional text beside a choice otherwise"),
	reason: reason("why"),
	clause_ids: z.array(z.string().min(1).max(200)).max(20).optional().describe("ids of the regulation clauses (in DATA) you relied on"),
	operation: z.strictObject({ action: z.string().min(1).max(200), target: z.string().max(500) }).optional().describe("only when your answer would let the agent do one of the operations of the owner's list given in the task data: what it would do and on what; code hands such an answer to the owner"),
});

// ---------------------------------------------------------------------------------------------------------------------
// The registry: one row per role.

export interface RoleAnswerSpec {
	readonly schema: z.ZodType;
	/** What the last message is, one sentence; the shape follows it. */
	readonly lead: string;
	/** What the shape cannot say: rules about the content. */
	readonly rules: readonly string[];
	/** Whether the agent may end with a question to the owner instead of its answer (a run with tools can open an inquiry). */
	readonly question: boolean;
}

export const ROLE_ANSWERS = {
	implement: {
		schema: ImplementReport,
		lead: "Your last message is the report.",
		rules: [
			"Report a check as passed only if you ran it. Your claim about a test is never a result: the worker runs the checks itself.",
			'If the task data holds the section "Findings to answer", the report also has findingAnswers. Accept a finding and fix it, or dispute it with your reason.',
			'If the task data holds the section "Base changed", the branch your work is meant for moved on and your commits no longer merge onto it. The section names the commit (tip), the ref of your repository that holds it and the conflicting paths. In your own worktree merge that commit into your branch with git merge (never a rebase, a reset or a force push: your commits stay in the history), resolve the conflicting paths so that both your change and the change that came in keep their meaning, run the checks, and commit the merge. Do not switch branches.',
			"If you could not do the work (a tool or a write was refused, a requirement cannot be met), still end with this report: say so in problems and finalStatus. An honest report of a failed run is valid; no report is not.",
		],
		question: true,
	},
	plan: {
		schema: PlanReport,
		lead: "Your last message is the plan: the report fields of the implementer and the child tasks you propose.",
		rules: ["You change no files.", "testResults, commits, artifacts and changedFiles are empty lists for a planner unless you really made one."],
		question: true,
	},
	review: {
		schema: ReviewReport,
		lead: "Your last message is the review.",
		rules: [
			'Review the changes of your branch against the base ref given in the section "Base ref" of the task data.',
			"You change no files. A finding of kind defect blocks the task; a suggestion never does.",
		],
		question: true,
	},
	settle: {
		schema: SettleReport,
		lead: "Your last message is the settlement.",
		rules: ["Each disputed finding has the reviewer's finding and the implementer's reason for disputing it.", "You change no files."],
		question: true,
	},
	generate: {
		schema: GenerateReport,
		lead: "Your last message is the result of the generation.",
		rules: [
			"Put the generated text in text, whole and as the task asks for it, with no comment of your own around it.",
			"List a file you made in artifacts only if it exists; the worker checks its hash.",
			"If you could not generate what the task asks for, say so in problems and finalStatus. An honest report of a failed run is valid; no report is not.",
		],
		question: true,
	},
	decide_right: {
		schema: RightDecision,
		lead: "Your last message is your decision on the right request in the task data.",
		rules: ["You have no tools and change no files. The decision is the whole answer: no report, no other text is needed."],
		question: false,
	},
	decide_block: {
		schema: BlockDecision,
		lead: "Your last message is your answer to the block in the task data.",
		rules: ["You have no tools and change no files. The answer is the whole message: no report, no other text is needed."],
		question: false,
	},
} as const satisfies Record<RunRole, RoleAnswerSpec>;

/** The type a role's answer has once its schema accepted it. */
export type RoleAnswerOf<R extends RunRole> = z.output<(typeof ROLE_ANSWERS)[R]["schema"]>;

const FENCE = "```";

/** The instruction an agent reads about the shape of its last message. The same text goes into both adapters' task files. */
export function answerInstructions(role: RunRole): string {
	const spec: RoleAnswerSpec = ROLE_ANSWERS[role];
	return [
		spec.lead,
		"It is one JSON object, written as the last thing of your message in a " + FENCE + "json block (text before the block is allowed). Its shape:",
		FENCE + "text",
		renderShape(spec.schema),
		FENCE,
		NOTATION,
		...spec.rules,
	].join("\n");
}

/** The instruction for a question that replaces the answer; empty for a role that cannot ask (it has no tools to open an inquiry). */
export function questionInstructions(role: RunRole): string {
	const spec: RoleAnswerSpec = ROLE_ANSWERS[role];
	if (!spec.question) return "";
	return [
		"If you cannot go on without an answer of the owner, open the inquiry as your instructions say, then end with one JSON object in a " + FENCE + "json block instead of the answer. Its shape:",
		FENCE + "text",
		renderShape(QuestionAnswer),
		FENCE,
	].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// What an adapter's collectResult returns: the machine contract's outcomes, and the chief engineer's decision.

/** The outcome of a chief engineer role run: its decision object, as its role's schema accepted it. It never crosses the machine contract. */
export const DecisionOutcome = z.strictObject({ status: z.literal("decision"), decision: z.record(z.string(), z.unknown()), usage: RunUsage.optional() });

export const AdapterOutcome = z.union([CollectOutcome, DecisionOutcome]);
export type AdapterOutcomeValue = z.infer<typeof AdapterOutcome>;
