// Test-only workflow for patch-gate.test.ts: the same workflow after a change on a live path, the new step behind the PatchGate.
import { proxyLocalActivities } from "@temporalio/workflow";
import { patchGate } from "../../workflows/patch-gate.ts";

const { Step } = proxyLocalActivities<{ Step(name: string): Promise<string> }>({ startToCloseTimeout: "5s" });

export async function Gated(): Promise<string[]> {
	const done = [await Step("first")];
	if (patchGate.isNew("test-added-middle-step")) done.push(await Step("middle"));
	done.push(await Step("last"));
	return done;
}
