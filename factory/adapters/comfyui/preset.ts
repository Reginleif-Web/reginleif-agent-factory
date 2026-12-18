// A preset in use: the workflow file read and checked against its pinned hash, the parameters of a job checked against the
// whitelist, and the graph the generator gets. A task never supplies a graph; the only things it controls are the values the
// preset's whitelist names, each put at the places the preset says.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { ParamSpec, PresetSetting, Target } from "./settings.ts";

export type ParamValue = string | number | boolean;
export type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** The preset cannot be used on this machine as it is set up (a wrong hash, a missing file): a fact of the machine, never of the task. */
export class PresetUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PresetUnavailable";
	}
}

/** The task's parameters do not fit the preset's whitelist: the input is wrong and repeating it changes nothing. */
export class ParamsRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ParamsRefused";
	}
}

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const isLink = (value: unknown): boolean => Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number";

/** Reads the workflow, checks its hash and its shape. The hash is of the bytes on disk, the same ones that are parsed. */
export async function loadGraph(preset: PresetSetting): Promise<Graph> {
	let bytes: Buffer;
	try {
		bytes = await readFile(preset.workflow);
	} catch (error) {
		throw new PresetUnavailable(`the workflow file of preset ${preset.id} cannot be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
	}
	const actual = sha256Hex(bytes);
	if (actual !== preset.sha256) throw new PresetUnavailable(`the workflow file of preset ${preset.id} has sha256 ${actual}, the preset pins ${preset.sha256}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new PresetUnavailable(`the workflow file of preset ${preset.id} is not JSON`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new PresetUnavailable(`the workflow of preset ${preset.id} is not an API-format graph (an object of nodes)`);
	for (const [id, node] of Object.entries(parsed)) {
		const shape = node as { class_type?: unknown; inputs?: unknown } | null;
		if (typeof shape !== "object" || shape === null || typeof shape.class_type !== "string" || typeof shape.inputs !== "object" || shape.inputs === null) {
			throw new PresetUnavailable(`node ${id} of the workflow of preset ${preset.id} has no class_type and inputs: it is not API format (export it with "Save (API format)")`);
		}
	}
	const graph = parsed as Graph;
	const targets: Target[] = [...preset.seed.targets, ...preset.params.flatMap((param) => param.targets)];
	for (const target of targets) {
		const node = graph[target.node];
		if (node === undefined || !(target.input in node.inputs)) throw new PresetUnavailable(`preset ${preset.id} names node ${target.node} input ${target.input}, which the workflow does not have`);
		if (isLink(node.inputs[target.input])) throw new PresetUnavailable(`preset ${preset.id} sets node ${target.node} input ${target.input}, which is wired to another node, not a value`);
	}
	return graph;
}

export const nodeClassesOf = (graph: Graph): string[] => [...new Set(Object.values(graph).map((node) => node.class_type))].sort();

/** The values of the graph's own inputs that are not links and not set by the preset's parameters or seed: model names, mostly. */
export function staticValues(graph: Graph, preset: PresetSetting): { node: string; nodeClass: string; input: string; value: unknown }[] {
	const set = new Set([...preset.seed.targets, ...preset.params.flatMap((param) => param.targets)].map((target) => `${target.node}\u0000${target.input}`));
	return Object.entries(graph).flatMap(([node, body]) =>
		Object.entries(body.inputs)
			.filter(([input, value]) => !isLink(value) && !set.has(`${node}\u0000${input}`))
			.map(([input, value]) => ({ node, nodeClass: body.class_type, input, value })),
	);
}

/** The values a node class accepts for one input when it is a choice list; null when it is not one (a number, a text, an image). */
export function choicesOf(info: unknown, input: string): readonly unknown[] | null {
	const body = (info as { input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> } } | null)?.input;
	const spec = body?.required?.[input] ?? body?.optional?.[input];
	if (!Array.isArray(spec)) return null;
	// ComfyUI's classic nodes give the list itself; its newer nodes give ["COMBO", { options: [...] }].
	if (Array.isArray(spec[0])) return spec[0] as unknown[];
	const options = (spec[1] as { options?: unknown } | undefined)?.options;
	return spec[0] === "COMBO" && Array.isArray(options) ? options : null;
}

/** Model files the preset names that are not under any model root. */
export async function missingModels(preset: PresetSetting, roots: readonly string[]): Promise<string[]> {
	const missing: string[] = [];
	for (const model of preset.models) {
		let found = false;
		for (const root of roots) {
			if (await access(join(root, model)).then(() => true, () => false)) {
				found = true;
				break;
			}
		}
		if (!found) missing.push(model);
	}
	return missing;
}

/** The output folder exists and the process may write to it. (Windows reports the folder's attributes, so this cannot see an ACL that denies writing: the first job would.) */
export async function outputFolderWritable(dir: string): Promise<boolean> {
	try {
		if (!(await stat(dir)).isDirectory()) return false;
		await access(dir, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

const MAX_SEED = 2 ** 52;

/** The seed of the first image of an execution when the task gives none: derived from the execution id, so a repeat of the job makes the same images and a new execution makes new ones. */
export const derivedSeed = (executionId: string): number => Number.parseInt(createHash("sha256").update(`comfy-seed|${executionId}`).digest("hex").slice(0, 12), 16);

export interface CheckedParams {
	readonly values: ReadonlyMap<string, ParamValue>;
	/** The seed the task gave; undefined when it gave none. */
	readonly seed: number | undefined;
}

const describeType = (param: ParamSpec): string => (param.type === "integer" ? "a whole number" : param.type === "number" ? "a number" : param.type === "boolean" ? "true or false" : "text");

/** Checks the task's parameters against the preset's whitelist and fills the defaults. Every refusal names the parameter. */
export function checkParams(preset: PresetSetting, given: Readonly<Record<string, ParamValue>>): CheckedParams {
	const known = new Map(preset.params.map((param) => [param.name, param]));
	let seed: number | undefined;
	for (const [name, value] of Object.entries(given)) {
		if (name === "seed") {
			if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_SEED) throw new ParamsRefused(`parameter seed must be a whole number from 0 to ${MAX_SEED}`);
			seed = value;
		} else if (!known.has(name)) {
			throw new ParamsRefused(`parameter ${name} is not in the whitelist of preset ${preset.id} (allowed: ${[...known.keys(), "seed"].join(", ")})`);
		}
	}
	const values = new Map<string, ParamValue>();
	for (const param of preset.params) {
		const value = given[param.name] ?? param.default;
		if (value === undefined) {
			if (param.required) throw new ParamsRefused(`parameter ${param.name} is required by preset ${preset.id}`);
			continue;
		}
		const wrong = (why: string): never => {
			throw new ParamsRefused(`parameter ${param.name} ${why}`);
		};
		if (param.type === "string") {
			if (typeof value !== "string") wrong(`must be ${describeType(param)}`);
			if ((value as string).length > param.maxLength) wrong(`is longer than ${param.maxLength} characters`);
			if (param.choices !== undefined && !param.choices.includes(value as string)) wrong(`must be one of: ${param.choices.join(", ")}`);
		} else if (param.type === "boolean") {
			if (typeof value !== "boolean") wrong(`must be ${describeType(param)}`);
		} else {
			if (typeof value !== "number" || !Number.isFinite(value) || (param.type === "integer" && !Number.isInteger(value))) wrong(`must be ${describeType(param)}`);
			if ((value as number) < param.min || (value as number) > param.max) wrong(`must be from ${param.min} to ${param.max}`);
		}
		values.set(param.name, value);
	}
	return { values, seed };
}

/** A copy of the graph with the checked values and one image's seed put where the preset says. The loaded graph is never changed. */
export function bindGraph(graph: Graph, preset: PresetSetting, checked: CheckedParams, seed: number): Graph {
	const bound = structuredClone(graph);
	const put = (target: Target, value: ParamValue): void => {
		(bound[target.node] as Graph[string]).inputs[target.input] = value;
	};
	for (const param of preset.params) {
		const value = checked.values.get(param.name);
		if (value !== undefined) for (const target of param.targets) put(target, value);
	}
	for (const target of preset.seed.targets) put(target, seed);
	return bound;
}
