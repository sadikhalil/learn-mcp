// The data matrix (book lesson 19.12): act as ONE company against every
// business table and every tool, and prove no row of another company can
// appear. Everything here runs through the CONNECTOR role, the same role the
// deployed Worker logs in with — a test running as the owner would prove
// nothing, because the owner bypasses row-level security on Neon.
//
// A second layer, the query check, runs each tool's SQL as the OWNER (who
// bypasses row-level security) so a missing org_id filter is caught even
// though the policies would have hidden it — lesson 19.12's point that the
// database can cover a query bug from a test that only looks at results.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";
import { createDatabaseClient, forTenant, type DatabaseClient } from "../src/db.ts";
import { getSalesSummary, listOrders } from "../src/orders.ts";
import { QUESTION_SPECS, runQuestion, SALES_QUESTIONS } from "../src/sales.ts";

const ORG_A = "org-matrix-a";
const ORG_B = "org-matrix-b";

// Company B's distinctive values: the matrix fails if ANY of them shows up
// in anything company A can read or write.
const B_MARKS = ["Matrix Gamma", "gamma@matrix.test", "Gamma Juice", "MB-1"];

const BUSINESS_TABLES = [
	"customers",
	"products",
	"categories",
	"orders",
	"order_items",
	"staging.flat_sales",
	"staging.sales_lines_1nf",
];

let owner: DatabaseClient;
let connector: DatabaseClient;
// A second connector session for the fail-closed probes, so their
// session-level SETs can never leak into the matrix connection.
let connectorFresh: DatabaseClient;

interface MatrixCustomer {
	customer_id: string;
	name: string;
	email: string;
}

const CUSTOMER_A: MatrixCustomer = { customer_id: "cust-ma1", name: "Matrix Alpha", email: "alpha@matrix.test" };
const CUSTOMER_B: MatrixCustomer = { customer_id: "cust-mb1", name: "Matrix Gamma", email: "gamma@matrix.test" };

beforeAll(async () => {
	owner = createDatabaseClient(env.DATABASE_URL);
	await owner.connect();
	connector = createDatabaseClient(inject("connectorDatabaseUrl"));
	await connector.connect();
	connectorFresh = createDatabaseClient(inject("connectorDatabaseUrl"));
	await connectorFresh.connect();

	// Seed each company in its own transaction with the tenant set, exactly
	// the way scripts/seed.ts does — the owner bypasses row-level security on
	// Neon, so the setting is what keeps the script honest, not the database.
	for (const org of [
		{ orgId: ORG_A, customer: CUSTOMER_A, product: "Alpha Juice", orderId: "MA-1", price: 10 },
		{ orgId: ORG_B, customer: CUSTOMER_B, product: "Gamma Juice", orderId: "MB-1", price: 20 },
	]) {
		await owner.query("BEGIN");
		await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [org.orgId]);
		await owner.query(
			`INSERT INTO categories (org_id, category_id, name, description)
			 VALUES ($1, 'cat-m1', 'Drinks', 'Matrix fixtures')`,
			[org.orgId],
		);
		await owner.query(
			`INSERT INTO customers (org_id, customer_id, name, email, city)
			 VALUES ($1, $2, $3, $4, 'Accra')`,
			[org.orgId, org.customer.customer_id, org.customer.name, org.customer.email],
		);
		await owner.query(
			`INSERT INTO products (org_id, product_id, name, list_price, category_id)
			 VALUES ($1, 'prod-m1', $2, $3, 'cat-m1')`,
			[org.orgId, org.product, org.price],
		);
		await owner.query(
			`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
			 VALUES ($1, $2, $3, '2026-08-01')`,
			[org.orgId, org.orderId, org.customer.customer_id],
		);
		await owner.query(
			`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			 VALUES ($1, $2, 'prod-m1', 1, $3)`,
			[org.orgId, org.orderId, org.price],
		);
		await owner.query(
			`INSERT INTO staging.flat_sales (org_id, sheet_row_no, order_id, ordered_on, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
			 VALUES ($1, 1, $2, '2026-08-01', $3, $4, 'Accra', $5, 'Drinks', $6, '1')`,
			[org.orgId, org.orderId, org.customer.name, org.customer.email, org.product, String(org.price)],
		);
		await owner.query(
			`INSERT INTO staging.sales_lines_1nf (org_id, order_id, product_name, ordered_on, customer_name, customer_email, customer_city, category, unit_price, quantity)
			 VALUES ($1, $2, $3, '2026-08-01', $4, $5, 'Accra', 'Drinks', $6, 1)`,
			[org.orgId, org.orderId, org.product, org.customer.name, org.customer.email, org.price],
		);
		await owner.query("COMMIT");
	}
});

afterAll(async () => {
	for (const client of [owner, connector, connectorFresh]) {
		await client.end().catch(() => {
			// Already closed.
		});
	}
});

/**
 * Runs one probe as a company through the connector role, inside a
 * transaction that is always rolled back, so probes leave nothing behind.
 */
async function asCompany<T>(orgId: string, run: (client: DatabaseClient) => Promise<T>): Promise<T> {
	await connector.query("BEGIN");
	await connector.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
	try {
		return await run(connector);
	} finally {
		await connector.query("ROLLBACK");
	}
}

function containsAnyMark(value: unknown): boolean {
	return B_MARKS.some((mark) => JSON.stringify(value ?? "").includes(mark));
}

describe("data matrix: company A versus company B", () => {
	it("reads of every business table as company A return zero rows of company B", async () => {
		await asCompany(ORG_A, async (client) => {
			for (const table of BUSINESS_TABLES) {
				const result = await client.query(`SELECT * FROM ${table}`);
				const leaked = result.rows.filter((row) => containsAnyMark(row));
				expect(leaked, `table ${table}`).toEqual([]);
				// The rows company A does see are genuinely its own.
				expect(result.rows.every((row) => (row as { org_id: string }).org_id === ORG_A), `table ${table}`).toBe(true);
			}
		});
	});

	it("writes as company A carrying company B's org_id are rejected on every business table", async () => {
		const attempts: Array<[string, string, unknown[]]> = [
			["customers", "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 'x', 'X', 'x@b.test', 'Accra')", [ORG_B]],
			["products", "INSERT INTO products (org_id, product_id, name, list_price, category_id) VALUES ($1, 'x', 'X', 1, 'cat-m1')", [ORG_B]],
			["categories", "INSERT INTO categories (org_id, category_id, name, description) VALUES ($1, 'x', 'X', 'X')", [ORG_B]],
			// B's own customer and order as FK targets, so row-level security is
			// the only constraint the probe can possibly trip.
			["orders", "INSERT INTO orders (org_id, order_id, customer_id, ordered_on) VALUES ($1, 'x', 'cust-mb1', '2026-08-02')", [ORG_B]],
			["order_items", "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'MB-1', 'prod-m1', 1, 1)", [ORG_B]],
			["staging.flat_sales", "INSERT INTO staging.flat_sales (org_id, sheet_row_no, order_id, ordered_on, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity) VALUES ($1, 9, 'x', '2026-08-02', 'X', 'x@b.test', 'Accra', 'X', 'X', '1', '1')", [ORG_B]],
			["staging.sales_lines_1nf", "INSERT INTO staging.sales_lines_1nf (org_id, order_id, product_name, ordered_on, customer_name, customer_email, customer_city, category, unit_price, quantity) VALUES ($1, 'x', 'X', '2026-08-02', 'X', 'x@b.test', 'Accra', 'X', 1, 1)", [ORG_B]],
		];
		for (const [table, sql, params] of attempts) {
			// One transaction per probe: a rejected insert aborts its
			// transaction, and only a fresh one can run the next probe.
			await asCompany(ORG_A, async (client) => {
				// WITH CHECK (migration 0008) is the guard: a row whose org_id
				// is not the transaction's company must never be inserted.
				await expect(
					client.query(sql, params),
					`write as A with B's org_id must fail on ${table}`,
				).rejects.toThrow(/row-level security/);
			});
		}
	});

	it("writes as company A carrying its own org_id are accepted", async () => {
		await asCompany(ORG_A, async (client) => {
			// The legitimate twin of the rejected writes above: the policy
			// must block the wrong company, not all writes.
			const result = await client.query(
				`INSERT INTO customers (org_id, customer_id, name, email, city)
				 VALUES ($1, 'cust-ma2', 'Matrix Alpha Two', 'alpha2@matrix.test', 'Accra')`,
				[ORG_A],
			);
			expect(result.rowCount).toBe(1);
			// The transaction rolls back; nothing persists.
		});
	});

	it("tools acting for company A never surface company B", async () => {
		// list_orders opens its own forTenant transaction internally.
		const page = await listOrders(ORG_A, {});
		expect(page.orders.length).toBeGreaterThanOrEqual(1); // seeded data must still be visible
		expect(containsAnyMark(page)).toBe(false);
		expect(page.orders.every((order) => order.order_id.startsWith("MA-"))).toBe(true);

		const summary = await getSalesSummary(ORG_A, "product");
		expect(summary.rows.length).toBeGreaterThanOrEqual(1);
		expect(containsAnyMark(summary)).toBe(false);

		// All ten named questions, both behind answer_business_question and
		// compare_designs: company A's own row is present (a query run outside
		// forTenant would return nothing at all), and nothing of company B may
		// appear in any result. returning_customers is exempt from the
		// presence check: the fixtures give every customer one order, and the
		// question only reports customers with more than one.
		for (const question of SALES_QUESTIONS) {
			const result = await runQuestion(question, ORG_A, "normalized");
			if (question !== "returning_customers") {
				expect(result.rowCount, `question ${question} must still see company A's data`).toBeGreaterThan(0);
			}
			expect(containsAnyMark(result), `question ${question}`).toBe(false);
		}
	}, 120_000); // ~12 fresh Neon connections; a cold compute can outlive the 30s default.

	it("sees nothing when no company is set, and nothing when it is empty", async () => {
		const unset = await connectorFresh.query(`SELECT count(*)::int AS n FROM customers`);
		expect(unset.rows[0].n).toBe(0);
		await connectorFresh.query(`SELECT set_config('app.tenant_id', '', false)`);
		const empty = await connectorFresh.query(`SELECT count(*)::int AS n FROM customers`);
		expect(empty.rows[0].n).toBe(0);
	});
});

describe("query check: the SQL itself, as a role that bypasses row-level security", () => {
	// The owner (env.DATABASE_URL) has BYPASSRLS on Neon, so these queries run
	// UNFILTERED. The check is an equality: when the SQL carries a proper
	// org_id filter, the owner's result is exactly what the connector sees
	// with the tenant set; when the filter is missing, the owner also sees
	// every OTHER company's rows (the migrations seed a demo company onto
	// every fresh branch), and the results diverge.
	//
	// The data matrix cannot catch this: through the connector, row-level
	// security hides the other companies either way. (A LIMIT can also hide a
	// leak from a "look for foreign marks" check — the demo org's rows crowd
	// another company out of a top-5 — which is why equality beats mark
	// scanning here.)
	it("every named question's SQL scopes the company itself, not only through the policies", async () => {
		for (const question of SALES_QUESTIONS) {
			for (const design of ["normalized", "flat"] as const) {
				const sql = design === "normalized" ? QUESTION_SPECS[question].normalizedSql : QUESTION_SPECS[question].flatSql;
				const viaOwner = await owner.query(sql, [ORG_A]);
				const viaConnector = await asCompany(ORG_A, (client) => client.query(sql, [ORG_A]));
				expect(
					JSON.stringify(viaOwner.rows),
					`${question} (${design}): the query's org_id filter and row-level security must agree exactly`,
				).toBe(JSON.stringify(viaConnector.rows));
			}
		}
	}, 120_000); // 20 owner queries + 20 connector transactions against real Neon.

	// The dynamic tools (list_orders, create_order) build SQL from fragments,
	// which this runtime check cannot enumerate. Their static check lives in
	// scripts/check-tenant-filters.mjs (plain Node, because the Workers
	// runtime cannot read source files) and runs before every `npm test` via
	// the pretest script.
});
