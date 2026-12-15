// Owner selection is shared with `raf engineer`; run bindings outlive switches and Control Worker restarts.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AdapterError, type AgentAdapter } from "../adapters/api.ts";
import { writeFileExclusive } from "../deploy/owned-write.ts";
import { assertExecutionId } from "../runner/execution-folder.ts";

export const EngineerSelection = z.strictObject({ version: z.literal(1), provider: z.enum(["claude", "codex"]) });
export type EngineerProvider = z.infer<typeof EngineerSelection>["provider"];
const Binding = EngineerSelection.extend({ model: z.string().min(1) });
export type EngineerBinding = z.infer<typeof Binding>;
type ReadText = (path: string) => Promise<string>;
const diskRead: ReadText = (path) => readFile(path, "utf8");
const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export const engineerSelectionPath = (factoryRoot: string): string => join(dirname(factoryRoot), "chief-engineer.json");

export async function readEngineerSelection(factoryRoot: string, readText: ReadText = diskRead): Promise<EngineerProvider> {
	const file = engineerSelectionPath(factoryRoot);
	let text: string;
	try { text = await readText(file); }
	catch (error) { if (absent(error)) return "claude"; throw new Error(`${file} cannot be read`); }
	try { return EngineerSelection.parse(JSON.parse(text)).provider; }
	catch { throw new Error(`${file} is invalid: expected {version:1,provider:'claude'|'codex'}`); }
}

/** Bind before launch, exclusively. A switch may choose only a new execution; a damaged binding never falls back. */
export interface RoutedEngineerAdapter extends AgentAdapter {
	providerForExecution(executionId?: string, originalProvider?: EngineerProvider): Promise<EngineerProvider>;
	pinProviderForExecution(executionId: string, provider: EngineerProvider): Promise<void>;
}
export function routeEngineerAdapter(options: {
	readonly factoryRoot: string;
	readonly executionsRoot: string;
	readonly readText?: ReadText;
	readonly modelFor: (provider: EngineerProvider) => Promise<string>;
	readonly adapterFor: (provider: EngineerProvider) => Promise<AgentAdapter>;
}): RoutedEngineerAdapter {
	const readText = options.readText ?? diskRead;
	const tails = new Map<string, Promise<unknown>>();
	const bindingPath = (id: string) => join(options.executionsRoot, assertExecutionId(id), "chief-engineer-provider.json");
	const readBinding = async (id: string): Promise<EngineerBinding | null> => {
		try { return Binding.parse(JSON.parse(await readText(bindingPath(id)))); }
		catch (error) { if (absent(error)) return null; throw new AdapterError("Unclear", `invalid or unreadable chief engineer binding for ${id}`); }
	};
	const providerForExecution = async (id?: string, originalProvider?: EngineerProvider): Promise<EngineerProvider> => {
		if (id !== undefined) {
			const binding = await readBinding(id);
			if (binding) return binding.provider;
			try { await readText(join(options.executionsRoot, assertExecutionId(id), "spec.json")); return "claude"; }
			catch (error) { if (!absent(error)) throw new AdapterError("Unclear", `cannot read existing engineer execution ${id}`); }
		}
		if (id !== undefined && originalProvider !== undefined) return originalProvider;
		return readEngineerSelection(options.factoryRoot, readText);
	};
	const bind = async (id: string, requested?: EngineerProvider): Promise<EngineerBinding> => {
		const previous = await readBinding(id);
		if (previous) {
			if (requested !== undefined && requested !== previous.provider) throw new AdapterError("PermissionDenied", "chief engineer provider binding disagrees with its principal");
			return previous;
		}
		// Unbound execution specs predate provider selection and belong to Claude, regardless of today's selection.
		let legacy = false;
		try { await readText(join(options.executionsRoot, id, "spec.json")); legacy = true; }
		catch (error) { if (!absent(error)) throw new AdapterError("Unclear", `cannot read existing engineer execution ${id}`); }
		let provider: EngineerProvider;
		try { provider = legacy ? "claude" : requested ?? await readEngineerSelection(options.factoryRoot, readText); }
		catch (error) { throw new AdapterError("EnvironmentFailed", error instanceof Error ? error.message : String(error)); }
		const binding: EngineerBinding = { version: 1, provider, model: await options.modelFor(provider) };
		await mkdir(dirname(bindingPath(id)), { recursive: true });
		await writeFileExclusive(bindingPath(id), JSON.stringify(binding));
		const winner = (await readBinding(id))!;
		if (requested !== undefined && winner.provider !== requested) throw new AdapterError("PermissionDenied", "chief engineer provider binding disagrees with its principal");
		return winner;
	};
	const forRun = async (id: string) => {
		const binding = await readBinding(id);
		// Recovery of historical Claude runs is safe; no Codex run is ever launched without its binding.
		return options.adapterFor(binding?.provider ?? "claude");
	};
	return {
		providerForExecution,
		pinProviderForExecution: async (id, provider) => { await bind(id, provider); },
		getCapabilities: async () => (await options.adapterFor(await readEngineerSelection(options.factoryRoot, readText))).getCapabilities(),
		validateEnvironment: async (request) => (await options.adapterFor(await readEngineerSelection(options.factoryRoot, readText))).validateEnvironment(request),
		start: (input) => {
			const before = tails.get(input.executionId) ?? Promise.resolve();
			const next = before.catch(() => undefined).then(async () => {
				const binding = await bind(input.executionId);
				return (await options.adapterFor(binding.provider)).start({ ...input, model: binding.model });
			});
			tails.set(input.executionId, next);
			void next.finally(() => { if (tails.get(input.executionId) === next) tails.delete(input.executionId); }).catch(() => undefined);
			return next;
		},
		attach: async (id) => (await forRun(id)).attach(id),
		getStatus: async (id) => (await forRun(id)).getStatus(id),
		streamOutput: async (id, offset) => (await forRun(id)).streamOutput(id, offset),
		cancel: async (id) => (await forRun(id)).cancel(id),
		collectResult: async (id) => (await forRun(id)).collectResult(id),
		// Keep the binding for retries/recovery. Adapter cleanup owns only its own subfolder.
		cleanup: async (id) => (await forRun(id)).cleanup(id),
	};
}
