// The ComfyUI facts of one machine: `generators.comfyui` of worker.json (agent-adapters.md, "ComfyUI"). Where the server is, how the
// worker may start it, and the presets: a preset is a workflow file the owner exported in API format, pinned by its sha256, with
// the parameters a task may set and the place of each in the graph. A task names a preset and its parameters, never a graph: a
// graph can hold custom nodes, and custom nodes run arbitrary code.
import * as path from "node:path";
import { z } from "zod";

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");
const plainName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u, "a plain name");
/** A node id and an input name of an API-format graph: the place one value goes. */
export const TargetSchema = z.strictObject({ node: z.string().min(1), input: z.string().min(1) });
export type Target = z.output<typeof TargetSchema>;

const base = { targets: z.array(TargetSchema).min(1), required: z.boolean().default(false) };

/**
 * One parameter a task may set. Every kind carries its own bounds: a value outside them is refused before anything is sent to the
 * generator, so a task cannot make a graph invalid or ask for an image the GPU cannot hold.
 */
export const ParamSchema = z.discriminatedUnion("type", [
	z.strictObject({ ...base, name: plainName, type: z.literal("string"), default: z.string().optional(), maxLength: z.number().int().positive().default(2000), choices: z.array(z.string()).min(1).optional() }),
	z.strictObject({ ...base, name: plainName, type: z.literal("integer"), default: z.number().int().optional(), min: z.number().int(), max: z.number().int() }),
	z.strictObject({ ...base, name: plainName, type: z.literal("number"), default: z.number().optional(), min: z.number(), max: z.number() }),
	z.strictObject({ ...base, name: plainName, type: z.literal("boolean"), default: z.boolean().optional() }),
]);
export type ParamSpec = z.output<typeof ParamSchema>;

export const PresetSchema = z
	.strictObject({
		id: plainName,
		/** The workflow in API format (ComfyUI's "Save (API format)"), an absolute path. */
		workflow: absolute,
		/** Its sha256 as 64 lower case hex digits; a file with another hash makes the preset unavailable. */
		sha256: z.string().regex(/^[0-9a-f]{64}$/u, "a sha256 as 64 lower case hex digits"),
		/** What the preset needs of the video memory, in GB. A fact for the owner and for routing later; the worker never reads the GPU's load (owner decision). */
		vramGb: z.number().positive(),
		params: z.array(ParamSchema).default([]),
		/** Where the seed of each image goes. The seed is not a parameter of the list: it is `params.seed` of the job or derived from the execution id. */
		seed: z.strictObject({ targets: z.array(TargetSchema).min(1) }),
		/** Model files the preset needs, relative to one of `modelRoots` (e.g. `diffusion_models/flux2.safetensors`). */
		models: z.array(z.string().min(1)).default([]),
		/** Most images one job may ask for. Estimate: images are made one after the other, so the count is the job's length. */
		maxCount: z.number().int().positive().default(16),
	})
	.superRefine((preset, context) => {
		const seen = new Set<string>();
		for (const param of preset.params) {
			if (param.name === "seed") context.addIssue({ code: "custom", message: "`seed` is reserved: it is set through `seed.targets`" });
			if (seen.has(param.name)) context.addIssue({ code: "custom", message: `parameter ${param.name} is listed twice` });
			seen.add(param.name);
		}
	});
export type PresetSetting = z.output<typeof PresetSchema>;

const isLoopback = (value: string): boolean => {
	try {
		const host = new URL(value).hostname;
		return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
	} catch {
		return false;
	}
};

export const ComfyuiSettingsSchema = z
	.strictObject({
		/** The server. Loopback only: ComfyUI has no login, so the factory never talks to one that is reachable by others. */
		baseUrl: z.url().refine(isLoopback, "ComfyUI has no login: the address must be on this machine (127.0.0.1)").default("http://127.0.0.1:8188"),
		/** ComfyUI's own output folder (what `/view` reads); it must be writable for the server. */
		outputDir: absolute,
		modelRoots: z.array(absolute).default([]),
		/** The oldest ComfyUI the adapter relies on: the one whose routes (`/api/jobs/{id}/cancel`) were read in its code (0.28). */
		minVersion: z.string().default("0.28.0"),
		/**
		 * How the worker starts ComfyUI when a job comes and it is not reachable; null: the worker never starts it. The program and its
		 * arguments as a list, no shell; `cwd` is the folder it runs in.
		 */
		launch: z.strictObject({ command: absolute, args: z.array(z.string()).default([]), cwd: absolute }).nullable().default(null),
		/** Longest wait for a started ComfyUI to answer. Estimate (not measured here): loading the nodes and the model index takes a minute or two. */
		startTimeoutSeconds: z.number().positive().default(300),
		/** How long a ComfyUI the worker started stays up with no job of the factory, before the worker stops it (owner decision: after an idle period). */
		idleSeconds: z.number().positive().default(900),
		/** How often a running job is looked at. Estimate: a look is two small local requests, an image takes seconds to minutes. */
		pollMs: z.number().int().positive().default(1000),
		/** How long ComfyUI may stay unreachable while a job is watched before the job is `died`. */
		unreachableSeconds: z.number().positive().default(30),
		/** How long a cancelled job may take to leave the queue before the worker reports it as not confirmed. */
		cancelSeconds: z.number().positive().default(30),
		presets: z.array(PresetSchema).default([]),
	})
	.superRefine((settings, context) => {
		const seen = new Set<string>();
		for (const preset of settings.presets) {
			if (seen.has(preset.id)) context.addIssue({ code: "custom", message: `preset ${preset.id} is listed twice` });
			seen.add(preset.id);
		}
	});
export type ComfyuiSettings = z.output<typeof ComfyuiSettingsSchema>;
export type ComfyuiSettingsInput = z.input<typeof ComfyuiSettingsSchema>;

/** The `generators` block of worker.json: one entry per generator kind. */
export const GeneratorsSchema = z.strictObject({ comfyui: ComfyuiSettingsSchema.nullable().default(null) });
export type GeneratorsSettings = z.output<typeof GeneratorsSchema>;
