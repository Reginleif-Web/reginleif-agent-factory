import type { FileSystem } from "./file-system.js";
import type { Messages } from "./messages.js";
import type { Result } from "./result.js";
import { joinPath } from "./file-system.js";
import { err, errorText, ok } from "./result.js";

export type ChiefEngineerProvider = "claude" | "codex";
export type ChiefEngineerSelection = { version: 1; provider: ChiefEngineerProvider };
export const isChiefEngineerProvider = (value: unknown): value is ChiefEngineerProvider => value === "claude" || value === "codex";
export const chiefEngineerPath = (dataRoot: string): string => joinPath(dataRoot, "chief-engineer.json");

// Absence is the compatibility default. Any other read failure must stop a caller before it can replace the record.
export const readChiefEngineer = async (fs: FileSystem, dataRoot: string, messages: Messages): Promise<Result<ChiefEngineerSelection>> => {
	const path = chiefEngineerPath(dataRoot);
	let text: string;
	try { text = await fs.readText(path); } catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return ok({ version: 1, provider: "claude" });
		return err(messages.engineer.readFailed(path, errorText(error)));
	}
	let value: unknown;
	try { value = JSON.parse(text); } catch { return err(messages.engineer.malformed(path)); }
	if (typeof value !== "object" || value === null || Array.isArray(value)
		|| !("version" in value) || value.version !== 1 || !("provider" in value) || !isChiefEngineerProvider(value.provider)) return err(messages.engineer.malformed(path));
	return ok({ version: 1, provider: value.provider });
};
