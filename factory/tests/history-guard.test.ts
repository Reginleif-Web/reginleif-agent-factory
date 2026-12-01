import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// history.md rules (a), (b) and (c) are held by code, so the places that may touch the two spaces are a closed list, and a
// new one fails here until the list is changed on purpose.
const root = fileURLToPath(new URL('..', import.meta.url));

async function production(dir: string): Promise<string[]> {
	const entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => !['node_modules', 'tests', 'migrations', '.tmp'].includes(entry.name));
	return (await Promise.all(entries.map((entry) => entry.isDirectory() ? production(join(dir, entry.name)) : Promise.resolve([join(dir, entry.name)])))).flat().filter((path) => path.endsWith('.ts'));
}
const posix = (path: string) => relative(root, path).split(sep).join('/');
const sources = async () => Promise.all((await production(root)).map(async (path) => ({ path: posix(path), text: await readFile(path, 'utf8') })));

test('only the history code names the tables and the erasure functions', async () => {
	const allowed = new Set([
		'db/schema/history.ts', 'db/repo/history.ts', 'history/kinds.ts', 'history/erase-list.ts', 'history/service.ts',
		'api/handlers/history.ts', 'api/cursor.ts', 'contracts/schemas/requests.ts',
	]);
	const names = /history_events|chronicle_entries|history_erase_list|historyEvents|chronicleEntries|historyEraseList|af_history_/;
	const found = (await sources()).filter((file) => names.test(file.text)).map((file) => file.path);
	assert.deepEqual(found.filter((path) => !allowed.has(path)), [], 'a file outside the history code reads or writes the history tables');
});

test('rule (b) and (c): the one insert of a history row or a chronicle entry is in the service that scans and caps it', async () => {
	const writers = (await sources()).filter((file) => /\.history\.insert(?:Event|Entry)\b|\binsert\(\s*(?:historyEvents|chronicleEntries)\s*\)/.test(file.text)).map((file) => file.path);
	assert.deepEqual(writers.sort(), ['db/repo/history.ts', 'history/service.ts']);
	const service = await readFile(join(root, 'history/service.ts'), 'utf8');
	assert.match(service, /checkText\(input\.rationale/);
	assert.match(service, /checkText\(input\.text/);
});

test('rule (a): the registry, the rights, the control worker, the relay and the workflows never import the history', async () => {
	const importers = (await sources()).filter((file) => /^(registry|rights|control|telegram|workflows|worker|runner)\//.test(file.path) && /from\s+['"][^'"]*(?:history\/|repo\/history|schema\/history|handlers\/history)/.test(file.text)).map((file) => file.path);
	assert.deepEqual(importers, [], 'the history is read only through its own route, on an agent\'s own decision');
});
