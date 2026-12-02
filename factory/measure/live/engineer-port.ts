// The REAL chief engineer port of the live driver: runs C1 to C4 call the control component's bounded steps, AskChiefEngineer for a
// right request and AnswerBlock for a BLOCKED task (control/activities/chief-engineer.ts, answer-block.ts), over the wiring
// control/engineer-wiring.ts builds from this machine's worker.json (the Claude adapter). Each call of those steps is one bounded
// piece of an engineer run and is repeated with the same key until the run answers, exactly as the Control Worker does; the port times
// each call as one step: the first call that leaves the run pending is `start`, the next pending ones are `status`, the call that ends
// is `collect` (when the run ended inside the first call, that one call is the only step, `collect`, and it holds the start too).
// The model is the argument of the run (`--engineer-model`), put over the wiring's. Nothing here is a mock: a test passes the fake
// adapter in the wiring (tests/fake-engineer-adapter.ts), the real composition (compose.ts) passes the Claude one.
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import type { AskChiefEngineerWiring } from "../../control/activities/engineer-run.ts";
import { AnswerBlock } from "../../control/activities/answer-block.ts";
import { AskChiefEngineer } from "../../control/activities/chief-engineer.ts";
import type { Repo } from "../../db/repo/index.ts";
import { secondsBetween, type LiveClock } from "./clock.ts";
import type { CollectedRun, UsageReport } from "../../adapters/api.ts";
import { OVERRUN_GRACE_SECONDS, POLL_INTERVAL_MS, summarizeUsage } from "./driver.ts";
import type { EngineerFixtures } from "./engineer-fixtures.ts";
import type { EngineerPort, EngineerRunReport, EngineerStepTiming, UsageSummary } from "./types.ts";

export interface EngineerPortDeps {
	readonly repo: Repo;
	readonly db: PostgresJsDatabase<any>;
	/** The adapter, time limit and scratch folder of the engineer's runs; its `model` is replaced by the run's argument. */
	readonly wiring: AskChiefEngineerWiring;
	readonly fixtures: EngineerFixtures;
	readonly clock: LiveClock;
	/** Pause between two calls of a pending run; default POLL_INTERVAL_MS (the worker's monitor pace). */
	readonly pollMs?: number;
}

export const ENGINEER_NOT_WIRED_MESSAGE = "the engineer port is not wired: no engineer model and database were given (the engineer runs are left out with --without-engineer)";

const refuse = async (): Promise<never> => {
	throw new Error(ENGINEER_NOT_WIRED_MESSAGE);
};

/** The port of a composition that was given no engineer: the driver refuses the engineer runs before it spends anything. */
export const notWiredYet: EngineerPort = { wired: false, askRightRequest: refuse, answerBlock: refuse };

/** What one bounded call answered, reduced to what the port needs. */
type Answer = { readonly kind: "pending" } | { readonly kind: "answered" } | { readonly kind: "stopped"; readonly why: string };

export function createEngineerPort(deps: EngineerPortDeps): EngineerPort {
	const pollMs = deps.pollMs ?? POLL_INTERVAL_MS;
	// A run may take its own time limit plus the grace the driver gives any run before it calls it overrun; chosen with the driver's rule.
	const maxRounds = Math.ceil(((deps.wiring.maxSeconds + OVERRUN_GRACE_SECONDS) * 1000) / pollMs) + 1;

	const drive = async (step: (wiring: AskChiefEngineerWiring) => Promise<Answer>, model: string): Promise<EngineerRunReport> => {
		// Usage comes from the same place as for the other roles: the UsageReport of adapter.collectResult. The engineer activities do not
		// hand it back, so the adapter of this run's wiring is watched; the report of the last collectResult is the run's usage.
		let reported: UsageReport | null = null;
		const watched = new Proxy(deps.wiring.adapter, {
			get: (target, property) => {
				const member = Reflect.get(target, property, target) as unknown;
				if (property !== "collectResult" || typeof member !== "function") return typeof member === "function" ? member.bind(target) : member;
				return async (...args: unknown[]) => {
					const collected = (await member.apply(target, args)) as CollectedRun;
					reported = collected.usage;
					return collected;
				};
			},
		});
		const wiring: AskChiefEngineerWiring = { ...deps.wiring, adapter: watched, model };
		const usageOf = (): UsageSummary | null => (reported === null ? null : summarizeUsage(reported));
		const steps: EngineerStepTiming[] = [];
		for (let round = 0; round < maxRounds; round += 1) {
			const before = deps.clock.nowMs();
			let answer: Answer;
			try {
				answer = await step(wiring);
			} catch (error) {
				steps.push({ kind: "collect", seconds: secondsBetween(before, deps.clock.nowMs()), ok: false });
				return { steps, outcome: null, usage: usageOf(), failure: `the engineer step threw: ${error instanceof Error ? error.message : String(error)}` };
			}
			const seconds = secondsBetween(before, deps.clock.nowMs());
			if (answer.kind === "pending") {
				steps.push({ kind: round === 0 ? "start" : "status", seconds, ok: true });
				await deps.clock.sleep(pollMs);
				continue;
			}
			steps.push({ kind: "collect", seconds, ok: answer.kind === "answered" });
			return answer.kind === "answered"
				? { steps, outcome: "answered", usage: usageOf() }
				: { steps, outcome: null, usage: usageOf(), failure: `the engineer gave no answer: ${answer.why}` };
		}
		return { steps, outcome: null, usage: usageOf(), failure: `the engineer run did not end within ${deps.wiring.maxSeconds} s plus ${OVERRUN_GRACE_SECONDS} s` };
	};

	return {
		wired: true,
		askRightRequest: async (model) => {
			const requestId = await deps.fixtures.rightRequest();
			return drive(async (wiring) => {
				const result = await AskChiefEngineer(deps.repo, deps.db, wiring, { requestId }, new Date());
				if (result.outcome === "pending") return { kind: "pending" };
				return result.outcome === "answered" ? { kind: "answered" } : { kind: "stopped", why: result.reason };
			}, model);
		},
		answerBlock: async (model) => {
			const taskId = await deps.fixtures.blockedTask();
			return drive(async (wiring) => {
				const result = await AnswerBlock(deps.repo, deps.db, wiring, { taskId }, new Date());
				if (result.outcome === "pending") return { kind: "pending" };
				if (result.outcome === "answered") return { kind: "answered" };
				return { kind: "stopped", why: result.reason };
			}, model);
		},
	};
}
