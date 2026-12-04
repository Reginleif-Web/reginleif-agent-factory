import { describe, expect, test } from "bun:test";

import type { RuntimePorts } from "../src/ports.js";
import { installStationTasks, LOCK_TASK_NAME, removeStationTasks, RESTORE_TASK_NAME, stationTasksStatus, taskState } from "../src/station-tasks.js";
import { createStationWorld } from "./fakes/station-world.js";

// A runtime whose only process answer is the given schtasks query output and exit code.
const queryAnswers = (runtime: RuntimePorts, stdout: string, exitCode: number): RuntimePorts => ({
	...runtime,
	process: { ...runtime.process, run: async () => ({ ok: true, value: { exitCode, stdout, stderr: "" } }) },
}) as RuntimePorts;

// A task definition as `schtasks /Query /XML` prints it. The trigger comes first, as in the tasks this station writes, so a reader that
// takes the first Enabled in the document reads the trigger's value. `settings` is the Settings block's content.
const definition = (settings: string, triggerEnabled = "true"): string => [
	"<?xml version=\"1.0\" encoding=\"UTF-16\"?>",
	"<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">",
	`  <Triggers><LogonTrigger><Enabled>${triggerEnabled}</Enabled></LogonTrigger></Triggers>`,
	`  <Settings>${settings}</Settings>`,
	"</Task>",
	"",
].join("\r\n");

describe("task state from the task's XML definition", () => {
	test("a task whose Settings Enabled is false is disabled, even when schtasks exits 0", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, definition("<Enabled>false</Enabled>"), 0);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("disabled");
	});

	test("a task whose Settings Enabled is true is enabled", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, definition("<Enabled>true</Enabled>"), 0);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("enabled");
	});

	test("a task whose Settings has no Enabled element is enabled, the Task Scheduler schema default", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, definition("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"), 0);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("enabled");
	});

	test("a trigger that is disabled does not disable a task whose Settings Enabled is true", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, definition("<Enabled>true</Enabled>", "false"), 0);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("enabled");
	});

	test("a task schtasks does not find (non-zero exit) is absent", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, "", 1);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("absent");
	});

	test("the state query asks for the task's XML definition by its name", async () => {
		const w = createStationWorld();
		w.tasks.set(LOCK_TASK_NAME, new Uint8Array());
		await taskState(w.runtime, LOCK_TASK_NAME);
		expect(w.calls.some((call) => call.startsWith(`schtasks /Query /TN ${LOCK_TASK_NAME} /XML`))).toBe(true);
	});

	test("the fake reports a created task as enabled, a task turned off by hand as disabled, and a removed task as absent", async () => {
		const w = createStationWorld();
		w.tasks.set(LOCK_TASK_NAME, new Uint8Array());
		expect(await taskState(w.runtime, LOCK_TASK_NAME)).toBe("enabled");
		w.disabledTasks.add(LOCK_TASK_NAME);
		expect(await taskState(w.runtime, LOCK_TASK_NAME)).toBe("disabled");
		w.tasks.delete(LOCK_TASK_NAME);
		w.disabledTasks.delete(LOCK_TASK_NAME);
		expect(await taskState(w.runtime, LOCK_TASK_NAME)).toBe("absent");
	});

	test("a lock task disabled by hand is reported as disabled, not enabled", async () => {
		const w = createStationWorld();
		w.tasks.set(LOCK_TASK_NAME, new Uint8Array());
		w.disabledTasks.add(LOCK_TASK_NAME);
		expect(await stationTasksStatus(w.runtime)).toMatchObject({ lock: "disabled", restore: "absent" });
	});

	test("install with lockAtBoot off deletes a lock task that is disabled by hand", async () => {
		const w = createStationWorld();
		w.tasks.set(LOCK_TASK_NAME, new Uint8Array());
		w.disabledTasks.add(LOCK_TASK_NAME);
		expect(await installStationTasks(w.runtime)).toMatchObject({ ok: true, value: { lock: "absent", restore: "enabled" } });
		expect(w.calls.some((call) => call.startsWith(`schtasks /Delete /TN ${LOCK_TASK_NAME} /F`))).toBe(true);
		expect([...w.tasks.keys()]).toEqual([RESTORE_TASK_NAME]);
	});

	test("remove deletes a restore task that is disabled by hand", async () => {
		const w = createStationWorld();
		w.tasks.set(RESTORE_TASK_NAME, new Uint8Array());
		w.disabledTasks.add(RESTORE_TASK_NAME);
		expect(await removeStationTasks(w.runtime)).toMatchObject({ ok: true, value: { restore: "absent" } });
		expect(w.calls.some((call) => call.startsWith(`schtasks /Delete /TN ${RESTORE_TASK_NAME} /F`))).toBe(true);
		expect([...w.tasks.keys()]).toEqual([]);
	});
});
