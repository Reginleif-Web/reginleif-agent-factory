import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agentRepo } from "./agents.ts";
import { artifactRepo } from "./artifacts.ts";
import { auditRepo } from "./audit.ts";
import { blockAnswerRepo } from "./block-answers.ts";
import { confirmationRepo, decisionRepo, idempotencyKeyRepo, outboxRepo, taskEventRepo } from "./decisions.ts";
import { conversationRepo, deviceRepo, deviceSessionRepo, messageRepo, notificationRepo, pollAnswerRequestRepo, pollRepo } from "./client.ts";
import { gpuLeaseRepo } from "./gpu-leases.ts";
import { historyRepo } from "./history.ts";
import { ownerRepo } from "./owners.ts";
import { personnelRepo } from "./personnel.ts";
import { policyRepo } from "./policies.ts";
import { projectRepo } from "./projects.ts";
import { registryRepo } from "./registry.ts";
import { rightAnswerRepo, rightGrantRepo, rightRequestRepo, rightsSuspensionRepo, roleAssignmentRepo, roleRepo } from "./rights.ts";
import { routingRuleRepo } from "./routing-rules.ts";
import { settingsRepo } from "./settings.ts";
import { taskReadRepo } from "./task-reads.ts";
import { taskRepo } from "./tasks.ts";
import { tokenRepo } from "./tokens.ts";
import { workerRepo } from "./workers.ts";

type RepoParts = {
	projects: ReturnType<typeof projectRepo>;
	agents: ReturnType<typeof agentRepo>;
	workers: ReturnType<typeof workerRepo>;
	settings: ReturnType<typeof settingsRepo>;
	policies: ReturnType<typeof policyRepo>;
	routingRules: ReturnType<typeof routingRuleRepo>;
	tokens: ReturnType<typeof tokenRepo>;
	audit: ReturnType<typeof auditRepo>;
	owners: ReturnType<typeof ownerRepo>;
	tasks: ReturnType<typeof taskRepo>;
	taskReads: ReturnType<typeof taskReadRepo>;
	artifacts: ReturnType<typeof artifactRepo>;
	decisions: ReturnType<typeof decisionRepo>;
	taskEvents: ReturnType<typeof taskEventRepo>;
	outbox: ReturnType<typeof outboxRepo>;
	confirmations: ReturnType<typeof confirmationRepo>;
	idempotencyKeys: ReturnType<typeof idempotencyKeyRepo>;
	devices: ReturnType<typeof deviceRepo>;
	deviceSessions: ReturnType<typeof deviceSessionRepo>;
	notifications: ReturnType<typeof notificationRepo>;
	conversations: ReturnType<typeof conversationRepo>;
	messages: ReturnType<typeof messageRepo>;
	polls: ReturnType<typeof pollRepo>;
	pollAnswerRequests: ReturnType<typeof pollAnswerRequestRepo>;
	registry: ReturnType<typeof registryRepo>;
	roles: ReturnType<typeof roleRepo>;
	roleAssignments: ReturnType<typeof roleAssignmentRepo>;
	rightRequests: ReturnType<typeof rightRequestRepo>;
	rightAnswers: ReturnType<typeof rightAnswerRepo>;
	rightGrants: ReturnType<typeof rightGrantRepo>;
	blockAnswers: ReturnType<typeof blockAnswerRepo>;
	rightsSuspensions: ReturnType<typeof rightsSuspensionRepo>;
	history: ReturnType<typeof historyRepo>;
	gpuLeases: ReturnType<typeof gpuLeaseRepo>;
	personnel: ReturnType<typeof personnelRepo>;
};

export type Repo = RepoParts & { transaction<T>(operation: (transactionRepo: RepoParts) => Promise<T>): Promise<T> };

export const createRepo = (db: PostgresJsDatabase<any>): Repo => ({
	projects: projectRepo(db),
	agents: agentRepo(db),
	workers: workerRepo(db),
	settings: settingsRepo(db),
	policies: policyRepo(db),
	routingRules: routingRuleRepo(db),
	tokens: tokenRepo(db),
	audit: auditRepo(db),
	owners: ownerRepo(db),
	tasks: taskRepo(db),
	taskReads: taskReadRepo(db),
	artifacts: artifactRepo(db),
	decisions: decisionRepo(db),
	taskEvents: taskEventRepo(db),
	outbox: outboxRepo(db),
	confirmations: confirmationRepo(db),
	idempotencyKeys: idempotencyKeyRepo(db),
	devices: deviceRepo(db),
	deviceSessions: deviceSessionRepo(db),
	notifications: notificationRepo(db),
	conversations: conversationRepo(db),
	messages: messageRepo(db),
	polls: pollRepo(db),
	pollAnswerRequests: pollAnswerRequestRepo(db),
	registry: registryRepo(db),
	roles: roleRepo(db),
	roleAssignments: roleAssignmentRepo(db),
	rightRequests: rightRequestRepo(db),
	rightAnswers: rightAnswerRepo(db),
	rightGrants: rightGrantRepo(db),
	blockAnswers: blockAnswerRepo(db),
	rightsSuspensions: rightsSuspensionRepo(db),
	history: historyRepo(db),
	gpuLeases: gpuLeaseRepo(db),
	personnel: personnelRepo(db),
	transaction: <T>(operation: (transactionRepo: RepoParts) => Promise<T>): Promise<T> =>
		db.transaction((tx) => operation(createRepo(tx))),
});

export type SettingsReader = Repo["settings"];

/** A repo whose own transaction calls run inside the one transaction `tx` belongs to: a step that must be atomic with a function that opens its own transaction (recordDecision) passes this instead of the outer repo. */
export type TransactionRepo = Parameters<Parameters<Repo["transaction"]>[0]>[0];
export const joinTransaction = (tx: TransactionRepo): Repo => ({ ...tx, transaction: (operation) => operation(tx) });
