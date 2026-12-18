// Entry point of the `api-call` program: `node api-call-main.ts --execution-dir <dir> --timeout-seconds <n> [--credentials-prefix <p> --credentials-script <ps1>]`.
// The runner starts it as the agent of an API run (adapters/api-model/adapter.ts builds the launch spec). Its environment is the runner's base
// allowlist only: the key comes from the credential store, read here by name for this one call.
// Exit codes: 0 the call ended in a file the adapter reads (an answer, a refusal, or a request that never left); 2 bad arguments;
// 3 a request of this execution was already sent (nothing was sent now); 4 the request may have been sent and no answer came (the marker stays).
import { apiFiles } from "./files.ts";
import { parseApiCallArgs, runApiCall } from "./call.ts";
import { powershellRunner, windowsCredentials, type CredentialStore } from "../../worker/credentials.ts";

const noCredentials: CredentialStore = { read: async () => { throw new Error("no credential store is set up for this call"); } };

export async function main(argv: readonly string[]): Promise<number> {
	const args = parseApiCallArgs(argv);
	if (args === null) {
		process.stderr.write("usage: api-call-main.ts --execution-dir <dir> --timeout-seconds <n> [--credentials-prefix <p> --credentials-script <file>]\n");
		return 2;
	}
	const credentials = args.credentialsPrefix !== null && args.credentialsScript !== null ? windowsCredentials({ prefix: args.credentialsPrefix, run: powershellRunner(args.credentialsScript) }) : noCredentials;
	try {
		const result = await runApiCall(apiFiles(args.executionDir), {
			fetch,
			credentials,
			now: () => new Date(),
			log: (line) => process.stdout.write(`${line}\n`),
			timeoutMs: args.timeoutMs,
		});
		return result === "already_sent" ? 3 : result === "unclear" ? 4 : 0;
	} catch (error) {
		// Never the error's own text beyond its name: it may hold a path or a header of the request.
		process.stderr.write(`api-call failed: ${error instanceof Error ? error.name : "error"}\n`);
		return 4;
	}
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2));
}
