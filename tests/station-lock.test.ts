import type { LockDecision, LockInputs } from "../src/station-lock.js";

import { describe, expect, test } from "bun:test";

import { BOOT_TOLERANCE_MS } from "../src/station-config.js";
import { decideLock, LOCK_STATE_FILE, lockAtBoot } from "../src/station-lock.js";
import { WINLOGON_KEY } from "../src/station-registry.js";
import { BOOT_ZERO, createStationWorld, STATION_ROOT, STATION_USER } from "./fakes/station-world.js";
import type { StationWorld } from "./fakes/station-world.js";

const MINUTE = 60_000;
const WINDOW = 60 * MINUTE;

const base: LockInputs = { autologon: true, autologonUser: STATION_USER, currentUser: STATION_USER, uptimeMs: 90_000, windowMs: WINDOW, bootStartMs: BOOT_ZERO, previousBootStartMs: null };

// The cases of the rule, each with the answer a person would give. The mutation check below runs the same table against deliberately
// broken copies of the rule: every copy must fail at least one case, or the table says nothing about that part of the rule.
const CASES: Array<{ name: string; input: Partial<LockInputs>; expected: LockDecision }> = [
	{ name: "the boot's own autologon locks", input: {}, expected: { lock: true, reason: "boot-logon" } },
	{ name: "a manual sign-in later in the same boot does not lock", input: { uptimeMs: 3 * 60 * MINUTE, previousBootStartMs: BOOT_ZERO }, expected: { lock: false, reason: "boot-already-handled" } },
	{ name: "a manual sign-in minutes after the autologon, inside the window, does not lock", input: { uptimeMs: 5 * MINUTE, previousBootStartMs: BOOT_ZERO + 2_000 }, expected: { lock: false, reason: "boot-already-handled" } },
	{ name: "a logon that comes long after the boot does not lock", input: { uptimeMs: 3 * 60 * MINUTE }, expected: { lock: false, reason: "late-logon" } },
	{ name: "a logon exactly at the window's end is late", input: { uptimeMs: WINDOW }, expected: { lock: false, reason: "late-logon" } },
	{ name: "a logon one millisecond inside the window locks (a long update boot)", input: { uptimeMs: WINDOW - 1 }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "autologon switched off: nothing was automatic, no lock", input: { autologon: false }, expected: { lock: false, reason: "autologon-off" } },
	{ name: "autologon configured for another user does not lock this one", input: { autologonUser: "someone-else" }, expected: { lock: false, reason: "other-user" } },
	{ name: "the user name compares without case", input: { autologonUser: STATION_USER.toUpperCase() }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "an unreadable autologon state locks: a spare PIN costs less than an open desktop", input: { autologon: "unknown", autologonUser: null }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "a new boot is judged again even though the last boot was handled", input: { previousBootStartMs: BOOT_ZERO - 2 * 60 * MINUTE }, expected: { lock: true, reason: "boot-logon" } },
	{ name: "the same boot differs by less than the tolerance after a clock step", input: { previousBootStartMs: BOOT_ZERO - (BOOT_TOLERANCE_MS - 1) }, expected: { lock: false, reason: "boot-already-handled" } },
	{ name: "a boot just beyond the tolerance is another boot (a restart right after a restart)", input: { previousBootStartMs: BOOT_ZERO - BOOT_TOLERANCE_MS }, expected: { lock: true, reason: "boot-logon" } },
];

describe("the lock decision", () => {
	for (const { name, input, expected } of CASES) test(name, () => expect(decideLock({ ...base, ...input })).toEqual(expected));

	// Each broken copy drops or distorts one part of the rule.
	const MUTANTS: Record<string, (input: LockInputs) => LockDecision> = {
		"ignores the marker of the boot": (input) => decideLock({ ...input, previousBootStartMs: null }),
		"ignores that autologon is off": (input) => decideLock({ ...input, autologon: true }),
		"ignores whose autologon it is": (input) => decideLock({ ...input, autologonUser: null }),
		"ignores the uptime bound": (input) => decideLock({ ...input, uptimeMs: 0 }),
		"takes the window's end as inside": (input) => decideLock({ ...input, uptimeMs: input.uptimeMs === input.windowMs ? input.uptimeMs - 1 : input.uptimeMs }),
		"never locks": (input) => ({ lock: false, reason: decideLock(input).reason }),
		"always locks": (input) => ({ lock: true, reason: decideLock(input).reason }),
		"compares the boot start exactly": (input) => decideLock({ ...input, previousBootStartMs: input.previousBootStartMs === null ? null : input.previousBootStartMs === input.bootStartMs ? input.previousBootStartMs : input.previousBootStartMs + BOOT_TOLERANCE_MS * 2 }),
		"widens the boot tolerance to an hour": (input) => decideLock({ ...input, previousBootStartMs: input.previousBootStartMs !== null && Math.abs(input.previousBootStartMs - input.bootStartMs) < 60 * MINUTE ? input.bootStartMs : input.previousBootStartMs }),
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

const advance = (world: StationWorld, ms: number): void => { world.clock.now += ms; world.host.uptime += ms; };
const autologonOn = (world: StationWorld): void => { world.setReg(WINLOGON_KEY, "AutoAdminLogon", "1"); world.setReg(WINLOGON_KEY, "DefaultUserName", STATION_USER); };

describe("lock at boot", () => {
	test("the boot's autologon locks once, hidden, and a manual sign-in later in the day does not lock again", async () => {
		const world = createStationWorld();
		autologonOn(world);
		const first = await lockAtBoot(world.runtime, world.host);
		expect(first).toEqual({ ok: true, value: { locked: true, reason: "boot-logon", uptimeSeconds: 120 } });
		expect(world.locks).toBe(1);
		// The owner signs out and signs in with the PIN eight hours later, same boot.
		advance(world, 8 * 60 * MINUTE);
		const manual = await lockAtBoot(world.runtime, world.host);
		expect(manual).toMatchObject({ ok: true, value: { locked: false, reason: "boot-already-handled" } });
		expect(world.locks).toBe(1);
	});

	test("a sign-in a few minutes after the autologon, inside the window, is not locked either", async () => {
		const world = createStationWorld();
		autologonOn(world);
		await lockAtBoot(world.runtime, world.host);
		advance(world, 4 * MINUTE);
		expect(await lockAtBoot(world.runtime, world.host)).toMatchObject({ ok: true, value: { locked: false } });
		expect(world.locks).toBe(1);
	});

	test("the next boot locks again", async () => {
		const world = createStationWorld();
		autologonOn(world);
		await lockAtBoot(world.runtime, world.host);
		// A reboot an hour later: the clock moves on, the uptime starts over.
		world.clock.now += 60 * MINUTE;
		world.host.uptime = 90_000;
		expect(await lockAtBoot(world.runtime, world.host)).toMatchObject({ ok: true, value: { locked: true } });
		expect(world.locks).toBe(2);
	});

	test("a first logon that comes long after the boot is not locked and is recorded as the boot's first logon", async () => {
		const world = createStationWorld();
		autologonOn(world);
		advance(world, 5 * 60 * MINUTE);
		expect(await lockAtBoot(world.runtime, world.host)).toMatchObject({ ok: true, value: { locked: false, reason: "late-logon" } });
		expect(world.locks).toBe(0);
		expect(JSON.parse(world.harness.fs.files.get(`${STATION_ROOT}/station/${LOCK_STATE_FILE}`) ?? "{}")).toMatchObject({ locked: false, reason: "late-logon" });
	});

	test("without autologon, or with another user's, a sign-in is never locked", async () => {
		const off = createStationWorld();
		expect(await lockAtBoot(off.runtime, off.host)).toMatchObject({ ok: true, value: { locked: false, reason: "autologon-off" } });
		const other = createStationWorld();
		other.setReg(WINLOGON_KEY, "AutoAdminLogon", "1");
		other.setReg(WINLOGON_KEY, "DefaultUserName", "someone-else");
		expect(await lockAtBoot(other.runtime, other.host)).toMatchObject({ ok: true, value: { locked: false, reason: "other-user" } });
		expect(off.locks + other.locks).toBe(0);
	});

	test("the window is a setting", async () => {
		const world = createStationWorld();
		autologonOn(world);
		world.harness.fs.seed(`${STATION_ROOT}/station/config.json`, JSON.stringify({ lockBootWindowMinutes: 1 }));
		expect(await lockAtBoot(world.runtime, world.host)).toMatchObject({ ok: true, value: { locked: false, reason: "late-logon" } });
	});

	test("a lock call that fails is an error, and nothing is recorded, so the next logon of the boot tries again", async () => {
		const world = createStationWorld();
		autologonOn(world);
		world.options.lockExit = 1;
		expect(await lockAtBoot(world.runtime, world.host)).toMatchObject({ ok: false, error: { code: "station-lock" } });
		expect(world.harness.fs.files.has(`${STATION_ROOT}/station/${LOCK_STATE_FILE}`)).toBe(false);
		world.options.lockExit = 0;
		expect(await lockAtBoot(world.runtime, world.host)).toMatchObject({ ok: true, value: { locked: true } });
	});

	test("it reads the two Winlogon values by name and never asks for the password", async () => {
		const world = createStationWorld();
		world.seedDefaults();
		autologonOn(world);
		await lockAtBoot(world.runtime, world.host);
		expect(world.reads.sort()).toEqual([`${WINLOGON_KEY} AutoAdminLogon`, `${WINLOGON_KEY} DefaultUserName`].sort());
	});

	test("it refuses to run outside Windows", async () => {
		const world = createStationWorld();
		expect(await lockAtBoot({ ...world.runtime, platform: "linux" }, world.host)).toMatchObject({ ok: false, error: { code: "station-unsupported" } });
	});
});
