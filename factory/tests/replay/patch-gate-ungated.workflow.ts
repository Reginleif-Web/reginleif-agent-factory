// Test-only workflow for patch-gate.test.ts: the same change without the gate (what the replay test exists to catch).
import { proxyLocalActivities } from "@temporalio/workflow";

const { Step } = proxyLocalActivities<{ Step(name: string): Promise<string> }>({ startToCloseTimeout: "5s" });

export async function Gated(): Promise<string[]> {
	const done = [await Step("first")];
	done.push(await Step("middle"));
	done.push(await Step("last"));
	return done;
}
