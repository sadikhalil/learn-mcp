import { randomBytes } from "node:crypto";
import { z } from "zod";
import { forTenant, queryRows, type DatabaseClient } from "./db.ts";
import { runQuestion, questionInfo, type SalesQuestion } from "./sales.ts";

// Page size is a named constant so Stockroom can tune it later without
// touching query code. The hard maximum keeps one page from ever growing
// past what a model's context can hold, no matter what a client asks for.
export const LIST_ORDERS_PAGE_SIZE = 20;
export const LIST_ORDERS_MAX_PAGE_SIZE = 50;

/**
 * Optional string field that treats an empty string as absent: several MCP
 * clients (the Inspector's schema-driven form among them) send "" for every
 * untouched optional field, and min(1) would reject that instead of ignoring
 * it.
 */
function optionalText(schema: z.ZodString) {
	return z.preprocess(
		(value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
		schema.optional(),
	);
}

export const listOrdersInputSchema = z.object({
	date_from: optionalText(
		z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date_from must be YYYY-MM-DD"),
	).describe("Only orders ordered on or after this day (YYYY-MM-DD). Optional."),
	date_to: optionalText(
		z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date_to must be YYYY-MM-DD"),
	).describe("Only orders ordered on or before this day (YYYY-MM-DD). Optional."),
	customer: optionalText(
		z.string().min(1).max(120),
	).describe(
		"Match orders whose customer name or email contains this text (case-insensitive). Optional.",
	),
	product: optionalText(
		z.string().min(1).max(120),
	).describe(
		"Match orders containing at least one item whose product name contains this text (case-insensitive). Optional.",
	),
	cursor: optionalText(
		z.string().max(200),
	).describe(
		"The next_cursor value from the previous page, to get the page after it. Omit it for the first page.",
	),
	limit: z
		.number()
		.int()
		.min(1)
		.max(LIST_ORDERS_MAX_PAGE_SIZE)
		.describe(`Orders per page, 1 to ${LIST_ORDERS_MAX_PAGE_SIZE}. Defaults to ${LIST_ORDERS_PAGE_SIZE}.`)
		.optional(),
});

export type ListOrdersInput = z.infer<typeof listOrdersInputSchema>;

export interface OrderRow {
	order_id: string;
	ordered_on: string;
	customer: string;
	customer_email: string;
	items: number;
	total: number;
}

export interface OrderPage {
	orders: OrderRow[];
	/** Opaque token for the next page, or null when this was the last page. */
	next_cursor: string | null;
}

// The cursor is the keyset position the last page ended on, base64url of a
// tiny JSON object. Opaque to clients on purpose: they pass it back untouched.
interface CursorPayload {
	d: string; // ordered_on, YYYY-MM-DD
	i: string; // order_id
}

function encodeCursor(row: OrderRow): string {
	const payload: CursorPayload = { d: row.ordered_on, i: row.order_id };
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorPayload {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch {
		// Fall through to the shape check, which reports the real problem.
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		typeof (parsed as CursorPayload).d !== "string" ||
		!(/^\d{4}-\d{2}-\d{2}$/.test((parsed as CursorPayload).d)) ||
		typeof (parsed as CursorPayload).i !== "string" ||
		(parsed as CursorPayload).i.length === 0
	) {
		throw new Error(
			"Invalid cursor. Use the next_cursor value exactly as the previous page returned it, or omit cursor to start from the first page.",
		);
	}
	return parsed as CursorPayload;
}

/**
 * One page of the caller's company's orders, newest first, advancing by a
 * keyset cursor so pages never shift or repeat when new orders arrive.
 * The org id is always the verified caller's; it is never tool input.
 */
export async function listOrders(orgId: string, input: ListOrdersInput): Promise<OrderPage> {
	const cursor = input.cursor ? decodeCursor(input.cursor) : null;
	const limit = input.limit ?? LIST_ORDERS_PAGE_SIZE;

	// Fixed SQL text; every value travels in $n parameters, numbered as they
	// are pushed so no fragment can go stale. The limit is clamped by Zod to
	// [1, 50], and one extra row is fetched only to detect a next page.
	const conds: string[] = ["o.org_id = $1"];
	const params: unknown[] = [orgId];
	const push = (value: unknown): string => {
		params.push(value);
		return `$${params.length}`;
	};

	if (input.date_from !== undefined) conds.push(`o.ordered_on >= ${push(input.date_from)}::date`);
	if (input.date_to !== undefined) conds.push(`o.ordered_on <= ${push(input.date_to)}::date`);
	if (input.customer !== undefined) {
		const pattern = push(`%${escapeLike(input.customer)}%`);
		conds.push(`(c.name ILIKE ${pattern} OR c.email ILIKE ${pattern})`);
	}
	if (input.product !== undefined) {
		const pattern = push(`%${escapeLike(input.product)}%`);
		conds.push(
			`EXISTS (
			   SELECT 1
			     FROM order_items AS pi
			     JOIN products AS pp
			       ON pp.org_id = pi.org_id AND pp.product_id = pi.product_id
			    WHERE pi.org_id = o.org_id
			      AND pi.order_id = o.order_id
			      AND pp.name ILIKE ${pattern}
			 )`,
		);
	}
	if (cursor !== null) {
		conds.push(`(o.ordered_on, o.order_id) < (${push(cursor.d)}::date, ${push(cursor.i)})`);
	}
	const limitPlaceholder = push(limit + 1);

	// One company, one transaction: row-level security reads app.tenant_id
	// from this transaction's setting (migration 0008).
	const rows = await forTenant({ orgId }, (client) =>
		client.query<{
			order_id: string;
			ordered_on: string;
			customer: string;
			customer_email: string;
			items: string | number;
			total: string | number;
		}>(
			`SELECT
			   o.order_id,
			   to_char(o.ordered_on, 'YYYY-MM-DD') AS ordered_on,
			   c.name AS customer,
			   c.email AS customer_email,
			   count(oi.*)::int AS items,
			   round(sum(oi.quantity * unit_price), 2)::float8 AS total
			 FROM orders AS o
			 JOIN customers AS c
			   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			 LEFT JOIN order_items AS oi
			   ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			 WHERE ${conds.join(" AND ")}
			 GROUP BY o.org_id, o.order_id, o.ordered_on, c.name, c.email
			 ORDER BY o.ordered_on DESC, o.order_id DESC
			 LIMIT ${limitPlaceholder}`,
			params,
		),
	).then((result) => result.rows);

	const hasMore = rows.length > limit;
	const pageRows = hasMore ? rows.slice(0, limit) : rows;
	const orders: OrderRow[] = pageRows.map((row) => ({
		order_id: row.order_id,
		ordered_on: row.ordered_on,
		customer: row.customer,
		customer_email: row.customer_email,
		items: Number(row.items),
		total: Number(row.total),
	}));

	return {
		orders,
		next_cursor: hasMore && orders.length > 0 ? encodeCursor(orders[orders.length - 1]) : null,
	};
}

// ILIKE patterns treat % and _ as wildcards; a filter value containing them
// would match things its author never meant, so they are escaped.
function escapeLike(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

const SUMMARY_BY_QUESTION: Record<"month" | "product" | "customer", SalesQuestion> = {
	month: "monthly_revenue",
	product: "top_products",
	customer: "best_customers",
};export const salesSummaryInputSchema = z.object({
	by: z
		.enum(["month", "product", "customer"])
		.describe("Group the totals by month, product or customer."),
});

export interface SalesSummary {
	by: "month" | "product" | "customer";
	title: string;
	rows: Record<string, unknown>[];
}

/**
 * Totals by month, product or customer, reusing the exact fixed queries
 * behind answer_business_question (step 05's reviewed SQL) instead of new
 * statements. Product and customer reuse the top-five-by-revenue queries.
 */
export async function getSalesSummary(orgId: string, by: "month" | "product" | "customer"): Promise<SalesSummary> {
	const question = SUMMARY_BY_QUESTION[by];
	const result = await runQuestion(question, orgId, "normalized");
	const columns = result.columns;
	return {
		by,
		title: questionInfo(question).title,
		rows: result.rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index]]))),
	};
}

// ---------------------------------------------------------------------------
// create_order: the server's first write tool.

export const createOrderInputSchema = z.object({
	order_id: optionalText(
		z.string().min(1).max(64),
	).describe(
		"The order's number when it already has one, for example a number written on a paper form. Omit it to let the server assign one. Must be unused in your company.",
	),
	ordered_on: optionalText(
		z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "ordered_on must be YYYY-MM-DD"),
	).describe(
		"The day the order was placed when it differs from today, for example a paper form filled in last week. Defaults to today.",
	),
	customer_id: z.string().min(1).max(64).describe("The customer the order is for, in your company."),
	items: z
		.array(
			z.object({
				product_id: z.string().min(1).max(64).describe("A product in your company."),
				quantity: z
					.number()
					.int()
					.min(1)
					.max(1000)
					.describe("How many units of the product the order has. At least 1."),
			}),
		)
		.min(1)
		.max(50)
		.describe("The order's product lines, each with a product and a positive quantity."),
});

export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;

/**
 * An error the tool reports back verbatim: the model or user can fix it and
 * retry (bad product id, taken order number, unknown customer). Anything
 * unexpected stays a generic error instead.
 */
export class CreateOrderError extends Error {}

export interface CreatedOrder {
	order_id: string;
	ordered_on: string;
	customer_id: string;
	items: number;
	total: number;
	created_by: string;
}

/**
 * Inserts one order and its lines in a single transaction, so a failure
 * halfway leaves nothing behind. unit_price is copied from the product's
 * current price at insert time — the deliberate step-5 exception to 3NF, so
 * a later catalog price change never rewrites this order. created_by is the
 * verified caller's user id: authorship cannot be forged and nobody can
 * create orders for someone else.
 */
export async function createOrder(
	orgId: string,
	userId: string,
	input: CreateOrderInput,
): Promise<CreatedOrder> {
	// Zod guarantees positive quantities and a non-empty item list; this check
	// catches the one thing it cannot: the same product listed twice, which
	// the primary key would reject with an error nobody could act on.
	const productIds = input.items.map((item) => item.product_id);
	if (new Set(productIds).size !== productIds.length) {
		throw new CreateOrderError("The same product appears in items more than once. List each product on one line.");
	}

	// One company, one transaction: the tenant setting is transaction-local
	// (set_config with local=true), so it dies at COMMIT/ROLLBACK and a pooled
	// connection never carries it into the next request. WITH CHECK on every
	// business table (migration 0008) rejects rows whose org_id is not the
	// caller's company, even if a bug sent the wrong value.
	return forTenant({ orgId }, async (client: DatabaseClient) => {
		const customer = await client.query<{ name: string }>(
			`SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2`,
			[orgId, input.customer_id],
		);
		if (customer.rows.length === 0) {
			throw new CreateOrderError(
				`Customer "${input.customer_id}" was not found in your company. Check the id, or list customers to find it.`,
			);
		}

		const products = await client.query<{ product_id: string; list_price: string }>(
			`SELECT product_id, list_price FROM products WHERE org_id = $1 AND product_id = ANY($2)`,
			[orgId, productIds],
		);
		const found = new Map(products.rows.map((row) => [row.product_id, row.list_price]));
		const missing = productIds.filter((id) => !found.has(id));
		if (missing.length > 0) {
			throw new CreateOrderError(
				`Product(s) not found in your company: ${missing.join(", ")}. Check the ids, or call describe_schema.`,
			);
		}

		const orderId = input.order_id ?? (await generateOrderId(client, orgId));
		const orderedOn = input.ordered_on ?? null;

		try {
			await client.query(
				`INSERT INTO orders (org_id, order_id, customer_id, ordered_on, created_by)
				 VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5)`,
				[orgId, orderId, input.customer_id, orderedOn, userId],
			);
		} catch (error) {
			// 23505 = unique_violation. The order id is the only uniqueness the
			// insert can trip, so a clean message beats a raw constraint error.
			if ((error as { code?: string }).code === "23505") {
				throw new CreateOrderError(
					`An order with id "${orderId}" already exists in your company. Choose a different order id, or list orders to check it first.`,
				);
			}
			throw error;
		}

		await client.query(
			`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			 SELECT $1, $2, item.product_id, item.quantity, product.list_price
			 FROM unnest($3::text[], $4::int[]) AS item(product_id, quantity)
			 JOIN products AS product
			   ON product.org_id = $1 AND product.product_id = item.product_id`,
			[orgId, orderId, productIds, input.items.map((item) => item.quantity)],
		);

		const totals = await client.query<{ items: string | number; total: string | number }>(
			`SELECT count(*)::int AS items, round(sum(quantity * unit_price), 2)::float8 AS total
			 FROM order_items WHERE org_id = $1 AND order_id = $2`,
			[orgId, orderId],
		);
		const day = orderedOn ?? new Date().toISOString().slice(0, 10);
		return {
			order_id: orderId,
			ordered_on: day,
			customer_id: input.customer_id,
			items: Number(totals.rows[0].items),
			total: Number(totals.rows[0].total),
			created_by: userId,
		};
	});
}

/**
 * A readable generated id: ORD- plus 8 random hex characters. Random beats a
 * counter here because computing "max + 1" races when two salespeople create
 * orders at the same moment.
 */
async function generateOrderId(client: DatabaseClient, orgId: string): Promise<string> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const candidate = `ORD-${randomBytes(4).toString("hex")}`;
		const existing = await client.query(`SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2`, [
			orgId,
			candidate,
		]);
		if (existing.rows.length === 0) return candidate;
	}
	throw new CreateOrderError("Could not assign an order id. Please try again.");
}
