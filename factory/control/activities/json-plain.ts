// The one mapping at the boundary of a local activity (temporal.md "Server steps are local activities"): the result goes through the
// Temporal JSON payload converter, which cannot carry a bigint (JSON.stringify throws, and a failed conversion retries the activity
// forever), turns a Date into its ISO string only by accident of `toJSON`, drops `undefined` fields silently and turns NaN into null.
// `createControlActivities` passes every activity result through `toJsonPlain`, so no activity has to remember it.
// bigint becomes its decimal string (exact, a row version or a sequence number never loses digits), a Date its ISO string. A value
// that JSON has no honest form for (a function, a symbol, a Map, a Set, a class instance other than a Date, a non-finite number)
// is a defect of the activity: it throws with the path of the value instead of being changed silently.

const isPlainObject = (value: object): boolean => {
	const prototype = Object.getPrototypeOf(value) as unknown;
	return prototype === Object.prototype || prototype === null;
};

const map = (value: unknown, path: string): unknown => {
	switch (typeof value) {
		case "bigint": return value.toString();
		case "string": case "boolean": return value;
		case "number":
			if (!Number.isFinite(value)) throw new TypeError(`${path}: ${String(value)} cannot be carried by JSON`);
			return value;
		case "undefined": return undefined;
		case "object": {
			if (value === null) return null;
			if (value instanceof Date) {
				if (Number.isNaN(value.getTime())) throw new TypeError(`${path}: an invalid Date cannot be carried by JSON`);
				return value.toISOString();
			}
			if (Array.isArray(value)) return value.map((item, index) => map(item === undefined ? null : item, `${path}[${index}]`));
			if (!isPlainObject(value)) throw new TypeError(`${path}: ${value.constructor?.name ?? "an object"} cannot be carried by JSON`);
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) {
				const mapped = map(item, `${path}.${key}`);
				if (mapped !== undefined) out[key] = mapped;
			}
			return out;
		}
		default: throw new TypeError(`${path}: a ${typeof value} cannot be carried by JSON`);
	}
};

/** The value as the JSON payload converter carries it: bigint as a decimal string, Date as an ISO string, `undefined` fields dropped. Throws on anything JSON cannot hold. */
export const toJsonPlain = <T>(value: T, path = "result"): unknown => map(value, path);

/** The type `toJsonPlain` gives a value: bigint and Date become string. */
export type JsonPlain<T> =
	T extends bigint | Date ? string
		: T extends string | number | boolean | null | undefined ? T
			: T extends readonly (infer Item)[] ? JsonPlain<Item>[]
				: T extends object ? { [K in keyof T]: JsonPlain<T[K]> } : T;

const boundary = new WeakSet<object>();
/** True for a function `jsonPlainActivities` made: a test asks it of every registered activity. */
export const isBoundaryWrapped = (activity: unknown): boolean => typeof activity === "function" && boundary.has(activity);

/** Wraps every function of `activities` so its result goes through `toJsonPlain`; the inputs are the workflow's JSON and need no mapping. */
export const jsonPlainActivities = <T extends { [K in keyof T]: (input: never) => unknown }>(activities: T): { [K in keyof T]: (input: Parameters<T[K]>[0]) => Promise<JsonPlain<Awaited<ReturnType<T[K]>>>> } => {
	const out: Record<string, unknown> = {};
	for (const [name, activity] of Object.entries(activities) as [string, (input: never) => unknown][]) {
		const wrapped = async (input: never) => toJsonPlain(await activity(input), `${name} result`);
		boundary.add(wrapped);
		out[name] = wrapped;
	}
	return out as { [K in keyof T]: (input: Parameters<T[K]>[0]) => Promise<JsonPlain<Awaited<ReturnType<T[K]>>>> };
};
