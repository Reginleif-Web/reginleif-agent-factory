import { describe, expect, test } from "bun:test";

import type { RuntimePorts } from "../src/ports.js";
import { installStationTasks, LOCK_TASK_NAME, removeStationTasks, RESTORE_TASK_NAME, stationTasksStatus, taskState } from "../src/station-tasks.js";
import { createStationWorld } from "./fakes/station-world.js";

// A runtime whose only process answer is the given schtasks query output and exit code: the CSV status row as English Windows prints it.
const queryAnswers = (runtime: RuntimePorts, stdout: string, exitCode: number): RuntimePorts => ({
	...runtime,
	process: { ...runtime.process, run: async () => ({ ok: true, value: { exitCode, stdout, stderr: "" } }) },
}) as RuntimePorts;

describe("task state from the schtasks status column", () => {
	test("a row whose status reads Disabled is disabled, even when schtasks exits 0", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, `"\\${LOCK_TASK_NAME}","N/A","Disabled"\r\n`, 0);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("disabled");
	});

	test("a row whose status reads Ready or Running is enabled", async () => {
		const world = createStationWorld();
		expect(await taskState(queryAnswers(world.runtime, `"\\${LOCK_TASK_NAME}","N/A","Ready"\r\n`, 0), LOCK_TASK_NAME)).toBe("enabled");
		expect(await taskState(queryAnswers(world.runtime, `"\\${LOCK_TASK_NAME}","N/A","Running"\r\n`, 0), LOCK_TASK_NAME)).toBe("enabled");
	});

	test("a task schtasks does not find is absent", async () => {
		const runtime = queryAnswers(createStationWorld().runtime, "", 1);
		expect(await taskState(runtime, LOCK_TASK_NAME)).toBe("absent");
	});

	test("the status query asks for CSV without a header, the task's own row", async () => {
		const w = createStationWorld();
		w.tasks.set(LOCK_TASK_NAME, new Uint8Array());
		await taskState(w.runtime, LOCK_TASK_NAME);
		expect(w.calls.some((call) => call.startsWith(`schtasks /Query /TN ${LOCK_TASK_NAME} /FO CSV /NH`))).toBe(true);
	});

	test("the fake reports a created task as Ready, a task disabled by hand as Disabled, and a removed task as absent", async () => {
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
