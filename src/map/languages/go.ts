import type { Node } from "web-tree-sitter";
import type { LanguageSpec, Visit } from "../extract.js";

import { field, fieldText, fields, insideOf, named, unquote } from "../extract.js";

const SKIP = new Set(["comment", "interpreted_string_literal", "raw_string_literal", "rune_literal", "int_literal", "float_literal"]);

// Go exports a name by its first letter.
const isExported = (name: string): boolean => /^\p{Lu}/u.test(name);

const calleeName = (node: Node | null): string | null => {
	if (node === null) return null;
	if (node.type === "identifier") return node.text;
	if (node.type === "selector_expression") return fieldText(node, "field") || null;
	if (node.type === "parenthesized_expression") return calleeName(named(node)[0] ?? null);
	return null;
};

// The type name of a receiver: `(s *Server)` and `(s Server)` -> Server.
const receiverType = (node: Node | null): string => {
	const parameter = node === null ? undefined : named(node)[0];
	let type = parameter === undefined ? null : field(parameter, "type");
	if (type?.type === "pointer_type") type = named(type)[0] ?? null;
	if (type?.type === "generic_type") type = field(type, "type") ?? named(type)[0] ?? null;
	return type?.text ?? "";
};

// The range of a spec: the whole declaration when it holds one spec (`type X struct {}`), else the spec (inside a `( ... )` group).
const specRange = (spec: Node): Node => {
	const declaration = spec.parent?.type.endsWith("_spec_list") === true ? null : spec.parent;
	return declaration !== null && declaration !== undefined && named(declaration).length === 1 ? declaration : spec;
};

export const goSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			switch (node.type) {
				case "import_spec": {
					const path = field(node, "path");
					if (path !== null) c.edge("import", unquote(path.text), node);
					return { skip: true };
				}
				case "function_declaration": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					const index = c.symbol(node, name, "function", isExported(name));
					return index < 0 ? undefined : insideOf(index, false);
				}
				case "method_declaration": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					const index = c.symbol(node, name, "method", isExported(name));
					if (index < 0) return undefined;
					const owner = receiverType(field(node, "receiver"));
					if (owner !== "") c.adopt(index, owner);
					return insideOf(index, false);
				}
				case "type_spec": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					const typeNode = field(node, "type");
					const kind = typeNode?.type === "struct_type" ? "class" : typeNode?.type === "interface_type" ? "interface" : "type";
					const index = c.symbol(specRange(node), name, kind, isExported(name));
					return index < 0 ? undefined : insideOf(index, true);
				}
				case "method_spec": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					c.symbol(node, name, "method", isExported(name));
					return { skip: true };
				}
				case "const_spec":
				case "var_spec": {
					if (!c.scope.declare || c.scope.parent !== null) return undefined;
					for (const name of fields(node, "name")) c.symbol(specRange(node), name.text, node.type === "const_spec" ? "constant" : "variable", isExported(name.text));
					return undefined;
				}
				case "call_expression": {
					const name = calleeName(field(node, "function"));
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				default:
					return undefined;
			}
		},
	}),
};
