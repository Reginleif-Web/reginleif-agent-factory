// The vocabulary of the roles an agent run can have: one list, imported by every place that names a role (the machine contract,
// the adapters and their permission hook, the run brief of the API, the worker's state), so a role added here is seen by all of
// them and a role forgotten in one fails the type check. What each role must answer with is `role-answers.ts`.
//
// A machine role is a run of a task on a worker machine: the workflow starts it through the machine contract
// (`StartAgentExecution`) and reads its outcome from `CollectResults`. An engineer role is a run of the chief engineer on the
// Control Worker, started by the loop steps `AskChiefEngineer` and `AnswerBlock`; it never crosses the machine contract, so
// the machine contract's role list stays the machine roles. The two engineer roles differ by what the engineer decides, because
// what it must answer with differs: a right request or a block of a task.
//
// This file imports nothing: workflow code and the permission hook program both read it.
// `generate` is a run that makes text or files for a generation task (a model API or a generator), never a change of the repository.
export const MACHINE_RUN_ROLES = ["implement", "review", "settle", "plan", "generate"] as const;
export type MachineRunRole = (typeof MACHINE_RUN_ROLES)[number];

export const ENGINEER_RUN_ROLES = ["decide_right", "decide_block"] as const;
export type EngineerRunRole = (typeof ENGINEER_RUN_ROLES)[number];

/** Every role an adapter can start a run with. */
export const RUN_ROLES = [...MACHINE_RUN_ROLES, ...ENGINEER_RUN_ROLES] as const;
export type RunRole = (typeof RUN_ROLES)[number];
