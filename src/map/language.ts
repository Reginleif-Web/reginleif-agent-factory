// The languages of the owner's projects that the map reads (spec: "Goals"), and how a file is assigned to one: by its extension.
// A file whose extension is not here is still listed, without symbols.

export const LANGUAGE_IDS = ["typescript", "tsx", "javascript", "python", "csharp", "cpp", "c", "dart", "go", "rust", "java", "shell"] as const;
export type LanguageId = (typeof LANGUAGE_IDS)[number];

const EXTENSION_LANGUAGES: Readonly<Record<string, LanguageId>> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "tsx",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	// The JavaScript grammar reads JSX.
	".jsx": "javascript",
	".py": "python",
	".pyi": "python",
	".cs": "csharp",
	".cpp": "cpp",
	".cc": "cpp",
	".cxx": "cpp",
	".hpp": "cpp",
	".hh": "cpp",
	".hxx": "cpp",
	// A `.h` is C or C++ and the extension does not say which; the C++ grammar reads C headers, the C grammar does not read C++ ones.
	".h": "cpp",
	".c": "c",
	".dart": "dart",
	".go": "go",
	".rs": "rust",
	".java": "java",
	".sh": "shell",
	".bash": "shell",
	".zsh": "shell",
};

// The language of a file by its extension (case-insensitive), or null when the map has no language for it.
export const detectLanguage = (path: string): LanguageId | null => {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return null;
	return EXTENSION_LANGUAGES[name.slice(dot).toLowerCase()] ?? null;
};
