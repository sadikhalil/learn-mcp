import type { Client } from "pg";

export interface SeedCounts {
	categories: number;
	customers: number;
	products: number;
	orders: number;
	orderItems: number;
	flatRows: number;
	oneNfLines: number;
}

export interface SeedResult {
	copied: boolean;
	counts: SeedCounts;
}

/**
 * Copies the demo company's normalized sales data into another company
 * (typically the company of the signed-in user), preserving the deterministic
 * ids (C-001, P-001, CAT-001, SO-2026-001) because every key includes org_id.
 * Runs in one transaction and does nothing when the target company already has
 * data, so it is safe to run twice.
 */
export async function copyDemoCompany(
	client: Client,
	targetOrgId: string,
	sourceOrgId = "demo-company",
): Promise<SeedResult> {
	if (targetOrgId.trim().length === 0) {
		throw new Error("Target org id cannot be empty.");
	}
	if (targetOrgId === sourceOrgId) {
		const existing = await countRows(client, sourceOrgId);
		return { copied: false, counts: existing };
	}

	await client.query("BEGIN");
	try {
		const existing = await countRows(client, targetOrgId);
		const hasData = Object.values(existing).some((count) => count > 0);
		if (hasData) {
			await client.query("ROLLBACK");
			return { copied: false, counts: existing };
		}

		const sourceExists = await client.query<{ exists: boolean }>(
			"SELECT EXISTS (SELECT 1 FROM customers WHERE org_id = $1) AS exists",
			[sourceOrgId],
		);
		if (!sourceExists.rows[0]?.exists) {
			throw new Error(
				`The source company "${sourceOrgId}" has no sales data. Run the migrations first with npm run db:migrate.`,
			);
		}

		// The flat staging tables are copied too, so compare_designs can show
		// the old spreadsheet and its anomalies for the signed-in company.
		const flatRows = await client.query(
			`INSERT INTO staging.flat_sales (
			   org_id, sheet_row_no, order_id, ordered_on, customer_name,
			   customer_email, customer_city, product_name, category, unit_price, quantity
			 )
			 SELECT $1, sheet_row_no, order_id, ordered_on, customer_name,
			        customer_email, customer_city, product_name, category, unit_price, quantity
			 FROM staging.flat_sales
			 WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);
		const oneNfLines = await client.query(
			`INSERT INTO staging.sales_lines_1nf (
			   org_id, order_id, product_name, ordered_on, customer_name,
			   customer_email, customer_city, category, unit_price, quantity
			 )
			 SELECT $1, order_id, product_name, ordered_on, customer_name,
			        customer_email, customer_city, category, unit_price, quantity
			 FROM staging.sales_lines_1nf
			 WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);
		const categories = await client.query(
			`INSERT INTO categories (org_id, category_id, name, description)
			 SELECT $1, category_id, name, description FROM categories WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);
		const customers = await client.query(
			`INSERT INTO customers (org_id, customer_id, name, email, city)
			 SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);
		const products = await client.query(
			`INSERT INTO products (org_id, product_id, name, category_id, list_price)
			 SELECT $1, product_id, name, category_id, list_price FROM products WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);
		const orders = await client.query(
			`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
			 SELECT $1, order_id, customer_id, ordered_on FROM orders WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);
		const orderItems = await client.query(
			`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			 SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2`,
			[targetOrgId, sourceOrgId],
		);

		await client.query("COMMIT");
		return {
			copied: true,
			counts: {
				categories: categories.rowCount ?? 0,
				customers: customers.rowCount ?? 0,
				products: products.rowCount ?? 0,
				orders: orders.rowCount ?? 0,
				orderItems: orderItems.rowCount ?? 0,
				flatRows: flatRows.rowCount ?? 0,
				oneNfLines: oneNfLines.rowCount ?? 0,
			},
		};
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {
			// Keep the original error, not a rollback error.
		});
		throw error;
	}
}

async function countRows(client: Client, orgId: string): Promise<SeedCounts> {
	const result = await client.query<{
		categories: string;
		customers: string;
		products: string;
		orders: string;
		order_items: string;
		flat_rows: string;
		one_nf_lines: string;
	}>(
		`SELECT
		   (SELECT count(*) FROM categories WHERE org_id = $1) AS categories,
		   (SELECT count(*) FROM customers WHERE org_id = $1) AS customers,
		   (SELECT count(*) FROM products WHERE org_id = $1) AS products,
		   (SELECT count(*) FROM orders WHERE org_id = $1) AS orders,
		   (SELECT count(*) FROM order_items WHERE org_id = $1) AS order_items,
		   (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS flat_rows,
		   (SELECT count(*) FROM staging.sales_lines_1nf WHERE org_id = $1) AS one_nf_lines`,
		[orgId],
	);
	const row = result.rows[0];
	return {
		categories: Number(row?.categories ?? 0),
		customers: Number(row?.customers ?? 0),
		products: Number(row?.products ?? 0),
		orders: Number(row?.orders ?? 0),
		orderItems: Number(row?.order_items ?? 0),
		flatRows: Number(row?.flat_rows ?? 0),
		oneNfLines: Number(row?.one_nf_lines ?? 0),
	};
}
