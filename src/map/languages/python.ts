import type { Node } from "web-tree-sitter";
import type { LanguageSpec, Visit } from "../extract.js";

import { field, fieldText, fields, insideOf, named } from "../extract.js";

const SKIP = new Set(["comment", "string", "integer", "float"]);

// Python has no export keyword: a name without a leading underscore is the public one.
const isPublic = (name: string): boolean => !name.startsWith("_") || (name.startsWith("__") && name.endsWith("__"));

const dotted = (node: Node): string => node.text.replace(/\s+/gu, "");

// The name of an imported item: `a.b`, or `a.b as c` -> `a.b`.
const importedName = (node: Node): string => dotted(node.type === "aliased_import" ? (field(node, "name") ?? node) : node);

const calleeName = (node: Node | null): string | null => {
	if (node === null) return null;
	if (node.type === "identifier") return node.text;
	if (node.type === "attribute") return fieldText(node, "attribute") || null;
	return null;
};

export const pythonSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			switch (node.type) {
				case "import_statement":
					for (const name of fields(node, "name")) c.edge("import", importedName(name), node);
					return { skip: true };
				case "import_from_statement": {
					const module = field(node, "module_name");
					if (module === null) return { skip: true };
					const target = dotted(module);
					// `from . import config` names modules of a package: each is the import, `.config`.
					if (module.type === "relative_import" && !named(module).some((child) => child.type === "dotted_name")) {
						for (const name of fields(node, "name")) c.edge("import", `${target}${importedName(name)}`, node);
					} else {
						c.edge("import", target, node);
					}
					return { skip: true };
				}
				case "function_definition": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
					const inClass = parent?.kind === "class";
					const exported = isPublic(name) && (!inClass || parent.exported);
					// A decorator belongs to the definition it decorates.
					const wrapper = node.parent?.type === "decorated_definition" ? node.parent : node;
					const index = c.symbol(wrapper, name, inClass ? "method" : "function", exported);
					return index < 0 ? undefined : insideOf(index, false);
				}
				case "class_definition": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					const wrapper = node.parent?.type === "decorated_definition" ? node.parent : node;
					const parent = c.scope.parent === null ? undefined : c.symbols[c.scope.parent];
					const index = c.symbol(wrapper, name, "class", isPublic(name) && (parent === undefined || parent.exported));
					if (index < 0) return undefined;
					const superclasses = field(node, "superclasses");
					for (const base of superclasses === null ? [] : named(superclasses)) {
						const baseName = calleeName(base);
						if (baseName !== null) c.edge("reference", baseName, base, index);
					}
					return insideOf(index, true);
				}
				case "assignment": {
					// A module-level `NAME = value` (not in a function or class body).
					if (!c.scope.declare || c.scope.parent !== null || node.parent?.type !== "expression_statement") return undefined;
					const left = field(node, "left");
					if (left?.type !== "identifier") return undefined;
					const constant = /^[A-Z][A-Z0-9_]*$/u.test(left.text);
					c.symbol(node.parent, left.text, constant ? "constant" : "variable", isPublic(left.text));
					return undefined;
				}
				case "call": {
					const name = calleeName(field(node, "function"));
					if (name !== null) c.edge("call", name, node);
					return undefined;
				}
				case "decorator": {
					const target = named(node)[0] ?? null;
					const name = target?.type === "call" ? null : calleeName(target);
					if (name !== null && target !== null) c.edge("reference", name, target);
					return undefined;
				}
				default:
					return undefined;
			}
		},
	}),
};
