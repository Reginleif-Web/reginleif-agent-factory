// The scan behind the "every process start hides its window" tests: reads TypeScript source with the compiler's parser and
// reports each place that starts a process without going through hidden-process.ts. Used by a test of Rig and a test of
// factory/; the two copies of this file are identical (each package's test checks that).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import * as ts from "typescript-api";

export type Violation = { file: string; line: number; reason: string };

const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process", "child_process/promises", "node:child_process/promises"]);
const BUN_START_NAMES = new Set(["spawn", "spawnSync"]);
// A literal that holds a program text which imports child_process: the program is run, so it has to hide its children too.
const CHILD_PROCESS_TEXT = /child_process/u;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".tmp", "dist", "coverage"]);

export type ScanOptions = {
	/** The helper itself: the one file that may import child_process. */
	isHelper?: boolean;
	/** Test files whose literals are scanned text and never run (fixtures of a source scanner). */
	textOnly?: boolean;
	/** Product code: every call of `spawnDetached` must say whether its window is hidden. */
	requireDetachedWindowChoice?: boolean;
};

const lineOf = (source: ts.SourceFile, node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

const moduleName = (node: ts.Expression | undefined): string | undefined => (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined);

const statementOf = (node: ts.Node): ts.Node => {
	let cursor = node;
	while (cursor.parent !== undefined && !ts.isSourceFile(cursor.parent) && !ts.isBlock(cursor.parent) && !ts.isModuleBlock(cursor.parent)) cursor = cursor.parent;
	return cursor;
};

export const scanSource = (file: string, text: string, options: ScanOptions = {}): Violation[] => {
	const found: Violation[] = [];
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const add = (node: ts.Node, reason: string): void => { found.push({ file, line: lineOf(source, node), reason }); };

	const visit = (node: ts.Node): void => {
		if (!options.isHelper) {
			if (ts.isImportDeclaration(node) && CHILD_PROCESS_MODULES.has(moduleName(node.moduleSpecifier) ?? "")) {
				const clause = node.importClause;
				const valueNames = clause === undefined ? ["(side-effect import)"]
					: clause.isTypeOnly ? []
						: [...(clause.name === undefined ? [] : [clause.name.text]), ...(clause.namedBindings === undefined ? [] : ts.isNamespaceImport(clause.namedBindings) ? [clause.namedBindings.name.text] : clause.namedBindings.elements.filter((element) => !element.isTypeOnly).map((element) => element.name.text))];
				if (valueNames.length > 0) add(node, `imports ${valueNames.join(", ")} from child_process; start processes through hidden-process.ts`);
			}
			if (ts.isExportDeclaration(node) && !node.isTypeOnly && CHILD_PROCESS_MODULES.has(moduleName(node.moduleSpecifier) ?? "")) add(node, "re-exports child_process");
			if (ts.isCallExpression(node)) {
				const callee = node.expression;
				const argument = moduleName(node.arguments[0]);
				if (argument !== undefined && CHILD_PROCESS_MODULES.has(argument) && (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require"))) add(node, "loads child_process dynamically");
				if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Bun" && BUN_START_NAMES.has(callee.name.text)) add(node, `Bun.${callee.name.text} starts a process without the hidden-process helper`);
			}
			if (ts.isImportDeclaration(node) && moduleName(node.moduleSpecifier) === "bun" && node.importClause?.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings) && !node.importClause.isTypeOnly) {
				for (const element of node.importClause.namedBindings.elements) if (!element.isTypeOnly && BUN_START_NAMES.has((element.propertyName ?? element.name).text)) add(node, `imports ${element.name.text} from bun`);
			}
			if (!options.textOnly && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) && CHILD_PROCESS_TEXT.test(node.getText(source))) {
				// A program text written to a file and run: every process it starts must hide its window too.
				const around = statementOf(node).getText(source);
				if (/\b(?:spawn|spawnSync|exec|execFile|execFileSync|fork)\s*\(/u.test(around) && !/windowsHide\s*:\s*true/u.test(around)) add(node, "a generated program starts processes without windowsHide: true");
			}
		}
		if (options.requireDetachedWindowChoice && ts.isCallExpression(node)) {
			const callee = node.expression;
			const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
			if (name === "spawnDetached") {
				const last = node.arguments[node.arguments.length - 1];
				const forwards = last !== undefined && ts.isIdentifier(last) && last.text === "options";
				const decides = last !== undefined && ts.isObjectLiteralExpression(last) && last.properties.some((property) => (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "windowsHide") || (ts.isShorthandPropertyAssignment(property) && property.name.text === "windowsHide"));
				if (!forwards && !decides) add(node, "spawnDetached without an explicit windowsHide choice (true: hidden; false: a window the user is meant to see)");
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
};

/** Every .ts file under the roots, skipping dependency, scratch and build folders. */
export const sourceFilesUnder = (root: string): string[] => {
	const files: string[] = [];
	const walk = (directory: string): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.isDirectory()) { if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(join(directory, entry.name)); }
			else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) files.push(join(directory, entry.name));
		}
	};
	walk(root);
	return files;
};

export const scanTree = (root: string, optionsFor: (relativePath: string) => ScanOptions): Violation[] =>
	sourceFilesUnder(root).flatMap((file) => {
		const relativePath = relative(root, file).split(sep).join("/");
		return scanSource(relativePath, readFileSync(file, "utf8"), optionsFor(relativePath));
	});

export const describeViolations = (violations: readonly Violation[]): string => violations.map((violation) => `${violation.file}:${violation.line}: ${violation.reason}`).join("\n");
