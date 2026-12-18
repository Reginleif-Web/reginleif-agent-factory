// The executor on a Temporal test server: it serves `machine-<id>` and `machine-<id>-gpu`, registers the machine, maps its
// failures to the failure types of the retry classes, and ends within 10 s of `executor.stop` without touching a running agent.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { ActivityFailure, ApplicationFailure, WorkflowFailedError } from "@temporalio/client";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";

import { writeFileAtomic } from "../deploy/owned-write.ts";
import { CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { machineGpuQueue, machineQueue } from "../contracts/machine-queue.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { runExecutor, type LogFields } from "../worker/executor.ts";
import { temporalRuntime } from "../worker/machine.ts";
import { briefOf, makeWorld, REPO_URL, type World } from "./worker-helpers.ts";
import { eventuallyDead, FILE_BOUND_MS, isAlive, untilFile, within } from "./runner-wait.ts";
import { startTimeSkipping, workflowsPathOf } from "./temporal/bench.ts";

const V = CONTRACT_VERSION;
// The fake API of worker-helpers registers the machine as the worker row "worker-1"; the executor serves the queues named by that id
// (contracts/machine-queue.ts), not by the machine's text name "m1".
const QUEUE = machineQueue("worker-1");
const GPU_QUEUE = machineGpuQueue("worker-1");
const STOP_LIMIT_MS = 10_000; // modules.md "Executor start contract": the worker ends within 10 s of the stop file.

let env: TestWorkflowEnvironment;
let workflowWorker: Worker;
let stopWorkflowWorker: () => void;
let workflowWorkerDone: Promise<void>;
let counter = 0;

before(async () => {
	env = await startTimeSkipping();
	workflowWorker = await Worker.create({ connection: env.nativeConnection, taskQueue: "wf-test", workflowsPath: workflowsPathOf(new URL("./worker-test-workflow.ts", import.meta.url).href) });
	workflowWorkerDone = workflowWorker.run();
	stopWorkflowWorker = () => workflowWorker.shutdown();
});

after(async () => {
	stopWorkflowWorker();
	await workflowWorkerDone;
	await env.teardown();
});

const call = (queue: string, name: string, input: unknown) => env.client.workflow.execute("callMachine", { taskQueue: "wf-test", workflowId: `call-${counter++}`, args: [queue, name, input] });

const serve = (world: World, events: [string, LogFields | undefined][]) =>
	runExecutor(
		{ settings: world.settings, factoryRoot: world.factoryRoot, releaseDir: world.releaseDir, version: "test" },
		{ ...world.ports(), runtime: temporalRuntime, connect: async () => ({ connection: env.nativeConnection, close: async () => undefined }), shutdownGraceMs: 300, log: (event, fields) => void events.push([event, fields]) },
	);

const stopFile = (world: World): Promise<unknown> => writeFileAtomic(join(world.factoryRoot, "executor.stop"), "stop");

/**
 * Whatever a test did, the executor it started ends: it holds workers and timers that keep the test process alive after a failing
 * test (a broken queue name once left the process hanging for minutes). Writes the stop file and waits for the end, bounded by the contract.
 */
const ensureStopped = async (world: World, serving: Promise<unknown>): Promise<void> => {
	await stopFile(world);
	await within(serving, STOP_LIMIT_MS, "the executor after the stop file").catch(() => undefined);
};

const failureOf = async (promise: Promise<unknown>): Promise<ApplicationFailure> => {
	const error = await promise.then(() => null, (e: unknown) => e);
	assert.ok(error instanceof WorkflowFailedError && error.cause instanceof ActivityFailure && error.cause.cause instanceof ApplicationFailure, String(error));
	return error.cause.cause;
};

describe("the executor on Temporal", () => {
	test("it registers, serves both queues, types its failures, and ends within 10 s of executor.stop", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const events: [string, LogFields | undefined][] = [];
		const serving = serve(world, events);
		try {
			assert.deepEqual(await call(QUEUE, "ReconcileMachine", { contractVersion: V }), { registered: true });
			assert.ok(world.api.registers.length >= 1, "the machine registered with the API before it polled");
			// The gpu queue is served by its own worker with the one activity it has. This machine's settings name no generator, so the call
			// is answered with a machine condition (retried, never the task's fault: temporal.md "Retry classes"), and says why.
			const gpu = await failureOf(call(GPU_QUEUE, "RunGpuJob", { contractVersion: V, jobKey: "j", executionId: "e", presetId: "p", params: {}, count: 1, maxSeconds: 60 }));
			assert.equal(gpu.type, "HeartbeatTimeout");
			assert.equal(gpu.nonRetryable, false);
			assert.match(gpu.message, /no generator set up/u);
			const bad = await failureOf(call(QUEUE, "InspectWorkspace", { contractVersion: V }));
			assert.equal(bad.type, "BadInput");
			assert.equal(bad.nonRetryable, true);
			// A call to the gpu activity on the plain queue is nobody's: only the catalog's queue serves it.
			assert.deepEqual(events.filter(([event]) => event === "serving").map(([, fields]) => fields?.queues), [[QUEUE, GPU_QUEUE]]);

			const startedAt = Date.now();
			await stopFile(world);
			const result = await within(serving, STOP_LIMIT_MS, "the executor after the stop file");
			assert.equal(result.reason, "stop-file");
			assert.ok(Date.now() - startedAt < STOP_LIMIT_MS, `ended in ${Date.now() - startedAt} ms`);
		} finally {
			await ensureStopped(world, serving);
		}
	});

	test("a stop in the middle of a monitored run leaves the agent running, and the next executor attaches to it", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-stop";
		const pidFile = join(world.root.path, "agent.pid");
		const gate = join(world.root.path, "gate");
		world.api.briefs.set(id, briefOf(id));
		world.script(id, [{ pid: pidFile }, { waitFor: gate }, { out: "done\n" }]);
		const direct = createMachineActivities(world.machine().deps);
		const prepared = (await direct.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
		await direct.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
		const agentPid = Number(await untilFile(pidFile, (text) => text !== ""));
		const marker = await world.machine().deps.open(id).folder.readMarker();
		assert.ok(marker.kind === "ok");

		const events: [string, LogFields | undefined][] = [];
		const serving = serve(world, events);
		const monitoring = env.client.workflow.start("callMachine", { taskQueue: "wf-test", workflowId: `monitor-${counter++}`, args: [QUEUE, "MonitorExecution", { contractVersion: V, executionId: id, logOffset: 0 }] });
		const handle = await monitoring;
		try {
			// Wait until the monitor activity is running on the executor (state STARTED = 2 of the pending activity), then stop it.
			for (let attempt = 0; ; attempt++) {
				const pending = (await handle.describe()).raw.pendingActivities ?? [];
				if (pending.some((activity) => Number(activity.state) === 2)) break;
				assert.ok(attempt < 500, "the monitor never started");
				await new Promise<void>((resolve) => setTimeout(resolve, 20));
			}
			const startedAt = Date.now();
			await stopFile(world);
			await within(serving, STOP_LIMIT_MS, "the executor after the stop file");
			assert.ok(Date.now() - startedAt < STOP_LIMIT_MS, `ended in ${Date.now() - startedAt} ms`);
		} finally {
			await ensureStopped(world, serving);
			await handle.terminate("test").catch(() => undefined);
		}
		assert.ok(isAlive(agentPid) && isAlive(marker.value.pid), "the agent and its runner outlived the executor");

		// The next executor finds the run alive and the monitor attaches; the agent then finishes once.
		const next = createMachineActivities(world.machine().deps);
		const monitor = next.MonitorExecution({ contractVersion: V, executionId: id, logOffset: 0 });
		await writeFileAtomic(gate, "go");
		// The scripted agent ends as soon as the gate opens (the whole test takes about 2 s): 30 s is the failure bound.
		assert.equal(((await within(monitor, FILE_BOUND_MS, "the monitor of the released agent")) as { state: string }).state, "exited");
		assert.equal(world.launcher.launchesOf(id), 1);
		assert.ok(await eventuallyDead(agentPid));
	});
});
