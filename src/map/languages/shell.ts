import type { Node } from "web-tree-sitter";
import type { LanguageSpec, Visit } from "../extract.js";

import { field, fieldText, fields, insideOf, unquote } from "../extract.js";

const SKIP = new Set(["comment", "heredoc_body", "number"]);

// Shell builtins and the commonest tools: a call edge to them would say nothing about the repository.
const BUILTINS = new Set([
	"echo", "printf", "cd", "pwd", "test", "[", "[[", "exit", "return", "set", "unset", "export", "local", "readonly", "declare", "typeset", "read", "shift",
	"true", "false", "eval", "exec", "trap", "wait", "kill", "type", "command", "alias", "umask", "ulimit", "source", ".", "break", "continue", "let", ":",
	"ls", "cat", "rm", "cp", "mv", "mkdir", "grep", "sed", "awk", "find", "sort", "head", "tail", "cut", "tr", "wc", "chmod", "chown", "touch", "tee", "xargs", "env", "sleep", "date", "basename", "dirname", "git", "curl", "tar", "sh", "bash",
]);

const isPublic = (name: string): boolean => !name.startsWith("_");

// What `source file` or `. file` names: a literal word or string; an argument with an expansion is not a path to follow.
const argumentPath = (node: Node | null): string | null => {
	if (node === null) return null;
	if (node.type === "word") return node.text;
	if (node.type === "string" || node.type === "raw_string") {
		const text = unquote(node.text);
		return text.includes("$") ? null : text;
	}
	return null;
};

export const shellSpec: LanguageSpec = {
	skip: SKIP,
	create: () => ({
		visit: (node, c): Visit => {
			switch (node.type) {
				case "function_definition": {
					if (!c.scope.declare) return undefined;
					const name = fieldText(node, "name");
					const index = c.symbol(node, name, "function", isPublic(name));
					return index < 0 ? undefined : insideOf(index, false);
				}
				case "variable_assignment": {
					// A top-level assignment (a `readonly` / `declare -r` one is a constant); one in a function is a local.
					if (!c.scope.declare || c.scope.parent !== null) return undefined;
					const name = fieldText(node, "name");
					const wrapper = node.parent?.type === "declaration_command" ? node.parent : null;
					const readonly = wrapper !== null && (wrapper.text.startsWith("readonly") || /^(declare|typeset)\s+-\w*r/u.test(wrapper.text));
					c.symbol(wrapper ?? node, name, readonly ? "constant" : "variable", isPublic(name));
					return undefined;
				}
				case "command": {
					const nameNode = field(node, "name");
					const name = nameNode?.text ?? "";
					if (name === "source" || name === ".") {
						const path = argumentPath(fields(node, "argument")[0] ?? null);
						if (path !== null) c.edge("import", path, node);
						return undefined;
					}
					// A command is a call by name when it is a plain word (not a path, not an expansion) and not a builtin.
					if (name !== "" && !BUILTINS.has(name) && /^[A-Za-z_][\w.-]*$/u.test(name)) c.edge("call", name, node);
					return undefined;
				}
				default:
					return undefined;
			}
		},
	}),
};
