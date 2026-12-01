// Files a run writes and, when it fails or is cleaned up, deletes again: the shared way for code outside deploy/, so that no
// such code deletes anything itself (the removal guard allows file-system deletes only in deploy/owned.ts).
//
//  - writeFileAtomic / writeFileExclusive: a temp file made exclusively (identity recorded at creation), written, then
//    renamed or linked into place. On a failure the temp file goes by its recorded identity, never by its name alone.
//  - OwnedFolder: a folder a run makes next to a record file (its ledger). The identity of the folder and of every file in
//    it is stored in the ledger, which is the last file written (it holds its own identity too: an identity does not change
//    when content is written). A later call, even of another process after a crash, removes exactly those files and that
//    folder by the stored identities. A folder that already existed, or a name that now holds another file, is left alone.
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OwnedDir, OwnedFiles } from "./owned.ts";

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * Writes `content` to `path` through a temp file next to it, then renames the temp file over `path`; a reader sees all or
 * nothing. `content` is text or bytes, or a function of the token of this very file (a ledger that names itself). Returns that token.
 */
export async function writeFileAtomic(path: string, content: string | Uint8Array | ((ownToken: string) => string)): Promise<string> {
	const files = new OwnedFiles();
	const temp = `${path}.${randomUUID()}.tmp`;
	const handle = await files.create(temp);
	const token = files.tokenOf(temp) as string;
	try {
		try {
			await handle.writeFile(typeof content === "function" ? content(token) : content);
		} finally {
			await handle.close();
		}
		await files.rename(temp, path);
		return token;
	} catch (error) {
		await files.remove(temp).catch(() => undefined);
		throw error;
	}
}

/**
 * Atomic and exclusive: `path` appears complete or not at all, and an existing `path` is never replaced (a hard link of
 * the finished temp file fails with EEXIST). Returns false when it existed.
 */
export async function writeFileExclusive(path: string, text: string): Promise<boolean> {
	const files = new OwnedFiles();
	const temp = `${path}.${randomUUID()}.tmp`;
	const handle = await files.create(temp);
	try {
		try {
			await handle.writeFile(text);
		} finally {
			await handle.close();
		}
		await link(temp, path);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	} finally {
		await files.remove(temp).catch(() => undefined);
	}
}

interface Ledger {
	folder: string | undefined;
	files: Record<string, string>;
}

// A name in a ledger is a plain file name: a ledger can never point outside its own folder.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// The outcomes of owned.ts that are the rule working, not a failure: something this run did not create was left alone.
const KEPT = /did not create|was replaced during cleanup/;

const readLedger = async (ledgerPath: string): Promise<Ledger | undefined> => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(ledgerPath, "utf8"));
	} catch {
		return undefined;
	}
	const owned = (parsed as { owned?: { folder?: unknown; files?: unknown } } | null)?.owned;
	if (owned === undefined || owned === null || typeof owned.files !== "object" || owned.files === null) return undefined;
	const files: Record<string, string> = {};
	for (const [name, token] of Object.entries(owned.files)) {
		if (PLAIN_NAME.test(name) && typeof token === "string") files[name] = token;
	}
	return { folder: typeof owned.folder === "string" ? owned.folder : undefined, files };
};

export class OwnedFolder {
	private readonly tokens: Record<string, string> = {};

	readonly path: string;
	private readonly ledgerName: string;
	private readonly folderToken: string | undefined;

	private constructor(path: string, ledgerName: string, folderToken: string | undefined) {
		this.path = path;
		this.ledgerName = ledgerName;
		this.folderToken = folderToken;
	}

	/**
	 * Makes the folder `path` (its parents as needed). A folder that is already there is used, and owned only when the
	 * ledger an earlier attempt left in it names it and the identity still matches.
	 */
	static async create(path: string, ledgerName: string): Promise<OwnedFolder> {
		await mkdir(dirname(path), { recursive: true });
		try {
			return new OwnedFolder(path, ledgerName, (await OwnedDir.create(path)).token);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			const earlier = await readLedger(join(path, ledgerName));
			const kept = earlier?.folder !== undefined && (await OwnedDir.reclaim(path, earlier.folder)) !== undefined ? earlier.folder : undefined;
			return new OwnedFolder(path, ledgerName, kept);
		}
	}

	/** Writes the file `name` atomically and records its identity. */
	async write(name: string, text: string): Promise<void> {
		if (!PLAIN_NAME.test(name) || name === this.ledgerName) throw new Error(`${name} is not a file name this folder can record`);
		this.tokens[name] = await writeFileAtomic(join(this.path, name), text);
	}

	/** Writes the ledger file last: `record` plus the identities of the folder, of every file written and of the ledger itself. */
	async writeLedger(record: object): Promise<void> {
		await writeFileAtomic(join(this.path, this.ledgerName), (own) =>
			JSON.stringify({ ...record, owned: { folder: this.folderToken, files: { ...this.tokens, [this.ledgerName]: own } } }, null, 2),
		);
	}

	/**
	 * Removes what the ledger in `path` records, each by its stored identity; whatever is not recorded or has another
	 * identity stays. Returns what could not be removed (nothing for a folder with no ledger: nothing in it is known to be ours).
	 */
	static async remove(path: string, ledgerName: string): Promise<string[]> {
		const ledger = await readLedger(join(path, ledgerName));
		if (ledger === undefined) return [];
		const dir = ledger.folder === undefined ? undefined : await OwnedDir.reclaim(path, ledger.folder);
		const files = dir?.files ?? new OwnedFiles();
		for (const [name, token] of Object.entries(ledger.files)) files.adoptToken(join(path, name), token);
		const problems = dir !== undefined ? await dir.remove() : (await files.removeAll()).problems;
		return problems.filter((problem) => !KEPT.test(problem));
	}
}
