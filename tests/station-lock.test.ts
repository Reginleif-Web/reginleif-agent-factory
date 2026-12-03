import type { LockDecision, LockInputs } from "../src/station-lock.js";
import type { StationWorld } from "./fakes/station-world.js";

import { describe, expect, test } from "bun:test";

import { readBootIdentity } from "../src/station-boot.js";
import { decideLock, LOCK_STATE_FILE, lockAtBoot } from "../src/station-lock.js";
import { WINLOGON_KEY } from "../src/station-registry.js";
import { BOOT_ZERO, createStationWorld, STATION_ROOT, STATION_USER } from "./fakes/station-world.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const base: LockInputs = { autologon: true, autologonUser: STATION_USER, currentUser: STATION_USER, bootId: "72000@boot-a", previousBootId: null };

// The cases of the rule, each with the answer a person would give. The mutation check below runs the same table against deliberately
// broken copies of the rule: every copy must fail at least one case, or the table says nothing about that part of the rule.
const CASES: Array<{ name: string; input: Partial<LockInputs>; expected: LockDecision }> = [
	{ name: "the first logon of a boot locks", input: {}, expected: { lock: true, reason: "boot-logon" } },
	{ name: "a manual sign-in later in the same boot does not lock, whatever the time", input: { previousBootId: "72000@boot-a" }, expected: { lock: false, reason: "boot-already-handled" } },
	{ name: "a new boot is judged again even though the last boot was handled", input: { previousBootId: "71000@boot-old" }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "the same record number at another time is another boot (the log was cleared)", input: { previousBootId: "72000@boot-b" }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "autologon switched off: nothing was automatic, no lock", input: { autologon: false }, expected: { lock: false, reason: "autologon-off" } },
	{ name: "autologon configured for another user does not lock this one", input: { autologonUser: "someone-else" }, expected: { lock: false, reason: "other-user" } },
	{ name: "the user name compares without case", input: { autologonUser: STATION_USER.toUpperCase() }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "an unreadable autologon state locks: a spare PIN costs less than an open desktop", input: { autologon: "unknown", autologonUser: null }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "an unreadable boot locks", input: { bootId: null }, expected: { lock: true, reason: "boot-unknown" } },
	{ name: "an unreadable boot is never taken for the handled one", input: { bootId: null, previousBootId: null }, expected: { lock: true, reason: "boot-unknown" } },
	{ name: "an unreadable boot with autologon off still does not lock", input: { bootId: null, autologon: false }, expected: { lock: false, reason: "autologon-off" } },
];

describe("the lock decision", () => {
	for (const { name, input, expected } of CASES) test(name, () => expect(decideLock({ ...base, ...input })).toEqual(expected));

	// Each broken copy drops or distorts one part of the rule.
	const MUTANTS: Record<string, (input: LockInputs) => LockDecision> = {
		"ignores the marker of the boot": (input) => decideLock({ ...input, previousBootId: null }),
		"ignores that autologon is off": (input) => decideLock({ ...input, autologon: true }),
		"ignores whose autologon it is": (input) => decideLock({ ...input, autologonUser: null }),
		"never locks": (input) => ({ lock: false, reason: decideLock(input).reason }),
		"always locks": (input) => ({ lock: true, reason: decideLock(input).reason }),
		"treats an unreadable boot as handled": (input) => decideLock({ ...input, bootId: input.bootId ?? "unreadable", previousBootId: input.bootId === null ? "unreadable" : input.previousBootId }),
		"treats an unreadable boot as no boot to lock for": (input) => (input.bootId === null && input.autologon !== false ? { lock: false, reason: "boot-unknown" } : decideLock(input)),
		"compares the record number only": (input) => decideLock({ ...input, bootId: input.bootId?.split("@")[0] ?? null, previousBootId: input.previousBootId?.split("@")[0] ?? null }),
		"treats an unreadable autologon state as off": (input) => decideLock({ ...input, autologon: input.autologon === "unknown" ? false : input.autologon }),
	};
	for (const [name, mutant] of Object.entries(MUTANTS)) {
		test(`mutation check: a rule that ${name} fails the table`, () => {
			const failing = CASES.filter(({ input, expected }) => {
				const answer = mutant({ ...base, ...input });
				return answer.lock !== expected.lock || answer.reason !== expected.reason;
			});
			expect(failing.length).toBeGreaterThan(0);
		});
	}
});

// The lock is off by the owner's choice (`lockAtBoot` false, the default); these worlds turn it on.
const lockWorld = (): StationWorld => {
	const world = createStationWorld();
	world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ lockAtBoot: true }));
	return world;
};
const advance = (world: StationWorld, ms: number): void => { world.clock.now += ms; };
const autologonOn = (world: StationWorld): void => { world.setReg(WINLOGON_KEY, "AutoAdminLogon", "1"); world.setReg(WINLOGON_KEY, "DefaultUserName", STATION_USER); };
const record = (world: StationWorld): Record<string, unknown> => JSON.parse(world.harness.fs.files.get(`${STATION_ROOT}/station/${LOCK_STATE_FILE}`) ?? "{}") as Record<string, unknown>;

describe("the boot identity", () => {
	test("it is the newest Kernel-Boot event 27 of the System log: record number and time, read with no administrator tool", async () => {
		const world = lockWorld();
		const boot = await readBootIdentity(world.runtime);
		expect(boot).toEqual({ id: "72000@2026-12-03T09:00:00.0001234Z", atMs: BOOT_ZERO });
		const call = world.calls.find((entry) => entry.startsWith("wevtutil "));
		expect(call).toContain("qe System");
		expect(call).toContain("Microsoft-Windows-Kernel-Boot");
		expect(call).toContain("EventID=27");
		expect(call).toContain("/c:1 /rd:true");
		// A later start is the newest event, and the identity moves with it.
		advance(world, HOUR);
		world.boot("fast-startup");
		const later = await readBootIdentity(world.runtime);
		expect(later?.atMs).toBe(BOOT_ZERO + 2 * MINUTE + HOUR);
		expect(later?.id).not.toBe(boot?.id);
	});

	test("a failing query, an empty log and an unparsable answer are all unknown", async () => {
		const failing = createStationWorld();
		failing.eventLog.readable = false;
		expect(await readBootIdentity(failing.runtime)).toBeNull();
		const empty = createStationWorld();
		empty.eventLog.events.length = 0;
		expect(await readBootIdentity(empty.runtime)).toBeNull();
		const garbled = createStationWorld();
		const run = garbled.runtime.process.run;
		garbled.runtime.process.run = async (command, args, options) => (command === "wevtutil" ? { ok: true, value: { stdout: "<Event><System><EventRecordID>5</EventRecordID></System></Event>", stderr: "", exitCode: 0 } } : run(command, args, options));
		expect(await readBootIdentity(garbled.runtime)).toBeNull();
	});
});

describe("lock at boot", () => {
	test("a cold boot locks once, and a manual sign-in later in the day does not lock again", async () => {
		const world = lockWorld();
		autologonOn(world);
		const first = await lockAtBoot(world.runtime);
		expect(first).toEqual({ ok: true, value: { locked: true, reason: "boot-logon", bootId: "72000@2026-12-03T09:00:00.0001234Z", configError: null } });
		expect(world.locks).toBe(1);
		expect(record(world)).toMatchObject({ bootId: "72000@2026-12-03T09:00:00.0001234Z", bootAt: "2026-12-03T09:00:00.000Z", locked: true, reason: "boot-logon" });
		// The owner signs out and signs in with the PIN eight hours later, same boot: no event was written, nothing changes.
		advance(world, 8 * HOUR);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "boot-already-handled" } });
		advance(world, 20 * MINUTE);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "boot-already-handled" } });
		expect(world.locks).toBe(1);
	});

	test("a start from the Fast Startup image locks, though the uptime kept counting and the user was signed out", async () => {
		const world = lockWorld();
		autologonOn(world);
		await lockAtBoot(world.runtime);
		// "Shut down" in the evening, power on the next morning: the kernel resumes from the image, Autologon signs in, the task fires.
		advance(world, 9 * HOUR);
		world.boot("fast-startup");
		advance(world, 30_000);
		expect(world.uptimeMs()).toBeGreaterThan(9 * HOUR);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true, reason: "boot-logon" } });
		expect(world.locks).toBe(2);
		// And the owner's later sign-in of that boot is still a non-event.
		advance(world, 3 * HOUR);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "boot-already-handled" } });
		expect(world.locks).toBe(2);
	});

	test("a restart locks, and so does the next cold boot, however soon", async () => {
		const world = lockWorld();
		autologonOn(world);
		await lockAtBoot(world.runtime);
		advance(world, 5 * MINUTE);
		world.boot("restart");
		advance(world, 40_000);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true } });
		advance(world, 2 * MINUTE);
		world.boot("cold");
		advance(world, 40_000);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true } });
		expect(world.locks).toBe(3);
	});

	test("a first logon long after the boot still locks: the boot's own autologon is the only first logon there is", async () => {
		const world = lockWorld();
		autologonOn(world);
		advance(world, 5 * HOUR);
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true, reason: "boot-logon" } });
	});

	test("an unreadable System log locks, records no boot, and locks again at the next logon", async () => {
		const world = lockWorld();
		autologonOn(world);
		world.eventLog.readable = false;
		expect(await lockAtBoot(world.runtime)).toEqual({ ok: true, value: { locked: true, reason: "boot-unknown", bootId: null, configError: null } });
		expect(record(world)).toMatchObject({ bootId: null, locked: true, reason: "boot-unknown" });
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true, reason: "boot-unknown" } });
		expect(world.locks).toBe(2);
		// The log comes back: the next logon is judged by the boot again and is the first one of it.
		world.eventLog.readable = true;
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true, reason: "boot-logon" } });
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "boot-already-handled" } });
	});

	test("mutation check: a boot identity taken from the uptime alone fails the Fast Startup start", async () => {
		// The old rule: this boot began at now - uptime. It is right for a cold boot and a restart and wrong for a start from the image.
		const uptimeBoot = (world: StationWorld) => async () => {
			const atMs = world.clock.now - world.uptimeMs();
			return { id: String(Math.round(atMs / 15_000)), atMs };
		};
		const scenario = async (readBoot?: (world: StationWorld) => ReturnType<typeof uptimeBoot>): Promise<boolean[]> => {
			const world = lockWorld();
			autologonOn(world);
			const read = readBoot === undefined ? undefined : readBoot(world);
			const answers: boolean[] = [];
			const logon = async () => {
				const result = await lockAtBoot(world.runtime, read);
				answers.push(result.ok && result.value.locked);
			};
			await logon();
			advance(world, 9 * HOUR);
			world.boot("fast-startup");
			advance(world, 30_000);
			await logon();
			advance(world, 3 * HOUR);
			world.boot("restart");
			advance(world, 30_000);
			await logon();
			return answers;
		};
		expect(await scenario()).toEqual([true, true, true]);
		expect(await scenario(uptimeBoot)).toEqual([true, false, true]);
	});

	test("without autologon, or with another user's, a sign-in is never locked", async () => {
		const off = lockWorld();
		expect(await lockAtBoot(off.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "autologon-off" } });
		const other = lockWorld();
		other.setReg(WINLOGON_KEY, "AutoAdminLogon", "1");
		other.setReg(WINLOGON_KEY, "DefaultUserName", "someone-else");
		expect(await lockAtBoot(other.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "other-user" } });
		expect(off.locks + other.locks).toBe(0);
	});

	// Fail closed: a settings file the station refuses must not leave the autologon desktop open. The lock reads no setting, so each kind of
	// refusal still locks, once per boot, and the outcome carries the reason it was refused. Reverting to an early return on a refused
	// file fails every one of these (checked by hand when the test was written).
	const BAD_CONFIGS: Array<{ kind: string; text: string; mentions: string }> = [
		{ kind: "bad JSON", text: "{ not json", mentions: "station/config.json" },
		{ kind: "not an object", text: "[1, 2]", mentions: "one JSON object" },
		{ kind: "an unknown key (a setting of the old rule)", text: JSON.stringify({ lockBootWindowMinutes: 1 }), mentions: "lockBootWindowMinutes" },
		{ kind: "a value out of bounds", text: JSON.stringify({ restoreMax: -1 }), mentions: "restoreMax" },
		{ kind: "a value of the wrong type", text: JSON.stringify({ restoreGapSeconds: "5" }), mentions: "restoreGapSeconds" },
	];
	for (const { kind, text, mentions } of BAD_CONFIGS) {
		test(`a settings file with ${kind} still locks the boot's autologon, and says why it was refused`, async () => {
			const world = lockWorld();
			autologonOn(world);
			world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, text);
			const result = await lockAtBoot(world.runtime);
			expect(result).toMatchObject({ ok: true, value: { locked: true, reason: "boot-logon" } });
			expect(result.ok && result.value.configError).toContain(mentions);
			expect(world.locks).toBe(1);
			expect(record(world)).toMatchObject({ locked: true, reason: "boot-logon" });
			// The marker works as usual: a later sign-in of the same boot is a non-event.
			expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "boot-already-handled" } });
			expect(world.locks).toBe(1);
		});
	}

	test("a refused settings file does not turn the other rules off: autologon off does not lock, an unknown boot still does", async () => {
		const off = lockWorld();
		off.harness.fs.seed(`${STATION_ROOT}/station/config.json`, "{ not json");
		expect(await lockAtBoot(off.runtime)).toMatchObject({ ok: true, value: { locked: false, reason: "autologon-off" } });
		const unknown = lockWorld();
		unknown.harness.fs.seed(`${STATION_ROOT}/station/config.json`, "{ not json");
		unknown.eventLog.readable = false;
		autologonOn(unknown);
		expect(await lockAtBoot(unknown.runtime)).toMatchObject({ ok: true, value: { locked: true, reason: "boot-unknown" } });
	});

	// The owner's decision: no lock at boot. The setting is read first, so nothing else is read, nothing is locked and nothing is recorded.
	// Mutation check by hand: dropping the early return makes the first test lock (autologon is on in that world).
	test("lockAtBoot off (the default, or written false): it exits without locking, reading the registry or recording a boot", async () => {
		const defaults = createStationWorld();
		autologonOn(defaults);
		const written = createStationWorld();
		autologonOn(written);
		written.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ lockAtBoot: false }));
		for (const world of [defaults, written]) {
			world.reads.length = 0;
			expect(await lockAtBoot(world.runtime)).toEqual({ ok: true, value: { locked: false, reason: "lock-disabled", bootId: null, configError: null } });
			expect(world.locks).toBe(0);
			expect(world.reads).toEqual([]);
			expect(world.harness.fs.files.has(`${STATION_ROOT}/station/${LOCK_STATE_FILE}`)).toBe(false);
		}
	});

	test("a lockAtBoot that is not true or false is refused by the settings, and the lock stays fail-closed", async () => {
		const world = createStationWorld();
		autologonOn(world);
		world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ lockAtBoot: 1 }));
		const result = await lockAtBoot(world.runtime);
		expect(result).toMatchObject({ ok: true, value: { locked: true, reason: "boot-logon" } });
		expect(result.ok && result.value.configError).toContain("lockAtBoot");
	});

	test("a lock call that fails is an error, and nothing is recorded, so the next logon of the boot tries again", async () => {
		const world = lockWorld();
		autologonOn(world);
		world.options.lockExit = 1;
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: false, error: { code: "station-lock" } });
		expect(world.harness.fs.files.has(`${STATION_ROOT}/station/${LOCK_STATE_FILE}`)).toBe(false);
		world.options.lockExit = 0;
		expect(await lockAtBoot(world.runtime)).toMatchObject({ ok: true, value: { locked: true } });
	});

	test("it reads the two Winlogon values by name and never asks for the password", async () => {
		const world = lockWorld();
		world.seedDefaults();
		autologonOn(world);
		await lockAtBoot(world.runtime);
		expect(world.reads.sort()).toEqual([`${WINLOGON_KEY} AutoAdminLogon`, `${WINLOGON_KEY} DefaultUserName`].sort());
	});

	test("it refuses to run outside Windows", async () => {
		const world = lockWorld();
		expect(await lockAtBoot({ ...world.runtime, platform: "linux" })).toMatchObject({ ok: false, error: { code: "station-unsupported" } });
	});
});
