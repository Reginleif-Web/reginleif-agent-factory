import type { RuntimePorts } from "../ports.js";

// What the map needs of the runtime; RuntimePorts satisfies it, and a test builds it from the real ports with its own data root.
export type MapRuntime = Pick<RuntimePorts, "process" | "fs" | "dataRoot" | "clock" | "language" | "platform">;
