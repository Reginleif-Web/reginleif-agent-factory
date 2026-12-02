// The text form of a zod schema, for an instruction that tells an agent what its answer must look like. The shape the agent is
// shown is made from the very schema the answer is parsed with (role-answers.ts), so what the instruction promises and what the
// parser accepts cannot differ: a field, its type, whether it is optional, a limit or a description changes in one place.
//
// The notation (stated to the agent by `NOTATION`): a JSON object whose field lines read `"name": type,`; `"name"?:` is an optional
// field; `T[]` is a list of T; `A | B` is either; a line starting with `//` describes the field under it and is not part of the
// answer. A schema that refuses unknown fields (every schema of a role answer does) means "no other fields": `NOTATION` says so once.
import { z } from "zod";

interface Node {
	readonly type?: string;
	readonly const?: unknown;
	readonly enum?: readonly unknown[];
	readonly anyOf?: readonly Node[];
	readonly oneOf?: readonly Node[];
	readonly properties?: Readonly<Record<string, Node>>;
	readonly required?: readonly string[];
	readonly additionalProperties?: unknown;
	readonly items?: Node;
	readonly minLength?: number;
	readonly maxLength?: number;
	readonly minItems?: number;
	readonly maxItems?: number;
	readonly description?: string;
}

export const NOTATION = [
	'Notation: the answer is one JSON object. A field line reads `"name": type,`; `"name"?:` is an optional field (leave it out when it does not apply, never write null for it);',
	"`T[]` is a list of T; `A | B` is either; a line starting with `//` explains the field under it and is not part of the answer.",
	"Every field not marked optional is required, and no other fields are allowed.",
].join("\n");

const INDENT = "  ";

const limits = (parts: readonly (string | null)[]): string => {
	const used = parts.filter((part): part is string => part !== null);
	return used.length === 0 ? "" : ` (${used.join(", ")})`;
};

function render(node: Node, depth: number): string {
	if (node.const !== undefined) return JSON.stringify(node.const);
	if (node.enum !== undefined) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
	const variants = node.anyOf ?? node.oneOf;
	if (variants !== undefined) return variants.map((variant) => render(variant, depth)).join(" | ");
	switch (node.type) {
		case "string":
			return `string${limits([node.minLength === 1 ? "not empty" : node.minLength === undefined ? null : `at least ${node.minLength} characters`, node.maxLength === undefined ? null : `at most ${node.maxLength} characters`])}`;
		case "integer":
			return "integer";
		case "number":
			return "number";
		case "boolean":
			return "boolean";
		case "null":
			return "null";
		case "array": {
			const item = node.items ?? {};
			const text = render(item, depth);
			const union = item.anyOf !== undefined || item.oneOf !== undefined;
			return `${union ? `(${text})` : text}[]${limits([node.minItems === undefined ? null : `at least ${node.minItems}`, node.maxItems === undefined ? null : `at most ${node.maxItems}`])}`;
		}
		case "object":
			return renderObject(node, depth);
		default:
			return "any JSON value";
	}
}

function renderObject(node: Node, depth: number): string {
	const properties = Object.entries(node.properties ?? {});
	if (properties.length === 0) return typeof node.additionalProperties === "object" ? "a JSON object" : "{}";
	const required = new Set(node.required ?? []);
	const inner = INDENT.repeat(depth + 1);
	const lines: string[] = [];
	for (const [name, property] of properties) {
		if (property.description !== undefined) for (const line of property.description.split("\n")) lines.push(`${inner}// ${line}`);
		lines.push(`${inner}${JSON.stringify(name)}${required.has(name) ? "" : "?"}: ${render(property, depth + 1)},`);
	}
	return ["{", ...lines, `${INDENT.repeat(depth)}}`].join("\n");
}

/** The shape of the answers a schema accepts, in the notation above. */
export function renderShape(schema: z.ZodType): string {
	return render(z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }) as Node, 0);
}
