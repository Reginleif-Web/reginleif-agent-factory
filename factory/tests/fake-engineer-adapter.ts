import type { AgentAdapter, StartInput } from "../adapters/api.ts";
import type { CollectOutcomeValue } from "../contracts/machine-activities.ts";

// A fake that implements the AgentAdapter interface in place of the model, for the tests of the chief engineer's activities
// (AskChiefEngineer, AnswerBlock). The fake decides nothing: a test scripts what the engineer "said" and the code decides what is written.
export class FakeEngineerAdapter implements AgentAdapter {
	readonly starts: StartInput[] = [];
	readonly cleaned: string[] = [];
	private readonly state = new Map<string, "running" | "exited" | "lost">();
	/** What the engineer's run ends with; null keeps it running. */
	ends: CollectOutcomeValue | null = null;
	/** Runs when the report is collected: what happens in the world while the engineer is thinking. */
	onCollect: (() => Promise<void>) | null = null;
	say(said: unknown): void {
		this.ends = { status: "collected", report: { actions: [typeof said === "string" ? said : JSON.stringify(said)], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done" } };
	}
	/** Set: `start` refuses with it (the adapter that cannot run: its environment checks fail, a path it does not accept). */
	startError: Error | null = null;
	async start(input: StartInput) {
		if (this.startError !== null) throw this.startError;
		if (!this.state.has(input.executionId)) { this.starts.push(input); this.state.set(input.executionId, "running"); }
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
		return { outcome: this.ends, usage: { provider: "fake", model: null, source: "estimated" as const, startedAt: null, endedAt: null, wallSeconds: null } };
	}
	async cleanup(executionId: string) { this.cleaned.push(executionId); }
	async getCapabilities(): Promise<never> { throw new Error("not used"); }
	async validateEnvironment(): Promise<never> { throw new Error("not used"); }
	async attach(): Promise<never> { throw new Error("not used"); }
	async streamOutput(): Promise<never> { throw new Error("not used"); }
	async cancel(): Promise<never> { throw new Error("not used"); }
}
