import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dangerOfCall, grantCovers, readShell, resolveScope, SAFE_SUBCOMMANDS } from "../rights/grant-scope.ts";
import type { Right } from "../rights/check.ts";

// The width of a grant (governance.md "The width of a grant"): what a command line reads as, the danger rule, the width the code stores for the
// width the engineer chose, and what a stored width covers. All cases are invented; nothing here depends on a database.
const call = (tool: string, input: Record<string, unknown>): Right => ({ action: "tool", target: tool, conditions: { tool_input: input } });
const bash = (command: string, extra: Record<string, unknown> = {}): Right => call("Bash", { command, ...extra });

describe("a command line is read as a program and its arguments, or not at all", () => {
	const keys: readonly (readonly [string, string])[] = [
		["git status", "git status"], ["git status --short -b", "git status"], ["  GIT   Diff  --stat main  ", "git diff"], ["git.exe log -3", "git log"],
		["ls", "ls"], ["ls -la docs", "ls"], ["npm test", "npm test"], ["npm test -- --grep name", "npm test"], ["Get-ChildItem -Recurse src", "get-childitem"],
		["cat 'my file.txt'", "cat"], ["grep -rn todo src", "grep"], ["node --test tests/a.test.ts", "node"],
	];
	for (const [line, key] of keys) it(`${JSON.stringify(line)} reads as ${key}`, () => {
		const read = readShell(line);
		assert.equal(read.ok && read.key, key);
	});

	// A line that does a second thing, hides a program, or has none the code can name is unreadable: only an exact grant can cover it.
	const unreadable = [
		"", "   ", "ls; rm -rf x", "ls && rm x", "ls || rm x", "ls | sh", "ls & rm x", "ls\nrm x", "ls\r\nrm x", "echo $(rm x)", "echo `rm x`", "echo ${HOME}", "(cd x && ls)",
		"ls > out.txt", "ls >> out.txt", "sort < in.txt", "grep \"a|b\" file", "echo 'a;b'", "./script.sh", "C:\\tools\\x.exe --run", "FOO=bar ls", "/bin/ls", "git", "git -C other status", "git --version", "npm", "npm -g ls",
	];
	for (const line of unreadable) it(`${JSON.stringify(line)} is not readable`, () => assert.equal(readShell(line).ok, false));
	for (const value of [undefined, null, 7, { a: 1 }, ["ls"]]) it(`a command of ${JSON.stringify(value)} is not readable`, () => assert.equal(readShell(value).ok, false));
});

describe("the danger rule: a dangerous call is covered by an exact grant only", () => {
	const dangerous: readonly (readonly [string, string])[] = [
		// delete or overwrite
		["rm -rf build", "delete"], ["rm file", "delete"], ["Remove-Item -Recurse x", "delete"], ["del x.txt", "delete"], ["rmdir x", "delete"], ["mv a b", "overwrite"], ["cp a b", "overwrite"], ["dd if=a of=b", "overwrite"], ["tee out.txt", "overwrite"],
		["Set-Content a.txt hi", "overwrite"], ["sed -i s/a/b/ f", "in place"], ["sed -ni p f", "in place"], ["sed --in-place s/a/b/ f", "in place"], ["sort -o out f", "output"], ["find . -delete", "find action"], ["find . -exec cat {}", "find action"],
		// publish, history
		["git push", "push"], ["git push --force origin x", "push"], ["git reset --hard", "history"], ["git rebase main", "history"], ["git clean -fd", "delete"], ["git commit --amend", "history"], ["git commit -m x --no-verify", "hooks"], ["git add -f build", "force add"],
		["git checkout -- .", "discard"], ["git branch -D x", "delete"], ["git stash drop", "delete"], ["git remote add x y", "remote"], ["git config user.name x", "config"], ["git fetch", "network"], ["git pull", "network"], ["git diff --output=a.patch", "write"],
		["gh pr merge 1", "publish"], ["docker ps", "infra"], ["kubectl delete pod x", "infra"], ["terraform apply", "infra"],
		// credentials
		["cat .env", "secret"], ["cat ~/.ssh/id_rsa", "secret"], ["type C:\\Users\\a\\.aws\\credentials", "secret"], ["head -3 config/secrets.yml", "secret"], ["cat deploy.pem", "secret"], ["cat \".env.local\"", "secret"], ["git add .env", "secret"], ["ssh-keygen -t ed25519", "credential tool"], ["gpg --export-secret-keys", "credential tool"],
		// network and installs
		["curl https://example.invalid/x", "network"], ["wget https://example.invalid/x", "network"], ["Invoke-WebRequest https://example.invalid", "network"], ["ssh host", "network"], ["npm install left-pad", "install"], ["npm i x", "install"], ["npm ci", "install"], ["pnpm add x", "install"],
		["yarn add x", "install"], ["bun install", "install"], ["npm publish", "publish"], ["npm run deploy", "script"], ["pip install x", "install"], ["npx some-tool", "install and run"], ["cargo install x", "install"], ["go get x", "install"], ["winget install x", "install"], ["apt-get install x", "install"],
		// rights, processes, wrappers
		["sudo ls", "wrapper"], ["chmod 777 x", "rights"], ["icacls x /grant a:F", "rights"], ["kill 1", "process"], ["taskkill /F /PID 1", "process"], ["Stop-Process -Id 1", "process"], ["shutdown now", "machine"],
		["bash -c ls", "wrapper"], ["sh x.sh", "wrapper"], ["powershell -Command ls", "wrapper"], ["cmd /c dir", "wrapper"], ["env FOO=1 ls", "wrapper"], ["xargs rm", "wrapper"], ["time rm x", "wrapper"], ["timeout 5 rm x", "wrapper"], ["Invoke-Expression x", "wrapper"],
		["node -e \"x\"", "inline code"], ["node --eval x", "inline code"], ["node -p 1", "inline code"], ["python -c x", "inline code"], ["python3 -c x", "inline code"], ["perl -pe x f", "inline code"], ["ruby -e x", "inline code"],
		// not readable
		["ls; rm x", "compound"], ["ls | sh", "compound"], ["echo $(x)", "substitution"], ["ls > x", "redirection"], ["git", "no subcommand"], ["", "empty"],
	];
	for (const [line, why] of dangerous) it(`${JSON.stringify(line)} is dangerous (${why}), for Bash`, () => assert.ok(dangerOfCall(bash(line)), line));
	it("the same lines are dangerous for PowerShell", () => { for (const [line] of dangerous) assert.ok(dangerOfCall(call("PowerShell", { command: line })), line); });

	const harmless = [
		"ls", "ls -la docs", "dir", "pwd", "cat README.md", "head -n 5 a.txt", "tail -n 20 log.txt", "grep -rn todo src", "rg pattern src", "wc -l a.txt", "echo hello", "diff a b", "tsc --noEmit", "node --test tests/a.test.ts", "node script.ts --port 3000",
		"python -m pytest tests", "git status", "git status --short", "git diff --stat main", "git log --oneline -5", "git show HEAD", "git add src/a.ts", "git commit -m message", "git rev-parse HEAD", "git ls-files", "git blame a.ts",
		"npm test", "npm test -- --grep name", "npm ls", "pnpm test", "yarn test", "cargo test", "cargo build --release", "go test ./...", "dotnet build", "Get-ChildItem -Recurse src", "Get-Content a.txt", "find . -name a.ts", "sed -n 1,5p a.txt", "sort a.txt",
	];
	for (const line of harmless) it(`${JSON.stringify(line)} is not dangerous`, () => assert.equal(dangerOfCall(bash(line)), undefined, line));

	it("a shell input the code does not read in full is dangerous: an unknown field, a disabled sandbox, a command that is not text", () => {
		assert.ok(dangerOfCall(bash("ls", { dangerouslyDisableSandbox: true })));
		assert.ok(dangerOfCall(bash("ls", { cwd: "/" })));
		assert.ok(dangerOfCall(call("Bash", { command: 5 })));
		assert.ok(dangerOfCall(call("Bash", {})));
		assert.equal(dangerOfCall(bash("ls", { description: "list", timeout: 5000, run_in_background: false })), undefined);
	});

	it("file tools: a secret path is dangerous for every file tool; a write into configuration that runs code or changes rights is dangerous for the write tools", () => {
		assert.equal(dangerOfCall(call("Read", { file_path: "src/a.ts" })), undefined);
		assert.equal(dangerOfCall(call("Grep", { pattern: "todo", path: "src" })), undefined);
		assert.equal(dangerOfCall(call("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" })), undefined);
		assert.equal(dangerOfCall(call("Read", { file_path: ".git/config" })), undefined);
		for (const path of [".env", "app/.env.production", "C:\\Users\\a\\.ssh\\id_ed25519", "/home/a/.aws/credentials", "certs/server.pem", "config/secrets.json"]) {
			for (const tool of ["Read", "Edit", "Write", "Glob"]) assert.ok(dangerOfCall(call(tool, { file_path: path, path })), `${tool} ${path}`);
		}
		for (const path of [".git/hooks/pre-commit", ".github/workflows/ci.yml", ".claude/settings.json", "x/.husky/pre-push", "C:\\r\\.git\\config"]) {
			for (const tool of ["Edit", "MultiEdit", "Write", "NotebookEdit"]) assert.ok(dangerOfCall(call(tool, { file_path: path })), `${tool} ${path}`);
		}
		assert.ok(dangerOfCall(call("Read", { file_path: 5 })));
	});

	it("a tool the code does not know, the web, an agent and an MCP tool are judged call by call; a call that is not a tool call is not wide", () => {
		for (const tool of ["WebFetch", "WebSearch", "Task", "Agent", "mcp__x__y", "Unknown"]) assert.ok(dangerOfCall(call(tool, { url: "https://example.invalid" })), tool);
		assert.ok(dangerOfCall({ action: "read", target: "doc", conditions: {} }));
		assert.ok(dangerOfCall({ action: "tool", target: "Read", conditions: { tool_input: { file_path: "a" }, extra: 1 } }));
		assert.ok(dangerOfCall({ action: "tool", target: "Read", conditions: { tool_input: [] } }));
		assert.ok(dangerOfCall({ action: "tool", target: "", conditions: { tool_input: {} } }));
	});

	it("every program with subcommands lists only subcommands that cannot delete, publish, install or rewrite history", () => {
		const never = new Set(["push", "reset", "rebase", "clean", "install", "i", "ci", "add-remote", "publish", "run", "run-script", "exec", "x", "dlx", "get", "config", "remote", "fetch", "pull", "clone", "checkout", "restore", "switch", "stash", "branch", "tag", "rm", "mv", "filter-branch", "update-ref", "gc", "worktree", "submodule"]);
		for (const [program, subcommands] of Object.entries(SAFE_SUBCOMMANDS)) {
			for (const subcommand of subcommands) {
				// `git add` and `npm`-style `add` are different: git's add stages, the package managers' add installs.
				if (program === "git" && subcommand === "add") continue;
				assert.equal(never.has(subcommand), false, `${program} ${subcommand}`);
			}
		}
		assert.ok(SAFE_SUBCOMMANDS.pnpm && !SAFE_SUBCOMMANDS.pnpm.has("add") && !SAFE_SUBCOMMANDS.yarn!.has("add"));
	});
});

describe("the width the code stores for the width the engineer chose", () => {
	it("exact, or no width named: exact, with no key", () => {
		for (const chosen of [undefined, "exact"] as const) assert.deepEqual(resolveScope(bash("git status"), chosen), { scope: "exact", key: null });
	});
	it("command: the program, and the subcommand where the program has one, normalized", () => {
		assert.deepEqual(resolveScope(bash("git diff --stat main"), "command"), { scope: "command", key: "git diff" });
		assert.deepEqual(resolveScope(bash("  LS   -la docs"), "command"), { scope: "command", key: "ls" });
		assert.deepEqual(resolveScope(call("PowerShell", { command: "Get-ChildItem -Recurse src" }), "command"), { scope: "command", key: "get-childitem" });
		assert.deepEqual(resolveScope(bash("npm test -- --grep x"), "command"), { scope: "command", key: "npm test" });
	});
	it("tool: the tool name", () => {
		assert.deepEqual(resolveScope(call("Read", { file_path: "docs/a.md" }), "tool"), { scope: "tool", key: "Read" });
		assert.deepEqual(resolveScope(bash("ls docs"), "tool"), { scope: "tool", key: "Bash" });
	});
	it("a dangerous call is stored exact whatever the model said, and the reason is kept for the log", () => {
		for (const line of ["git push origin x", "rm -rf build", "curl https://example.invalid", "npm install x", "cat .env", "git reset --hard", "ls; rm x", "echo $(id)", "bash -c ls"]) {
			for (const chosen of ["command", "tool"] as const) {
				const resolved = resolveScope(bash(line), chosen);
				assert.equal(resolved.scope, "exact", `${chosen} ${line}`);
				assert.equal(resolved.key, null);
				assert.ok(resolved.narrowedBecause, line);
			}
		}
		for (const chosen of ["command", "tool"] as const) {
			assert.equal(resolveScope(call("Write", { file_path: ".git/hooks/pre-commit", content: "x" }), chosen).scope, "exact");
			assert.equal(resolveScope(call("Read", { file_path: ".env" }), chosen).scope, "exact");
			assert.equal(resolveScope(call("WebFetch", { url: "https://example.invalid" }), chosen).scope, "exact");
		}
	});
	it("command for a tool with no command line is exact, never widened to the tool; a call that is not a tool call is exact", () => {
		assert.deepEqual(resolveScope(call("Read", { file_path: "a" }), "command"), { scope: "exact", key: null, narrowedBecause: "command scope is for a shell tool" });
		assert.equal(resolveScope({ action: "read", target: "doc", conditions: null }, "tool").scope, "exact");
	});
});

describe("what a stored width covers", () => {
	const held = (line: string) => bash(line);
	const cover = (scope: string, scopeKey: string | null, right: Right, asked: Right) => grantCovers({ right, scope, scopeKey }, asked);

	it("command: the same program and subcommand with any arguments; another program, another subcommand and the other shell tool are not covered", () => {
		assert.equal(cover("command", "git diff", held("git diff --stat"), bash("git diff HEAD~1 -- src/a.ts")), true);
		assert.equal(cover("command", "git diff", held("git diff --stat"), bash("GIT.exe  diff")), true);
		assert.equal(cover("command", "git diff", held("git diff --stat"), bash("git status")), false);
		assert.equal(cover("command", "git diff", held("git diff --stat"), bash("git difftool")), false);
		assert.equal(cover("command", "git diff", held("git diff --stat"), bash("git log")), false);
		assert.equal(cover("command", "ls", held("ls docs"), bash("ls -la /")), true);
		assert.equal(cover("command", "ls", held("ls docs"), bash("lsof")), false);
		assert.equal(cover("command", "ls", held("ls docs"), call("PowerShell", { command: "ls" })), false);
		assert.equal(cover("command", "ls", held("ls docs"), call("Read", { file_path: "a" })), false);
		assert.equal(cover("command", "npm test", held("npm test"), bash("npm test -- --grep a")), true);
		assert.equal(cover("command", "npm test", held("npm test"), bash("npm run test")), false);
	});
	it("command: a compound or unreadable line is never covered, even when its first part is", () => {
		for (const line of ["ls; rm x", "ls && rm x", "ls || rm x", "ls | sh", "ls & rm x", "ls\nrm x", "ls $(rm x)", "ls `rm x`", "ls > out", "ls < in", "(ls)", "ls ; git status"]) assert.equal(cover("command", "ls", held("ls"), bash(line)), false, line);
	});
	it("command and tool: a dangerous call is not covered, though the program and the key match", () => {
		assert.equal(cover("command", "git commit", held("git commit -m a"), bash("git commit --amend")), false);
		assert.equal(cover("command", "git add", held("git add a.ts"), bash("git add .env")), false);
		assert.equal(cover("command", "find", held("find . -name a"), bash("find . -delete")), false);
		assert.equal(cover("command", "node", held("node a.ts"), bash("node -e x")), false);
		assert.equal(cover("tool", "Bash", held("ls"), bash("rm -rf /")), false);
		assert.equal(cover("tool", "Bash", held("ls"), bash("ls; ls")), false);
		assert.equal(cover("tool", "Bash", held("ls"), bash("git push")), false);
		assert.equal(cover("tool", "Bash", held("ls"), bash("ls", { dangerouslyDisableSandbox: true })), false);
		assert.equal(cover("tool", "Read", call("Read", { file_path: "a" }), call("Read", { file_path: ".env" })), false);
		assert.equal(cover("tool", "Write", call("Write", { file_path: "a" }), call("Write", { file_path: ".github/workflows/x.yml" })), false);
	});
	it("tool: the tool with any input, and no other tool", () => {
		assert.equal(cover("tool", "Read", call("Read", { file_path: "a" }), call("Read", { file_path: "b/c.ts", offset: 5 })), true);
		assert.equal(cover("tool", "Read", call("Read", { file_path: "a" }), call("Grep", { pattern: "x" })), false);
		assert.equal(cover("tool", "Read", call("Read", { file_path: "a" }), call("Edit", { file_path: "a" })), false);
		assert.equal(cover("tool", "Bash", held("ls"), bash("pwd")), true);
		assert.equal(cover("tool", "Bash", held("ls"), call("PowerShell", { command: "pwd" })), false);
	});
	it("exact, a missing width or key, an unknown width: never covered by this function (the exact match is the check's)", () => {
		assert.equal(cover("exact", null, held("ls"), held("ls")), false);
		assert.equal(cover("tool", null, held("ls"), bash("pwd")), false);
		assert.equal(cover("command", null, held("ls"), bash("pwd")), false);
		assert.equal(cover("planet", "Bash", held("ls"), bash("pwd")), false);
		assert.equal(grantCovers({ right: held("ls"), scope: undefined, scopeKey: undefined }, bash("ls")), false);
	});
	it("a stored right that is not a tool call covers nothing wide", () => {
		assert.equal(cover("tool", "Bash", { action: "read", target: "Bash", conditions: {} }, bash("ls")), false);
	});
});
