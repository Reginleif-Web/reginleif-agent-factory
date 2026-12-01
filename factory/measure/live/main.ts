// Entry of the live driver. THIS STARTS REAL, PAID CLAUDE RUNS; only the lead starts it, never a test, and nothing imports it.
//   FACTORY_LIVE=1 node measure/live/main.ts --out <dir> --factory-root <dir> --engineer-model <id> [--retry-interrupted] [--only <id,...>]
// All logic is in cli.ts (testable with fake ports); the real adapter is built in compose.ts.
import { runCli } from "./cli.ts";
import { systemLiveClock } from "./clock.ts";
import { composeLive } from "./compose.ts";

process.exitCode = await runCli(process.argv.slice(2), {
	env: process.env,
	clock: systemLiveClock,
	print: (line) => console.log(line),
	compose: (options) => composeLive({ ...options, env: process.env }),
});
