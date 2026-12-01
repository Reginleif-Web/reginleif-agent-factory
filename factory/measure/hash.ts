// The `sha256-<hex>` text of bytes, the form the worker's checksum and the upload hash use (worker/activities/results.ts).
import { createHash } from "node:crypto";

export const sha256Of = (bytes: Uint8Array): string => `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
