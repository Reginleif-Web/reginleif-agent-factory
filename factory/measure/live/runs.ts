// The 12 live runs of the measurement package as data (measurement plan section 4, conditions in section 5). Nothing here starts
// anything. Every prompt is an invented tiny task, with no private data in it. The seconds and the model alias below are chosen,
// not measured: they only bound a run, they feed no setting.
import type { StartInput } from "../../adapters/api.ts";
import type { RunSpec } from "./types.ts";

/** Model alias of every role but the chief engineer: the cheapest model (plan section 4). The machine's `claude.allowedModels` must list it. Chosen, not measured. */
export const DEFAULT_HAIKU_MODEL = "haiku";

/** How long a stop-injected run (I4) runs before the stop order: about 20 s (plan section 4, row I4). */
export const STOP_AFTER_SECONDS = 20;

/** Per-run time limit handed to the adapter (`maxSeconds`): a tiny task ends in a minute or two; the cap only stops a runaway. Chosen, not measured. */
const IMPLEMENT_MAX_SECONDS = 600;
const OTHER_MAX_SECONDS = 300;

const TINY_TASK = "In this repository add a function add(a, b) to calc.js and export it, and add a test for it in calc.test.js. Then run the test with: node --test";
const LONGER_TASK = "In this repository add five small functions to calc.js (add, subtract, multiply, divide, square) and export them. Add a test for each in calc.test.js. After each function run: node --test";
const REVIEW_TASK = "Review the last commit of this repository (git diff HEAD~1). It adds add(a, b) to calc.js and a test. Report your findings as JSON: a verdict and a list of findings with a kind each.";
const SETTLE_TASK = "A reviewer found: add(a, b) in calc.js does not reject non-numbers (finding F1). The implementer answered: the function is meant for numbers only and the test covers numbers. Decide whether F1 stands: confirmed or dismissed, with a short reason.";
const PLAN_TASK = "Requirement: a calculator module needs addition, and a command line that prints the sum of two numbers. Split it into two proposals, each with a title, a goal and dependsOn (the command line depends on the addition).";
const RIGHT_REQUEST_TASK = "A worker asks for one right: run the command node --test in its worktree. Answer whether to grant it, with a one-line reason.";
const BLOCK_ANSWER_TASK = "A task is BLOCKED. The agent asked: should add(a, b) accept strings that look like numbers? Answer with a short decision the agent can follow.";

const IMPLEMENT_RIGHTS: StartInput["rights"] = [
	{ action: "tool", target: "Edit", conditions: null },
	{ action: "tool", target: "Write", conditions: null },
	{ action: "tool", target: "Bash", conditions: { commands: ["node --test", "git status", "git diff"] } },
];
const REVIEW_RIGHTS: StartInput["rights"] = [{ action: "tool", target: "Bash", conditions: { commands: ["git diff", "git log", "git show"] } }];
const NO_RIGHTS: StartInput["rights"] = [];

const implement = (id: string, title: string, prompt: string, stopAfterSeconds: number | null): RunSpec => ({
	id,
	role: "implement",
	title,
	prompt,
	modelFrom: "haiku",
	families: stopAfterSeconds === null ? ["StartAgentExecution", "MonitorExecution", "CollectResults"] : ["StartAgentExecution", "MonitorExecution", "StopExecution", "CollectResults"],
	stopAfterSeconds,
	seed: "base",
	maxSeconds: IMPLEMENT_MAX_SECONDS,
	rights: IMPLEMENT_RIGHTS,
	engineerStep: null,
});

const reviewer = (id: string, role: "review" | "settle", title: string, prompt: string): RunSpec => ({
	id,
	role,
	title,
	prompt,
	modelFrom: "haiku",
	families: ["StartAgentExecution", "MonitorExecution", "CollectResults"],
	stopAfterSeconds: null,
	seed: "implemented",
	maxSeconds: OTHER_MAX_SECONDS,
	rights: role === "review" ? REVIEW_RIGHTS : NO_RIGHTS,
	engineerStep: null,
});

const engineer = (id: string, step: "rightRequest" | "blockAnswer", title: string, prompt: string): RunSpec => ({
	id,
	role: "chief_engineer",
	title,
	prompt,
	modelFrom: "engineer",
	families: [step === "rightRequest" ? "AskChiefEngineer" : "AnswerBlock"],
	stopAfterSeconds: null,
	seed: "base",
	maxSeconds: OTHER_MAX_SECONDS,
	rights: NO_RIGHTS,
	engineerStep: step,
});

export const LIVE_RUNS: readonly RunSpec[] = [
	implement("I1", "implement: the tiny task", TINY_TASK, null),
	implement("I2", "implement: the tiny task", TINY_TASK, null),
	implement("I3", "implement: the tiny task", TINY_TASK, null),
	implement("I4", "implement: a longer task, stopped about 20 s in", LONGER_TASK, STOP_AFTER_SECONDS),
	reviewer("R1", "review", "review: the diff of the tiny task", REVIEW_TASK),
	reviewer("R2", "review", "review: the diff of the tiny task", REVIEW_TASK),
	reviewer("S1", "settle", "settle: a one-finding dispute", SETTLE_TASK),
	{
		id: "P1",
		role: "plan",
		title: "plan: split a 3-line requirement into two proposals",
		prompt: PLAN_TASK,
		modelFrom: "haiku",
		families: ["StartAgentExecution", "MonitorExecution", "CollectResults"],
		stopAfterSeconds: null,
		seed: "base",
		maxSeconds: OTHER_MAX_SECONDS,
		rights: NO_RIGHTS,
		engineerStep: null,
	},
	engineer("C1", "rightRequest", "chief engineer: a right request", RIGHT_REQUEST_TASK),
	engineer("C2", "rightRequest", "chief engineer: a right request", RIGHT_REQUEST_TASK),
	engineer("C3", "blockAnswer", "chief engineer: a block answer", BLOCK_ANSWER_TASK),
	engineer("C4", "blockAnswer", "chief engineer: a block answer", BLOCK_ANSWER_TASK),
];

export const RUN_IDS: readonly string[] = LIVE_RUNS.map((run) => run.id);

/** The runs named by `ids` (all when `ids` is null), in the order of the data; throws on an unknown id. */
export function selectRuns(ids: readonly string[] | null, withoutEngineer = false): RunSpec[] {
	if (ids !== null) {
		const unknown = ids.filter((id) => !RUN_IDS.includes(id));
		if (unknown.length > 0) throw new Error(`unknown run id: ${unknown.join(", ")} (known: ${RUN_IDS.join(", ")})`);
	}
	return LIVE_RUNS.filter((run) => (ids === null || ids.includes(run.id)) && !(withoutEngineer && run.role === "chief_engineer"));
}
