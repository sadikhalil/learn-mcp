// Applies db/migrations/*.sql in order. Run with: npm run db:migrate
//
// The connection string comes from DATABASE_URL in the shell if it is set,
// otherwise from the git-ignored .dev.vars file (so the password is never
// typed into a chat or printed in the command). By default this points at
// your local dev branch; set DATABASE_URL for a different branch when needed.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { runMigrations, type MigrationFile } from "../db/migrate.ts";
import { resolveDatabaseUrl } from "./env.ts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadMigrationFiles(): Promise<MigrationFile[]> {
	const migrationsDir = join(projectRoot, "db", "migrations");
	const entries = await readdir(migrationsDir, { withFileTypes: true }).catch(() => []);
	const names = entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
		.map((entry) => entry.name)
		.sort();
	return Promise.all(
		names.map(async (name) => ({
			name,
			sql: await readFile(join(migrationsDir, name), "utf8"),
		})),
	);
}

async function main(): Promise<void> {
	const url = await resolveDatabaseUrl(projectRoot);
	const files = await loadMigrationFiles();
	const client = new Client({ connectionString: url });
	// Same rule as the Worker: every pg Client gets an error listener.
	client.on("error", (error) => {
		console.error("Postgres client error:", error instanceof Error ? error.message : String(error));
	});

	try {
		await client.connect();
		const result = await runMigrations(client, files);
		if (result.applied.length === 0) {
			console.log(`No new migrations. ${result.skipped.length} already applied.`);
		} else {
			console.log(`Applied ${result.applied.length} migration(s): ${result.applied.join(", ")}`);
			if (result.skipped.length > 0) {
				console.log(`Already applied: ${result.skipped.length}`);
			}
		}
	} finally {
		await client.end().catch(() => {
			// Connection may already be closed.
		});
	}
}

await main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
