import type { Node } from "web-tree-sitter";
import type { Collector, LanguageSpec, Visit } from "../extract.js";

import { all, field, fieldText, insideOf, lastSegment, named } from "../extract.js";

// TypeScript, TSX and JavaScript (the same node names, the TypeScript ones are a superset).

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
// Nodes whose `name` field declares the name rather than uses it.
const DECLARATIONS = new Set(["class_declaration", "abstract_class_declaration", "class", "interface_declaration", "type_alias_declaration", "type_parameter"]);
const SKIP = new Set(["comment", "string", "template_string", "regex", "number", "string_fragment"]);

const stringValue = (node: Node | null): string | null => {
	if (node === null || node.type !== "string") return null;
	return node.text.slice(1, -1);
};

// The name a call or construction uses: `f()` -> f, `a.b.c()` -> c, `new Foo()` -> Foo.
const calleeName = (node: Node | null): string | null => {
	if (node === null) return null;
	switch (node.type) {
		case "identifier":
		case "type_identifier":
			return node.text;
		case "member_expression":
			return fieldText(node, "property") || null;
		case "non_null_expression":
		case "parenthesized_expression":
		case "as_expression":
		case "await_expression": {
			const inner = named(node)[0] ?? null;
			return calleeName(inner);
		}
		default:
			return null;
	}
};

const isPrivateMember = (node: Node): boolean => {
	if (field(node, "name")?.type === "private_property_identifier") return true;
	return named(node).some((child) => child.type === "accessibility_modifier" && child.text !== "public");
};

// A member is visible outside its type unless it is private; whether the type itself is exported is applied when the file is read
// (`export { A }` and `module.exports = { A }` come after the class).
const memberExported = (node: Node): boolean => !isPrivateMember(node);

const isExportStatement = (node: Node): boolean => node.parent?.type === "export_statement";

const importEdge = (collector: Collector, node: Node, source: Node | null): void => {
	const value = stringValue(source);
	if (value !== null) collector.edge("import", value, node);
};

export const ecmascriptSpec: LanguageSpec = {
	skip: SKIP,
	create: () => {
		const exportedNames = new Set<string>();
		return {
			visit: (node, c): Visit => {
				switch (node.type) {
					case "import_statement":
						importEdge(c, node, field(node, "source") ?? named(node).find((child) => child.type === "string") ?? null);
						return { skip: true };
					case "export_statement": {
						const source = field(node, "source");
						if (source !== null) {
							importEdge(c, node, source);
							return { skip: true };
						}
						// `export { a, b as c }` and `export default a` make local declarations visible; they are marked once the file is read.
						const clause = named(node).find((child) => child.type === "export_clause");
						if (clause !== undefined) {
							for (const specifier of named(clause)) {
								const local = fieldText(specifier, "name");
								if (local !== "") exportedNames.add(local);
							}
							return { skip: true };
						}
						const value = field(node, "value");
						if (value?.type === "identifier") exportedNames.add(value.text);
						return undefined;
					}
					case "function_declaration":
					case "generator_function_declaration": {
						if (!c.scope.declare) return undefined;
						const index = c.symbol(node, fieldText(node, "name"), "function", isExportStatement(node));
						return index < 0 ? undefined : insideOf(index, false);
					}
					case "class_declaration":
					case "abstract_class_declaration":
					case "class": {
						if (!c.scope.declare) return undefined;
						const index = c.symbol(node, fieldText(node, "name"), "class", isExportStatement(node));
						return index < 0 ? undefined : insideOf(index, true);
					}
					case "interface_declaration": {
						if (!c.scope.declare) return undefined;
						const index = c.symbol(node, fieldText(node, "name"), "interface", isExportStatement(node));
						return index < 0 ? undefined : insideOf(index, true);
					}
					case "type_alias_declaration": {
						if (!c.scope.declare) return undefined;
						c.symbol(node, fieldText(node, "name"), "type", isExportStatement(node));
						return undefined;
					}
					case "enum_declaration": {
						if (!c.scope.declare) return undefined;
						const index = c.symbol(node, fieldText(node, "name"), "enum", isExportStatement(node));
						return index < 0 ? undefined : { skip: true };
					}
					case "method_definition":
					case "method_signature":
					case "abstract_method_signature": {
						if (!c.scope.declare) return undefined;
						const index = c.symbol(node, fieldText(node, "name"), "method", memberExported(node));
						return index < 0 ? undefined : insideOf(index, false);
					}
					case "public_field_definition":
					case "field_definition": {
						// A field holding a function is a method (`handle = () => {}`); other fields are not symbols.
						if (!c.scope.declare) return undefined;
						const value = field(node, "value");
						if (value === null || !FUNCTION_VALUES.has(value.type)) return undefined;
						const name = fieldText(node, "name") || fieldText(node, "property");
						const index = c.symbol(node, name, "method", memberExported(node));
						return index < 0 ? undefined : insideOf(index, false);
					}
					case "variable_declarator": {
						// Only the module level has variables of the file; a declaration inside a function is a local.
						if (!c.scope.declare || c.scope.parent !== null) return undefined;
						const nameNode = field(node, "name");
						if (nameNode?.type !== "identifier") return undefined;
						const declaration = node.parent;
						const value = field(node, "value");
						// `const x = require("x")` is an import (its edge is made at the call), not a variable of the file.
						if (value?.type === "call_expression" && field(value, "function")?.text === "require") return undefined;
						const isFunction = value !== null && FUNCTION_VALUES.has(value.type);
						const isConst = declaration !== null && all(declaration).some((child) => child.type === "const");
						const kind = isFunction ? "function" : isConst ? "constant" : "variable";
						const single = declaration !== null && named(declaration).filter((child) => child.type === "variable_declarator").length === 1;
						const exported = declaration?.parent?.type === "export_statement";
						const index = c.symbol(single && declaration !== null ? declaration : node, nameNode.text, kind, exported);
						return index < 0 ? undefined : insideOf(index, false);
					}
					case "assignment_expression": {
						// CommonJS: `module.exports = { a, b }`, `module.exports = a`, `exports.a = ...`.
						const left = field(node, "left");
						if (left?.type !== "member_expression") return undefined;
						const target = left.text.replace(/\s+/gu, "");
						const right = field(node, "right");
						if (target === "module.exports" && right !== null) {
							if (right.type === "identifier") exportedNames.add(right.text);
							for (const member of right.type === "object" ? named(right) : []) {
								if (member.type === "shorthand_property_identifier") exportedNames.add(member.text);
								else if (member.type === "pair" && field(member, "value")?.type === "identifier") exportedNames.add(fieldText(member, "value"));
								else if (member.type === "method_definition") exportedNames.add(fieldText(member, "name"));
							}
						} else if (target.startsWith("exports.") || target.startsWith("module.exports.")) {
							exportedNames.add(lastSegment(target));
							if (right?.type === "identifier") exportedNames.add(right.text);
						}
						return undefined;
					}
					case "call_expression": {
						const callee = field(node, "function");
						if (callee === null) return undefined;
						if (callee.type === "import" || (callee.type === "identifier" && callee.text === "require")) {
							// `import("x")` and `require("x")` with a literal are imports of the file.
							const first = named(field(node, "arguments") ?? node).find((child) => child.type === "string") ?? null;
							importEdge(c, node, first);
							return undefined;
						}
						const name = calleeName(callee);
						if (name !== null) c.edge("call", name, node);
						return undefined;
					}
					case "new_expression": {
						const name = calleeName(field(node, "constructor"));
						if (name !== null) c.edge("call", name, node);
						return undefined;
					}
					case "extends_clause":
					case "implements_clause":
					case "extends_type_clause": {
						for (const child of named(node)) {
							const name = calleeName(child);
							if (name !== null) c.edge("reference", name, child);
						}
						return undefined;
					}
					case "type_identifier": {
						// A use of a type; the name of a declaration is not a use.
						const parent = node.parent;
						if (parent !== null && DECLARATIONS.has(parent.type) && field(parent, "name")?.id === node.id) return undefined;
						c.edge("reference", node.text, node);
						return undefined;
					}
					case "jsx_opening_element":
					case "jsx_self_closing_element": {
						// A component (capitalised, or a member such as `Ctx.Provider`) is a use of that name; `div` is not.
						const name = field(node, "name");
						if (name === null) return undefined;
						const text = lastSegment(name.text);
						if (/^[A-Z]/u.test(name.text) || name.type === "member_expression") c.edge("reference", text, node);
						return undefined;
					}
					default:
						return undefined;
				}
			},
			finish: (c) => {
				for (const symbol of c.symbols) if (symbol.parent === null && exportedNames.has(symbol.name)) symbol.exported = true;
				// A parent is added before its members, so one pass carries the flag down.
				for (const symbol of c.symbols) if (symbol.parent !== null && c.symbols[symbol.parent]?.exported !== true) symbol.exported = false;
			},
		};
	},
};
