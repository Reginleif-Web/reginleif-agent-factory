// A test program that stands in for `codex exec --json ... -o <last.md> -`: it reads the prompt from its input, writes the
// events of one finished turn to stdout and the final message to the `-o` file. It is started by the supervisor of
// `codex-run.py` in the adapter's contract tests; the real `codex` is never started. Behaviour by environment:
//   FAKE_CODEX_REPORT_FILE  the file whose text is the final message (default: a short report with STATUS: done)
//   FAKE_CODEX_TOKENS       "<input>,<output>": the usage of the turn
//   FAKE_CODEX_CHILD_PID    start a detached child that sleeps and write its pid to this file
//   FAKE_CODEX_WAIT         do not finish: wait until the supervisor stops this program
import { spawnHidden as spawn } from "../../process-hygiene/hidden-process.ts";
import * as fs from "node:fs";

const emit = (event: Record<string, unknown>): void => {
	process.stdout.write(`${JSON.stringify(event)}\n`);
};

const args = process.argv.slice(2);
const lastFile = args[args.indexOf("-o") + 1] ?? "";
const prompt = fs.readFileSync(0, "utf8");
emit({ type: "thread.started", thread_id: "thread-fake" });

const pidFile = process.env.FAKE_CODEX_CHILD_PID;
if (pidFile !== undefined && pidFile !== "") {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { detached: true, stdio: "ignore" });
	child.unref();
	fs.writeFileSync(pidFile, String(child.pid));
}

if (process.env.FAKE_CODEX_WAIT !== undefined && process.env.FAKE_CODEX_WAIT !== "") {
	setInterval(() => undefined, 1000);
} else {
	const reportFile = process.env.FAKE_CODEX_REPORT_FILE;
	fs.writeFileSync(lastFile, reportFile !== undefined && reportFile !== "" ? fs.readFileSync(reportFile, "utf8") : `fake report (${prompt.length} prompt chars)\nSTATUS: done\n`);
	const tokens = process.env.FAKE_CODEX_TOKENS;
	if (tokens !== undefined && tokens !== "") {
		const [tokensIn, tokensOut] = tokens.split(",").map(Number);
		emit({ type: "turn.completed", usage: { input_tokens: tokensIn, cached_input_tokens: 0, output_tokens: tokensOut } });
	} else {
		emit({ type: "turn.completed" });
	}
}
