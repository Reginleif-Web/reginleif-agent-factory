# MemoryMap

`raf map` is a code map of a repository that agents query instead of indexing the repository themselves and running
`git log` / `git blame` for every question. It answers where things are (files, functions, types), how they connect
(imports, calls, references) and how they changed (commits per file and symbol, files that change together). An agent
reads only the ranges the map points to.

## Why

Agents re-read the same code at the start of every task and after every compaction. Sonnet subagents with a 130k window
compacted about 12 times in a ~38-minute run, about a third of the run, and re-read files after each compaction. The map
makes "where is X, who uses it, what changed" one cheap command whose answer is a few hundred tokens, so a fresh or
compacted context gets back to work without re-reading the repository.

## Goals, non-goals, anti-goals

Goals:
- one shared Rig tool for agents in every project, Claude and Codex alike, through the CLI; later the factory hands the
  same command to its own agents;
- facts only: everything in the map is derived from the code and from git, so it is free to build and never disagrees
  with them;
- every language in the owner's projects from the first version (TypeScript/JavaScript, Python, C#, C++, C, Dart, Go,
  Rust, Java, shell; a file in another language is still listed, without symbols);
- answers reflect the working tree as it is now, an agent's own uncommitted edits included.

Non-goals (first version): model-written descriptions or summaries, semantic or vector search, a cross-repository graph,
IDE features (rename, go-to-definition in an editor), an MCP server.

Anti-goals: a map that is silently stale (an answer that disagrees with the files is worse than no map); a map that
needs a hook, a daemon or a commit in the owner's repositories; a query slow enough that agents go back to grep;
answers so long that they cost what reading the files cost.

## Approaches

- Own map in Rig (chosen, the owner left the how to me): tree-sitter grammars for structure in every language, the
  TypeScript compiler for precise TypeScript references, `git log` for history, one SQLite database per repository
  with full-text search, queried through `raf map`. Works for any agent that has a shell; no resident process.
- A language-server MCP server (Serena-like): precise references, but one language server per language resident in
  memory, reachable only from Claude, and no history; the history part would still be ours. Rejected.
- ctags plus scripts: definitions only, no calls and no history; the rest would be the first approach done worse.
  Rejected.

## What the map holds

Per repository, keyed by its common git directory. Worktrees of one repository share only the raw commit data (a commit is
immutable and named by its hash, so it is read from git once); everything an answer is built from is per worktree, because
worktrees hold different content and sit on different branches: the file and symbol part, and the history view (which
commits are in this worktree's history, its co-change counts, its symbol-history cache). An answer for a worktree
reflects only that worktree's HEAD, whatever other worktrees do at the same moment.

- Files: path, language, size, content hash. Only tracked files plus untracked files git does not ignore; binary files and
  files above a size limit (a constant with its source noted) are listed without content. Every path is looked at without
  following links (lstat): a symbolic link, tracked or not, is a `link` row without content and never read, and a file below
  a folder that is itself a link is left out, so nothing outside the worktree is read, hashed or parsed. A listed path that
  is absolute or holds `..` is dropped. A file the operating system refuses (access denied, locked, a loop) is listed
  without content (kind `binary`) with the error as its row's error, and the update goes on with the other files; it is read
  again when its size or time changes.
- Symbols: name, kind (function, method, class, type, interface, enum, constant, module-level variable), file, line
  range, the enclosing symbol, exported or not.
- Edges: imports between files (resolved to a file in the repository where the language allows), references and calls
  from a symbol to a name, resolved to a symbol where precise (TypeScript through the compiler) and by name otherwise; an
  answer says which edges are by name, so the agent knows they may include namesakes.
- History: commits (hash, time, author, subject) and the files each touched with line counts; a worktree's history is
  the commits reachable from its HEAD (renames are followed in a file's history). Symbol history is computed
  on demand for the symbol asked (line-range history at the current range) and cached by file hash.
- Co-change: for each pair of files, how many commits changed both, out of how many changed each, and the last time.
  Merge commits and commits touching more files than a threshold (mass renames, reformatting; constant noted) are
  skipped, so they do not tie unrelated files together.

## Commands

All commands work in the repository of the current directory (its worktree root) and refuse outside a git repository.
The default output is compact text written for an agent: one line per hit with `path:line`, the hit and, where it
matters, a short reason; `--json` gives the same as data. Every list has a default cap and says how many hits it left out.

| Command | Answers |
| --- | --- |
| `raf map find <text>` | Symbols, files and commit subjects matching the words, best first |
| `raf map file <path>` | The file's symbols with line ranges, its imports and importers, recent commits, top co-changed files |
| `raf map symbol <name>` | Where it is defined (all namesakes, with kind and file), its callers and what it calls |
| `raf map callers <name>` | Who calls or references it, with `path:line` of each use |
| `raf map history <path or symbol>` | Commits that changed it: when, who, subject, lines |
| `raf map related <path>` | Files that usually change with it, with counts |
| `raf map status` | What is indexed, last commit seen, files pending, languages without a grammar |

## Freshness

There is no hook and no background process. Every command first brings the map up to date and then answers:
- new commits since the last one seen are read from `git log` (incrementally, from the stored commit);
- the working tree is compared with the stored file list by size, modification time and, where those differ, hash;
  changed, added and deleted files are re-parsed or dropped; this covers uncommitted edits;
- a branch switch or a rewritten history (the worktree's stored commit is no longer an ancestor) takes the commits that
  are no longer reachable out of that worktree's history (and out of its counts) and reads only the commits it has not
  seen; a commit no worktree has any more is deleted. An update of one worktree never changes what another worktree
  answers.

The first command in a repository builds the whole map; it reports progress on stderr and is the only slow call. Later
calls re-parse only what changed. Several agents may query one repository at once: SQLite in WAL mode lets readers
proceed, and one writer at a time updates under a lock; a reader that finds an update in progress waits for it rather
than answering from a half-updated map. A file that fails to parse is listed with its error and does not stop the update.

An interrupted build (the process killed midway) leaves the map consistent: files are written in batches, each batch one
transaction, and the stored "last commit seen" moves only when the history read is complete. The next writer continues
from what is there. The write lock is SQLite's own, so a dead writer holds nothing; `raf map status` shows a build that
has not finished. The database's own write lock lasts one transaction and an update is many, so the lock held for a whole
update is a `BEGIN IMMEDIATE` on a small second SQLite file next to the database (`update.lock.sqlite`); a caller that
finds it held waits by polling (the SQLite binding blocks the whole process while it waits), and a caller with nothing to
update never takes it.

Stored derived facts and answers follow one rule: every stored derived fact is invalidated by every input it depends on, and
an answer is computed from one consistent state of the map.
- Everything kept for a worktree goes with its row: rows hang on it by cascade, and the build states and meta keys named
  `<what>:<worktree key>` are deleted in the same transaction (`MapStore.deleteWorktree`); a new row also starts by forgetting
  state left under its key, so a worktree created again at the same path inherits nothing.
- An import edge's target (`to_file_id`) is derived from the set of files and from the files the resolver reads (`go.mod`).
  The worktree row stores a key of the parser version and the stored paths, and the hashes of the files the resolvers read;
  when either differs, every import edge of the worktree is resolved again (measured: 5,900 edges in this repository, about
  0.3 s with the scan), otherwise only the edges of rewritten files.
- A precise edge is true for the program it was computed under (the sources and JSON files of the worktree). Any update that
  adds, changes or removes such a file resets every precise edge of the worktree in the same transaction (by-name again;
  edges the parser did not report, `edges.inferred`, are deleted), and precise resolution writes its edges only when the
  program's key at write time is the one it computed under.
- An answer is valid only if the map's generation (meta `generation`, advanced by every `MapStore.transaction`, from any
  process; the precise resolver's own derived writes do not advance it) is the same when the answer is done as when it
  started, and no update was mid-way at the start. Otherwise `raf map` computes it again from a fresh map (five attempts, then
  a clear error). The same retry covers a file on disk that is ahead of the map when a precise answer meets it.

Targets, from the owner's repositories as they are (the largest has about 8,000 tracked files of which about 1,200 are
code; this repository about 1,150 and 900): the first build of such a repository within 60 seconds on this machine under
its usual load, a query after a few edits within 1 second, a query with nothing changed within 300 ms. Parsing may use
several workers, leaving one core free.

Measured on the owner's machine (i7-13700KF, 24 logical cores, Windows 11, bun 1.4.5) under its usual load, not an idle machine: an
Android emulator (qemu) using about 6 to 8 cores, Unity about 1.3 cores, Docker and Claude sessions; total CPU 25 to 50 percent. Each
cold build used a fresh data root (`USERPROFILE` pointed at an empty folder); times are wall clock of `bun src/cli.ts map find x` from
process start to exit, three runs each. last-train: 8,004 tracked files (10,910 with untracked), 1,172 of them ts/cs/js/py, 1,352
commits on HEAD. This repository: 1,145 tracked files (1,152 with untracked), 612 commits.

| Case | last-train | this repository | Target |
|---|---|---|---|
| First build, cold data root | 11.0, 10.9, 10.8 s | 5.0, 8.9, 4.6 s | 60 s |
| Query, nothing changed | 0.69, 0.74, 0.72 s | 0.60, 0.61, 0.61 s | 300 ms |
| Query after 3 edited files | 0.92, 0.91, 0.89 s | 0.75, 0.76, 0.76 s | 1 s |
| `callers` on a TypeScript symbol, cold / warm | n/a | 7.2 s / 0.6 s | |

The first build and the query after edits are within target. A query with nothing changed misses 300 ms as a whole-process time: about
290 ms of it is the start of `raf` itself (`raf --version` takes the same), leaving 240 ms for the map in last-train (two `git ls-files`
runs, a stat of every file, the history check); the map's own part is within the target, the process is not.

Two findings of the measurement. A query after edits took 1.4 to 1.6 s until the schema got an index on `edges.from_symbol_id` and
`symbols.parent_id`: both are foreign keys with `ON DELETE CASCADE`, and without an index SQLite scanned every edge (257,000 in last-train)
for each symbol deleted when a file is parsed again, 500 ms per file. A first build in a worktree whose files were just written (a
fresh `git worktree add` of last-train) took 24 to 27 s instead of 6 s: the same files read a second time cost 5 s, so the extra 18 to 20 s
is not map work: it disappears when the files are read again, and real-time antivirus, which scans a file on its first read after
it is written, is on (its exclusions need administrator rights to read, so it was not tried switched off). A first-ever build after a large checkout or a Unity import writing many files is slow for the
same reason.

## Storage

`~/.raf/maps/<repository key>/map.sqlite`, outside the repositories, never committed and never sent anywhere. The key is
derived from the common git directory path. `raf map status` shows the database path. Deleting the folder only costs a
rebuild. The schema carries a version; a Rig update with a new version rebuilds the map on first use.

## Agents use it

A shared rule chunk (Claude and Codex): to find where something is, who uses it or what changed, ask `raf map` first and
read only the ranges it names; fall back to search tools when the map says a language has no grammar or an edge is by
name only. The factory's agents get the same command later through their tool list.

## Readiness checks

- Each language of the goal list: a fixture repository whose symbols, imports and calls the map reports correctly.
- TypeScript precision: a namesake in another module is not reported as a caller.
- Freshness: an uncommitted edit, an added file, a deleted file, a new commit, a branch switch and a rewritten history are
  each reflected by the next query, with no stale hit.
- Co-change ignores merges and mass commits; history of a symbol follows its line range.
- Concurrency: two parallel queries during an update both answer from a complete map.
- Worktrees of one repository read each commit once but keep separate file indexes and separate history views: two
  worktrees on diverged branches, updated alternately or at the same moment, each answer only their own branch's commits
  and co-change pairs.
- Output stays within its caps on a large repository.
- The measured timing targets above are met.
- No model call and no network access anywhere in the map. Every git call of the map goes through one runner that sets
  `GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL=none` (the same for a git older than 2.44) and `GIT_TERMINAL_PROMPT=0`, and fixes
  the output form by configuration in the environment (no colour, unquoted paths, no signature text); `diff` also gets
  `--no-color --no-textconv --no-ext-diff`. In a partial clone (`--filter=blob:none`) a `log --numstat` that needs a content
  that is not on the machine is read again as `--raw` and its files get unknown line counts, so the history is still built.

## Settled before building

- The command is an ordinary Rig command (`src/commands/map.ts` and its modules), registered like the others, with its
  messages in the English and Russian catalogs, its usage lines in the alias vectors and its errors in the common form.
  The rule chunk (Agents use it) is part of this stage and is applied with `raf apply` when the checks pass.
- `raf` runs from source under Bun on this machine; it may also be compiled. Grammars come as packaged WASM files in
  Rig's own dependencies, never downloaded at run time; a compiled `raf` embeds them. The TypeScript compiler is Rig's
  own dependency, loaded only when a TypeScript reference question needs it, never taken from the target repository.
- Imports are resolved to files wherever the language makes it a path question (TypeScript/JavaScript, Python, Go, Rust,
  Dart, local `#include`); C# `using`, Java packages and C++ namespaces stay by name. Calls are precise in TypeScript and
  by name everywhere else, and answers say so.
- Submodules and nested repositories are listed as one entry and not entered; ignored folders (`.tmp`, plans, build
  output, `node_modules`, Unity `Library`) are skipped because git ignores them.

## Precise TypeScript references

`src/map/precise.ts`. The compiler is Rig's `typescript-api` (TypeScript 5; the `typescript` package is the native compiler
without a JavaScript API), imported dynamically on the first question that needs a program. A symbol of another language is
answered by name without loading it, and so is any question whose answer is stored.

- The program is a language service over the worktree's TypeScript/JavaScript files as the map lists them, with their text
  read from disk and the options of the root `tsconfig.json` or `jsconfig.json` (and what it extends), else defaults with
  `allowJs`. Every file's bytes are checked against the hash the map holds before the program uses them; a file that differs
  (an edit the map has not seen) or is gone makes the answer by name (`reason: "declaration"`), stores nothing, and
  `raf map` brings the map up to date and asks again.
- The answer for one symbol is stored in `precise_results`, keyed by a hash of the content hashes of every TypeScript/JavaScript
  and JSON file (and the budget), so any edit makes it unreachable and the same content in two worktrees shares it. A kept
  program is reused for further questions of the same process, reading only the files whose hash changed.
- Each answer writes `edges` with `precise = 1` and `to_symbol_id` (a by-name edge on the same line and name is upgraded, a use
  the parser did not report is inserted); edges the symbol had before are released first.
- Budget: a program over 20 MB of source is not tried; one that takes over 20 s is stopped and remembered for that content.
  Both answer by name with `reason: "budget"`.

## Left to the builder

Library choice for tree-sitter under Bun (WASM grammars or native bindings, whichever runs in both the Bun run and the
compiled `raf`), the schema, the ranking of `find`, the exact caps and thresholds (each with its source noted), and how
the TypeScript compiler is loaded on demand so other languages do not pay for it.

## Languages as built

- **Runtime and grammars.** `web-tree-sitter` (WASM) with the grammar files of `tree-sitter-wasms` (TypeScript, TSX,
  JavaScript, Python, C#, C++, C, Dart, Go, Rust, Java) and, for bash only, `@vscode/tree-sitter-wasm`: the bash grammar
  of `tree-sitter-wasms` imports `isalpha`, which the runtime does not provide, so it fails on real scripts. All twelve
  languages have a grammar; a language without one (the parser can be built with a shorter list) is listed without symbols
  and `status` names it. A test keeps the link check: every C library function a grammar imports must be one the runtime
  exports (`__assert_fail` aside), so a package upgrade that breaks one fails in the suite, not on a user's repository.
- **Loading.** Grammars are loaded the first time a file of their language is parsed; the runtime and `src/map/grammars.ts`
  are loaded on the first parse, not at import. The parser `version` names the packages and the visitor version; bump
  `EXTRACTOR_VERSION` in `tree-sitter-parser.ts` whenever a visitor or `resolve.ts` can answer differently for the same text.
- **Compiled `raf`.** Every `.wasm` is imported with `with { type: "file" }`, so `bun build --compile` copies it into the
  executable (about 19 MB for all grammars and the runtime) and the same code reads it through `Bun.file`. Checked: a
  compiled program parses TypeScript and Python with `node_modules` moved away.
- **What a file gives.** Symbols: function, method, class (also struct, record, union, mixin, extension), interface (also
  trait), enum, type (alias, typedef, delegate), constant, variable (module level only), with line ranges, the enclosing
  symbol, and an exported flag (the language's own rule: `export`, `pub`, `public`, a capital letter in Go, no leading
  underscore in Python and Dart). Namespaces (C#, C++, inline Rust `mod`) are transparent: their members are the file's.
  Locals inside a function are not symbols; calls inside them belong to the function. A method defined away from its type
  (Rust `impl`, a Go receiver, C++ `Type::method`) hangs under the type when the file declares it. Edges: imports (always
  from the file), calls and references by name, one per (kind, source symbol, name) at its first line.
- **Imports resolved to a file** (`src/map/resolve.ts`): TypeScript and JavaScript (relative specifiers, extensions,
  `./a.js` standing for `a.ts`, index files), Python (relative and absolute modules, packages, `from . import name`),
  Go (module path from the nearest `go.mod`; a package is a folder, the edge points at its first non-test file), Rust
  (`mod name;`, `crate::`, `self::`, `super::`, the longest prefix that is a module file), Dart (relative and `package:`
  into `lib/`), C and C++ (a quoted include beside the file, up the tree, or in `include/`; `<...>` stays by name), shell
  (`source` relative to the script, else the root). C# `using`, Java imports and system headers stay by name.
- **Known limits, open.** A `.h` is read by the C++ grammar (it reads C). TypeScript `paths` and `baseUrl` aliases and
  workspace packages are not resolved (their imports stay by name until the TypeScript compiler path of the precise
  references takes them). Python imports of a name from a package resolve to the package, not to a submodule of that name
  unless written as a module. Rust `use` through a re-export resolves only to the module file that is named. Most grammars
  are from the 0.20 generation; a newer syntax a grammar does not know gives a partial tree (the symbols around the error
  are still found; a file that yields nothing and has errors is listed with its error).

## Commands as built

`src/commands/map.ts` (arguments, dispatch, progress), `src/map/answers.ts` (the data of each answer and the caps),
`src/map/render.ts` (the text; every sentence is in the message catalogs), `src/map/target.ts` (path and `path:name` arguments).
`raf map <find|file|symbol|callers|history|related|status> <argument> [--json] [--limit N]`.

- **Output.** The default is compact text on stdout in one write: `path:line` first, a short tag after it; `--json` is the same
  answer values as the one JSON object. A failure is always the JSON error object (`map-not-git-repository`, `map-unknown-path`,
  `map-unknown-symbol`, plus the store and git codes). The CLI got a `text` outcome next to `json` for this; the API output guard
  lists `map` as a text command whose failure and usage output it still checks.
- **Caps** (`CAPS` in `answers.ts`, by sight): find 20, file 60 symbols / 25 imports / 15 importers / 5 commits / 8 co-changed,
  symbol 15 definitions with callers and calls for the first 3 (10 callers, 15 calls each), callers 30 uses per group and 5
  groups, history 15, related 20. A cut list ends with `… N more`; `--limit N` sets every list of the command. `callers` asks the
  resolver about at most 10 namesakes (exported first, code before tests, then file order; fixed, `--limit` does not change it)
  and lists the other definitions as `… N more definitions` with their `path:line` (15 shown), in text and in JSON.
- **Arguments.** A path is repo-relative or absolute, forward or back slashes, `./` and `..` folded, case-insensitive on Windows,
  and relative to the current folder when it is inside the worktree. `path:name` is taken only when what precedes the last colon is
  a listed file, so `Type::method` and `E:/repo/a.ts` stay what they are.
- **Ranking of `find`.** One list: symbols (name contains a word; substring, because an identifier is one FTS token), files (path
  contains a word) and commit subjects (all words, FTS). A hit that matches more words always outranks one that matches fewer; then
  an exact or prefix name, exported, kind (class, function before constants), and code before test files. A commit that matches every
  word ranks below a symbol or file that does.
- **Precision.** Callers of a TypeScript or JavaScript symbol come from the precise resolver, one group per namesake; by-name uses
  of one name are one group listing all its definitions, with the reason (`language`, `budget`, ...). Uses in code come before uses in
  tests. The calls of a TypeScript symbol are made precise by asking the resolver about the definitions of the names it uses (at most
  12 names, each with at most 3 definitions); a name the compiler does not resolve stays `by name`, with its definitions in the
  repository, or marked as outside it.
- **Status** reads the map without updating it, so an unfinished build shows; pending is files added, deleted or changed since the
  last update (a file listed only because it is inside the racy window is not pending). It creates no database for a repository nobody
  has asked about.
- **Progress.** Events `map-files {done,total}` and `map-history {done,total}` go to stderr as the usual progress lines, only for a
  build of at least 200 files or 100 commits, so a small repository and an update after a few edits are silent.
