// Inside the factory runner's containment unit; the prompt travels over stdin, never through an OS command-line limit.
import { readFile } from "node:fs/promises";
import { spawnHidden } from "../../process-hygiene/hidden-process.ts";
import { decisionArgs } from "./decision-config.ts";

const [codexPath, model, catalog, promptFile] = process.argv.slice(2);
if (!codexPath || !model || !catalog || !promptFile) throw new Error("missing Codex decision launch arguments");
const child = spawnHidden(codexPath, decisionArgs(model, catalog), { shell: false, windowsHide: true, stdio: ["pipe", "inherit", "inherit"] });
child.once("error", (error) => { process.stderr.write(`Codex decision launch failed: ${error.message}\n`); process.exitCode = 1; });
child.once("exit", (code) => { process.exitCode = code ?? 1; });
child.stdin.on("error", () => undefined);
child.stdin.end(await readFile(promptFile, "utf8"));
