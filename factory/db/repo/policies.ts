import { desc, eq, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { PROVIDERS, type Provider } from "../../contracts/providers.ts";
import { executionPolicies } from "../schema/execution-policies.ts";

type PolicyInsert = typeof executionPolicies.$inferInsert;
type Policy = typeof executionPolicies.$inferSelect;
type NewPolicy = Omit<PolicyInsert, "version">;

/**
 * Which providers need the project's permission to receive its content (a diff, files). `claude` and `codex` are the owner's own subscription agents and
 * `lmstudio` runs on the owner's machine; `comfyui` receives a prompt, no code. A model API outside the machine is gated. Every provider is classified here:
 * a provider added to `PROVIDERS` fails the type check until it is (and an unknown name is never allowed).
 */
const EGRESS_GATED: Readonly<Record<Provider, boolean>> = { claude: false, codex: false, openai: true, lmstudio: false, comfyui: false };

export const policyRepo = (db: PostgresJsDatabase<any>) => ({
	/**
	 * Whether the project's content may be sent to the provider: always for a provider that is not gated; for a gated one (openai) only when the project's
	 * effective policy lists it in `egress_providers`, which is empty unless the owner opted in. An unknown provider is refused.
	 */
	allowsEgress: async (projectId: string | null, provider: string): Promise<boolean> => {
		if (!(PROVIDERS as readonly string[]).includes(provider)) return false;
		if (!EGRESS_GATED[provider as Provider]) return true;
		return ((await policyRepo(db).effective(projectId))?.egressProviders ?? []).includes(provider);
	},
	effective: async (projectId: string | null): Promise<Policy | undefined> => {
		if (projectId !== null) {
			const projectPolicy = (await db.select().from(executionPolicies).where(eq(executionPolicies.projectId, projectId)).orderBy(desc(executionPolicies.version)).limit(1))[0];
			if (projectPolicy) return projectPolicy;
		}
		return (await db.select().from(executionPolicies).where(isNull(executionPolicies.projectId)).orderBy(desc(executionPolicies.version)).limit(1))[0];
	},
	create: async (input: NewPolicy): Promise<Policy> => {
		const project = input.projectId ?? null;
		const latest = (await db.select({ version: executionPolicies.version }).from(executionPolicies).where(project === null ? isNull(executionPolicies.projectId) : eq(executionPolicies.projectId, project)).orderBy(desc(executionPolicies.version)).limit(1))[0];
		return (await db.insert(executionPolicies).values({ ...input, projectId: project, version: (latest?.version ?? 0) + 1 }).returning())[0]!;
	},
});

export type PolicyRepository = ReturnType<typeof policyRepo>;
