import type { Node } from "web-tree-sitter";
import type { EdgeKind, ParsedSymbol, ParseOutput, RawEdge, SymbolKind } from "./parser.js";

// The walk every language shares: a depth-first pass over a syntax tree that a per-language visitor turns into symbols and edges.
// The visitor sees each named node in document order with the current scope (the enclosing symbol and whether declarations count here)
// and answers with the scope for the node's children, or that the subtree is done.

// `parent`: index of the enclosing symbol (null at the top of the file); `declare`: false inside a function body, where a local function,
// class or variable is not a symbol of the file (calls and references inside it still count, from the enclosing function);
// `owner`: the name of the type an impl block or a method definition belongs to when that type is declared elsewhere in the file.
// `exported`: the members take this exported flag whatever they are marked with (a Rust trait impl has the visibility of the trait).
export type Scope = { parent: number | null; declare: boolean; owner?: string; exported?: boolean };
// `children`: the exact children to visit with their own scopes, for a grammar that puts a declaration and its body side by side.
export type Visit = { scope?: Scope; skip?: boolean; children?: { node: Node; scope: Scope }[] } | undefined;
export type Visitor = (node: Node, collector: Collector) => Visit;

// A language: `create` makes the visitor of one file (a visitor may keep per-file state), `skip` lists node types whose subtree holds nothing.
export type LanguageSpec = { skip: ReadonlySet<string>; create(): { visit: Visitor; finish?(collector: Collector): void } };

// A longer name is a generated or minified file; it is cut to keep a row small (the name column is for reading).
const NAME_MAX_CHARS = 200;

// Symbol kinds a method or member can hang under, for linking an impl block, a Go receiver or a C++ `Type::method` to its type.
const OWNER_KINDS: readonly SymbolKind[] = ["class", "enum", "type", "interface"];

export class Collector {
	scope: Scope = { parent: null, declare: true };
	readonly symbols: ParsedSymbol[] = [];
	readonly edges: RawEdge[] = [];
	private readonly seenEdges = new Set<string>();
	private readonly owners: { index: number; owner: string }[] = [];
	private readonly dropped = new Set<number>();

	// Adds a symbol under the current scope's parent; returns its index. A nameless symbol is not added (returns -1).
	symbol(range: Node, name: string, kind: SymbolKind, exported: boolean, rangeEnd: Node = range): number {
		const clean = name.trim();
		if (clean === "") return -1;
		// A node that ends with its newline (a `#define`) ends at column 0 of the next line, which is not a line of the symbol.
		const end = rangeEnd.endPosition;
		const startLine = range.startPosition.row + 1;
		const endLine = Math.max(startLine, end.column === 0 && end.row > range.startPosition.row ? end.row : end.row + 1);
		this.symbols.push({ name: clean.length > NAME_MAX_CHARS ? clean.slice(0, NAME_MAX_CHARS) : clean, kind, startLine, endLine, parent: this.scope.parent, exported });
		return this.symbols.length - 1;
	}

	// A symbol that belongs to a type declared elsewhere in the file: its parent is that type once the file is read (when the file has it).
	adopt(index: number, owner: string): void {
		this.owners.push({ index, owner });
	}

	// Marks a symbol to be left out of the output (a prototype whose definition is in the same file).
	drop(index: number): void {
		this.dropped.add(index);
	}

	// Adds an edge from the current scope's symbol. The same (kind, from, target) is stored once, at its first line.
	// `symbol` is the edge's source when it is not the scope's symbol (a class's base types are read right after the class is added).
	edge(kind: EdgeKind, target: string, node: Node, symbol?: number): void {
		const clean = target.trim();
		if (clean === "") return;
		// An import belongs to the file, wherever in it the statement is (`require` inside a declaration, an import in a function).
		const from = kind === "import" ? null : (symbol ?? this.scope.parent);
		const key = `${kind}\u0000${String(from)}\u0000${clean}`;
		if (this.seenEdges.has(key)) return;
		this.seenEdges.add(key);
		this.edges.push({ kind, from, target: clean.length > NAME_MAX_CHARS ? clean.slice(0, NAME_MAX_CHARS) : clean, line: node.startPosition.row + 1 });
	}

	output(): ParseOutput {
		for (const { index, owner } of this.owners) {
			const symbol = this.symbols[index];
			if (symbol === undefined || symbol.parent !== null) continue;
			const target = this.symbols.findIndex((candidate, position) => position !== index && candidate.parent === null && candidate.name === owner && OWNER_KINDS.includes(candidate.kind));
			if (target >= 0) symbol.parent = target;
		}
		if (this.dropped.size === 0) return { symbols: this.symbols, edges: this.edges };
		const remap = new Map<number, number>();
		const symbols: ParsedSymbol[] = [];
		this.symbols.forEach((symbol, index) => {
			if (this.dropped.has(index)) return;
			remap.set(index, symbols.length);
			symbols.push(symbol);
		});
		for (const symbol of symbols) symbol.parent = symbol.parent === null ? null : (remap.get(symbol.parent) ?? null);
		const edges = this.edges.filter((edge) => edge.from === null || remap.has(edge.from)).map((edge) => ({ ...edge, from: edge.from === null ? null : (remap.get(edge.from) ?? null) }));
		return { symbols, edges };
	}
}

export const walk = (root: Node, spec: LanguageSpec): ParseOutput => {
	const collector = new Collector();
	const { visit, finish } = spec.create();
	const stack: { node: Node; scope: Scope }[] = [{ node: root, scope: collector.scope }];
	for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
		if (spec.skip.has(item.node.type)) continue;
		collector.scope = item.scope;
		const result = visit(item.node, collector);
		if (result?.skip === true) continue;
		if (result?.children !== undefined) {
			for (let index = result.children.length - 1; index >= 0; index -= 1) stack.push(result.children[index] as { node: Node; scope: Scope });
			continue;
		}
		const scope = result?.scope ?? item.scope;
		const children = item.node.namedChildren;
		for (let index = children.length - 1; index >= 0; index -= 1) {
			const child = children[index];
			if (child !== null && child !== undefined) stack.push({ node: child, scope });
		}
	}
	collector.scope = { parent: null, declare: true };
	finish?.(collector);
	return collector.output();
};

// ---- helpers for the visitors ---------------------------------------------------------------------------------------------------

export const TOP: Scope = { parent: null, declare: true };

export const field = (node: Node, name: string): Node | null => node.childForFieldName(name);

export const fieldText = (node: Node, name: string): string => node.childForFieldName(name)?.text ?? "";

export const named = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);

export const all = (node: Node): Node[] => node.children.filter((child): child is Node => child !== null);

export const fields = (node: Node, name: string): Node[] => node.childrenForFieldName(name).filter((child): child is Node => child !== null);

export const firstOfType = (node: Node, ...types: string[]): Node | null => {
	for (const child of named(node)) if (types.includes(child.type)) return child;
	return null;
};

// True when an anonymous token (a keyword such as `const`, `static`, `pub`) or a named node of the given type is a direct child.
export const hasChild = (node: Node, ...types: string[]): boolean => all(node).some((child) => types.includes(child.type));

// The scope of the children of a symbol: members count as declarations when the symbol is a type, not when it is a function.
export const insideOf = (index: number, declare: boolean, owner?: string): Visit => ({ scope: owner === undefined ? { parent: index, declare } : { parent: index, declare, owner } });

// The last segment of a dotted or qualified name (`a.b.C` -> `C`, `A::b` -> `b`).
export const lastSegment = (text: string): string => {
	const parts = text.split(/[.:]+/u).filter((part) => part !== "");
	return parts[parts.length - 1] ?? text;
};

// Strips one pair of quotes from a string literal's text.
export const unquote = (text: string): string => text.replace(/^[@$]*(["'`])([\s\S]*)\1$/u, "$2");
