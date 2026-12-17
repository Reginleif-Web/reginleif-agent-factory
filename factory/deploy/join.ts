// The machine's side of joining (owner's decision of 1 Dec; deployment.md "Setting up the server and joining machines"):
//   node factory/deploy/join.ts --factory-root <root>      the one-time code arrives on standard input, never as an argument
// `raf factory install --join` runs it on the new machine. It reads the machine's own `<root>/worker.json` (the address of the API, the
// machine id and name, the credential store), sends the code with what a registration says of the machine, and writes the worker token
// the server answers with to the credential store (worker/credentials.ts) and to nowhere else: not to standard output, not to a file, not to
// the environment, not to a log. The code is never kept either. Standard output is one JSON line with the ids, no secret.
//
// Repeating it on a machine that already holds a worker token changes nothing and does not call the server (no second row, no second token).
// A machine whose settings say it has a Temporal client certificate (`temporal.tls`) must already have it in the credential store: its id is
// sent with the join, so the server records which certificate is which machine (deployment.md "Certificates").
// Exit status: 0 joined (or already joined); 2 a wrong command line; 3 the machine is not ready (no `worker.json`, no certificate, no
// credential store); 5 the server refused the code (wrong, used or expired); 6 the server refused the machine (the 409 codes of a
// registration); 7 the server could not be reached or answered something else; 1 anything else.
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_VERSION } from "../contracts/contract-version.ts";
import { WorkerJoined } from "../contracts/schemas/requests.ts";
import { workerCertificateId } from "../worker/certificate-id.ts";
import { CREDENTIAL_API_TOKEN, CREDENTIAL_CERTIFICATE, powershellRunner, windowsCredentials, type WritableCredentialStore } from "../worker/credentials.ts";
import { callTimeoutOf } from "../worker/client.ts";
import { type CallDeadline, withDeadline } from "../lib/http-deadline.ts";
import { parseWorkerSettings, type WorkerSettings } from "../worker/settings.ts";
import { parseCliArgs, reportCliFailure, UsageError } from "./cli-args.ts";

export const EXIT_NOT_READY = 3;
export const EXIT_CODE_REFUSED = 5;
export const EXIT_MACHINE_REFUSED = 6;
export const EXIT_SERVER = 7;
const USAGE = "usage: node factory/deploy/join.ts --factory-root <root>   (the join code on standard input)";

export interface JoinDeps {
	readonly readText: (path: string) => Promise<string | null>;
	readonly readCode: () => Promise<string>;
	readonly credentials: (settings: WorkerSettings) => WritableCredentialStore;
	readonly fetch: typeof fetch;
	/** Makes the signal that ends the call to the server; a test passes one it ends itself. */
	readonly deadline?: CallDeadline;
	readonly version: string;
	readonly out: (line: string) => void;
	readonly err: (text: string) => void;
}

class NotReady extends Error {}

export const runJoin = async (argv: readonly string[], deps: JoinDeps): Promise<number> => {
	try {
		const { values } = parseCliArgs(argv, { flags: { "--factory-root": "value" }, required: ["--factory-root"] });
		const text = await deps.readText(`${values["--factory-root"]!.replace(/[\\/]+$/u, "")}/worker.json`);
		if (text === null) throw new NotReady("this machine has no worker.json in its factory folder: write it first (deployment.md, \"The worker's settings\")");
		let settings: WorkerSettings;
		try { settings = parseWorkerSettings(JSON.parse(text)); }
		catch (error) { throw new NotReady(`worker.json is not valid: ${error instanceof Error ? error.message.slice(0, 500) : String(error)}`); }
		const store = deps.credentials(settings);
		if (await store.read(CREDENTIAL_API_TOKEN) !== null) {
			deps.out(JSON.stringify({ joined: false, alreadyJoined: true }));
			return 0;
		}
		// The certificate id: from the public certificate the worker will present to the proxy. A machine with a certificate setting and no
		// certificate in the store is not ready: it would join without the id the server is meant to record.
		let certificateId: string | undefined;
		if (settings.temporal.tls !== null) {
			const pem = await store.read(CREDENTIAL_CERTIFICATE);
			if (pem === null) throw new NotReady("the worker certificate is not in the credential store: put it there first (deployment.md, \"Certificates\")");
			const id = workerCertificateId(pem);
			if (id === null) throw new NotReady("the worker certificate in the credential store names no worker id (spiffe://agent-factory/worker/<id>)");
			certificateId = id;
		}
		const code = (await deps.readCode()).trim();
		if (code === "") throw new UsageError("the join code is empty: give it on standard input");

		let answer: { status: number; body: string };
		try {
			// The whole exchange, the answer's body included, is under the deadline of an API call at this machine's heartbeat (worker/client.ts).
			answer = await withDeadline(deps.deadline, callTimeoutOf(settings.heartbeatMs), "POST /workers/join", async (signal) => {
				const response = await deps.fetch(`${settings.api.baseUrl.replace(/\/+$/u, "")}/workers/join`, {
					method: "POST", headers: { "content-type": "application/json" }, signal,
					body: JSON.stringify({
						code, machine_id: settings.machineId, name: settings.name, platform: settings.platform, capabilities: {}, version: deps.version,
						contract_version: CONTRACT_VERSION, ...(certificateId === undefined ? {} : { certificate_id: certificateId }),
					}),
				});
				return { status: response.status, body: await response.text() };
			});
		} catch (error) {
			// A transport error names the address, never the code (it is in the body).
			deps.err(`the server could not be reached: ${error instanceof Error ? error.message : String(error)}\n`);
			return EXIT_SERVER;
		}
		const body = answer.body;
		if (answer.status === 401) { deps.err("the server refused the join code: it is wrong, already used or expired; ask for a new one with `raf factory machine add` on the server\n"); return EXIT_CODE_REFUSED; }
		if (answer.status === 409) {
			let reason = "refused";
			try { const parsed = JSON.parse(body) as { code?: unknown }; if (typeof parsed.code === "string") reason = parsed.code; } catch { /* not JSON: the generic word stays */ }
			deps.err(`the server refused this machine: ${reason}\n`);
			return EXIT_MACHINE_REFUSED;
		}
		if (answer.status === 429) { deps.err("the server refused the join: too many failed attempts, try again later\n"); return EXIT_CODE_REFUSED; }
		if (answer.status !== 201) { deps.err(`the server answered ${answer.status}\n`); return EXIT_SERVER; }
		let joined;
		try { joined = WorkerJoined.parse(JSON.parse(body)); }
		catch { deps.err("the server's answer to the join is not the one the contract describes\n"); return EXIT_SERVER; }
		try { await store.write(CREDENTIAL_API_TOKEN, joined.secret); }
		catch (error) {
			// The code is used and the token is not kept: the owner makes a new row and a new code. The text is the store's own failure, never the token.
			deps.err(`the worker token could not be written to the credential store, so this join is lost (ask for a new code): ${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}
		deps.out(JSON.stringify({ joined: true, alreadyJoined: false, workerId: joined.worker_id, status: joined.status, certificateId: certificateId ?? null }));
		return 0;
	} catch (error) {
		if (error instanceof UsageError) { deps.err(`${error.message}\n${USAGE}\n`); return 2; }
		if (error instanceof NotReady) { deps.err(`${error.message}\n`); return EXIT_NOT_READY; }
		deps.err(`join failed: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
};

const readStandardInput = async (): Promise<string> => {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
};

if (import.meta.main) {
	try {
		process.exitCode = await runJoin(process.argv.slice(2), {
			readText: async (path) => { try { return await readFile(path, "utf8"); } catch { return null; } },
			readCode: readStandardInput,
			credentials: (settings) => windowsCredentials({ prefix: settings.credentials.prefix, run: powershellRunner(settings.credentials.scriptPath ?? fileURLToPath(new URL("../worker/credential-store.ps1", import.meta.url))) }),
			fetch,
			// The release folder is named by its commit (src/factory-release.ts): the folder this script sits in is the version.
			version: basename(resolve(fileURLToPath(new URL("../..", import.meta.url)))),
			out: (line) => { process.stdout.write(`${line}\n`); },
			err: (text) => { process.stderr.write(text); },
		});
	} catch (error) { reportCliFailure(error, "join failed", USAGE); }
}
