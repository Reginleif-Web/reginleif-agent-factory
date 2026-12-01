// Where an artifact's file lies (database.md "Retention of logs, artifacts and execution folders", api.md "Worker and artifact endpoints").
// One definition for the writer (the upload route, api/handlers/artifacts.ts) and the remover (the retention sweep, control/retention.ts), so
// that a key the server derived is a key the sweep finds. The key is the id of the artifact row: the server makes it, never a client path, and
// it is relative to `artifacts.root` (a setting).
import { isAbsolute, relative, resolve } from "node:path";

export const ARTIFACTS_ROOT_KEY = "artifacts.root";
/** The size limit of one artifact in bytes (a setting; api.md `413 payload_too_large`). It has no default. */
export const ARTIFACTS_MAX_BYTES_KEY = "artifacts.maxBytes";

/** The storage key of the artifact row `artifactId`: a plain file name below `artifacts.root`. */
export const artifactKeyOf = (artifactId: string): string => artifactId;

/** The path of `key` below `root`, or undefined when the key is empty, absolute or leads out of the root. */
export const below = (root: string, key: string): string | undefined => {
	if (key === "" || isAbsolute(key)) return undefined;
	const path = resolve(root, key);
	const rel = relative(root, path);
	return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? undefined : path;
};

/** `artifacts.root` as a setting value: an absolute path, else null. */
export const rootOf = (value: unknown): string | null => (typeof value === "string" && isAbsolute(value) ? value : null);

/** `artifacts.maxBytes` as a setting value: a positive whole number, else null (unset or invalid: no upload, no invented limit). */
export const maxBytesOf = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);
