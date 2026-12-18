// The files a generation job made, as the worker keeps them in the execution folder: one record per file with the facts the server
// is given beside it (`UploadResults` sends them as the artifact's metadata). The manifest is written once, after every file is on
// disk, so a folder with a manifest holds a finished job and a folder without one holds none to upload.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/** The folder inside an execution folder that holds a generation job's own files. */
export const GPU_DIR = "gpu";
export const MANIFEST_FILE = "outputs.json";

export const ManifestFileSchema = z.strictObject({
	name: z.string().min(1),
	/** Relative to the job's folder. */
	path: z.string().min(1),
	sha256: z.string().regex(/^[0-9a-f]{64}$/u),
	size: z.number().int().nonnegative(),
	mime: z.string().min(1),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	seed: z.number().int(),
});
export type ManifestFile = z.output<typeof ManifestFileSchema>;

export const ManifestSchema = z.strictObject({
	executionId: z.string().min(1),
	preset: z.string().min(1),
	workflowSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	files: z.array(ManifestFileSchema),
});
export type Manifest = z.output<typeof ManifestSchema>;

/** The manifest of an execution folder, or null when the job there has not finished (or was never a generation job). */
export async function readManifest(executionDir: string): Promise<{ readonly manifest: Manifest; readonly dir: string } | null> {
	const dir = join(executionDir, GPU_DIR);
	try {
		return { manifest: ManifestSchema.parse(JSON.parse(await readFile(join(dir, MANIFEST_FILE), "utf8"))), dir };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** The metadata the server stores beside a generated file (database.md `task_artifacts.metadata`). */
export const metadataOf = (manifest: Manifest, file: ManifestFile): Record<string, string | number> => ({
	name: file.name,
	mime: file.mime,
	width: file.width,
	height: file.height,
	seed: file.seed,
	preset: manifest.preset,
	workflowSha256: manifest.workflowSha256,
});
