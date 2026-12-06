import type { ApiResult, JsonValue, ProgressEvent } from "../output.js";
import type { RuntimePorts } from "../ports.js";
import type { SymbolRow } from "../map/answers.js";
import type { FreshOptions, FreshProgress } from "../map/fresh.js";
import type { PreciseOptions } from "../map/precise.js";
import type { MapStore } from "../map/store.js";

import { messagesFor } from "../messages.js";
import { apiFail, apiOk, PROGRESS_CODE_MAP_FILES, PROGRESS_CODE_MAP_HISTORY } from "../output.js";
import { errorText } from "../result.js";
import { callersAnswer, definitionsOf, fileAnswer, fileHistoryAnswer, findAnswer, notBuiltStatus, relatedAnswer, statusAnswer, symbolAnswer, symbolHistoryAnswer } from "../map/answers.js";
import { ensureFresh } from "../map/fresh.js";
import { discoverRepository } from "../map/git.js";
import { HISTORY_SCOPE } from "../map/history.js";
import { createPreciseResolver } from "../map/precise.js";
import { createDefaultParser } from "../map/parser.js";
import { renderCallers, renderFile, renderFind, renderHistory, renderRelated, renderStatus, renderSymbol } from "../map/render.js";
import { databasePaths, MAP_STORE_FAILED, openStore, treeScope } from "../map/store.js";
import { findIndexedPath, splitSymbolArgument } from "../map/target.js";

// `raf map ...`: the commands over the code map (src/map/). Every command but `status` first brings the map up to date
// (`ensureFresh`), then answers; `status` reads the map as it is, so it can show a build that did not finish.

export const MAP_UNKNOWN_PATH = "map-unknown-path";
export const MAP_UNKNOWN_SYMBOL = "map-unknown-symbol";

export const MAP_SUBCOMMANDS = ["find", "file", "symbol", "callers", "history", "related", "status"] as const;
export type MapSubcommand = (typeof MAP_SUBCOMMANDS)[number];
export const isMapSubcommand = (value: unknown): value is MapSubcommand => MAP_SUBCOMMANDS.some((name) => name === value);

export type MapOptions = { args: string[]; json: boolean; limit: number | null };

// A build slow enough for a caller to wonder: the first build of this repository (1,150 files) takes about 3 s, so a build of fewer
// files than this is over before a progress line helps, and an update after a few edits stays silent. Counts of files and of commits.
const PROGRESS_MIN_FILES = 200;
const PROGRESS_MIN_COMMITS = 100;

// `<positionals> [--json] [--limit N]` in any order, each flag at most once. `find` takes any number of words (joined by a space),
// `status` none, the others exactly one. Null when the arguments do not fit.
export const parseMapArguments = (subcommand: MapSubcommand, tokens: readonly string[]): MapOptions | null => {
	const args: string[] = [];
	let json = false;
	let limit: number | null = null;
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		if (token === "--json" && !json) json = true;
		else if (token === "--limit" && limit === null) {
			const value = tokens[index + 1] ?? "";
			if (!/^[1-9]\d*$/u.test(value)) return null;
			limit = Number(value);
			index += 1;
		} else if (token.startsWith("--")) return null;
		else args.push(token);
	}
	const fits = subcommand === "status" ? args.length === 0 : subcommand === "find" ? args.length >= 1 : args.length === 1;
	return fits ? { args, json, limit } : null;
};

export type MapOutput = { kind: "text"; text: string } | { kind: "json"; value: JsonValue };

const progressReporter = (writeProgress: (event: ProgressEvent) => void): ((event: FreshProgress) => void) => (event) => {
	if (event.phase === "files") {
		if (event.total >= PROGRESS_MIN_FILES) writeProgress({ code: PROGRESS_CODE_MAP_FILES, data: { done: event.done, total: event.total } });
		return;
	}
	const counts = /(\d+)\/(\d+)/u.exec(event.text);
	const done = counts === null ? 0 : Number(counts[1]);
	const total = counts === null ? 0 : Number(counts[2]);
	if (counts === null || total >= PROGRESS_MIN_COMMITS) writeProgress({ code: PROGRESS_CODE_MAP_HISTORY, data: { done, total } });
};

// Seams for tests: options of the update and of the precise resolver.
export type MapDependencies = { fresh?: FreshOptions; precise?: PreciseOptions };

// An answer is computed again when the map changed while it ran, or when a file on disk was ahead of the map; this many times at most.
// 5: a change needs another process's update to land inside the answer's few hundred milliseconds, and the next attempt starts from
// a map that update has finished, so a second change in a row is already rare.
export const MAX_ANSWER_ATTEMPTS = 5;

// The map's state an answer starts from: the generation, and whether an update is mid-way (its batches would be read half done).
const answerStart = (store: MapStore): { generation: number; updating: boolean } =>
	store.snapshot(() => ({ generation: store.generation(), updating: store.anyUnfinished([HISTORY_SCOPE, treeScope(store.repo.worktreeKey)]) }));

export const runMapCommand = async (runtime: RuntimePorts, subcommand: MapSubcommand, options: MapOptions, writeProgress: (event: ProgressEvent) => void, dependencies: MapDependencies = {}): Promise<ApiResult<MapOutput>> => {
	if (subcommand === "status") return statusCommand(runtime, options);
	const messages = messagesFor(runtime.language).map;
	// An answer reads the map across awaits, so it is not one state by itself. It is valid when the map's generation (advanced by every
	// write that changes what an answer reads, from any process) is the same when the answer is done as when it started and no
	// update was mid-way at the start; else it is computed again from a fresh map. Its own derived writes (precise edges) do not count.
	for (let attempt = 1; ; attempt += 1) {
		const fresh = await ensureFresh(runtime, runtime.currentDirectory, { progress: progressReporter(writeProgress), ...dependencies.fresh });
		if (!fresh.ok) return fresh;
		const store = fresh.value;
		const resolver = createPreciseResolver(dependencies.precise);
		try {
			let result: ApiResult<MapOutput> | undefined;
			let failure: unknown;
			let moved: boolean;
			try {
				const start = answerStart(store);
				if (!start.updating) {
					try {
						result = await answer(runtime, store, resolver, subcommand, options);
					} catch (error) {
						failure = error;
					}
				}
				moved = start.updating || store.generation() !== start.generation;
			} catch (error) {
				return apiFail(MAP_STORE_FAILED, messages.storeFailed(errorText(error)));
			}
			// An answer of a map that moved under it, or one that met a file the map had not seen, is not returned while there is a turn left.
			if ((moved || resolver.sawStaleText()) && attempt < MAX_ANSWER_ATTEMPTS) continue;
			if (moved) return apiFail(MAP_STORE_FAILED, messages.changedWhileAnswering(attempt));
			if (failure !== undefined || result === undefined) return apiFail(MAP_STORE_FAILED, messages.storeFailed(errorText(failure)));
			return result;
		} finally {
			resolver.dispose();
			store.close();
		}
	}
};

const statusCommand = async (runtime: RuntimePorts, options: MapOptions): Promise<ApiResult<MapOutput>> => {
	const messages = messagesFor(runtime.language).map;
	const repo = await discoverRepository(runtime, runtime.currentDirectory);
	if (!repo.ok) return repo;
	const paths = databasePaths(runtime, repo.value);
	let store: MapStore | undefined;
	try {
		// A repository nobody has asked about has no database; status must not create one.
		const status = await runtime.fs.modifiedAt(paths.database) === null
			? apiOk(notBuiltStatus(paths.database, repo.value.root))
			: await statusAnswer(runtime, store = await openStore(runtime, repo.value), createDefaultParser());
		if (!status.ok) return status;
		return apiOk(output(options,status.value, () => renderStatus(messages, status.value)));
	} catch (error) {
		return apiFail(MAP_STORE_FAILED, messages.storeFailed(errorText(error)));
	} finally {
		store?.close();
	}
};

// One answer in the form the caller asked for: the same value as JSON, or its text.
const output = <T>(options: MapOptions, value: T, text: () => string): MapOutput =>
	options.json ? { kind: "json", value: value as JsonValue } : { kind: "text", text: text() };

const answer = async (runtime: RuntimePorts, store: MapStore, resolver: ReturnType<typeof createPreciseResolver>, subcommand: Exclude<MapSubcommand, "status">, options: MapOptions): Promise<ApiResult<MapOutput>> => {
	const messages = messagesFor(runtime.language).map;
	const [first = ""] = options.args;
	const cwd = runtime.currentDirectory;
	const { limit } = options;
	const unknownPath = (): ApiResult<never> => apiFail(MAP_UNKNOWN_PATH, messages.unknownPath(first));
	// The definitions a `name` or `path:name` argument stands for, or the failure that says the map has none.
	const definitions = (): ApiResult<SymbolRow[]> => {
		const target = splitSymbolArgument(runtime, store, cwd, first);
		const rows = definitionsOf(store, target.name, target.path);
		if (rows.length > 0) return apiOk(rows);
		return apiFail(MAP_UNKNOWN_SYMBOL, target.path === null ? messages.unknownSymbol(target.name) : messages.noSymbolInFile(target.name, target.path));
	};
	switch (subcommand) {
		case "find": {
			const found = findAnswer(store, options.args.join(" "), limit);
			return apiOk(output(options,found, () => renderFind(messages, found)));
		}
		case "file": {
			const path = findIndexedPath(runtime, store, cwd, first);
			if (path === null) return unknownPath();
			const found = fileAnswer(store, createDefaultParser(), path, limit);
			return apiOk(output(options,found, () => renderFile(messages, found)));
		}
		case "related": {
			const path = findIndexedPath(runtime, store, cwd, first);
			if (path === null) return unknownPath();
			const found = relatedAnswer(store, path, limit);
			return apiOk(output(options,found, () => renderRelated(messages, found)));
		}
		case "symbol": {
			const rows = definitions();
			if (!rows.ok) return rows;
			const found = await symbolAnswer(store, runtime, resolver, rows.value, limit);
			return apiOk(output(options,found, () => renderSymbol(messages, found)));
		}
		case "callers": {
			const rows = definitions();
			if (!rows.ok) return rows;
			const found = await callersAnswer(store, runtime, resolver, rows.value, limit);
			return apiOk(output(options,found, () => renderCallers(messages, found)));
		}
		case "history": {
			const path = findIndexedPath(runtime, store, cwd, first);
			if (path !== null) {
				const found = fileHistoryAnswer(store, path, limit);
				return apiOk(output(options,found, () => renderHistory(messages, found)));
			}
			// Not a file: `path:name`, or a bare symbol name; anything else is an unknown path.
			const target = splitSymbolArgument(runtime, store, cwd, first);
			const rows = definitionsOf(store, target.name, target.path);
			if (rows.length === 0) return target.path === null ? unknownPath() : apiFail(MAP_UNKNOWN_SYMBOL, messages.noSymbolInFile(target.name, target.path));
			const found = await symbolHistoryAnswer(store, runtime, rows, limit);
			if (!found.ok) return found;
			return apiOk(output(options,found.value, () => renderHistory(messages, found.value)));
		}
	}
};
