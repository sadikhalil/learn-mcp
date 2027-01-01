import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDatabaseClient } from "../src/db.ts";
import type { DatabaseClient } from "../src/db.ts";
import { copyDemoCompany } from "../db/seed.ts";

const expectedCounts = {
	categories: 5,
	customers: 10,
	products: 12,
	orders: 40,
	orderItems: 80,
	flatRows: 77,
	oneNfLines: 80,
};

let client: DatabaseClient;

beforeAll(async () => {
	client = createDatabaseClient(env.DATABASE_URL);
	await client.connect();
});

afterAll(async () => {
	await client.end().catch(() => {
		// Connection may already be closed.
	});
});

async function deleteCompany(orgId: string): Promise<void> {
	await client.query("BEGIN");
	try {
		await client.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
		await client.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
		await client.query("DELETE FROM products WHERE org_id = $1", [orgId]);
		await client.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
		await client.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
		await client.query("DELETE FROM staging.sales_lines_1nf WHERE org_id = $1", [orgId]);
		await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {
			// Keep the original cleanup error.
		});
		throw error;
	}
}

describe("copyDemoCompany", () => {
	it("copies the demo company into another company and is idempotent", async () => {
		const targetOrgId = `test-seed-${crypto.randomUUID()}`;
		try {
			const first = await copyDemoCompany(client, targetOrgId);
			expect(first).toEqual({ copied: true, counts: expectedCounts });

			const second = await copyDemoCompany(client, targetOrgId);
			expect(second).toEqual({ copied: false, counts: expectedCounts });

			const city = await client.query<{ city: string }>(
				"SELECT city FROM customers WHERE org_id = $1 AND email = 'orders@maplestreet.example'",
				[targetOrgId],
			);
			expect(city.rows).toEqual([{ city: "Seattle" }]);

			const price = await client.query<{ list_price: string }>(
				"SELECT list_price::text AS list_price FROM products WHERE org_id = $1 AND name = 'House Blend Coffee 1kg'",
				[targetOrgId],
			);
			expect(Number(price.rows[0]?.list_price)).toBe(19.05);

			const paidPrices = await client.query<{ unit_price: string }>(
				`SELECT DISTINCT oi.unit_price::text AS unit_price
				 FROM order_items AS oi
				 JOIN products AS p
				   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
				 WHERE oi.org_id = $1 AND p.name = 'House Blend Coffee 1kg'
				 ORDER BY 1`,
			[targetOrgId],
			);
			expect(paidPrices.rows.map((row) => Number(row.unit_price))).toEqual([18.5, 19.05]);
		} finally {
			await deleteCompany(targetOrgId);
		}
	});

	it("returns the demo company's counts without copying onto itself", async () => {
		const result = await copyDemoCompany(client, "demo-company");
		expect(result).toEqual({ copied: false, counts: expectedCounts });
	});

	it("refuses an empty target org id", async () => {
		await expect(copyDemoCompany(client, "   ")).rejects.toThrow(/cannot be empty/);
	});
});
