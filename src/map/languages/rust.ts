import type { Node } from "web-tree-sitter";
import type { Collector, LanguageSpec, Visit } from "../extract.js";
import type { SymbolKind } from "../parser.js";

import { field, fieldText, hasChild, insideOf, lastSegment, named, TOP } from "../extract.js";

const SKIP = new Set(["line_comment", "block_comment", "string_literal", "raw_string_literal", "char_literal", "integer_literal", "float_literal", "token_tree"]);

const calleeName = (node: Node | null): string | null => {
	if (node === null) return null;
	switch (node.type) {
		case "identifier":
			return node.text;
		case "scoped_identifier":
			return fieldText(node, "name") || null;
		case "field_expression":
			return fieldText(node, "field") || null;
		case "generic_function":
			return calleeName(field(node, "function"));
		default:
			return null;
	}
};

// The paths a `use` brings in, one per leaf: `use a::{b, c::d}` -> `a::b`, `a::c::d`; `use a::b as c` -> `a::b`; `use a::*` -> `a`.
const usePaths = (node: Node | null, prefix: string): string[] => {
	if (node === null) return [];
	const join = (name: string): string => (prefix === "" ? name : name === "self" ? prefix : `${prefix}::${name}`);
	switch (node.type) {
		case "use_as_clause":
			return usePaths(field(node, "path"), prefix);
		case "use_wildcard":
			return [join(named(node)[0]?.text ?? "").replace(/::$/u, "") || prefix].filter((path) => path !== "");
		case "scoped_use_list": {
			const path = field(node, "path");
			const base = path === null ? prefix : join(path.text);
			const list = field(node, "list");
			return list === null ? [base] : named(list).flatMap((item) => usePaths(item, base));
		}
		case "use_list":
			return named(node).flatMap((item) => usePaths(item, prefix));
		default:
			return [join(node.text)];
	}
};

const declare = (c: Collector, node: Node, kind: SymbolKind, owner: string | undefined): number => {
	const name = fieldText(node, "name");
	const exported = hasChild(node, "visibility_modifier");
	const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
	// A member of a trait is as visible as the trait; a member of an impl block has its own `pub`.
	const memberOfTrait = parent?.kind === "interface";
	const index = c.symbol(node, name, kind, c.scope.exported ?? (memberOfTrait ? parent.exported : exported));
	if (index >= 0 && owner !== undefined) c.adopt(index, owner);
	return index;
};

export const rustSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			switch (node.type) {
				case "use_declaration": {
					for (const path of usePaths(field(node, "argument"), "")) c.edge("import", path, node);
					return { skip: true };
				}
				case "mod_item": {
					const body = field(node, "body");
					// `mod name;` loads the file `name.rs`: an import. An inline `mod name { ... }` is transparent: its items are the file's.
					if (body === null) {
						c.edge("import", `mod ${fieldText(node, "name")}`, node);
						return { skip: true };
					}
					return undefined;
				}
				case "function_item": {
					if (!c.scope.declare) return undefined;
					const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
					const owner = c.scope.owner;
					const isMethod = owner !== undefined || parent?.kind === "interface";
					const index = declare(c, node, isMethod ? "method" : "function", owner);
					return index < 0 ? undefined : insideOf(index, false);
				}
				case "function_signature_item": {
					if (!c.scope.declare) return undefined;
					declare(c, node, "method", undefined);
					return { skip: true };
				}
				case "struct_item":
				case "union_item": {
					if (!c.scope.declare) return undefined;
					declare(c, node, "class", undefined);
					return { skip: true };
				}
				case "enum_item": {
					if (!c.scope.declare) return undefined;
					declare(c, node, "enum", undefined);
					return { skip: true };
				}
				case "trait_item": {
					if (!c.scope.declare) return undefined;
					const index = declare(c, node, "interface", undefined);
					return index < 0 ? undefined : insideOf(index, true);
				}
				case "type_item": {
					if (!c.scope.declare) return undefined;
					declare(c, node, "type", undefined);
					return { skip: true };
				}
				case "const_item":
				case "static_item": {
					if (!c.scope.declare || c.scope.parent !== null) return undefined;
					declare(c, node, node.type === "const_item" ? "constant" : "variable", undefined);
					return undefined;
				}
				case "impl_item": {
					// The methods belong to the type; `impl Trait for Type` also uses the trait.
					if (!c.scope.declare) return undefined;
					const type = field(node, "type");
					const trait = field(node, "trait");
					const owner = type === null ? "" : lastSegment(type.type === "generic_type" ? (field(type, "type")?.text ?? type.text) : type.text);
					if (trait !== null) c.edge("reference", lastSegment(trait.type === "generic_type" ? (field(trait, "type")?.text ?? trait.text) : trait.text), trait);
					return { scope: { ...TOP, ...(owner === "" ? {} : { owner }), ...(trait === null ? {} : { exported: true }) } };
				}
				case "call_expression": {
					const name = calleeName(field(node, "function"));
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				case "macro_invocation": {
					const name = calleeName(field(node, "macro"));
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				default:
					return undefined;
			}
		},
	}),
};
