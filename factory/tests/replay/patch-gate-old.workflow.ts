// Test-only workflow for patch-gate.test.ts: the code as it was when a history was recorded (two steps).
import { proxyLocalActivities } from "@temporalio/workflow";

const { Step } = proxyLocalActivities<{ Step(name: string): Promise<string> }>({ startToCloseTimeout: "5s" });

export async function Gated(): Promise<string[]> {
	const done = [await Step("first")];
	done.push(await Step("last"));
	return done;
}
