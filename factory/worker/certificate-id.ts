// The id a worker certificate was issued under: the `<id>` of the URI `spiffe://agent-factory/worker/<id>` in its subject alternative names
// (deployment.md "Certificates"; `proxy-certs worker --id`). The registration records it, so the server knows which certificate is which
// machine. Only the public certificate is read, never the key.
import { X509Certificate } from "node:crypto";

// The prefix and the id alphabet are those of deploy/proxy/certs.ts (WORKER_URI_PREFIX, WORKER_ID); tests/machine-join.test.ts checks they agree.
export const WORKER_URI_PREFIX = "spiffe://agent-factory/worker/";
const WORKER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/** The id in the certificate's worker URI, or null when the text is not a certificate or names no worker id. */
export const workerCertificateId = (pem: string): string | null => {
	let alternativeNames: string | undefined;
	try { alternativeNames = new X509Certificate(pem).subjectAltName; }
	catch { return null; }
	if (alternativeNames === undefined) return null;
	for (const entry of alternativeNames.split(/,\s*/u)) {
		if (!entry.startsWith("URI:")) continue;
		const uri = entry.slice("URI:".length);
		if (!uri.startsWith(WORKER_URI_PREFIX)) continue;
		const id = uri.slice(WORKER_URI_PREFIX.length);
		if (WORKER_ID.test(id)) return id;
	}
	return null;
};
