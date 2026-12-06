import type { Node } from "web-tree-sitter";
import type { Collector, LanguageSpec, Visit } from "../extract.js";
import type { SymbolKind } from "../parser.js";

import { field, fieldText, fields, hasChild, insideOf, lastSegment, named } from "../extract.js";

// C and C++ (the C++ grammar reads C too; node names that C does not have are simply never met).

const SKIP = new Set(["comment", "string_literal", "raw_string_literal", "char_literal", "number_literal", "system_lib_string", "preproc_arg"]);
const CLASS_SPECIFIERS = new Set(["class_specifier", "struct_specifier", "union_specifier"]);

// Follows `declarator` fields through pointers, references and parentheses down to the declarator that names something.
const innerDeclarator = (node: Node | null): Node | null => {
	let current = node;
	for (let depth = 0; current !== null && depth < 20; depth += 1) {
		if (current.type === "function_declarator" || current.type === "identifier" || current.type === "field_identifier" || current.type === "type_identifier" || current.type === "qualified_identifier") return current;
		const next = field(current, "declarator") ?? (current.type === "parenthesized_declarator" ? (named(current)[0] ?? null) : null);
		if (next === null) return current;
		current = next;
	}
	return current;
};

// The simple name and, for `A::b`, the scope `A`, of what a declarator names.
const nameOf = (declarator: Node | null): { name: string; scope: string } => {
	if (declarator === null) return { name: "", scope: "" };
	switch (declarator.type) {
		case "qualified_identifier": {
			const inner = field(declarator, "name");
			const innerName = inner === null ? { name: "", scope: "" } : nameOf(inner);
			const scope = fieldText(declarator, "scope");
			return { name: innerName.name, scope: innerName.scope !== "" ? innerName.scope : lastSegment(scope.replace(/<.*>/u, "")) };
		}
		case "template_function":
		case "template_type":
			return nameOf(field(declarator, "name"));
		case "destructor_name":
		case "operator_name":
		case "identifier":
		case "field_identifier":
		case "type_identifier":
			return { name: declarator.text, scope: "" };
		default:
			return { name: "", scope: "" };
	}
};

const accessOf = (node: Node, defaultAccess: string): string => {
	for (let sibling = node.previousNamedSibling; sibling !== null; sibling = sibling.previousNamedSibling) {
		if (sibling.type === "access_specifier") return sibling.text;
	}
	return defaultAccess;
};

const isStatic = (node: Node): boolean => named(node).some((child) => child.type === "storage_class_specifier" && child.text === "static");

const calleeName = (node: Node | null): string | null => {
	if (node === null) return null;
	switch (node.type) {
		case "identifier":
		case "field_identifier":
		case "type_identifier":
			return node.text;
		case "field_expression":
			return fieldText(node, "field") || null;
		case "qualified_identifier":
		case "template_function":
		case "template_type":
			return nameOf(node).name || null;
		case "parenthesized_expression":
			return calleeName(named(node)[0] ?? null);
		default:
			return null;
	}
};

const baseTypes = (c: Collector, clause: Node, from: number): void => {
	for (const base of named(clause)) {
		if (base.type === "access_specifier") continue;
		const name = calleeName(base);
		if (name !== null) c.edge("reference", name, base, from);
	}
};

// A type body's members count as declarations; the scope of a class says which access the members have.
const declareType = (c: Collector, node: Node, name: string, kind: SymbolKind, range: Node): Visit => {
	if (!c.scope.declare) return undefined;
	const index = c.symbol(range, name, kind, true);
	if (index < 0) return undefined;
	const base = named(node).find((child) => child.type === "base_class_clause");
	if (base !== undefined) baseTypes(c, base, index);
	return insideOf(index, true);
};

const isMember = (c: Collector): boolean => c.scope.parent !== null && c.symbols[c.scope.parent]?.kind === "class";

const hasConst = (node: Node): boolean => named(node).some((child) => child.type === "type_qualifier" && (child.text === "const" || child.text === "constexpr")) || hasChild(node, "constexpr");

export const cFamilySpec: LanguageSpec = {
	skip: SKIP,
	create: () => {
		// Names of the file's function definitions: a prototype of one of them is the same function and is left out.
		const definitions = new Set<string>();
		const prototypes: { index: number; name: string }[] = [];
		return {
			visit: (node, c): Visit => {
				switch (node.type) {
					case "preproc_include": {
						const path = field(node, "path");
						if (path === null) return { skip: true };
						// A quoted include is a path in the repository; an angle-bracket one is a system header and stays as written.
						c.edge("import", path.type === "string_literal" ? (named(path).find((child) => child.type === "string_content")?.text ?? path.text.slice(1, -1)) : path.text, node);
						return { skip: true };
					}
					case "preproc_def":
					case "preproc_function_def": {
						if (!c.scope.declare) return undefined;
						c.symbol(node, fieldText(node, "name"), "constant", true);
						return { skip: true };
					}
					case "function_definition": {
						if (!c.scope.declare) return undefined;
						const declarator = innerDeclarator(field(node, "declarator"));
						const function_ = declarator?.type === "function_declarator" ? declarator : null;
						const { name, scope } = nameOf(function_ === null ? declarator : innerDeclarator(field(function_, "declarator")));
						const member = isMember(c) || scope !== "";
						const access = isMember(c) ? accessOf(node, "private") : "public";
						const index = c.symbol(node, name, member ? "method" : "function", !isStatic(node) && access === "public");
						if (index < 0) return undefined;
						definitions.add(`${scope}::${name}`);
						if (scope !== "") c.adopt(index, scope);
						return insideOf(index, false);
					}
					case "declaration":
					case "field_declaration": {
						if (!c.scope.declare) return undefined;
						const member = isMember(c);
						const declarators = fields(node, "declarator").map((declarator) => innerDeclarator(declarator)).filter((declarator): declarator is Node => declarator !== null);
						for (const target of declarators) {
							if (target.type === "function_declarator") {
								// A prototype: a method inside a class body, a function at the top of a header.
								const { name, scope } = nameOf(innerDeclarator(field(target, "declarator")));
								const access = member ? accessOf(node, "private") : "public";
								const index = c.symbol(node, name, member || scope !== "" ? "method" : "function", !isStatic(node) && access === "public");
								if (index >= 0 && !member) prototypes.push({ index, name: `${scope}::${name}` });
							} else if (!member && c.scope.parent === null) {
								// A variable at the top of the file or of a namespace.
								const { name } = nameOf(target);
								const kind: SymbolKind = hasConst(node) ? "constant" : "variable";
								c.symbol(node, name, kind, !isStatic(node));
							}
						}
						// The type of a declaration may define a type (`struct node { ... } head;`): its own visit finds it.
						return undefined;
					}
					case "type_definition": {
						if (!c.scope.declare) return undefined;
						const { name } = nameOf(innerDeclarator(field(node, "declarator")));
						const type = field(node, "type");
						if (type === null || name === "") return undefined;
						const defined = type.type === "enum_specifier" ? "enum" : CLASS_SPECIFIERS.has(type.type) ? "class" : null;
						// `typedef struct { ... } Name;` names the anonymous type; `typedef int Name;` is a type alias.
						if (defined !== null && field(type, "body") !== null && field(type, "name") === null) {
							const index = c.symbol(node, name, defined, true);
							return index < 0 ? undefined : insideOf(index, true);
						}
						c.symbol(node, name, "type", true);
						return undefined;
					}
					case "alias_declaration": {
						if (!c.scope.declare) return undefined;
						c.symbol(node, fieldText(node, "name"), "type", true);
						return undefined;
					}
					case "class_specifier":
					case "struct_specifier":
					case "union_specifier": {
						if (field(node, "body") === null) return undefined;
						const { name } = nameOf(field(node, "name"));
						if (name === "") return undefined;
						return declareType(c, node, name, "class", node);
					}
					case "enum_specifier": {
						if (field(node, "body") === null) return undefined;
						const { name } = nameOf(field(node, "name"));
						if (name === "" || !c.scope.declare) return undefined;
						c.symbol(node, name, "enum", true);
						return { skip: true };
					}
					case "call_expression": {
						const name = calleeName(field(node, "function"));
						if (name !== null) c.edge("call", name, node);
						return undefined;
					}
					case "new_expression": {
						const name = calleeName(field(node, "type"));
						if (name !== null) c.edge("call", name, node);
						return undefined;
					}
					default:
						return undefined;
				}
			},
			finish: (c) => {
				for (const prototype of prototypes) if (definitions.has(prototype.name)) c.drop(prototype.index);
			},
		};
	},
};
