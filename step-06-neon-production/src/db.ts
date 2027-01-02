import { env as workerEnv } from "cloudflare:workers";
import { Client } from "pg";

// The database connection is read inside the request path, never at module
// scope: workerd evaluates top-level code before bindings are populated (the
// same reason src/auth.ts builds its auth instance lazily). Values are never
// logged.
//
// Resolution order:
//   1. HYPERDRIVE binding (deployed): env.HYPERDRIVE.connectionString is a
//      pooled connection through Hyperdrive to the production Neon branch,
//      logged in as the least-privilege connector role.
//   2. DATABASE_URL (temporary, step 06): the direct owner connection string.
//      Kept only until the deploy proves Hyperdrive alone works, then deleted.
//      Locally and in tests it is what the Worker actually receives.
function databaseConnectionString(): string {
	const hyperdrive = (
		workerEnv as typeof workerEnv & { HYPERDRIVE?: { connectionString?: string } }
	).HYPERDRIVE;
	if (typeof hyperdrive?.connectionString === "string" && hyperdrive.connectionString.length > 0) {
		return hyperdrive.connectionString;
	}
	const value = (workerEnv as typeof workerEnv & { DATABASE_URL?: string }).DATABASE_URL;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(
			"Database connection is not configured. Locally set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env (see README's Testing targets); in tests the harness injects DATABASE_URL; deployed, the HYPERDRIVE binding provides it.",
		);
	}
	return value;
}

export function createDatabaseClient(connectionString: string = databaseConnectionString()): Client {
	const client = new Client({ connectionString });
	// A dropped connection emits an "error" event on the pg Client. Without a
	// listener, Node treats that as an unhandled error and can crash the
	// request. Log only the message, because errors can carry connection
	// details and we never want credentials in logs.
	client.on("error", (error) => {
		console.error(
			"Postgres client error:",
			error instanceof Error ? error.message : String(error),
		);
	});
	return client;
}

/**
 * Runs one database operation on its own pg Client and always closes it.
 * Step 05 opens a connection per tool call; step 06 replaces this with
 * pooled connections through Cloudflare Hyperdrive.
 */
export async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
	const client = createDatabaseClient();
	try {
		await client.connect();
		return await run(client);
	} finally {
		await client.end().catch(() => {
			// The connection may already be closed; there is nothing left to clean up.
		});
	}
}

/**
 * Runs one operation inside a single transaction on its own connection: the
 * whole thing commits, or the whole thing rolls back. A write that must not
 * half-succeed — an order and its lines — always goes through here.
 */
export async function withTransaction<T>(run: (client: Client) => Promise<T>): Promise<T> {
	return withClient(async (client) => {
		await client.query("BEGIN");
		try {
			const result = await run(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {
				// The connection may already be gone; the transaction dies with it.
			});
			throw error;
		}
	});
}

export type DatabaseClient = Client;

export type Cell = string | number | null;

export interface TableResult {
	columns: string[];
	rows: Cell[][];
	rowCount: number;
}

/**
 * Runs one operation as exactly one company. Opens a transaction, sets
 * app.tenant_id from the VERIFIED caller (never from tool input) with
 * local=true, so the setting dies with the transaction and a pooled
 * connection can never carry one company into the next request. Every tool
 * query goes through here; row-level security (migration 0008) reads this
 * setting to filter and check every row.
 */
export async function forTenant<T>(tenant: { orgId: string }, run: (client: Client) => Promise<T>): Promise<T> {
	return withTransaction(async (client) => {
		await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.orgId]);
		return await run(client);
	});
}

/**
 * Maps a pg result to plain JSON values (no Date objects or raw driver
 * types). Shared by the connection-less helpers and the in-transaction ones.
 */
function mapTableResult(result: { fields: { name: string }[]; rows: Record<string, unknown>[] }): TableResult {
	const columns = result.fields.map((field) => field.name);
	const rows = result.rows.map((row) =>
		columns.map((column) => toCell(row[column])),
	);
	return { columns, rows, rowCount: rows.length };
}

/**
 * Runs one fixed, parameterized query on an existing connection (inside a
 * forTenant transaction, for example) and returns its columns and rows as
 * plain JSON values. SQL text is always a constant in this project; caller
 * input only ever travels in `params`.
 */
export async function queryTableOn(
	client: Client,
	sql: string,
	params: readonly unknown[] = [],
): Promise<TableResult> {
	const result = await client.query(sql, params as unknown[]);
	return mapTableResult(result);
}

/** Runs a fixed query on an existing connection and returns its rows as objects. */
export async function queryRowsOn<T>(
	client: Client,
	sql: string,
	params: readonly unknown[] = [],
): Promise<T[]> {
	const result = await client.query(sql, params as unknown[]);
	return result.rows as T[];
}

/**
 * Runs one fixed, parameterized query on its own connection and returns its
 * columns and rows as plain JSON values. For tool queries prefer forTenant;
 * this form is for org-agnostic work such as schema description.
 */
export async function queryTable(
	sql: string,
	params: readonly unknown[] = [],
): Promise<TableResult> {
	return withClient(async (client) => queryTableOn(client, sql, params));
}

/** Runs a fixed query on its own connection and returns its rows as objects. */
export async function queryRows<T>(
	sql: string,
	params: readonly unknown[] = [],
): Promise<T[]> {
	return withClient(async (client) => queryRowsOn(client, sql, params));
}

function toCell(value: unknown): Cell {
	if (value === null || value === undefined) return null;
	if (typeof value === "number" || typeof value === "string") return value;
	if (typeof value === "boolean") return value ? "true" : "false";
	if (value instanceof Date) return value.toISOString();
	return String(value);
}
