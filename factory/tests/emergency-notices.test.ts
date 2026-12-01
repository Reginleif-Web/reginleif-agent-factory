// An emergency action the factory takes is shown to the owner (database.md "Notifications"; the sites are listed in SITES below):
// the action writes a `notify` outbox row in its own transaction, and the relay's notify handling turns it into one open notice.
// Real PostgreSQL (disposable bench), the control repo for the writer, a fake WorkflowClient (no notify row touches Temporal).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { NOTIFY_EVENTS } from "../control/notify-effect.ts";
import { createOutboxRelay, type RelayTimers } from "../control/outbox-relay.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { CRITICAL_EVENTS, criticalReaction } from "../personnel/critical.ts";
import { connectBench, databaseBench } from "./database-bench.ts";
import { fakeTemporal } from "./outbox-relay-fakes.ts";

const benchPromise = databaseBench(import.meta.url);
const noTimers: RelayTimers = { every: () => () => undefined, sleep: async () => undefined };

let admin: ReturnType<typeof connectBench>;
let control: ReturnType<typeof connectBench>;
let relayConnection: ReturnType<typeof connectBench>;
let controlRepo: Repo;
let adminRepo: Repo;
let relayRepo: Repo;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	admin = connectBench(bench.migratorUrl);
	control = connectBench(bench.controlUrl);
	relayConnection = connectBench(bench.controlUrl);
	adminRepo = createRepo(drizzle(admin));
	controlRepo = createRepo(drizzle(control));
	relayRepo = createRepo(drizzle(relayConnection));
});
after(async () => {
	await admin?.end();
	await control?.end();
	await relayConnection?.end();
});

const newAgent = async (): Promise<string> => {
	const id = randomUUID();
	await adminRepo.agents.create({ id, name: `notice-agent-${id}`, provider: "test", adapterType: "test", capabilities: [], enabled: true, concurrencyLimit: 1, configuration: {} });
	return id;
};
const orderOf = async (dedupKey: string) => Array.from(await admin`SELECT id, state FROM outbox_events WHERE kind = 'notify' AND payload->>'dedup_key' = ${dedupKey}`);
const noticesOf = async (dedupKey: string) => Array.from(await admin`SELECT event_type, state, occurrences FROM notifications WHERE dedup_key = ${dedupKey}`);
const deliver = async (dedupKey: string): Promise<void> => {
	const relay = createOutboxRelay({ repo: relayRepo, workflows: fakeTemporal().client, owner: "emergency-relay", timers: noTimers });
	for (let round = 0; round < 5; round += 1) {
		await relay.pressOnce();
		if ((await orderOf(dedupKey))[0]?.state === "done") return;
	}
	assert.fail(`the notify row ${dedupKey} was not delivered`);
};
const redeliver = async (dedupKey: string): Promise<void> => {
	// A crash after the notice and before the row was closed: the same row comes again.
	await admin`UPDATE outbox_events SET state = 'pending', next_attempt_at = NULL, lease_owner = NULL, lease_until = NULL, done_at = NULL WHERE kind = 'notify' AND payload->>'dedup_key' = ${dedupKey}`;
	await deliver(dedupKey);
};

// The emergency or protective actions the spec says the owner must see, and how each reaches the owner. A site that is not here is
// either the owner's own act with the answer in its response (rights revoke, cancel), or reaches the owner through the ordinary
// task notices (a quarantine is a BLOCKED task with handler `owner`: `task_blocked`; the physical module is built with robotics).
const SITES: readonly { readonly site: string; readonly event: (typeof NOTIFY_EVENTS)[number]; readonly dedupKey: string; readonly write: () => Promise<void> }[] = [
	...CRITICAL_EVENTS.map((event) => {
		const eventKey = `table-${event}-${randomUUID()}`;
		return { site: `critical reaction: ${event}`, event: "critical_reaction" as const, dedupKey: `critical_reaction:${eventKey}`, write: async () => { await criticalReaction(controlRepo, { event, eventKey, agentId: await newAgent() }); } };
	}),
	{
		// The shape the stop-all handler writes (api/handlers/client.ts; the handler's own test pins the key).
		site: "owner stop-all", event: "stop_all", dedupKey: `stop_all:${randomUUID()}`,
		write: async function (this: { dedupKey: string }) {
			await admin`INSERT INTO outbox_events (id, kind, state, attempts, payload) VALUES (${randomUUID()}, 'notify', 'pending', 0, ${JSON.stringify({ event: "stop_all", dedup_key: this.dedupKey })}::jsonb)`;
		},
	},
];

describe("emergency actions reach the owner", () => {
	it("a critical reaction produces exactly one owner notification, and a repeated delivery adds none", async () => {
		const eventKey = `once-${randomUUID()}`;
		const agentId = await newAgent();
		await criticalReaction(controlRepo, { event: "secret_leaked", eventKey, agentId });
		const key = `critical_reaction:${eventKey}`;
		assert.deepEqual(await noticesOf(key), [], "nothing is raised before the relay runs");
		await deliver(key);
		assert.deepEqual(await noticesOf(key), [{ event_type: "critical_reaction", state: "open", occurrences: 1 }]);
		await redeliver(key);
		assert.equal((await noticesOf(key)).length, 1, "a repeated delivery meets the open dedup key");
	});

	for (const site of SITES) {
		it(`site: ${site.site} writes its order and the relay raises one notice`, async () => {
			await site.write.call(site);
			assert.equal((await orderOf(site.dedupKey)).length, 1, "the order is written by the action");
			await deliver(site.dedupKey);
			const notices = await noticesOf(site.dedupKey);
			assert.equal(notices.length, 1);
			assert.equal(notices[0]!.event_type, site.event);
			assert.equal(notices[0]!.state, "open");
		});
	}

	it("every notice type of a notify order is accepted by the notifications check", async () => {
		for (const event of NOTIFY_EVENTS) {
			const key = `check-${event}-${randomUUID()}`;
			await admin`INSERT INTO notifications (id, event_type, dedup_key, state, occurrences) VALUES (${randomUUID()}, ${event}, ${key}, 'open', 1)`;
			assert.equal((await noticesOf(key)).length, 1);
		}
	});

	it("a notify row that names no known notice ends failed and is never closed as delivered", async () => {
		const id = randomUUID();
		await admin`INSERT INTO outbox_events (id, kind, state, attempts, payload) VALUES (${id}, 'notify', 'pending', 0, ${JSON.stringify({ event: "mystery", dedup_key: "x" })}::jsonb)`;
		const relay = createOutboxRelay({ repo: relayRepo, workflows: fakeTemporal().client, owner: "emergency-relay", timers: noTimers });
		for (let round = 0; round < 5; round += 1) await relay.pressOnce();
		assert.equal((await admin`SELECT state FROM outbox_events WHERE id = ${id}`)[0]!.state, "failed");
	});
});
