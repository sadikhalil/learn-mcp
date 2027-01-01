import { env as workerEnv } from "cloudflare:workers";
import { Client } from "pg";

// The Neon connection string is a Worker secret. It is read inside the
// request path, never at module scope: workerd evaluates top-level code
// before bindings are populated (the same reason src/auth.ts builds its
// auth instance lazily). The value is never logged.
function databaseUrl(): string {
	const value = (workerEnv as typeof workerEnv & { DATABASE_URL?: string }).DATABASE_URL;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(
			"DATABASE_URL is not configured. Add it to .dev.vars locally or set it with `npx cf workers secrets update DATABASE_URL`.",
		);
	}
	return value;
}

export function createDatabaseClient(connectionString: string = databaseUrl()): Client {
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

export type DatabaseClient = Client;

export type Cell = string | number | null;

export interface TableResult {
	columns: string[];
	rows: Cell[][];
	rowCount: number;
}

/**
 * Runs one fixed, parameterized query and returns its columns and rows as
 * plain JSON values (no Date objects or raw driver types). SQL text is always
 * a constant in this project; caller input only ever travels in `params`.
 */
export async function queryTable(
	sql: string,
	params: readonly unknown[] = [],
): Promise<TableResult> {
	return withClient(async (client) => {
		const result = await client.query(sql, params as unknown[]);
		const columns = result.fields.map((field) => field.name);
		const rows = result.rows.map((row) =>
			columns.map((column) => toCell((row as Record<string, unknown>)[column])),
		);
		return { columns, rows, rowCount: rows.length };
	});
}

/** Runs a fixed query and returns its rows as objects. */
export async function queryRows<T>(
	sql: string,
	params: readonly unknown[] = [],
): Promise<T[]> {
	return withClient(async (client) => {
		const result = await client.query(sql, params as unknown[]);
		return result.rows as T[];
	});
}

function toCell(value: unknown): Cell {
	if (value === null || value === undefined) return null;
	if (typeof value === "number" || typeof value === "string") return value;
	if (typeof value === "boolean") return value ? "true" : "false";
	if (value instanceof Date) return value.toISOString();
	return String(value);
}
