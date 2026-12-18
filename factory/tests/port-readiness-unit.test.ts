// "Healthy" must mean reachable the way the tests connect: through 127.0.0.1:<published port>. The container healthcheck runs
// inside the container, and postgres.js does not retry a refused connection (the cause of the one refusal seen is not proven,
// see deploy/lib.ts). waitPortAccepts is the host-side readiness probe; the scan below keeps it after every waitHealthy that precedes host
// connections.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PORT_ACCEPT_BOUND_MS, waitPortAccepts, type Clock } from "../deploy/lib.ts";

const fakeClock = (): Clock & { sleeps: number } => {
	let now = 0;
	const clock = {
		sleeps: 0,
		now: () => now,
		sleep: async (milliseconds: number) => {
			clock.sleeps += 1;
			now += milliseconds;
		},
	};
	return clock;
};

const refused = (): NodeJS.ErrnoException => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

describe("waitPortAccepts", () => {
	it("returns after a refusal streak once the port accepts", async () => {
		const clock = fakeClock();
		let attempts = 0;
		await waitPortAccepts(5432, 60_000, {
			clock,
			connect: async () => {
				attempts += 1;
				if (attempts <= 3) throw attempts === 2 ? Object.assign(new Error("reset"), { code: "ECONNRESET" }) : refused();
			},
		});
		assert.equal(attempts, 4);
		assert.equal(clock.sleeps, 3);
	});

	it("throws naming the port at the deadline", async () => {
		const clock = fakeClock();
		await assert.rejects(
			waitPortAccepts(54329, 1_000, { clock, connect: async () => { throw refused(); } }),
			/port 54329 on 127\.0\.0\.1 does not accept connections after 1000 ms \(last error: ECONNREFUSED\)/,
		);
	});

	it("does not retry an error that is not a refusal", async () => {
		let attempts = 0;
		await assert.rejects(
			waitPortAccepts(1, 1_000, { clock: fakeClock(), connect: async () => { attempts += 1; throw Object.assign(new Error("x"), { code: "EACCES" }); } }),
			/x/,
		);
		assert.equal(attempts, 1);
	});

	it("the default bound is three healthcheck intervals", () => {
		assert.equal(PORT_ACCEPT_BOUND_MS, 30_000);
	});

	it("a real closed port is refused, a real listening port is accepted", async () => {
		const server = createServer();
		await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
		const port = (server.address() as { port: number }).port;
		await waitPortAccepts(port, 5_000, { clock: fakeClock() });
		await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
		await assert.rejects(waitPortAccepts(port, 300, { clock: fakeClock() }), new RegExp(`port ${port} on 127\\.0\\.0\\.1 does not accept`));
	});
});

describe("every waitHealthy before host connections is followed by the host probe", () => {
	const ROOT = fileURLToPath(new URL("..", import.meta.url));
	const nextCodeLine = (lines: string[], from: number): string => lines.slice(from + 1).find((line) => line.trim() !== "") ?? "";
	for (const [file, expected] of [["deploy/lib.ts", 1], ["tests/helpers.ts", 3]] as const) {
		it(`${file}: ${expected} call site(s)`, () => {
			const lines = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8").split(/\r?\n/);
			const sites = lines.flatMap((line, index) => (/^\s*await waitHealthy\(/.test(line) ? [index] : []));
			// deploy/lib.ts also holds waitHealthy's own definition, which is not a call statement.
			assert.equal(sites.length, expected, `${file} (${ROOT})`);
			for (const index of sites) assert.match(nextCodeLine(lines, index), /await waitPortAccepts\(/, `${file}:${index + 1}`);
		});
	}
});
