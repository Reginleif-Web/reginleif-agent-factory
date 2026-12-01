// The chief engineer port, not wired yet. The real implementation is the control component's bounded steps (control/activities/
// engineer-run.ts: runEngineer over an AskChiefEngineerWiring from control/engineer-wiring.ts), which read and write task_runs and the
// settings in Postgres, so they cannot be started from this harness without a database and a seeded task; how the live engineer runs
// are started is the lead's decision. Until then the port says `wired: false` and the driver refuses the engineer runs before it
// spends any budget; its methods throw the same message if something calls them anyway.
import type { EngineerPort } from "./types.ts";

export const ENGINEER_NOT_WIRED_MESSAGE = "the engineer port is not wired: the lead decides how the live engineer runs are started";

const refuse = async (): Promise<never> => {
	throw new Error(ENGINEER_NOT_WIRED_MESSAGE);
};

export const notWiredYet: EngineerPort = { wired: false, askRightRequest: refuse, answerBlock: refuse };
