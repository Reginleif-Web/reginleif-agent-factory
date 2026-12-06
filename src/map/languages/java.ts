import type { Node } from "web-tree-sitter";
import type { Collector, LanguageSpec, Visit } from "../extract.js";
import type { SymbolKind } from "../parser.js";

import { all, field, fieldText, fields, insideOf, lastSegment, named } from "../extract.js";

const SKIP = new Set(["line_comment", "block_comment", "string_literal", "character_literal", "decimal_integer_literal", "decimal_floating_point_literal"]);

const modifiersOf = (node: Node): string[] => {
	const modifiers = named(node).find((child) => child.type === "modifiers");
	return modifiers === undefined ? [] : modifiers.text.split(/\s+/u).filter((word) => word !== "" && !word.startsWith("@"));
};

// A type's simple name: `List<String>` -> List, `a.b.C` -> C.
const typeName = (node: Node | null): string | null => {
	if (node === null) return null;
	switch (node.type) {
		case "type_identifier":
		case "identifier":
			return node.text;
		case "generic_type":
			return typeName(named(node)[0] ?? null);
		case "scoped_type_identifier":
			return lastSegment(node.text);
		default:
			return null;
	}
};

const referenceTypes = (c: Collector, node: Node | null, from: number): void => {
	if (node === null) return;
	for (const child of named(node)) {
		if (child.type === "type_list") referenceTypes(c, child, from);
		else {
			const name = typeName(child);
			if (name !== null) c.edge("reference", name, child, from);
		}
	}
};

// A member of an interface is public without saying so.
const exportedMember = (c: Collector, modifiers: string[]): boolean => {
	const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
	return parent?.kind === "interface" ? parent.exported : modifiers.includes("public") && (parent?.exported ?? true);
};

const declareType = (c: Collector, node: Node, kind: SymbolKind): Visit => {
	if (!c.scope.declare) return undefined;
	const modifiers = modifiersOf(node);
	const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
	const exported = parent === undefined ? modifiers.includes("public") : exportedMember(c, modifiers);
	const index = c.symbol(node, fieldText(node, "name"), kind, exported);
	if (index < 0) return undefined;
	referenceTypes(c, field(node, "superclass"), index);
	referenceTypes(c, field(node, "interfaces"), index);
	for (const extended of named(node).filter((child) => child.type === "extends_interfaces")) referenceTypes(c, extended, index);
	return insideOf(index, true);
};

export const javaSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			switch (node.type) {
				case "import_declaration": {
					const path = named(node).find((child) => child.type === "scoped_identifier" || child.type === "identifier");
					if (path !== undefined) c.edge("import", `${path.text.replace(/\s+/gu, "")}${all(node).some((child) => child.type === "asterisk") ? ".*" : ""}`, node);
					return { skip: true };
				}
				case "class_declaration":
				case "record_declaration":
					return declareType(c, node, "class");
				case "interface_declaration":
				case "annotation_type_declaration":
					return declareType(c, node, "interface");
				case "enum_declaration": {
					if (!c.scope.declare) return undefined;
					const modifiers = modifiersOf(node);
					const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
					c.symbol(node, fieldText(node, "name"), "enum", parent === undefined ? modifiers.includes("public") : exportedMember(c, modifiers));
					return { skip: true };
				}
				case "method_declaration":
				case "constructor_declaration": {
					if (!c.scope.declare) return undefined;
					const index = c.symbol(node, fieldText(node, "name"), "method", exportedMember(c, modifiersOf(node)));
					return index < 0 ? undefined : insideOf(index, false);
				}
				case "field_declaration": {
					// Only `static final` fields are constants of the type; other fields are not symbols.
					if (!c.scope.declare) return undefined;
					const modifiers = modifiersOf(node);
					if (!modifiers.includes("static") || !modifiers.includes("final")) return undefined;
					for (const declarator of fields(node, "declarator")) c.symbol(node, fieldText(declarator, "name"), "constant", exportedMember(c, modifiers));
					return undefined;
				}
				case "method_invocation": {
					const name = fieldText(node, "name");
					if (name !== "") c.edge("call", name, node);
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
