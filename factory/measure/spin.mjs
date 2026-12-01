// The load of the busy regime: a process that keeps one CPU core fully busy until it is killed (a stand-in for an agent that compiles or
// runs tests). With `--pg <url>` it also writes to a table of the measuring stack's own database as fast as it can in small
// transactions (a stand-in for the write load of the other tasks); the table is its own and is dropped by the stack's removal.
import postgres from "postgres";

const urlIndex = process.argv.indexOf("--pg");
if (urlIndex > 0) {
	const sql = postgres(process.argv[urlIndex + 1], { max: 1 });
	await sql`CREATE TABLE IF NOT EXISTS measure_load (id bigserial PRIMARY KEY, payload text NOT NULL, at timestamptz NOT NULL DEFAULT now())`;
	for (;;) {
		await sql`INSERT INTO measure_load (payload) SELECT repeat('x', 400) FROM generate_series(1, 20)`;
		if (Math.random() < 0.05) await sql`DELETE FROM measure_load WHERE id < (SELECT max(id) - 20000 FROM measure_load)`;
	}
} else {
	for (;;) {
		let x = 0;
		for (let i = 0; i < 5e7; i++) x += Math.sqrt(i);
		if (x < 0) console.log(x);
	}
}
