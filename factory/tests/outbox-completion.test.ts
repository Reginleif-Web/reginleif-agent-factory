// Every outbox kind declares how it is completed (control/outbox-relay.ts, OUTBOX_COMPLETION), and the relay obeys the declaration:
// an effect whose result is on another machine or in a workflow ends `sent` when its handler returns and is closed only by a recorded
// terminal answer, never by "my handler returned". The test reads the `outbox_kind` check of the schema and of the migrations, so a
// kind added there without a declaration fails here.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createOutboxRelay, OUTBOX_COMPLETION, type RelayTimers } from "../control/outbox-relay.ts";
import { fakeStore, fakeTemporal } from "./outbox-relay-fakes.ts";

const FACTORY = join(dirname(fileURLToPath(import.meta.url)), "..");
const kindsOf = (text: string): string[] => {
	const match = /kind["}]?\s+IN\s*\(([^)]*)\)/u.exec(text);
	return [...(match?.[1] ?? "").matchAll(/'([a-z_]+)'/gu)].map((one) => one[1]!).sort();
};

describe("every outbox kind declares how it is completed", () => {
	it("the declaration covers exactly the kinds of the schema check and of the latest migration that defines it", () => {
		const schema = kindsOf(readFileSync(join(FACTORY, "db", "schema", "decisions.ts"), "utf8").split("\n").filter((line) => line.includes("outbox_kind")).join("\n"));
		const migrations = readdirSync(join(FACTORY, "db", "migrations")).filter((name) => name.endsWith(".sql")).sort();
		const latest = migrations.filter((name) => readFileSync(join(FACTORY, "db", "migrations", name), "utf8").includes("outbox_kind")).at(-1)!;
		const fromMigration = kindsOf(readFileSync(join(FACTORY, "db", "migrations", latest), "utf8").split("\n").filter((line) => line.includes("outbox_kind")).join("\n"));
		assert.ok(schema.length >= 6, "the schema check was found");
		assert.deepEqual(schema, fromMigration, "the schema and the migrations agree");
		assert.deepEqual(Object.keys(OUTBOX_COMPLETION).sort(), schema, "a declaration for each kind, and none for a kind that does not exist");
		for (const [kind, completion] of Object.entries(OUTBOX_COMPLETION)) assert.ok(completion === "local" || completion === "remote", `${kind} declares local or remote`);
	});

	const timers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };
	/** A row of each kind with no answer on record anywhere, and a handler that returns at once. */
	const unanswered = (kind: string) => {
		const store = fakeStore({});
		const handled: string[] = [];
		const effects = { stopRun: async () => { handled.push("stop"); }, cleanup: async () => { handled.push("cleanup"); } };
		const relay = createOutboxRelay({ repo: store.repo, workflows: fakeTemporal().client, effects, owner: "r", timers });
		store.addTask("t1", kind === "start_workflow" ? "CREATED" : "RUNNING");
		store.addDecision("d1", "t1", "pause");
		const fields = {
			start_workflow: { taskId: "t1" }, deliver_decision: { taskId: "t1", decisionId: "d1" }, wake: { taskId: "t1" },
			notify: { payload: { event: "stop_all", dedup_key: "stop_all:x" } }, stop_run: { taskId: "t1", payload: { run_id: "r", execution_id: "e" } },
			cleanup: { taskId: "t1", payload: { task_id: "t1" } },
		}[kind as keyof typeof OUTBOX_COMPLETION];
		store.addRow("row", kind, fields);
		store.unanswered.set("t1", 1);
		return { store, relay, handled };
	};

	for (const [kind, completion] of Object.entries(OUTBOX_COMPLETION)) {
		it(`${kind} (${completion}): ${completion === "remote" ? "the row stays open while no answer is on record" : "the row is done when the effect has happened"}`, async () => {
			const { store, relay } = unanswered(kind);
			await relay.pressOnce();
			for (let look = 0; look < 3; look += 1) { store.advance(3_600_000); await relay.pressOnce(); }
			assert.equal(store.rows.get("row")!.state, completion === "remote" ? "sent" : "done");
		});
	}

	it("a stop_run closes when its confirmation row appears, a cleanup when no worktree is left unanswered", async () => {
		for (const [kind, answer] of [["stop_run", (store: ReturnType<typeof fakeStore>) => store.confirmedStops.add("row")], ["cleanup", (store: ReturnType<typeof fakeStore>) => store.unanswered.set("t1", 0)]] as const) {
			const { store, relay } = unanswered(kind);
			await relay.pressOnce();
			assert.equal(store.rows.get("row")!.state, "sent", kind);
			answer(store);
			store.advance(3_600_000);
			await relay.pressOnce();
			assert.equal(store.rows.get("row")!.state, "done", kind);
		}
	});

	it("an undeclared kind is never closed unseen", async () => {
		const { store, relay } = unanswered("wake");
		store.rows.get("row")!.kind = "mystery";
		await relay.pressOnce();
		assert.equal(store.rows.get("row")!.state, "failed", "an unknown kind fails with a notice, it is never done");
	});
});
