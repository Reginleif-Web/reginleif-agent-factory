import type { AgentAdapter, RunRole, StartInput } from "../adapters/api.ts";
import { fromFinalMessage } from "../adapters/claude/outcome.ts";
import type { AdapterOutcomeValue } from "../contracts/role-answers.ts";

// A fake that implements the AgentAdapter interface in place of the model, for the tests of the chief engineer's activities
// (AskChiefEngineer, AnswerBlock). The fake decides nothing: a test scripts what the engineer "said" and the code decides what is written.
// What it said is read by the real parser of the adapters for the role the run was started with (`fromFinalMessage`), so a final
// message the role's schema refuses is a schema finding here as it is with the real adapter.
export class FakeEngineerAdapter implements AgentAdapter {
	readonly starts: StartInput[] = [];
	readonly cleaned: string[] = [];
	private readonly state = new Map<string, "running" | "exited" | "lost">();
	private readonly roles = new Map<string, RunRole>();
	/** What the engineer's run ends with (a finished outcome, or a function of the run's role); null keeps it running. */
	ends: AdapterOutcomeValue | ((role: RunRole) => AdapterOutcomeValue) | null = null;
	/** Runs when the report is collected: what happens in the world while the engineer is thinking. */
	onCollect: (() => Promise<void>) | null = null;
	/** The engineer's final message: an object is written as JSON, a string as it is. */
	say(said: unknown): void {
		const text = typeof said === "string" ? said : JSON.stringify(said);
		this.ends = (role) => fromFinalMessage(role, text, null);
	}
	/** Set: `start` refuses with it (the adapter that cannot run: its environment checks fail, a path it does not accept). */
	startError: Error | null = null;
	async start(input: StartInput) {
		if (this.startError !== null) throw this.startError;
		if (!this.state.has(input.executionId)) { this.starts.push(input); this.state.set(input.executionId, "running"); this.roles.set(input.executionId, input.role); }
		return { launchId: `launch-${this.starts.length}`, profileRights: [], droppedRights: [] };
	}
	async getStatus(executionId: string) {
		if (this.ends) this.state.set(executionId, this.state.get(executionId) === "lost" ? "lost" : "exited");
		return { state: this.state.get(executionId) ?? "lost", outputBytes: 0, usage: { provider: "fake", model: null, source: "estimated" as const, startedAt: null, endedAt: null, wallSeconds: null }, lastOutputAt: null };
	}
	lose(executionId: string): void { this.state.set(executionId, "lost"); }
	async collectResult(executionId: string) {
		if (!this.ends) throw new Error(`no result scripted for ${executionId}`);
		await this.onCollect?.();
		const outcome = typeof this.ends === "function" ? this.ends(this.roles.get(executionId) ?? "decide_right") : this.ends;
		return { outcome, usage: { provider: "fake", model: null, source: "estimated" as const, startedAt: null, endedAt: null, wallSeconds: null } };
	}
	// Like the real adapters (they remove the execution's own folder): a cleaned execution is forgotten, so a start with its id launches a new run.
	async cleanup(executionId: string) { this.cleaned.push(executionId); this.state.delete(executionId); this.roles.delete(executionId); }
	async getCapabilities(): Promise<never> { throw new Error("not used"); }
	async validateEnvironment(): Promise<never> { throw new Error("not used"); }
	async attach(): Promise<never> { throw new Error("not used"); }
	async streamOutput(): Promise<never> { throw new Error("not used"); }
	async cancel(_executionId?: string): Promise<never> { throw new Error("not used"); }
}
