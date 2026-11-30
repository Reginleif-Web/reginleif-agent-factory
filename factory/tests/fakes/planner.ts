import { SAMPLE_OUTPUTS, type CollectOutcomeValue } from "../../contracts/machine-activities.ts";
import type { MachineFakes } from "./machine-activities.ts";
import { planned } from "./outcomes.ts";

/**
 * Every task crosses PLANNING first (temporal.md "Planning"): its planner run is the first call of PrepareWorkspace, StartAgentExecution,
 * MonitorExecution and CollectResults on the fakes. This scripts that first run to succeed, so a test that scripts the implementation
 * path (the runs after PLANNING) queues behind it and keeps its own order. Call it before the test's own scripts.
 * `outcome` is what the planner reports: `planned()` (no proposals, the task is ready as it is) unless a planning test says otherwise.
 */
export const scriptPlannerRun = (fakes: MachineFakes, outcome: CollectOutcomeValue = planned()): void => {
	fakes.PrepareWorkspace.script({ outcome: { kind: "succeed", output: SAMPLE_OUTPUTS.PrepareWorkspace } });
	fakes.StartAgentExecution.script({ outcome: { kind: "succeed", output: SAMPLE_OUTPUTS.StartAgentExecution } });
	fakes.MonitorExecution.script({ outcome: { kind: "succeed", output: { state: "exited", logOffset: 0 } } });
	fakes.CollectResults.script({ outcome: { kind: "succeed", output: outcome } });
};
