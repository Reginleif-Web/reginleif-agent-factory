// A stand-in for `git` that answers slowly, for the test of the asynchronous replay (tests/rights-git-replay-async.test.ts). It is started as
// `node slow-git.ts <git arguments>` (the runner's `file` and `prefixArgs`), waits FAKE_GIT_DELAY_MS, prints FAKE_GIT_STDOUT (with the
// escape \0 read as a NUL, the separator of `git ... -z`) and ends with status 0. A `for-each-ref` (the question whether the repository replaces
// objects) is answered with an empty listing: the repository holds no ref. It touches no file and reads no input.
const delay = Number(process.env.FAKE_GIT_DELAY_MS ?? 0);
const out = process.argv.includes("for-each-ref") ? "" : String(process.env.FAKE_GIT_STDOUT ?? "").replaceAll("\\0", "\0");
setTimeout(() => {
	process.stdout.write(out);
}, delay);
