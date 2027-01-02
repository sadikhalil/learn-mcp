import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDatabaseClient } from "../src/db.ts";
import type { DatabaseClient } from "../src/db.ts";
import { runMigrations } from "../db/migrate.ts";
import type { MigrationFile } from "../db/migrate.ts";

// Probe migrations run in their own schema so they never appear in
// describe_schema (which reads public and staging) while other test files run.
const probeSchema = "runner_probe";
const probeCleanupSql = [
	`DROP SCHEMA IF EXISTS ${probeSchema} CASCADE`,
	"DELETE FROM public.schema_migrations WHERE name LIKE '9%'",
];

let client: DatabaseClient;

beforeAll(async () => {
	client = createDatabaseClient(env.DATABASE_URL);
	await client.connect();
});

afterAll(async () => {
	await client.query("DROP SCHEMA IF EXISTS runner_probe CASCADE").catch(() => {
		// The test database may already be gone.
	});
	await client.query("DELETE FROM public.schema_migrations WHERE name LIKE '9%'").catch(() => {
		// The test database may already be gone.
	});
	await client.end().catch(() => {
		// Connection may already be closed.
	});
});

async function cleanProbe(): Promise<void> {
	for (const statement of probeCleanupSql) {
		await client.query(statement);
	}
}

describe("runMigrations", () => {
	it("recorded the real migrations when the test run started", async () => {
		// Global setup applied db/migrations before any test ran.
		const rows = await client.query<{ name: string }>(
			`SELECT name
			 FROM public.schema_migrations
			 WHERE name NOT LIKE '9%'
			 ORDER BY name`,
		);
		expect(rows.rows.map((row) => row.name)).toEqual([
			"0001_staging_flat_sales.sql",
			"0002_first_normal_form.sql",
			"0003_second_normal_form.sql",
			"0004_third_normal_form.sql",
			"0005_least_privilege_role.sql",
			"0006_list_orders_cursor_index.sql",
			"0007_created_by.sql",
			"0008_row_level_security.sql",
		]);
	});

	it("applies a new migration once and skips it on a second run", async () => {
		await cleanProbe();
		const files: Array<MigrationFile> = [
			{
				name: "9001_runner_probe.sql",
				sql: `CREATE SCHEMA ${probeSchema};
CREATE TABLE ${probeSchema}.counter (n integer PRIMARY KEY);
INSERT INTO ${probeSchema}.counter (n) VALUES (1);`,
			},
		];
		try {
			const first = await runMigrations(client, files);
			expect(first.applied).toEqual(["9001_runner_probe.sql"]);
			expect(first.skipped).toEqual([]);

			const second = await runMigrations(client, files);
			expect(second.applied).toEqual([]);
			expect(second.skipped).toEqual(["9001_runner_probe.sql"]);

			const count = await client.query<{ count: string }>(
				`SELECT count(*) FROM ${probeSchema}.counter`,
			);
			expect(Number(count.rows[0]?.count)).toBe(1);
		} finally {
			await cleanProbe();
		}
	});

	it("treats CRLF and LF line endings as the same migration", async () => {
		await cleanProbe();
		const lf = `CREATE SCHEMA ${probeSchema};\nCREATE TABLE ${probeSchema}.line_endings (n integer);\n`;
		const crlf = lf.replaceAll("\n", "\r\n");
		try {
			const first = await runMigrations(client, [
				{ name: "9002_line_endings_probe.sql", sql: lf },
			]);
			expect(first.applied).toEqual(["9002_line_endings_probe.sql"]);

			const second = await runMigrations(client, [
				{ name: "9002_line_endings_probe.sql", sql: crlf },
			]);
			expect(second.applied).toEqual([]);
			expect(second.skipped).toEqual(["9002_line_endings_probe.sql"]);
		} finally {
			await cleanProbe();
		}
	});

	it("refuses to run when an applied migration was edited", async () => {
		await cleanProbe();
		try {
			await runMigrations(client, [
				{
					name: "9003_checksum_probe.sql",
					sql: `CREATE SCHEMA IF NOT EXISTS ${probeSchema};`,
				},
			]);
			await expect(
				runMigrations(client, [
					{
						name: "9003_checksum_probe.sql",
						sql: `CREATE SCHEMA IF NOT EXISTS ${probeSchema};\n-- edited after applying\n`,
					},
				]),
			).rejects.toThrow(/9003_checksum_probe\.sql was changed after it was applied/);
		} finally {
			await cleanProbe();
		}
	});

	it("rolls back a failing migration and records nothing", async () => {
		await cleanProbe();
		const files: Array<MigrationFile> = [
			{
				name: "9999_broken.sql",
				sql: `CREATE SCHEMA ${probeSchema};
CREATE TABLE ${probeSchema}.rollback_probe (id integer PRIMARY KEY);
SELECT 1 / 0;`,
			},
		];
		try {
			await expect(runMigrations(client, files)).rejects.toThrow(
				/Migration 9999_broken\.sql failed and was rolled back/,
			);

			const schema = await client.query<{ exists: boolean }>(
				`SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = '${probeSchema}') AS exists`,
			);
			expect(schema.rows[0]?.exists).toBe(false);

			const recorded = await client.query<{ count: string }>(
				"SELECT count(*) FROM public.schema_migrations WHERE name = '9999_broken.sql'",
			);
			expect(Number(recorded.rows[0]?.count)).toBe(0);
		} finally {
			await cleanProbe();
		}
	});

	it("rejects badly named or duplicate migration files before touching the database", async () => {
		await expect(
			runMigrations(client, [{ name: "bad.sql", sql: "SELECT 1" }]),
		).rejects.toThrow(/NNNN_short_description\.sql/);

		const files: Array<MigrationFile> = [
			{ name: "9004_duplicate_probe.sql", sql: "SELECT 1" },
			{ name: "9004_duplicate_probe.sql", sql: "SELECT 2" },
		];
		await expect(runMigrations(client, files)).rejects.toThrow(
			/Duplicate migration name/,
		);
	});
});
