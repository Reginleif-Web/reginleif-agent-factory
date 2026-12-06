import type { Node } from "web-tree-sitter";
import type { Collector, LanguageSpec, Scope, Visit } from "../extract.js";
import type { SymbolKind } from "../parser.js";

import { field, fieldText, firstOfType, insideOf, named, unquote } from "../extract.js";

// Dart's grammar puts a function's signature and its body next to each other (siblings), and a variable's modifiers and type before its
// declarator list. The containers (the file, a class body, an extension body) are read member by member here.

const SKIP = new Set(["comment", "documentation_comment", "string_literal", "decimal_integer_literal", "decimal_floating_point_literal"]);
const CONTAINERS = new Set(["program", "class_body", "extension_body"]);
const SIGNATURES = new Set(["function_signature", "getter_signature", "setter_signature", "constructor_signature", "factory_constructor_signature", "constant_constructor_signature", "operator_signature"]);
const VARIABLE_PREFIX = new Set(["const_builtin", "final_builtin", "inferred_type", "type_identifier", "type_arguments", "late_builtin", "void_type", "function_type", "static", "external"]);
// Dart has no export keyword: a name that starts with an underscore is private to its library.
const isPublic = (name: string): boolean => !name.startsWith("_");

const typeNames = (c: Collector, node: Node | null, from: number): void => {
	if (node === null) return;
	for (const child of named(node)) {
		if (child.type === "type_identifier") c.edge("reference", child.text, child, from);
		else if (child.type === "type_arguments" || child.type === "mixins") typeNames(c, child, from);
	}
};

const stringOf = (node: Node): string | null => {
	const literal = node.descendantsOfType("string_literal")[0];
	return literal === undefined || literal === null ? null : unquote(literal.text);
};

// The name of a signature: the `name` field, else the first identifier (`Foo.named` is named `Foo`).
const signatureName = (signature: Node): string => fieldText(signature, "name") || (firstOfType(signature, "identifier")?.text ?? "");

const signatureOf = (member: Node): Node | null => {
	if (SIGNATURES.has(member.type)) return member;
	if (member.type === "method_signature" || member.type === "declaration") return named(member).find((child) => SIGNATURES.has(child.type)) ?? null;
	return null;
};

const containerChildren = (c: Collector, node: Node): Visit => {
	const scope = c.scope;
	const parentSymbol = scope.parent === null ? undefined : c.symbols[scope.parent];
	const inType = parentSymbol !== undefined;
	const members = named(node);
	const children: { node: Node; scope: Scope }[] = [];
	for (let position = 0; position < members.length; position += 1) {
		const member = members[position] as Node;
		const signature = scope.declare ? signatureOf(member) : null;
		if (signature !== null) {
			const next = members[position + 1];
			const body = next !== undefined && next.type === "function_body" && member.type !== "declaration" ? next : null;
			const name = signatureName(signature);
			const kind: SymbolKind = inType ? "method" : "function";
			const exported = isPublic(name) && (parentSymbol === undefined || parentSymbol.exported);
			const index = c.symbol(member, name, kind, exported, body ?? member);
			children.push({ node: member, scope });
			if (body !== null) {
				children.push({ node: body, scope: index < 0 ? scope : { parent: index, declare: false } });
				position += 1;
			}
			continue;
		}
		if (scope.declare && !inType && (member.type === "static_final_declaration_list" || member.type === "initialized_identifier_list")) {
			// `const int a = 1, b = 2;` -- the modifiers and type are the siblings before the list.
			let first: Node = member;
			let constant = false;
			for (let back = position - 1; back >= 0; back -= 1) {
				const previous = members[back] as Node;
				if (!VARIABLE_PREFIX.has(previous.type)) break;
				first = previous;
				if (previous.type === "const_builtin" || previous.type === "final_builtin") constant = true;
			}
			for (const declarator of named(member)) {
				const name = firstOfType(declarator, "identifier")?.text ?? "";
				c.symbol(first, name, constant ? "constant" : "variable", isPublic(name), member);
			}
		}
		children.push({ node: member, scope });
	}
	return { children };
};

const declareType = (c: Collector, node: Node, name: string, kind: SymbolKind): Visit => {
	if (!c.scope.declare) return undefined;
	const index = c.symbol(node, name, kind, isPublic(name));
	if (index < 0) return undefined;
	typeNames(c, field(node, "superclass"), index);
	typeNames(c, field(node, "interfaces"), index);
	return insideOf(index, true);
};

const calleeOf = (selector: Node): string | null => {
	const previous = selector.previousNamedSibling;
	if (previous === null) return null;
	if (previous.type === "identifier" || previous.type === "type_identifier") return previous.text;
	if (previous.type === "selector") {
		const assignable = named(previous).find((child) => child.type === "unconditional_assignable_selector" || child.type === "conditional_assignable_selector");
		return assignable === undefined ? null : (firstOfType(assignable, "identifier")?.text ?? null);
	}
	return null;
};

export const dartSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			if (CONTAINERS.has(node.type)) return containerChildren(c, node);
			switch (node.type) {
				case "library_import":
				case "library_export":
				case "part_directive": {
					const target = stringOf(node);
					if (target !== null) c.edge("import", target, node);
					return { skip: true };
				}
				case "class_definition":
					return declareType(c, node, fieldText(node, "name"), "class");
				case "mixin_declaration":
					return declareType(c, node, firstOfType(node, "identifier")?.text ?? "", "class");
				case "extension_declaration":
					return declareType(c, node, fieldText(node, "name"), "class");
				case "enum_declaration": {
					if (!c.scope.declare) return undefined;
					c.symbol(node, fieldText(node, "name"), "enum", isPublic(fieldText(node, "name")));
					return { skip: true };
				}
				case "type_alias": {
					if (!c.scope.declare) return undefined;
					const name = firstOfType(node, "type_identifier")?.text ?? "";
					c.symbol(node, name, "type", isPublic(name));
					return { skip: true };
				}
				case "selector": {
					// A call is a name followed by a selector that holds the arguments: `f(x)`, `a.b(x)`.
					if (named(node)[0]?.type !== "argument_part") return undefined;
					const name = calleeOf(node);
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				default:
					return undefined;
			}
		},
	}),
};
