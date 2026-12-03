import type { RuntimePorts } from "./ports.js";

// The identity of the current boot (docs/superpowers/specs/station-autostart-design.md, "The boot identity"): the newest event 27 of
// Microsoft-Windows-Kernel-Boot in the System log. Windows writes it once per start of the kernel, with the boot type: 0x0 cold start
// (a restart is one too), 0x1 start from the Fast Startup hibernation image, 0x2 resume from hibernation. It is written for every one of
// them and by nothing else, so a sign-out followed by a sign-in leaves it as it is, and uptime (which Fast Startup keeps counting
// across a shutdown) is not used. Reading the System log through `wevtutil qe` needs no administrator rights.

export type BootIdentity = {
	// Record number and time of the event, together: the log's record numbers start over after the log is cleared, so the pair is the identity.
	id: string;
	// When the kernel started (wall clock, ms): sessions whose processes were created before it did not survive it.
	atMs: number;
};

const BOOT_QUERY = "*[System[Provider[@Name='Microsoft-Windows-Kernel-Boot'] and (EventID=27)]]";
const QUERY_ARGUMENTS = ["qe", "System", `/q:${BOOT_QUERY}`, "/c:1", "/rd:true", "/f:xml"];
const QUERY_TIMEOUT_MS = 15_000;
const RECORD_ID = /<EventRecordID>(\d+)<\/EventRecordID>/;
// SystemTime has seven fractional digits; milliseconds are all the clock of this code has.
const SYSTEM_TIME = /<TimeCreated SystemTime=['"](\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z['"]/;
const MS_DIGITS = 3;

// Null whenever the answer cannot be trusted: the query failed, it found no event, or the event does not parse. Every caller decides
// what an unknown boot means for it (the lock locks, the restore refuses).
export const readBootIdentity = async (runtime: RuntimePorts): Promise<BootIdentity | null> => {
	const run = await runtime.process.run("wevtutil", QUERY_ARGUMENTS, { timeoutMs: QUERY_TIMEOUT_MS });
	if (!run.ok || run.value.exitCode !== 0) return null;
	const record = RECORD_ID.exec(run.value.stdout)?.[1];
	const time = SYSTEM_TIME.exec(run.value.stdout);
	if (record === undefined || time === null) return null;
	const atMs = Date.parse(`${time[1] ?? ""}.${(time[2] ?? "").padEnd(MS_DIGITS, "0").slice(0, MS_DIGITS)}Z`);
	if (!Number.isFinite(atMs)) return null;
	return { id: `${record}@${time[1] ?? ""}.${time[2] ?? ""}Z`, atMs };
};
