import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PORT_ATTEMPTS, upOnFreePort, type PortHolder } from "../deploy/port-retry.ts";

const TAKEN = "Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint x: failed to bind host port for 127.0.0.1:59464:172.28.0.2:5432/tcp: address already in use";

const setup = () => {
	const log: string[] = [];
	const holder: PortHolder = { port: 1000, runId: "0123456789ab" };
	let next = 2000;
	return {
		log,
		holder,
		deps: {
			pick: async () => next++,
			clear: async (runId: string) => void log.push(`clear ${runId}`),
		},
	};
};

describe("upOnFreePort", () => {
	it("starts again on another port, after clearing what the attempt left, when the port was taken in between", async () => {
		const { log, holder, deps } = setup();
		const used: number[] = [];
		const result = await upOnFreePort(
			holder,
			async () => {
				used.push(holder.port);
				if (used.length < 3) throw new Error(TAKEN);
				return "up";
			},
			deps,
		);
		assert.equal(result, "up");
		assert.deepEqual(used, [1000, 2000, 2001]);
		assert.deepEqual(log, ["clear 0123456789ab", "clear 0123456789ab"]);
		assert.equal(holder.port, 2001);
	});

	it("picks every holder of the stack again, so a second published port is not left on the taken one", async () => {
		const { log, holder, deps } = setup();
		const second: PortHolder = { port: 1500, runId: "0123456789ab" };
		const used: number[][] = [];
		await upOnFreePort(
			[holder, second],
			async () => {
				used.push([holder.port, second.port]);
				if (used.length < 2) throw new Error(TAKEN);
			},
			deps,
		);
		assert.deepEqual(used, [[1000, 1500], [2000, 2001]]);
		assert.deepEqual(log, ["clear 0123456789ab"]);
	});

	it("does not retry a failure that is not about the port", async () => {
		const { log, holder, deps } = setup();
		let calls = 0;
		await assert.rejects(
			upOnFreePort(holder, async () => {
				calls += 1;
				throw new Error("no such image");
			}, deps),
			/no such image/,
		);
		assert.equal(calls, 1);
		assert.deepEqual(log, []);
		assert.equal(holder.port, 1000);
	});

	it("gives up with the docker error after PORT_ATTEMPTS tries", async () => {
		const { holder, deps } = setup();
		let calls = 0;
		await assert.rejects(
			upOnFreePort(holder, async () => {
				calls += 1;
				throw new Error(TAKEN);
			}, deps),
			/address already in use/,
		);
		assert.equal(calls, PORT_ATTEMPTS);
	});
});
