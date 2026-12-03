import type { RuntimePorts } from "./ports.js";

import { atomicWrite, joinPath } from "./file-system.js";
import { messagesFor } from "./messages.js";

// Who ended a session. A session the owner ends through rig (`raf session stop`, `cleanup`, `mode`) is killed, so Claude Code's SessionEnd
// hook may not run and its process file stays, which looks the same as a session that a reboot cut short. This marker tells them apart for
// the restore after a reboot (docs/superpowers/specs/station-autostart-design.md, "Which sessions are restored"): it records when the owner
// ended the session, and the restore ignores the session unless a process started after that moment (a later `raf session run`).

const OWNER_END_FILE = "owner-ended.json";

const markerPath = (runtime: RuntimePorts, id: string): string => joinPath(runtime.dataRoot, "sessions", id, OWNER_END_FILE);

// Best effort by design: the stop that calls it has already done its work, and a marker that could not be written only means the
// restore may bring the session back once, which the owner can end again.
export const markOwnerEnded = async (runtime: RuntimePorts, id: string): Promise<void> => {
	try {
		await atomicWrite(runtime.fs, markerPath(runtime, id), `${JSON.stringify({ endedAt: runtime.clock.nowText() })}\n`, messagesFor(runtime.language));
	} catch { /* advisory marker */ }
};

// When the owner last ended the session (ms), or null.
export const readOwnerEndedAt = async (runtime: RuntimePorts, id: string): Promise<number | null> => {
	try {
		const value: unknown = JSON.parse(await runtime.fs.readText(markerPath(runtime, id)));
		const text = typeof value === "object" && value !== null && "endedAt" in value && typeof value.endedAt === "string" ? value.endedAt : null;
		const parsed = text === null ? Number.NaN : Date.parse(text);
		return Number.isFinite(parsed) ? parsed : null;
	} catch { return null; }
};
