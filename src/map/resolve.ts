import type { LanguageId } from "./language.js";
import type { FileIndex } from "./parser.js";

// Import specifiers to files, for the languages where an import is a path question. Everything here is a lookup in the file index
// (`files.has`, and for Go the listing of a folder and the text of `go.mod`); nothing touches the disk by itself. A specifier that
// names a library, a system header or a package outside the repository resolves to null and the edge stays by name.

// Repository-relative slash paths. "" is the repository root.
const dirnameOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const basenameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const joinPath = (dir: string, rest: string): string => (dir === "" ? rest : `${dir}/${rest}`);

// `dir` and a relative path, with `.` and `..` applied; null when the result leaves the repository.
const normalized = (dir: string, relative: string): string | null => {
	const parts = dir === "" ? [] : dir.split("/");
	for (const part of relative.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) return null;
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return parts.join("/");
};

// The folders from `dir` up to the repository root, nearest first.
const ancestors = (dir: string): string[] => {
	const result = [dir];
	let current = dir;
	while (current !== "") {
		current = dirnameOf(current);
		result.push(current);
	}
	return result;
};

const firstExisting = (files: FileIndex, candidates: readonly (string | null)[]): string | null => {
	for (const candidate of candidates) if (candidate !== null && files.has(candidate)) return candidate;
	return null;
};

// ---- TypeScript and JavaScript -------------------------------------------------------------------------------------------------------

const ECMA_EXTENSIONS = [".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
// `import "./a.js"` in TypeScript names `a.ts`: the extension is the one the compiled file will have.
const COMPILED_TO_SOURCE: Readonly<Record<string, readonly string[]>> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

const resolveEcmascript = (from: string, specifier: string, files: FileIndex): string | null => {
	if (!specifier.startsWith(".")) return null;
	const base = normalized(dirnameOf(from), specifier);
	if (base === null) return null;
	const candidates: string[] = [];
	// A bare `.` or `..` is the folder itself.
	if (!specifier.endsWith("/") && specifier !== "." && specifier !== "..") {
		candidates.push(base);
		for (const [compiled, sources] of Object.entries(COMPILED_TO_SOURCE)) {
			if (base.endsWith(compiled)) for (const source of sources) candidates.push(`${base.slice(0, -compiled.length)}${source}`);
		}
		for (const extension of ECMA_EXTENSIONS) candidates.push(`${base}${extension}`);
	}
	for (const extension of ECMA_EXTENSIONS) candidates.push(joinPath(base, `index${extension}`));
	return firstExisting(files, candidates);
};

// ---- Python ------------------------------------------------------------------------------------------------------------------------------

const pythonModule = (files: FileIndex, dir: string, parts: readonly string[]): string | null => {
	const base = joinPath(dir, parts.join("/"));
	return firstExisting(files, parts.length === 0 ? [joinPath(dir, "__init__.py")] : [`${base}.py`, `${base}.pyi`, joinPath(base, "__init__.py")]);
};

const resolvePython = (from: string, specifier: string, files: FileIndex): string | null => {
	const dots = /^\.*/u.exec(specifier)?.[0].length ?? 0;
	const parts = specifier.slice(dots).split(".").filter((part) => part !== "");
	if (dots > 0) {
		let dir = dirnameOf(from);
		for (let level = 1; level < dots; level += 1) {
			if (dir === "") return null;
			dir = dirnameOf(dir);
		}
		// `from . import name` imports the module `name` of the package, or, when `name` is something the package defines, the package itself.
		return pythonModule(files, dir, parts) ?? (parts.length > 0 ? pythonModule(files, dir, []) : null);
	}
	// An absolute module is looked up from the importing file's folder up to the root (script folders, `src/` layouts).
	for (const dir of ancestors(dirnameOf(from))) {
		const found = pythonModule(files, dir, parts);
		if (found !== null) return found;
	}
	return null;
};

// ---- Go ----------------------------------------------------------------------------------------------------------------------------------

const moduleCache = new WeakMap<FileIndex, Map<string, { dir: string; path: string } | null>>();

// The nearest `go.mod` above a file: the folder it is in and the module path it declares.
const goModuleOf = (from: string, files: FileIndex): { dir: string; path: string } | null => {
	let cache = moduleCache.get(files);
	if (cache === undefined) {
		cache = new Map();
		moduleCache.set(files, cache);
	}
	for (const dir of ancestors(dirnameOf(from))) {
		const modFile = joinPath(dir, "go.mod");
		if (!files.has(modFile)) continue;
		if (cache.has(modFile)) return cache.get(modFile) ?? null;
		const declared = /^module\s+("?)([^\s"]+)\1/mu.exec(files.readText?.(modFile) ?? "")?.[2];
		const result = declared === undefined ? null : { dir, path: declared };
		cache.set(modFile, result);
		return result;
	}
	return null;
};

// A Go import names a package, a folder; the edge points at the first non-test file of that folder.
const resolveGo = (from: string, specifier: string, files: FileIndex): string | null => {
	if (files.filesIn === undefined) return null;
	const module = goModuleOf(from, files);
	if (module === null) return null;
	if (specifier !== module.path && !specifier.startsWith(`${module.path}/`)) return null;
	const dir = normalized(module.dir, specifier.slice(module.path.length));
	if (dir === null) return null;
	return files.filesIn(dir).filter((path) => path.endsWith(".go") && !path.endsWith("_test.go")).sort()[0] ?? null;
};

// ---- Rust --------------------------------------------------------------------------------------------------------------------------------

// The folder the child modules of a file live in: `lib.rs`, `main.rs` and `mod.rs` own their folder, any other `x.rs` owns `x/`.
const rustModuleDir = (path: string): string => {
	const name = basenameOf(path);
	return name === "lib.rs" || name === "main.rs" || name === "mod.rs" ? dirnameOf(path) : joinPath(dirnameOf(path), name.replace(/\.rs$/u, ""));
};

// The folder of the crate root (`lib.rs` or `main.rs`) nearest above a file.
const rustCrateDir = (path: string, files: FileIndex): string | null => {
	for (const dir of ancestors(dirnameOf(path))) if (files.has(joinPath(dir, "lib.rs")) || files.has(joinPath(dir, "main.rs"))) return dir;
	return null;
};

const rustModule = (files: FileIndex, dir: string, segments: readonly string[]): string | null => {
	// The longest prefix of the path that is a module file: `store::Db` is the module `store`.
	for (let length = segments.length; length >= 1; length -= 1) {
		const base = joinPath(dir, segments.slice(0, length).join("/"));
		const found = firstExisting(files, [`${base}.rs`, joinPath(base, "mod.rs")]);
		if (found !== null) return found;
	}
	return null;
};

const resolveRust = (from: string, specifier: string, files: FileIndex): string | null => {
	if (specifier.startsWith("mod ")) return rustModule(files, rustModuleDir(from), [specifier.slice(4).trim()]);
	const segments = specifier.split("::").filter((segment) => segment !== "");
	const first = segments[0];
	if (first === undefined) return null;
	const own = rustModuleDir(from);
	if (first === "crate") {
		const crate = rustCrateDir(from, files);
		return crate === null ? null : rustModule(files, crate, segments.slice(1));
	}
	if (first === "self") return rustModule(files, own, segments.slice(1));
	if (first === "super") {
		let dir = own;
		let rest = segments;
		while (rest[0] === "super") {
			dir = dirnameOf(dir);
			rest = rest.slice(1);
		}
		return rustModule(files, dir, rest);
	}
	// A path without a prefix names a module of this module, or of the crate root (2018 paths), or another crate (which stays by name).
	const crate = rustCrateDir(from, files);
	return rustModule(files, own, segments) ?? (crate === null ? null : rustModule(files, crate, segments));
};

// ---- Dart --------------------------------------------------------------------------------------------------------------------------------

const resolveDart = (from: string, specifier: string, files: FileIndex): string | null => {
	if (specifier.startsWith("dart:")) return null;
	if (specifier.startsWith("package:")) {
		// `package:name/path` is `lib/path` of the package `name`; the package may be this repository or a folder in it.
		const path = specifier.slice("package:".length).split("/").slice(1).join("/");
		if (path === "") return null;
		return firstExisting(files, ancestors(dirnameOf(from)).map((dir) => joinPath(dir, `lib/${path}`)));
	}
	if (specifier.includes(":")) return null;
	return firstExisting(files, [normalized(dirnameOf(from), specifier)]);
};

// ---- C and C++ -----------------------------------------------------------------------------------------------------------------------------

const resolveInclude = (from: string, specifier: string, files: FileIndex): string | null => {
	// `<...>` is a system header; a quoted include is looked up beside the file, then from each folder above it and its `include/` folder.
	if (specifier.startsWith("<")) return null;
	const candidates: (string | null)[] = [normalized(dirnameOf(from), specifier)];
	for (const dir of ancestors(dirnameOf(from))) candidates.push(normalized(dir, specifier), normalized(joinPath(dir, "include"), specifier));
	return firstExisting(files, candidates);
};

// ---- shell -------------------------------------------------------------------------------------------------------------------------------

// `source ./lib/common.sh` is relative to where the script runs from: beside the script, else the repository root.
const resolveShell = (from: string, specifier: string, files: FileIndex): string | null => {
	if (specifier.startsWith("/") || specifier.includes("$")) return null;
	return firstExisting(files, [normalized(dirnameOf(from), specifier), normalized("", specifier)]);
};

export const resolveImport = (from: { path: string; language: LanguageId }, specifier: string, files: FileIndex): string | null => {
	switch (from.language) {
		case "typescript":
		case "tsx":
		case "javascript":
			return resolveEcmascript(from.path, specifier, files);
		case "python":
			return resolvePython(from.path, specifier, files);
		case "go":
			return resolveGo(from.path, specifier, files);
		case "rust":
			return resolveRust(from.path, specifier, files);
		case "dart":
			return resolveDart(from.path, specifier, files);
		case "c":
		case "cpp":
			return resolveInclude(from.path, specifier, files);
		case "shell":
			return resolveShell(from.path, specifier, files);
		default:
			// C# `using`, Java packages: names, not paths.
			return null;
	}
};
