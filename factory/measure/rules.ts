// Derivation rules of the measurement harness, in ONE place (plan: p4-measure-plan.md section 2, approved by the lead):
// R-S-local, R-S-machine, R-S-live, R-C, R-Q, R-H, R-liveness, R-stop, R-derived-by-setting. The spec fixes no percentile,
// factor or floor, so every number below is a process choice from that plan; each result names its rule id, so a value
// written to the settings table carries its source. Pure module: no I/O, no clock. A missing sample set gives a "pending"
// result and an out-of-bounds or invalid input gives a "violation" result (never a clamp, never a throw); only programmer
// errors throw (an activity of the catalog without a rule, an unknown key, an empty array handed to a statistic).
//
// MeasuredInputs (all sample arrays are seconds unless the name says Ms):
//   factoryRoot            the factory root; artifacts.root = join(factoryRoot, "artifacts")
//   localS[activity]       busy-regime S samples of a local activity (T keys, n = 200 or 100); for AskQuestionGate these are
//                          the registry-search timings used for the DB margin of its derived S
//   localIdleS[activity]   idle samples, report only, never used by a rule
//   machineS[activity]     busy-regime S samples of the 8 test-program machine activities
//   beatGapS[activity]     gaps between two heartbeats of MonitorExecution / RunAutomatedChecks under load (n = 300)
//   livenessJitterS        arrival gap minus nominal of the worker heartbeat, measured at heartbeat 1 s, transferred to the
//                          production heartbeat (n = 300)
//   stopOrderS             order-to-confirmation per stop path (activityPath, heartbeatPath) and kill-and-verify time
//   restartToFirstPollS    worker restart to first poll (n = 10)
//   worker                 worker.json values: heartbeatMs, monitorPollMs, checkHeartbeatMs, checkTimeoutSeconds
//   gateTimeoutMs, gpuMaxSeconds, maxRunSecondsCeiling   settings the plan names as unset; absent = dependent keys pending
//   live                   optional live samples: AdapterStart (the real adapter's own start call, one part of StartAgentExecution),
//                          AskChiefEngineer, AnswerBlock (S) and chiefEngineerRunS (wall time of one chief engineer run). One sample of
//                          AskChiefEngineer / AnswerBlock is the duration of one call of the real activity (spawns of raf and claude
//                          included), taken under the machine's working load.
// A measured S times the WHOLE activity as the worker runs it, never a sub-call: StartAgentExecution and CollectResults are timed in the
// machine world (machine-cases.ts, the real executor, real Git, the stand-in agent) in machineS. The one thing that world cannot time is the
// real Claude adapter's own start (it needs a paid run), so StartAgentExecution adds that live sub-call on top of the whole-activity figure.
import { join } from "node:path";
import { ACTIVITIES, R_C_ATTEMPTS, WORKFLOW_TASK_TIMEOUT_SECONDS, allTimeoutKeys, localTimeoutViolations, placeHasQueue, settingKey } from "../control/activity-catalog.ts";
import type { ActivityCatalog, ActivityName, TimeoutKind } from "../control/activity-catalog.ts";
import { p99Label, p99OrMax, maximum } from "./stats.ts";

/** Source label of the owner's choices (stored with the value). */
export const OWNER_SOURCE = "owner:2026-12-01";
/** Source label of the owner's decision of 2 Dec on the three settings the plan named as unset (stored with registry.gateTimeoutMs and gpu.maxSeconds). */
export const OWNER_SOURCE_DEC2 = "owner:2026-12-02";
/**
 * The owner's decision of 2 Dec: registry.gateTimeoutMs 5000 ms, gpu.maxSeconds 7200 s, the max_run_seconds ceiling 7200 s. They are inputs of the rules
 * (the dependent keys are derived from them). The ceiling is a limit of the execution policy, not a row of the settings table, so it has no key of its own.
 */
export const OWNER_INPUTS = { gateTimeoutMs: 5000, gpuMaxSeconds: 7200, maxRunSecondsCeiling: 7200 } as const;
/** The settings keys among those inputs, which are written with OWNER_SOURCE_DEC2. */
const OWNER_INPUT_KEYS = ["registry.gateTimeoutMs", "gpu.maxSeconds"] as const;

export type ResultStatus = "measured" | "derived" | "owner" | "pending" | "violation";

export interface KeyResult {
	key: string;
	value: number | string | null;
	status: ResultStatus;
	/** Rule id, e.g. "R-S-local". */
	rule: string;
	/** Sample count behind the value, 0 when none. */
	n: number;
	/** Statistic text, e.g. "p99 of 200" or "max of 8". */
	statistic: string;
	regime: "busy" | "idle" | "n/a";
	/** The inputs and the formula with the numbers substituted. */
	detail: string;
	/** For pending / violation: what is missing or what is wrong. */
	blockedBy?: string;
}

export interface MeasuredInputs {
	factoryRoot: string;
	localS: Record<string, readonly number[] | undefined>;
	localIdleS?: Readonly<Record<string, readonly number[] | undefined>>;
	machineS: Record<string, readonly number[] | undefined>;
	beatGapS: Record<string, readonly number[] | undefined>;
	livenessJitterS?: readonly number[];
	stopOrderS: {
		activityPath?: readonly number[];
		heartbeatPath?: readonly number[];
		killAndVerify?: readonly number[];
	};
	restartToFirstPollS?: readonly number[];
	worker: {
		heartbeatMs: number;
		monitorPollMs: number;
		checkHeartbeatMs: number;
		checkTimeoutSeconds: number;
	};
	gateTimeoutMs?: number;
	gpuMaxSeconds?: number;
	maxRunSecondsCeiling?: number;
	live?: {
		/** The real adapter's `start` call alone (a sub-call of StartAgentExecution, never its sample). */
		AdapterStart?: readonly number[];
		AskChiefEngineer?: readonly number[];
		AnswerBlock?: readonly number[];
		chiefEngineerRunS?: readonly number[];
	};
}

// Numbers of the rules (plan section 2). Each has the rule that owns it in its comment.
const LOCAL_FACTOR = 5; // R-S-local
const LOCAL_FLOOR_S = 2; // R-S-local
const LOCAL_CEILING_S = WORKFLOW_TASK_TIMEOUT_SECONDS - 1; // R-S-local clamp top: strictly below the workflow task timeout
const MACHINE_FACTOR = 5; // R-S-machine
export const MACHINE_FLOOR_S = 10; // R-S-machine, R-S-live (machine), margin of R-derived-by-setting
export const LIVE_FACTOR = 3; // R-S-live
export const ATTEMPTS = R_C_ATTEMPTS; // R-C (the count lives in control/activity-catalog.ts, shared with machine-orders.ts)
const RESTART_FACTOR = 3; // R-Q
const SILENCE_FACTOR_Q = 2; // R-Q
const H_FLOOR_S = 15; // R-H
const H_FACTOR = 5; // R-H
const SDK_THROTTLE_CAP_S = 60; // temporal.md:399, min(0.8 x H, 60 s)
const SDK_THROTTLE_SHARE = 0.8;
const SILENCE_BEATS = 3; // R-liveness
const JITTER_FACTOR = 5; // R-liveness
const STOP_FACTOR = 3; // R-stop
const GATE_MARGIN_FACTOR = 5; // R-derived-by-setting (DB margin)
const CHIEF_FLOOR_S = 120; // chiefEngineer.maxSeconds
const CHIEF_FACTOR = 5;
const PERSIST_C_MIN_S = 1; // temporal.md:203

const DAY_S = 86400;
const EPS = 1e-9;
/** Ceiling that ignores float noise (5 x 0.2 must be 1, not 1.0000000000000002 -> 2). */
const ceilE = (x: number): number => Math.ceil(x - EPS);
const fmt = (x: number): string => String(Number(x.toFixed(6)));

/** Owner choices (source OWNER_SOURCE). Numbers of attempt.max, rework.maxRounds, autoFix.max: owner decision, no measurement. */
export const OWNER_VALUES: Readonly<Record<string, number | string>> = {
	"chiefEngineer.model": "claude-opus-5-5",
	"attempt.max": 5,
	"rework.maxRounds": 5,
	"autoFix.max": 2,
	"retention.logSeconds": 30 * DAY_S,
	"retention.artifactSeconds": 90 * DAY_S,
	"retention.executionSeconds": 7 * DAY_S,
	"retention.sweepSeconds": 3600,
	// 256 MiB: the owner's decision (1 Dec). Basis: 672 Claude agent transcripts on this machine, median 1.5 MB, p95 22 MB, max 82 MB.
	"artifacts.maxBytes": 256 * 1024 * 1024,
};

// The chief engineer's steps: catalog place `loop`, called by a Control Worker loop, never inside a workflow task, and one call spawns programs, so
// the workflow task timeout does not bound them. They are measured live (a call under the machine's working load) and get the rule of every
// activity that is not bound by that timeout: R-S-live with the machine floor, R-C = 3 x S (no queue, so no Q).
const LIVE_LOOP: ReadonlySet<string> = new Set(["AskChiefEngineer", "AnswerBlock"]);
/** The machine activities whose S is the whole activity timed in the machine world (the real executor, real Git, the stand-in agent). */
export const MEASURED_MACHINE: ReadonlySet<string> = new Set([
	"PrepareWorkspace", "InspectWorkspace", "StopExecution", "UploadResults", "PublishArtifacts", "CheckBaseMerge", "CleanupWorkspace",
	"SweepExecutionFolders", "ReconcileMachine", "CollectResults",
]);
/** StartAgentExecution: the whole activity in the machine world plus the real adapter's own start, measured live (see the header). */
const START_WITH_ADAPTER = "StartAgentExecution";
/** Every activity the machine world times as a whole (the keys of machineS). */
export const MACHINE_WORLD_ACTIVITIES: ReadonlySet<string> = new Set([...MEASURED_MACHINE, START_WITH_ADAPTER]);
const DERIVED_S_LOCAL = "AskQuestionGate";
const MEASURED_H: ReadonlySet<string> = new Set(["MonitorExecution", "RunAutomatedChecks"]);

type Sample = readonly number[] | undefined;
type Checked = { ok: true; values: readonly number[] } | { ok: false; missing: boolean; why: string };

/** A sample set: missing/empty -> `missing`, a non-finite or negative value -> invalid (a violation, never a throw). */
const check = (what: string, values: Sample): Checked => {
	if (values === undefined || values.length === 0) return { ok: false, missing: true, why: `${what} are missing` };
	const bad = values.find((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0);
	if (bad !== undefined) return { ok: false, missing: false, why: `${what} hold an invalid value (${String(bad)})` };
	return { ok: true, values };
};

const positive = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

const result = (key: string, rule: string, status: ResultStatus, value: number | string | null, extra: Partial<KeyResult>): KeyResult => ({
	key, value, status, rule, n: 0, statistic: "n/a", regime: "n/a", detail: "", ...extra,
});
const pending = (key: string, rule: string, blockedBy: string): KeyResult =>
	result(key, rule, "pending", null, { blockedBy, detail: `pending: ${blockedBy}` });
const violation = (key: string, rule: string, blockedBy: string, extra: Partial<KeyResult> = {}): KeyResult =>
	result(key, rule, "violation", null, { ...extra, blockedBy, detail: extra.detail ?? `violation: ${blockedBy}` });
const fromCheck = (key: string, rule: string, c: Extract<Checked, { ok: false }>): KeyResult =>
	c.missing ? pending(key, rule, c.why) : violation(key, rule, c.why);

/** Why a result cannot be used as an input of another rule (pending or violation), or undefined when it has a number. */
const num = (r: KeyResult | undefined): number | undefined => (r !== undefined && typeof r.value === "number" ? r.value : undefined);

export interface InvariantOptions {
	heartbeatMs: number;
	/** p99 (or max, n < 100) beat gap per activity with a heartbeat. */
	p99Gap: Readonly<Record<string, number>>;
	/** Maximum observed beat gap per activity; H must be above it. */
	maxGap?: Readonly<Record<string, number>>;
	gateTimeoutMs?: number;
	p99KillAndVerify?: number;
}

const ACTIVITY_NAMES = Object.keys(ACTIVITIES) as ActivityName[];
const kindsOf = (name: ActivityName): readonly TimeoutKind[] => ACTIVITIES[name].kinds;
const val = (values: Readonly<Record<string, unknown>>, name: string, kind: TimeoutKind): number | undefined => {
	const v = values[settingKey(name as ActivityName, kind)];
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
};

/**
 * Cross-key invariants over a plain key -> value map (what is written to the settings table). One line per broken
 * invariant, empty when fine. Invariants whose keys are absent are not checked (absence is the start check's job).
 */
export const checkInvariants = (values: Readonly<Record<string, unknown>>, options?: InvariantOptions): string[] => {
	const out: string[] = [];
	for (const name of ACTIVITY_NAMES) {
		const s = val(values, name, "S");
		const c = val(values, name, "C");
		const q = val(values, name, "Q");
		if (s !== undefined && c !== undefined && c < s) out.push(`${settingKey(name, "C")} (${fmt(c)}) must be >= ${settingKey(name, "S")} (${fmt(s)})`);
		if (s !== undefined && c !== undefined && q !== undefined && placeHasQueue(ACTIVITIES[name].place) && q + s > c) {
			out.push(`${settingKey(name, "Q")} + ${settingKey(name, "S")} (${fmt(q + s)}) must be <= ${settingKey(name, "C")} (${fmt(c)})`);
		}
	}
	// Local S strictly below the workflow task timeout: the catalog's own check, on a catalog view over the map.
	const view = {
		localNames: () => ACTIVITY_NAMES.filter((n) => ACTIVITIES[n].place === "local"),
		timeouts: (n: ActivityName) => ({ S: val(values, n, "S") }),
	} as unknown as ActivityCatalog;
	out.push(...localTimeoutViolations(view));
	const persistC = val(values, "PersistTaskEvent", "C");
	if (persistC !== undefined && persistC < PERSIST_C_MIN_S) out.push(`act.PersistTaskEvent.C (${fmt(persistC)}) must be >= ${PERSIST_C_MIN_S}`);
	if (options !== undefined) {
		for (const [name, gap] of Object.entries(options.p99Gap)) {
			const h = val(values, name, "H");
			if (h === undefined) continue;
			const throttle = Math.min(SDK_THROTTLE_SHARE * h, SDK_THROTTLE_CAP_S);
			if (h - throttle + EPS < gap) {
				out.push(`${settingKey(name as ActivityName, "H")} (${fmt(h)}): H - min(0.8 x H, 60) = ${fmt(h - throttle)} must be >= p99 beat gap ${fmt(gap)}`);
			}
		}
		for (const [name, gap] of Object.entries(options.maxGap ?? {})) {
			const h = val(values, name, "H");
			if (h !== undefined && h <= gap) out.push(`${settingKey(name as ActivityName, "H")} (${fmt(h)}) must be above the maximum beat gap ${fmt(gap)}`);
		}
		const gateS = val(values, "AskQuestionGate", "S");
		if (gateS !== undefined && options.gateTimeoutMs !== undefined && gateS < options.gateTimeoutMs / 1000) {
			out.push(`act.AskQuestionGate.S (${fmt(gateS)}) must be >= registry.gateTimeoutMs / 1000 (${fmt(options.gateTimeoutMs / 1000)})`);
		}
		const stop = values["stop.orderSeconds"];
		if (typeof stop === "number" && options.p99KillAndVerify !== undefined) {
			const floor = options.heartbeatMs / 1000 + options.p99KillAndVerify;
			if (stop + EPS < floor) out.push(`stop.orderSeconds (${fmt(stop)}) must be >= heartbeatMs / 1000 + p99 kill-and-verify (${fmt(floor)})`);
		}
	}
	const silence = values["liveness.silenceSeconds"];
	const interval = values["liveness.intervalSeconds"];
	if (typeof silence === "number" && typeof interval === "number" && interval >= silence) {
		out.push(`liveness.intervalSeconds (${fmt(interval)}) must be below liveness.silenceSeconds (${fmt(silence)})`);
	}
	return out;
};

/** The string stored with a value as its source: `measure:<reportId>` for measured and derived, OWNER_SOURCE for owner values. */
export const sourceOf = (r: KeyResult, reportId: string): string => {
	if (r.status === "measured" || r.status === "derived") return `measure:${reportId}`;
	if (r.status === "owner") return (OWNER_INPUT_KEYS as readonly string[]).includes(r.key) ? OWNER_SOURCE_DEC2 : OWNER_SOURCE;
	throw new Error(`${r.key} has status ${r.status}: no value, no source`);
};

/** One result for every start-required key and the 5 owner keys. See the header for the rules. */
export const computeValues = (inputs: MeasuredInputs): KeyResult[] => {
	const results = new Map<string, KeyResult>();
	const put = (r: KeyResult): void => {
		results.set(r.key, r);
	};
	const hb = inputs.worker.heartbeatMs;

	// --- liveness (R-liveness) ---
	const silenceKey = "liveness.silenceSeconds";
	const intervalKey = "liveness.intervalSeconds";
	if (!positive(hb)) {
		put(violation(silenceKey, "R-liveness", `worker.heartbeatMs (${String(hb)}) must be a positive number`));
	} else {
		const jit = check("liveness arrival jitter samples", inputs.livenessJitterS);
		if (!jit.ok) put(fromCheck(silenceKey, "R-liveness", jit));
		else {
			const p = p99OrMax(jit.values);
			const a = SILENCE_BEATS * hb / 1000;
			const b = hb / 1000 + JITTER_FACTOR * p;
			const value = ceilE(Math.max(a, b));
			put(result(silenceKey, "R-liveness", "measured", value, {
				n: jit.values.length, statistic: p99Label(jit.values.length), regime: "busy",
				detail: `jitter ${p99Label(jit.values.length)} = ${fmt(p)}; heartbeatMs ${hb}; max(3 x ${hb / 1000} = ${fmt(a)}, ${hb / 1000} + 5 x ${fmt(p)} = ${fmt(b)}) = ${fmt(Math.max(a, b))}; ceil -> ${value}`,
			}));
		}
	}
	const silence = num(results.get(silenceKey));
	if (silence === undefined) {
		put(pending(intervalKey, "R-liveness", `${silenceKey} is ${results.get(silenceKey)?.status ?? "missing"}: ${results.get(silenceKey)?.blockedBy ?? ""}`));
	} else {
		const value = ceilE(silence / 3);
		put(result(intervalKey, "R-liveness", "derived", value, { detail: `ceil(${silenceKey} ${silence} / 3) = ${value}` }));
	}

	// --- Q (R-Q) ---
	const restart = check("restart-to-first-poll samples", inputs.restartToFirstPollS);
	const qOf = (name: string): KeyResult => {
		const key = settingKey(name as ActivityName, "Q");
		if (silence === undefined) return pending(key, "R-Q", `${silenceKey} is not computed`);
		if (!restart.ok) return fromCheck(key, "R-Q", restart);
		const m = maximum(restart.values);
		const a = SILENCE_FACTOR_Q * silence;
		const b = ceilE(RESTART_FACTOR * m);
		const value = Math.max(a, b);
		return result(key, "R-Q", "derived", value, {
			n: restart.values.length, statistic: `max of ${restart.values.length}`,
			detail: `max(2 x ${silenceKey} ${silence} = ${a}, ceil(3 x max restart-to-first-poll ${fmt(m)}) = ${b}) = ${value}`,
		});
	};

	// --- S ---
	const live = inputs.live ?? {};
	const liveS = (name: string, floor: number): KeyResult => {
		const key = settingKey(name as ActivityName, "S");
		const c = check(`live samples of ${name}`, (live as Record<string, Sample>)[name]);
		if (!c.ok) return c.missing ? pending(key, "R-S-live", c.why) : violation(key, "R-S-live", c.why);
		const m = maximum(c.values);
		const raw = ceilE(LIVE_FACTOR * m);
		const value = Math.max(floor, raw);
		const detail = `max(${floor}, ceil(3 x max ${fmt(m)} = ${fmt(LIVE_FACTOR * m)})) = ${value}`;
		return result(key, "R-S-live", "measured", value, { n: c.values.length, statistic: `3 x max of ${c.values.length}`, detail });
	};
	const localMeasuredS = (name: string): KeyResult => {
		const key = settingKey(name as ActivityName, "S");
		const c = check(`busy-regime samples of ${name}`, inputs.localS[name]);
		if (!c.ok) return fromCheck(key, "R-S-local", c);
		const p = p99OrMax(c.values);
		const raw = LOCAL_FACTOR * p;
		const base = { n: c.values.length, statistic: p99Label(c.values.length), regime: "busy" as const };
		if (raw >= WORKFLOW_TASK_TIMEOUT_SECONDS - EPS) {
			return violation(key, "R-S-local", `5 x ${fmt(p)} = ${fmt(raw)} is not below the workflow task timeout ${WORKFLOW_TASK_TIMEOUT_SECONDS}: the activity is too slow for local`, { ...base, detail: `${p99Label(c.values.length)} = ${fmt(p)}; 5 x = ${fmt(raw)} >= ${WORKFLOW_TASK_TIMEOUT_SECONDS}` });
		}
		const value = Math.min(LOCAL_CEILING_S, Math.max(LOCAL_FLOOR_S, ceilE(raw)));
		return result(key, "R-S-local", "measured", value, { ...base, detail: `${p99Label(c.values.length)} = ${fmt(p)}; clamp(ceil(5 x ${fmt(p)} = ${fmt(raw)}), ${LOCAL_FLOOR_S}, ${LOCAL_CEILING_S}) = ${value}` });
	};
	const machineMeasuredS = (name: string): KeyResult => {
		const key = settingKey(name as ActivityName, "S");
		const c = check(`busy-regime samples of ${name}`, inputs.machineS[name]);
		if (!c.ok) return fromCheck(key, "R-S-machine", c);
		const p = p99OrMax(c.values);
		const raw = ceilE(MACHINE_FACTOR * p);
		const value = Math.max(MACHINE_FLOOR_S, raw);
		return result(key, "R-S-machine", "measured", value, {
			n: c.values.length, statistic: p99Label(c.values.length), regime: "busy",
			detail: `${p99Label(c.values.length)} = ${fmt(p)}; max(${MACHINE_FLOOR_S}, ceil(5 x ${fmt(p)} = ${fmt(MACHINE_FACTOR * p)})) = ${value}`,
		});
	};
	const startS = (): KeyResult => {
		const key = settingKey(START_WITH_ADAPTER as ActivityName, "S");
		const rule = "R-S-machine+adapter";
		const whole = check(`busy-regime samples of the whole ${START_WITH_ADAPTER} activity`, inputs.machineS[START_WITH_ADAPTER]);
		if (!whole.ok) return fromCheck(key, rule, whole);
		const adapter = check("live samples of the real adapter's start call", live.AdapterStart);
		if (!adapter.ok) return fromCheck(key, rule, adapter);
		const p = p99OrMax(whole.values);
		const base = ceilE(MACHINE_FACTOR * p);
		const m = maximum(adapter.values);
		const extra = ceilE(LIVE_FACTOR * m);
		const value = Math.max(MACHINE_FLOOR_S, base + extra);
		return result(key, rule, "measured", value, {
			n: whole.values.length + adapter.values.length, statistic: `${p99Label(whole.values.length)} of the whole activity + 3 x max of ${adapter.values.length} real adapter starts`, regime: "busy",
			detail: `whole activity ${p99Label(whole.values.length)} = ${fmt(p)}; ceil(5 x ${fmt(p)} = ${fmt(MACHINE_FACTOR * p)}) = ${base}; plus the real adapter's start, ceil(3 x max ${fmt(m)} = ${fmt(LIVE_FACTOR * m)}) = ${extra}; max(${MACHINE_FLOOR_S}, ${base} + ${extra}) = ${value}`,
		});
	};
	const derivedS = (name: string): KeyResult => {
		const key = settingKey(name as ActivityName, "S");
		const rule = "R-derived-by-setting";
		if (name === "AskQuestionGate") {
			if (!positive(inputs.gateTimeoutMs)) return pending(key, rule, "registry.gateTimeoutMs is unset");
			const c = check("registry-search timing samples (AskQuestionGate DB margin)", inputs.localS.AskQuestionGate);
			if (!c.ok) return fromCheck(key, rule, c);
			const p = p99OrMax(c.values);
			const margin = ceilE(GATE_MARGIN_FACTOR * p);
			const value = ceilE(inputs.gateTimeoutMs / 1000) + margin;
			const detail = `ceil(registry.gateTimeoutMs ${inputs.gateTimeoutMs} / 1000) + DB margin ceil(5 x ${p99Label(c.values.length)} ${fmt(p)}) = ${ceilE(inputs.gateTimeoutMs / 1000)} + ${margin} = ${value}`;
			if (value >= WORKFLOW_TASK_TIMEOUT_SECONDS) return violation(key, rule, `gate S ${value} is not below the workflow task timeout ${WORKFLOW_TASK_TIMEOUT_SECONDS}: registry.gateTimeoutMs is too large`, { n: c.values.length, detail });
			return result(key, rule, "derived", value, { n: c.values.length, statistic: p99Label(c.values.length), regime: "busy", detail });
		}
		if (name === "MonitorExecution") {
			if (!positive(inputs.maxRunSecondsCeiling)) return pending(key, rule, "the max_run_seconds ceiling is unset");
			const value = ceilE(inputs.maxRunSecondsCeiling);
			return result(key, rule, "derived", value, { detail: `longest run the policy allows (max_run_seconds ceiling ${inputs.maxRunSecondsCeiling}); no margin: S >= the ceiling` });
		}
		if (name === "RunAutomatedChecks") {
			if (!positive(inputs.worker.checkTimeoutSeconds)) return violation(key, rule, `worker.checkTimeoutSeconds (${String(inputs.worker.checkTimeoutSeconds)}) must be a positive number`);
			const value = ceilE(inputs.worker.checkTimeoutSeconds) + MACHINE_FLOOR_S;
			return result(key, rule, "derived", value, { detail: `checkTimeoutSeconds ${inputs.worker.checkTimeoutSeconds} + margin ${MACHINE_FLOOR_S} (the R-S-machine floor) = ${value}` });
		}
		if (name === "RunGpuJob") {
			if (!positive(inputs.gpuMaxSeconds)) return pending(key, rule, "gpu.maxSeconds is unset");
			const value = ceilE(inputs.gpuMaxSeconds) + MACHINE_FLOOR_S;
			return result(key, rule, "derived", value, { detail: `gpu.maxSeconds ${inputs.gpuMaxSeconds} + margin ${MACHINE_FLOOR_S} (the R-S-machine floor) = ${value}` });
		}
		throw new Error(`no derived S rule for ${name}`);
	};
	const sOf = (name: string): KeyResult => {
		const place = ACTIVITIES[name as ActivityName].place;
		if (place === "local") {
			if (name === DERIVED_S_LOCAL) return derivedS(name);
			return localMeasuredS(name);
		}
		if (place === "loop") {
			if (LIVE_LOOP.has(name)) return liveS(name, MACHINE_FLOOR_S);
			throw new Error(`activity ${name} has the place loop but has no S rule`);
		}
		if (name === START_WITH_ADAPTER) return startS();
		if (MEASURED_MACHINE.has(name)) return machineMeasuredS(name);
		if (name === "MonitorExecution" || name === "RunAutomatedChecks" || name === "RunGpuJob") return derivedS(name);
		throw new Error(`activity ${name} is in the catalog but has no S rule`);
	};

	// --- H (R-H) ---
	const p99Gaps: Record<string, number> = {};
	const maxGaps: Record<string, number> = {};
	const hOf = (name: string): KeyResult => {
		const key = settingKey(name as ActivityName, "H");
		if (name === "RunGpuJob") {
			if (!positive(inputs.gpuMaxSeconds)) return pending(key, "R-derived-by-setting", "gpu.maxSeconds is unset");
			const mon = num(results.get("act.MonitorExecution.H"));
			const chk = num(results.get("act.RunAutomatedChecks.H"));
			if (mon === undefined || chk === undefined) return pending(key, "R-derived-by-setting", "act.MonitorExecution.H and act.RunAutomatedChecks.H are not computed");
			const value = Math.max(mon, chk);
			return result(key, "R-derived-by-setting", "derived", value, { detail: `no GPU beat is measured (no generator adapter): the larger of the measured heartbeat timeouts, max(${mon}, ${chk}) = ${value}; gpu.maxSeconds ${inputs.gpuMaxSeconds} is set` });
		}
		if (!MEASURED_H.has(name)) throw new Error(`activity ${name} is in the catalog but has no H rule`);
		const c = check(`beat-gap samples of ${name}`, inputs.beatGapS[name]);
		if (!c.ok) return fromCheck(key, "R-H", c);
		const p = p99OrMax(c.values);
		p99Gaps[name] = p;
		maxGaps[name] = maximum(c.values);
		const raw = ceilE(H_FACTOR * p);
		const value = Math.max(H_FLOOR_S, raw);
		return result(key, "R-H", "measured", value, {
			n: c.values.length, statistic: p99Label(c.values.length), regime: "busy",
			detail: `beat gap ${p99Label(c.values.length)} = ${fmt(p)}; max(${H_FLOOR_S}, ceil(5 x ${fmt(p)} = ${fmt(H_FACTOR * p)})) = ${value}; SDK throttle point: H - min(0.8 x H, 60) = ${fmt(value - Math.min(SDK_THROTTLE_SHARE * value, SDK_THROTTLE_CAP_S))} >= gap ${fmt(p)}`,
		});
	};

	// --- C (R-C) ---
	const cOf = (name: string): KeyResult => {
		const key = settingKey(name as ActivityName, "C");
		const s = results.get(settingKey(name as ActivityName, "S"));
		const sv = num(s);
		if (sv === undefined) return pending(key, "R-C", `${settingKey(name as ActivityName, "S")} is ${s?.status ?? "missing"}: ${s?.blockedBy ?? ""}`);
		if (!placeHasQueue(ACTIVITIES[name as ActivityName].place)) {
			const value = Math.max(name === "PersistTaskEvent" ? PERSIST_C_MIN_S : 0, ATTEMPTS * sv);
			return result(key, "R-C", "derived", value, { detail: `3 x S ${sv} = ${value}${name === "PersistTaskEvent" ? " (outage pace: at least 1 s)" : ""}` });
		}
		const q = results.get(settingKey(name as ActivityName, "Q"));
		const qv = num(q);
		if (qv === undefined) return pending(key, "R-C", `${settingKey(name as ActivityName, "Q")} is ${q?.status ?? "missing"}: ${q?.blockedBy ?? ""}`);
		const value = qv + ATTEMPTS * sv;
		return result(key, "R-C", "derived", value, { detail: `Q ${qv} + 3 x S ${sv} = ${value}` });
	};

	// Activities in catalog order: S, H first (C and the gpu H need them), then Q, then C.
	for (const name of ACTIVITY_NAMES) put(sOf(name));
	for (const name of ACTIVITY_NAMES) {
		if (kindsOf(name).includes("H") && name !== "RunGpuJob") put(hOf(name));
	}
	for (const name of ACTIVITY_NAMES) {
		if (name === "RunGpuJob" && kindsOf(name).includes("H")) put(hOf(name));
		if (kindsOf(name).includes("Q")) put(qOf(name));
	}
	for (const name of ACTIVITY_NAMES) {
		if (kindsOf(name).includes("C")) put(cOf(name));
	}

	// --- stop.orderSeconds (R-stop) ---
	const stopKey = "stop.orderSeconds";
	let p99Kill: number | undefined;
	{
		const a = check("activity-path stop samples", inputs.stopOrderS.activityPath);
		const h = check("heartbeat-path stop samples", inputs.stopOrderS.heartbeatPath);
		const k = check("kill-and-verify samples", inputs.stopOrderS.killAndVerify);
		if (!a.ok) put(fromCheck(stopKey, "R-stop", a));
		else if (!h.ok) put(fromCheck(stopKey, "R-stop", h));
		else if (!k.ok) put(fromCheck(stopKey, "R-stop", k));
		else if (!positive(hb)) put(violation(stopKey, "R-stop", `worker.heartbeatMs (${String(hb)}) must be a positive number`));
		else {
			const pa = p99OrMax(a.values);
			const ph = p99OrMax(h.values);
			p99Kill = p99OrMax(k.values);
			const worst = Math.max(pa, ph);
			const byFactor = ceilE(STOP_FACTOR * worst);
			const floor = ceilE(hb / 1000 + p99Kill);
			const value = Math.max(byFactor, floor);
			put(result(stopKey, "R-stop", "measured", value, {
				n: a.values.length + h.values.length, statistic: `${p99Label(a.values.length)} (activity), ${p99Label(h.values.length)} (heartbeat)`, regime: "busy",
				detail: `p99 activity path ${fmt(pa)}, heartbeat path ${fmt(ph)}; ceil(3 x ${fmt(worst)}) = ${byFactor}; floor heartbeatMs ${hb} / 1000 + p99 kill-and-verify ${fmt(p99Kill)} -> ${floor}; max = ${value}`,
			}));
		}
	}

	// --- chief engineer wall time ---
	{
		const key = "chiefEngineer.maxSeconds";
		const c = check("live samples of the chief engineer run (wall seconds)", live.chiefEngineerRunS);
		if (!c.ok) put(c.missing ? pending(key, "R-chief", c.why) : violation(key, "R-chief", c.why));
		else {
			const m = maximum(c.values);
			const value = Math.max(CHIEF_FLOOR_S, ceilE(CHIEF_FACTOR * m));
			put(result(key, "R-chief", "measured", value, { n: c.values.length, statistic: `5 x max of ${c.values.length}`, detail: `max(${CHIEF_FLOOR_S}, ceil(5 x max ${fmt(m)} = ${fmt(CHIEF_FACTOR * m)})) = ${value}` }));
		}
	}

	// --- owner keys ---
	for (const [key, value] of Object.entries(OWNER_VALUES)) {
		put(result(key, "R-owner", "owner", value, { detail: `owner choice (${OWNER_SOURCE}): ${String(value)}` }));
	}
	put(result("artifacts.root", "R-owner", "owner", join(inputs.factoryRoot, "artifacts"), { detail: `owner choice (${OWNER_SOURCE}): <factory root>/artifacts, factory root ${inputs.factoryRoot}` }));

	for (const [key, value] of [["registry.gateTimeoutMs", inputs.gateTimeoutMs], ["gpu.maxSeconds", inputs.gpuMaxSeconds]] as const) {
		if (positive(value)) put(result(key, "R-owner", "owner", value, { detail: `owner choice (${OWNER_SOURCE_DEC2}): ${value}` }));
	}

	// --- order: the start-required list, then the owner keys that need no measurement ---
	const order = [
		...allTimeoutKeys(), silenceKey, intervalKey, stopKey, "chiefEngineer.model", "chiefEngineer.maxSeconds", "attempt.max", "rework.maxRounds", "autoFix.max",
		"retention.logSeconds", "retention.artifactSeconds", "retention.executionSeconds", "retention.sweepSeconds", "artifacts.root", "artifacts.maxBytes",
		...OWNER_INPUT_KEYS.filter((key) => results.has(key)),
	];
	const list = order.map((key) => {
		const r = results.get(key);
		if (r === undefined) throw new Error(`no rule produced a result for ${key}`);
		return r;
	});

	// --- invariants over the numeric results ---
	const map: Record<string, unknown> = {};
	for (const r of list) if (typeof r.value === "number") map[r.key] = r.value;
	const problems = checkInvariants(map, {
		heartbeatMs: hb,
		p99Gap: p99Gaps,
		maxGap: maxGaps,
		gateTimeoutMs: inputs.gateTimeoutMs,
		p99KillAndVerify: p99Kill,
	});
	if (problems.length > 0) {
		list.push(violation("invariants", "invariants", problems.join("; "), { detail: problems.join("\n") }));
	}
	return list;
};
