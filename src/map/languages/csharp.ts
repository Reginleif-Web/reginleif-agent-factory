import type { Node } from "web-tree-sitter";
import type { Collector, LanguageSpec, Visit } from "../extract.js";
import type { SymbolKind } from "../parser.js";

import { field, fieldText, firstOfType, insideOf, named } from "../extract.js";

const SKIP = new Set(["comment", "string_literal", "verbatim_string_literal", "interpolated_string_expression", "integer_literal", "real_literal", "character_literal"]);

const modifiersOf = (node: Node): string[] => named(node).filter((child) => child.type === "modifier").map((child) => child.text);

// A type's simple name: `List<int>` -> List, `A.B.C` -> C.
const typeName = (node: Node | null): string | null => {
	if (node === null) return null;
	switch (node.type) {
		case "identifier":
			return node.text;
		case "generic_name":
			return named(node).find((child) => child.type === "identifier")?.text ?? null;
		case "qualified_name":
		case "alias_qualified_name":
			return typeName(named(node)[named(node).length - 1] ?? null);
		case "nullable_type":
			return typeName(named(node)[0] ?? null);
		default:
			return null;
	}
};

const calleeName = (node: Node | null): string | null => {
	if (node === null) return null;
	switch (node.type) {
		case "identifier":
		case "generic_name":
			return typeName(node);
		case "member_access_expression":
		case "member_binding_expression":
			return typeName(field(node, "name"));
		default:
			return null;
	}
};

// A member of an interface is public without saying so; any other is visible outside its type when `public` or `protected`.
const exportedOf = (c: Collector, modifiers: string[]): boolean => {
	const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
	if (parent?.kind === "interface") return parent.exported;
	const visible = modifiers.includes("public") || modifiers.includes("protected");
	return visible && (parent?.exported ?? true);
};

const declareType = (c: Collector, node: Node, kind: SymbolKind, members: boolean): Visit => {
	if (!c.scope.declare) return undefined;
	const index = c.symbol(node, fieldText(node, "name"), kind, exportedOf(c, modifiersOf(node)));
	if (index < 0) return undefined;
	const bases = field(node, "bases");
	if (bases !== null) {
		for (const base of named(bases)) {
			const name = typeName(base);
			if (name !== null) c.edge("reference", name, base, index);
		}
	}
	return members ? insideOf(index, true) : { skip: true };
};

export const csharpSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			switch (node.type) {
				case "using_directive": {
					// `using A.B;`, `using static A.B;` and `using X = A.B;` all name the namespace or type that is used.
					const target = named(node).filter((child) => child.type !== "name_equals").pop();
					if (target !== undefined) c.edge("import", target.text.replace(/\s+/gu, ""), node);
					return { skip: true };
				}
				case "class_declaration":
				case "struct_declaration":
				case "record_declaration":
				case "record_struct_declaration":
					return declareType(c, node, "class", true);
				case "interface_declaration":
					return declareType(c, node, "interface", true);
				case "enum_declaration":
					return declareType(c, node, "enum", false);
				case "delegate_declaration": {
					if (!c.scope.declare) return undefined;
					c.symbol(node, fieldText(node, "name"), "type", exportedOf(c, modifiersOf(node)));
					return { skip: true };
				}
				case "method_declaration":
				case "constructor_declaration":
				case "destructor_declaration": {
					if (!c.scope.declare) return undefined;
					const index = c.symbol(node, fieldText(node, "name"), "method", exportedOf(c, modifiersOf(node)));
					return index < 0 ? undefined : insideOf(index, false);
				}
				case "field_declaration": {
					// `const` fields are constants of the type; other fields are not symbols.
					if (!c.scope.declare) return undefined;
					const modifiers = modifiersOf(node);
					if (!modifiers.includes("const")) return undefined;
					const declaration = firstOfType(node, "variable_declaration");
					for (const declarator of declaration === null ? [] : named(declaration).filter((child) => child.type === "variable_declarator")) {
						c.symbol(node, firstOfType(declarator, "identifier")?.text ?? "", "constant", exportedOf(c, modifiers));
					}
					return undefined;
				}
				case "invocation_expression": {
					const name = calleeName(field(node, "function"));
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				case "object_creation_expression": {
					const name = typeName(field(node, "type"));
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				default:
					return undefined;
			}
		},
	}),
};
