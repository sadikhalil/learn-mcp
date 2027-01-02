import type { Client } from "pg";

export interface MigrationFile {
	name: string;
	sql: string;
}

export interface MigrationRunResult {
	applied: string[];
	skipped: string[];
}

// Numbered so the filename itself defines the order: 0001_..., 0002_...
const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Applies numbered SQL migrations in order and records each one in
 * schema_migrations. A migration that has already run is skipped; if its
 * SQL was edited afterwards, the checksum mismatch stops the run so every
 * database still matches the history in git.
 *
 * Each migration runs inside its own transaction (so a failure leaves no
 * half-applied schema), and migration files themselves should not contain
 * BEGIN/COMMIT.
 */
export async function runMigrations(
	client: Client,
	files: MigrationFile[],
): Promise<MigrationRunResult> {
	const migrations = [...files].sort((a, b) => a.name.localeCompare(b.name));

	for (const migration of migrations) {
		if (!MIGRATION_NAME.test(migration.name)) {
			throw new Error(
				`Migration "${migration.name}" must be named NNNN_short_description.sql, for example 0001_flat_sales.sql.`,
			);
		}
	}
	for (let i = 1; i < migrations.length; i++) {
		if (migrations[i].name === migrations[i - 1].name) {
			throw new Error(`Duplicate migration name "${migrations[i].name}".`);
		}
	}

	await client.query(`
		CREATE TABLE IF NOT EXISTS public.schema_migrations (
			name text PRIMARY KEY,
			checksum text NOT NULL,
			applied_at timestamptz NOT NULL DEFAULT now()
		)
	`);

	const recorded = await client.query<{ name: string; checksum: string }>(
		"SELECT name, checksum FROM public.schema_migrations",
	);
	const appliedChecksums = new Map(recorded.rows.map((row) => [row.name, row.checksum]));

	const result: MigrationRunResult = { applied: [], skipped: [] };

	for (const migration of migrations) {
		// Normalize line endings so a CRLF checkout on Windows does not look
		// like an edited migration.
		const checksum = await sha256Hex(migration.sql.replace(/\r\n/g, "\n"));
		const previousChecksum = appliedChecksums.get(migration.name);

		if (previousChecksum !== undefined) {
			if (previousChecksum !== checksum) {
				throw new Error(
					`Migration ${migration.name} was changed after it was applied. Add a new numbered migration instead of editing an applied one.`,
				);
			}
			result.skipped.push(migration.name);
			continue;
		}

		await client.query("BEGIN");
		try {
			await client.query(migration.sql);
			await client.query(
				"INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)",
				[migration.name, checksum],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {
				// Keep the original migration error, not a rollback error.
			});
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Migration ${migration.name} failed and was rolled back: ${message}`);
		}
		result.applied.push(migration.name);
	}

	return result;
}
