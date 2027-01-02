// The connector role (stockroom_app) is the only role the Worker logs in as,
// so its rights ARE the server's rights. This test proves the least-privilege
// claim two ways:
//   1. Catalog: the attributes the role must and must not carry.
//   2. Behavior: statements it must succeed at and must be denied, because a
//      catalog flag can lie while the database's answer cannot.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";
import { createDatabaseClient, type DatabaseClient } from "../src/db.ts";

const CONNECTOR_ROLE = "stockroom_app";

describe("least-privilege connector role", () => {
	// Owner connection: reads the catalog and would succeed at anything —
	// exactly why the behavior probes must run through the connector instead.
	let owner: DatabaseClient;
	// The connector connection: password generated per run by the global setup.
	let connector: DatabaseClient;

	beforeAll(async () => {
		owner = createDatabaseClient(env.DATABASE_URL);
		await owner.connect();
		connector = createDatabaseClient(inject("connectorDatabaseUrl"));
		await connector.connect();
	});

	afterAll(async () => {
		await owner.end().catch(() => {
			// Already closed.
		});
		await connector.end().catch(() => {
			// Already closed.
		});
	});

	it("carries no privileged attributes (NOBYPASSRLS is the point)", async () => {
		const result = await owner.query<{
			rolbypassrls: boolean;
			rolsuper: boolean;
			rolcreatedb: boolean;
			rolcreaterole: boolean;
		}>(
			`SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
			   FROM pg_roles
			  WHERE rolname = $1`,
			[CONNECTOR_ROLE],
		);
		expect(result.rows).toHaveLength(1);
		// Any of these true would undo row-level security or let the role
		// grant itself more rights. BYPASSRLS true is the failure this test
		// exists to catch: a console/API-created Neon role gets it through
		// neon_superuser, a SQL-created role must not.
		expect(result.rows[0].rolbypassrls).toBe(false);
		expect(result.rows[0].rolsuper).toBe(false);
		expect(result.rows[0].rolcreatedb).toBe(false);
		expect(result.rows[0].rolcreaterole).toBe(false);
	});

	it("is not a member of neon_superuser", async () => {
		const result = await owner.query<{ in_neon_superuser: boolean }>(
			`SELECT pg_has_role($1, 'neon_superuser', 'member') AS in_neon_superuser`,
			[CONNECTOR_ROLE],
		);
		expect(result.rows[0].in_neon_superuser).toBe(false);
	});

	it("can read the business tables it serves", async () => {
		for (const table of ["customers", "products", "categories", "orders", "order_items"]) {
			// A probe that only succeeds if USAGE on public and SELECT on the
			// table were granted. count(*) touches no rows, so it reads nothing
			// and changes nothing.
			const result = await connector.query(`SELECT count(*)::int AS n FROM ${table}`);
			expect(result.rows[0].n).toBeTypeOf("number");
		}
	});

	it("cannot reach the migration bookkeeping table", async () => {
		// schema_migrations is the runner's own table: the connector was
		// granted nothing on it, and a server that could rewrite it could
		// lie about which migrations ran.
		await expect(
			connector.query("SELECT count(*) FROM public.schema_migrations"),
		).rejects.toThrow(/permission denied/);
	});

	it("cannot change the schema, truncate or drop", async () => {
		// Prove by doing: the database must refuse, and the refusal must be a
		// privilege error, not some other failure.
		await expect(
			connector.query("CREATE TABLE ddl_probe_denied (id int)"),
		).rejects.toThrow(/permission denied/);
		await expect(connector.query("TRUNCATE customers")).rejects.toThrow(/permission denied/);
		await expect(connector.query("DROP TABLE customers")).rejects.toThrow(/must be owner/);
	});

	it("sees nothing when no company is set, and nothing when it is empty", async () => {
		// A dedicated session so the session-level SET below cannot leak into
		// the other tests on the shared connector connection.
		const fresh = createDatabaseClient(inject("connectorDatabaseUrl"));
		await fresh.connect();
		try {
			// A brand-new session never set app.tenant_id: NULLIF leaves NULL,
			// org_id = NULL is never true, so the answer is zero rows — the
			// fail-closed behavior the policy was written for.
			const unset = await fresh.query(`SELECT count(*)::int AS n FROM customers`);
			expect(unset.rows[0].n).toBe(0);

			// An explicitly EMPTY setting must fail closed the same way; this
			// is the hole NULLIF plugs (a plain current_setting would have
			// compared org_id = '').
			await fresh.query(`SELECT set_config('app.tenant_id', '', false)`);
			const empty = await fresh.query(`SELECT count(*)::int AS n FROM customers`);
			expect(empty.rows[0].n).toBe(0);
		} finally {
			await fresh.end().catch(() => {
				// Already closed.
			});
		}
	});

	it("can reach no SECURITY DEFINER function and no view", async () => {
		// Lesson 19.10: row-level security applies to tables, not to what a
		// function or view chooses to expose. This project defines none, and
		// this test keeps it that way: a future SECURITY DEFINER function or
		// a non-security_invoker view in these schemas fails the suite.
		const functions = await owner.query<{ n: number }>(
			`SELECT count(*)::int AS n
			   FROM pg_proc
			  WHERE prosecdef
			    AND (pronamespace = 'public'::regnamespace
			      OR pronamespace = 'staging'::regnamespace)`,
		);
		expect(functions.rows[0].n).toBe(0);

		const views = await owner.query<{ n: number }>(
			`SELECT count(*)::int AS n
			   FROM pg_class
			  WHERE relkind IN ('v', 'm')
			    AND (relnamespace = 'public'::regnamespace
			      OR relnamespace = 'staging'::regnamespace)`,
		);
		expect(views.rows[0].n).toBe(0);
	});
});
