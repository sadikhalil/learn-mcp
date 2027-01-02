import { z } from "zod";
import { forTenant, queryRows, queryRowsOn, queryTableOn, type TableResult } from "./db";

// Ten named business questions. Each name maps to one fixed, parameterized
// SQL statement written and reviewed in this project. The model chooses a
// question by name; it can never send SQL text. The org id always travels in
// $1, taken from the verified token (tenant context), never from tool input.
export const SALES_QUESTIONS = [
	"monthly_revenue",
	"top_products",
	"best_customers",
	"revenue_by_category",
	"orders_per_month",
	"average_order_value",
	"customers_by_city",
	"revenue_by_city",
	"returning_customers",
	"top_month",
] as const;

export type SalesQuestion = (typeof SALES_QUESTIONS)[number];

export const salesQuestionSchema = z.enum(SALES_QUESTIONS);

// The same 1NF split used by migration 0002, applied at query time so the flat
// sheet can answer line-based questions. Fixed SQL text; $1 is org_id.
const FLAT_LINES_CTE = `WITH flat_lines AS (
  SELECT
    f.org_id,
    f.order_id,
    f.ordered_on,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    btrim(part.product_name) AS product_name,
    btrim(part.category) AS category,
    btrim(part.unit_price)::numeric(12, 4) AS unit_price,
    btrim(part.quantity)::integer AS quantity
  FROM staging.flat_sales AS f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product_name, ';'),
    string_to_array(f.category, ';'),
    string_to_array(f.unit_price, ';'),
    string_to_array(f.quantity, ';')
  ) AS part(product_name, category, unit_price, quantity)
  WHERE f.org_id = $1
) `;

interface QuestionSpec {
	title: string;
	description: string;
	normalizedSql: string;
	flatSql: string;
}

// Exported for the query check in test/tenant-isolation.test.ts, which runs
// every tool query through a role that bypasses row-level security to prove
// the org_id filters exist independently of the policies.
export const QUESTION_SPECS: Record<SalesQuestion, QuestionSpec> = {
	monthly_revenue: {
		title: "Monthly revenue",
		description: "Revenue, orders and units per month, oldest month first.",
		normalizedSql: `
			SELECT
			  to_char(o.ordered_on, 'YYYY-MM') AS month,
			  count(DISTINCT o.order_id)::int AS orders,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
			FROM orders AS o
			JOIN order_items AS oi
			  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY to_char(o.ordered_on, 'YYYY-MM')
			ORDER BY month
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  to_char(ordered_on, 'YYYY-MM') AS month,
			  count(DISTINCT order_id)::int AS orders,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue
			FROM flat_lines
			GROUP BY to_char(ordered_on, 'YYYY-MM')
			ORDER BY month
		`,
	},
	top_products: {
		title: "Top products",
		description: "The five products with the highest revenue, with units sold.",
		normalizedSql: `
			SELECT
			  p.name AS product,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
			  sum(oi.quantity)::int AS units
			FROM products AS p
			JOIN order_items AS oi
			  ON oi.org_id = p.org_id AND oi.product_id = p.product_id
			WHERE p.org_id = $1
			GROUP BY p.product_id, p.name
			ORDER BY revenue DESC, product
			LIMIT 5
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  product_name AS product,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue,
			  sum(quantity)::int AS units
			FROM flat_lines
			GROUP BY product_name
			ORDER BY revenue DESC, product
			LIMIT 5
		`,
	},
	best_customers: {
		title: "Best customers",
		description: "The five customers with the highest revenue, with order counts.",
		normalizedSql: `
			SELECT
			  c.name AS customer,
			  c.email,
			  count(DISTINCT o.order_id)::int AS orders,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
			FROM customers AS c
			JOIN orders AS o
			  ON o.org_id = c.org_id AND o.customer_id = c.customer_id
			JOIN order_items AS oi
			  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE c.org_id = $1
			GROUP BY c.customer_id, c.name, c.email
			ORDER BY revenue DESC, customer
			LIMIT 5
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  customer_name AS customer,
			  customer_email AS email,
			  count(DISTINCT order_id)::int AS orders,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue
			FROM flat_lines
			GROUP BY customer_email, customer_name
			ORDER BY revenue DESC, customer
			LIMIT 5
		`,
	},
	revenue_by_category: {
		title: "Revenue by category",
		description: "Revenue and units sold for each product category.",
		normalizedSql: `
			SELECT
			  c.name AS category,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
			  sum(oi.quantity)::int AS units
			FROM categories AS c
			JOIN products AS p
			  ON p.org_id = c.org_id AND p.category_id = c.category_id
			JOIN order_items AS oi
			  ON oi.org_id = p.org_id AND oi.product_id = p.product_id
			WHERE c.org_id = $1
			GROUP BY c.category_id, c.name
			ORDER BY revenue DESC, category
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  category,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue,
			  sum(quantity)::int AS units
			FROM flat_lines
			GROUP BY category
			ORDER BY revenue DESC, category
		`,
	},
	orders_per_month: {
		title: "Orders per month",
		description: "Number of orders and average order value per month.",
		normalizedSql: `
			WITH per_order AS (
			  SELECT org_id, order_id, sum(quantity * unit_price) AS total
			  FROM order_items
			  WHERE org_id = $1
			  GROUP BY org_id, order_id
			)
			SELECT
			  to_char(o.ordered_on, 'YYYY-MM') AS month,
			  count(*)::int AS orders,
			  round(avg(per_order.total), 2)::float8 AS average_order_value
			FROM orders AS o
			JOIN per_order
			  ON per_order.org_id = o.org_id AND per_order.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY to_char(o.ordered_on, 'YYYY-MM')
			ORDER BY month
		`,
		flatSql: `${FLAT_LINES_CTE},
			per_order AS (
			  SELECT order_id, min(ordered_on) AS ordered_on, sum(quantity * unit_price) AS total
			  FROM flat_lines
			  GROUP BY order_id
			)
			SELECT
			  to_char(ordered_on, 'YYYY-MM') AS month,
			  count(*)::int AS orders,
			  round(avg(total), 2)::float8 AS average_order_value
			FROM per_order
			GROUP BY to_char(ordered_on, 'YYYY-MM')
			ORDER BY month
		`,
	},
	average_order_value: {
		title: "Average order value",
		description: "Overall order count, revenue and average order value.",
		normalizedSql: `
			WITH per_order AS (
			  SELECT org_id, order_id, sum(quantity * unit_price) AS total
			  FROM order_items
			  WHERE org_id = $1
			  GROUP BY org_id, order_id
			)
			SELECT
			  count(*)::int AS orders,
			  round(sum(total), 2)::float8 AS revenue,
			  round(avg(total), 2)::float8 AS average_order_value
			FROM per_order
		`,
		flatSql: `${FLAT_LINES_CTE},
			per_order AS (
			  SELECT order_id, sum(quantity * unit_price) AS total
			  FROM flat_lines
			  GROUP BY order_id
			)
			SELECT
			  count(*)::int AS orders,
			  round(sum(total), 2)::float8 AS revenue,
			  round(avg(total), 2)::float8 AS average_order_value
			FROM per_order
		`,
	},
	customers_by_city: {
		title: "Customers by city",
		description: "Number of customers in each city.",
		normalizedSql: `
			SELECT city, count(*)::int AS customers
			FROM customers
			WHERE org_id = $1
			GROUP BY city
			ORDER BY customers DESC, city
		`,
		flatSql: `
			SELECT
			  customer_city AS city,
			  count(DISTINCT customer_email)::int AS customers
			FROM staging.flat_sales
			WHERE org_id = $1
			GROUP BY customer_city
			ORDER BY customers DESC, city
		`,
	},
	revenue_by_city: {
		title: "Revenue by city",
		description: "Revenue and orders per customer city.",
		normalizedSql: `
			SELECT
			  c.city,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
			  count(DISTINCT o.order_id)::int AS orders
			FROM customers AS c
			JOIN orders AS o
			  ON o.org_id = c.org_id AND o.customer_id = c.customer_id
			JOIN order_items AS oi
			  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE c.org_id = $1
			GROUP BY c.city
			ORDER BY revenue DESC, city
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  customer_city AS city,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue,
			  count(DISTINCT order_id)::int AS orders
			FROM flat_lines
			GROUP BY customer_city
			ORDER BY revenue DESC, city
		`,
	},
	returning_customers: {
		title: "Returning customers",
		description: "Customers who placed more than one order, with revenue.",
		normalizedSql: `
			SELECT
			  c.name AS customer,
			  c.email,
			  count(DISTINCT o.order_id)::int AS orders,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
			FROM customers AS c
			JOIN orders AS o
			  ON o.org_id = c.org_id AND o.customer_id = c.customer_id
			JOIN order_items AS oi
			  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE c.org_id = $1
			GROUP BY c.customer_id, c.name, c.email
			HAVING count(DISTINCT o.order_id) > 1
			ORDER BY revenue DESC, customer
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  customer_name AS customer,
			  customer_email AS email,
			  count(DISTINCT order_id)::int AS orders,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue
			FROM flat_lines
			GROUP BY customer_email, customer_name
			HAVING count(DISTINCT order_id) > 1
			ORDER BY revenue DESC, customer
		`,
	},
	top_month: {
		title: "Top month",
		description: "The single month with the highest revenue.",
		normalizedSql: `
			SELECT
			  to_char(o.ordered_on, 'YYYY-MM') AS month,
			  round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
			FROM orders AS o
			JOIN order_items AS oi
			  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY to_char(o.ordered_on, 'YYYY-MM')
			ORDER BY revenue DESC, month
			LIMIT 1
		`,
		flatSql: `${FLAT_LINES_CTE}
			SELECT
			  to_char(ordered_on, 'YYYY-MM') AS month,
			  round(sum(quantity * unit_price), 2)::float8 AS revenue
			FROM flat_lines
			GROUP BY to_char(ordered_on, 'YYYY-MM')
			ORDER BY revenue DESC, month
			LIMIT 1
		`,
	},
};

export function questionInfo(question: SalesQuestion): { title: string; description: string } {
	const spec = QUESTION_SPECS[question];
	return { title: spec.title, description: spec.description };
}

export async function runQuestion(
	question: SalesQuestion,
	orgId: string,
	design: "normalized" | "flat",
): Promise<TableResult> {
	const spec = QUESTION_SPECS[question];
	const sql = design === "normalized" ? spec.normalizedSql : spec.flatSql;
	// Row-level security reads the tenant setting this transaction sets; the
	// org_id = $1 filter in the SQL stays as defense in depth.
	return forTenant({ orgId }, (client) => queryTableOn(client, sql, [orgId]));
}

interface FlatStats {
	flatRows: number;
	oneNfLines: number;
}

interface CityConflict {
	customer_name: string;
	customer_email: string;
	cities: string;
	sheet_rows: number;
}

interface PriceChange {
	product_name: string;
	prices: number;
	lowest: number;
	highest: number;
}

export interface Anomaly {
	name: string;
	detail: string;
}

export interface DesignComparison {
	normalized: TableResult;
	flat: TableResult;
	matches: boolean;
	differences: string[];
	anomalies: Anomaly[];
}

/**
 * Runs the same named question against the normalized tables and the flat
 * staging sheet, compares the results and lists the anomalies of the flat
 * design for this company.
 */
export async function compareDesigns(
	question: SalesQuestion,
	orgId: string,
): Promise<DesignComparison> {
	const tenant = { orgId };
	const [normalized, flat, stats, multiCity, priceChanges] = await Promise.all([
		runQuestion(question, orgId, "normalized"),
		runQuestion(question, orgId, "flat"),
		forTenant(tenant, (client) =>
			queryRowsOn<FlatStats>(
				client,
				`SELECT
				   (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS "flatRows",
				   (SELECT count(*)::int FROM staging.sales_lines_1nf WHERE org_id = $1) AS "oneNfLines"`,
				[orgId],
			),
		),
		forTenant(tenant, (client) =>
			queryRowsOn<CityConflict>(
				client,
				`SELECT
				   customer_name,
				   customer_email,
				   string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities,
				   count(*)::int AS sheet_rows
				 FROM staging.flat_sales
				 WHERE org_id = $1
				 GROUP BY customer_email, customer_name
				 HAVING count(DISTINCT customer_city) > 1
				 ORDER BY customer_name`,
				[orgId],
			),
		),
		forTenant(tenant, (client) =>
			queryRowsOn<PriceChange>(
				client,
				`${FLAT_LINES_CTE}
				 SELECT
				   product_name,
				   count(DISTINCT unit_price)::int AS prices,
				   min(unit_price)::float8 AS lowest,
				   max(unit_price)::float8 AS highest
				 FROM flat_lines
				 GROUP BY product_name
				 HAVING count(DISTINCT unit_price) > 1
				 ORDER BY product_name`,
				[orgId],
			),
		),
	]);

	const matches = JSON.stringify(normalized.rows) === JSON.stringify(flat.rows);
	const differences = buildDifferences(normalized, flat, matches);
	const anomalies = buildAnomalies(stats[0], multiCity, priceChanges);

	return { normalized, flat, matches, differences, anomalies };
}

function buildDifferences(normalized: TableResult, flat: TableResult, matches: boolean): string[] {
	if (matches) return ["Both designs produced the same rows for this question."];

	const normalizedSet = new Set(normalized.rows.map((row) => JSON.stringify(row)));
	const flatSet = new Set(flat.rows.map((row) => JSON.stringify(row)));
	const onlyNormalized = normalized.rows.filter((row) => !flatSet.has(JSON.stringify(row)));
	const onlyFlat = flat.rows.filter((row) => !normalizedSet.has(JSON.stringify(row)));

	const lines = ["The normalized tables and the flat sheet disagree for this question."];
	for (const row of onlyNormalized.slice(0, 3)) {
		lines.push(`Normalized only: ${formatRow(normalized.columns, row)}`);
	}
	for (const row of onlyFlat.slice(0, 3)) {
		lines.push(`Flat only: ${formatRow(flat.columns, row)}`);
	}
	if (onlyNormalized.length > 3 || onlyFlat.length > 3) {
		lines.push("Both full result tables are included in the structured content.");
	}
	return lines;
}

export function formatRow(columns: string[], row: Array<string | number | null>): string {
	return columns.map((column, index) => `${column}: ${row[index] ?? "—"}`).join(", ");
}

function buildAnomalies(
	stats: FlatStats | undefined,
	multiCity: CityConflict[],
	priceChanges: PriceChange[],
): Anomaly[] {
	const anomalies: Anomaly[] = [];
	if (!stats || stats.flatRows === 0) return anomalies;

	if (stats.oneNfLines > stats.flatRows) {
		const extra = stats.oneNfLines - stats.flatRows;
		anomalies.push({
			name: "repeating_groups",
			detail: `The flat sheet has ${stats.flatRows} rows for ${stats.oneNfLines} order lines: ${extra} row(s) pack several products into one cell, so counting or summing rows undercounts those orders.`,
		});
	}
	for (const conflict of multiCity) {
		anomalies.push({
			name: "customer_city_conflict",
			detail: `${conflict.customer_name} (${conflict.customer_email}) appears in more than one city in the flat sheet (${conflict.cities}) across ${conflict.sheet_rows} rows. The normalized customers table stores one city per customer, so an address update is a single-row change.`,
		});
	}
	for (const change of priceChanges) {
		anomalies.push({
			name: "product_price_change",
			detail: `${change.product_name} has ${change.prices} different unit prices in the flat sheet (from ${change.lowest} to ${change.highest}). In the normalized design products.list_price holds the current catalog price, while order_items.unit_price keeps the price each order actually paid.`,
		});
	}
	return anomalies;
}
