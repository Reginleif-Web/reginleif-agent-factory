import { randomUUID } from "node:crypto";
import type { Repo } from "../db/repo/index.ts";
import { type CallDeadline, withDeadline } from "../lib/http-deadline.ts";

export type EmbedderResponse = { model: string; revision: string; sha256: string; vectors: number[][] };
export type EmbedderTransport = (texts: string[]) => Promise<EmbedderResponse>;

/**
 * The time one call to the embedder has. Estimate, not a measurement: a pass embeds a batch of texts on the embedder's model in seconds, so two
 * minutes is far past a working embedder and short enough that a stuck one ends the pass (`startBackground` runs the next pass on schedule).
 * A deployment with a slower embedder passes its own time.
 */
export const EMBEDDER_CALL_TIMEOUT_MS = 120_000;

export function httpEmbedderTransport(url: string, fetcher: typeof fetch = fetch, options: { timeoutMs?: number; deadline?: CallDeadline } = {}): EmbedderTransport {
	return async texts => withDeadline(options.deadline, options.timeoutMs ?? EMBEDDER_CALL_TIMEOUT_MS, `embedder POST ${new URL("/embed", url).pathname}`, async signal => {
		const response = await fetcher(new URL("/embed", url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ texts }), signal });
		if (!response.ok) throw new Error(`embedder HTTP ${response.status}`);
		return await response.json() as EmbedderResponse;
	});
}

export function createEmbedderClient(repo: Pick<Repo, "transaction">, transport: EmbedderTransport, clock: () => Date = () => new Date()) {
	async function embed(texts: string[], version: string) {
		const result = await transport(texts);
		if (result.revision !== version || !result.model || !result.sha256 || result.vectors.length !== texts.length || result.vectors.some(v => !Array.isArray(v) || v.length !== 1024 || v.some(n => !Number.isFinite(n)))) throw new Error("invalid embedder response or model version");
		return result.vectors;
	}
	return {
		embed,
		async store(recordId: string, text: string, version: string): Promise<void> {
			const vectors = await embed([text], version);
			await repo.transaction(async tx => {
				await tx.registry.embeddings.create({ id: randomUUID(), recordId, modelVersion: version, dimensions: 1024, embedding: vectors[0]!, createdAt: clock() });
			});
		},
		async reembedBatch(version: string, limit: number): Promise<number> {
			if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("batch size must be positive");
			return repo.transaction(async tx => {
				await tx.registry.embeddings.lockReembedding();
				const rows = await tx.registry.embeddings.pendingReembedding(version, limit);
				if (!rows.length) return 0;
				const vectors = await embed(rows.map(row => row.text), version);
				for (let i = 0; i < rows.length; i++) await tx.registry.embeddings.create({ id: randomUUID(), recordId: rows[i]!.id, modelVersion: version, dimensions: 1024, embedding: vectors[i]!, createdAt: clock() });
				return rows.length;
			});
		},
		async reembedAll(version: string, limit: number): Promise<number> {
			let total = 0;
			for (;;) {
				const count = await this.reembedBatch(version, limit);
				total += count;
				if (count === 0) return total;
			}
		},
		startBackground(target: string | (() => Promise<string>), limit: number, intervalMs: number, options: { schedule?: (callback: () => void, ms: number) => () => void; onError: (error: unknown) => void }): () => void {
			if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError("interval must be positive");
			const schedule = options.schedule ?? ((callback, ms) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer); });
			let stopped = false;
			let cancel: () => void = () => {};
			const tick = () => {
				// The target is read at the start of each pass, so a setting changed while running takes effect on the next pass; a failed read is reported like a failed pass.
					void (async () => this.reembedAll(typeof target === "string" ? target : await target(), limit))().catch(options.onError).finally(() => { if (!stopped) cancel = schedule(tick, intervalMs); });
			};
			cancel = schedule(tick, 0);
			return () => { stopped = true; cancel(); };
		},
	};
}
