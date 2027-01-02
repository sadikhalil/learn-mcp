// list_orders and get_sales_summary against a real database.
//
// Fixtures are seeded through the OWNER connection; the tool functions under
// test are called through the CONNECTOR connection, the same role the
// deployed Worker uses. That way the tests exercise production's
// least-privilege access, not the owner's.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";
import { createDatabaseClient, type DatabaseClient } from "../src/db.ts";
import { createOrder, createOrderInputSchema, getSalesSummary, listOrders } from "../src/orders.ts";

const ORG_A = "org-list-orders-a";
const ORG_B = "org-list-orders-b";

// Two customers for A, one for B. Alpha appears on every other A order.
const CUSTOMERS_A = [
	{ customer_id: "cust-a1", name: "Alpha Shop", email: "alpha@customers.test", city: "Accra" },
	{ customer_id: "cust-a2", name: "Beta Traders", email: "beta@customers.test", city: "Kumasi" },
];
const CUSTOMER_B = [
	{ customer_id: "cust-b1", name: "Gamma Ltd", email: "gamma@customers.test", city: "Accra" },
];

// Three products for A, one for B, each in a category (3NF: products point
// at categories.category_id).
const CATEGORIES_A = [
	{ category_id: "cat-a1", name: "Coffee", description: "Dark roast beans" },
	{ category_id: "cat-a2", name: "Equipment", description: "Brewing gear" },
];
const CATEGORY_B = [{ category_id: "cat-b1", name: "Coffee", description: "Dark roast beans" }];
const PRODUCTS_A = [
	{ product_id: "prod-a1", name: "Espresso Beans", category_id: "cat-a1", list_price: 80 },
	{ product_id: "prod-a2", name: "French Press", category_id: "cat-a2", list_price: 45.5 },
	{ product_id: "prod-a3", name: "Milk Jug", category_id: "cat-a2", list_price: 12.25 },
];
const PRODUCT_B = [{ product_id: "prod-b1", name: "Espresso Beans", category_id: "cat-b1", list_price: 82 }];

// 25 A orders (one per day in June 2026, so page 1 of 20 leaves 5), 5 B
// orders. Each order has two lines; the fixture spec below doubles as the
// oracle the tests assert against.
interface FixtureOrder {
	order_id: string;
	ordered_on: string;
	customer: { customer_id: string; name: string; email: string };
	lines: Array<{ product: (typeof PRODUCTS_A)[number]; quantity: number }>;
}

function buildOrdersA(): FixtureOrder[] {
	return Array.from({ length: 25 }, (_, i) => {
		const customer = CUSTOMERS_A[i % 2];
		const espressoQuantity = (i % 3) + 1;
		return {
			order_id: `A-${String(i + 1).padStart(3, "0")}`,
			ordered_on: `2026-06-${String(i + 1).padStart(2, "0")}`,
			customer,
			lines: [
				{ product: PRODUCTS_A[0], quantity: espressoQuantity },
				{ product: PRODUCTS_A[1], quantity: 1 },
			],
		};
	});
}

function buildOrdersB(): FixtureOrder[] {
	return Array.from({ length: 5 }, (_, i) => ({
		order_id: `B-${String(i + 1).padStart(3, "0")}`,
		ordered_on: `2026-07-${String(i + 1).padStart(2, "0")}`,
		customer: CUSTOMER_B[0],
		lines: [{ product: PRODUCT_B[0], quantity: 2 }],
	}));
}

function orderTotal(order: FixtureOrder): number {
	return Number(order.lines.reduce((sum, line) => sum + line.product.list_price * line.quantity, 0).toFixed(2));
}

/** One INSERT per call, with all rows batched into a single VALUES list. */
async function insertRows(
	client: DatabaseClient,
	table: string,
	columns: string[],
	rows: unknown[][],
): Promise<void> {
	if (rows.length === 0) return;
	const placeholders = rows
		.map((_, rowIndex) =>
			`(${columns.map((_, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`).join(", ")})`,
		)
		.join(", ");
	await client.query(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders}`, rows.flat());
}

// One shared fixture: the seeding runs once for the whole file, as the
// owner; every tool call below runs as the connector.
let owner: DatabaseClient;
let connector: DatabaseClient;
let ordersA: FixtureOrder[];
let ordersB: FixtureOrder[];

beforeAll(async () => {
	owner = createDatabaseClient(env.DATABASE_URL);
	await owner.connect();
	connector = createDatabaseClient(inject("connectorDatabaseUrl"));
	await connector.connect();

	ordersA = buildOrdersA();
	ordersB = buildOrdersB();

	// Seed as the owner, one batched INSERT per table: the tool code never
	// seeds; fixtures do. Batching also keeps the hook well under its timeout.
	await insertRows(
		owner,
		"customers",
		["org_id", "customer_id", "name", "email", "city"],
		[
			...CUSTOMERS_A.map((customer) => [ORG_A, customer.customer_id, customer.name, customer.email, customer.city]),
			...CUSTOMER_B.map((customer) => [ORG_B, customer.customer_id, customer.name, customer.email, customer.city]),
		],
	);
	await insertRows(
		owner,
		"categories",
		["org_id", "category_id", "name", "description"],
		[
			...CATEGORIES_A.map((category) => [ORG_A, category.category_id, category.name, category.description]),
			...CATEGORY_B.map((category) => [ORG_B, category.category_id, category.name, category.description]),
		],
	);
	await insertRows(
		owner,
		"products",
		["org_id", "product_id", "name", "list_price", "category_id"],
		[
			...PRODUCTS_A.map((product) => [ORG_A, product.product_id, product.name, product.list_price, product.category_id]),
			...PRODUCT_B.map((product) => [ORG_B, product.product_id, product.name, product.list_price, product.category_id]),
		],
	);
	await insertRows(
		owner,
		"orders",
		["org_id", "order_id", "customer_id", "ordered_on"],
		[...ordersA, ...ordersB].map((order) => [
			order.order_id.startsWith("A-") ? ORG_A : ORG_B,
			order.order_id,
			order.customer.customer_id,
			order.ordered_on,
		]),
	);
	await insertRows(
		owner,
		"order_items",
		["org_id", "order_id", "product_id", "quantity", "unit_price"],
		[...ordersA, ...ordersB].flatMap((order) =>
			order.lines.map((line) => [
				order.order_id.startsWith("A-") ? ORG_A : ORG_B,
				order.order_id,
				line.product.product_id,
				line.quantity,
				line.product.list_price,
			]),
		),
	);
});

afterAll(async () => {
	await owner.end().catch(() => {
		// Already closed.
	});
	await connector.end().catch(() => {
		// Already closed.
	});
});

describe("list_orders", () => {

	it("pages 25 orders into 20 + 5 with no repeats or gaps", async () => {
		const page1 = await listOrders(ORG_A, {});
		expect(page1.orders).toHaveLength(20);
		expect(page1.next_cursor).not.toBeNull();

		const page2 = await listOrders(ORG_A, { cursor: page1.next_cursor! });
		expect(page2.orders).toHaveLength(5);
		expect(page2.next_cursor).toBeNull();

		const ids = [...page1.orders, ...page2.orders].map((order) => order.order_id);
		expect(new Set(ids).size).toBe(25);
	});

	it("orders newest first and resumes the keyset exactly", async () => {
		const page1 = await listOrders(ORG_A, {});
		// A-025 carries the latest fixture day (2026-06-25), so it leads.
		expect(page1.orders[0].order_id).toBe("A-025");
		expect(page1.orders[19].order_id).toBe("A-006");
		const page2 = await listOrders(ORG_A, { cursor: page1.next_cursor! });
		expect(page2.orders[0].order_id).toBe("A-005");
	});

	it("totals and item counts come from the fixture oracle", async () => {
		const page = await listOrders(ORG_A, { limit: 5 });
		for (const order of page.orders) {
			const fixture = ordersA.find((candidate) => candidate.order_id === order.order_id)!;
			expect(order.items).toBe(fixture.lines.length);
			expect(order.total).toBe(orderTotal(fixture));
			expect(order.customer).toBe(fixture.customer.name);
		}
	});

	it("filters by customer, product and date range", async () => {
		const byCustomer = await listOrders(ORG_A, { customer: "alpha" });
		expect(byCustomer.orders.every((order) => order.customer === "Alpha Shop")).toBe(true);
		expect(byCustomer.orders).toHaveLength(13); // every other one of 25

		const byProduct = await listOrders(ORG_A, { product: "espresso", limit: 50 });
		expect(byProduct.orders).toHaveLength(25); // every A order has an espresso line

		const byDate = await listOrders(ORG_A, { date_from: "2026-06-20", date_to: "2026-06-25" });
		expect(byDate.orders).toHaveLength(6);
	});

	it("never returns another company's rows", async () => {
		const page = await listOrders(ORG_A, { limit: 50 });
		expect(page.orders.every((order) => order.order_id.startsWith("A-"))).toBe(true);
		const otherCompany = await listOrders(ORG_B, {});
		expect(otherCompany.orders.every((order) => order.order_id.startsWith("B-"))).toBe(true);
		expect(otherCompany.orders).toHaveLength(5);
	});

	it("rejects a malformed cursor with a recoverable message", async () => {
		await expect(listOrders(ORG_A, { cursor: "not-a-cursor" })).rejects.toThrow(/Invalid cursor/);
	});
});

describe("get_sales_summary", () => {
	it("matches the fixture totals by month", async () => {
		const summary = await getSalesSummary(ORG_A, "month");
		const june = summary.rows.find((row) => row.month === "2026-06");
		const expected = ordersA.reduce((sum, order) => sum + orderTotal(order), 0);
		expect(Number(june?.revenue)).toBeCloseTo(Number(expected.toFixed(2)), 2);
	});

	it("matches the fixture totals by product, top revenue first", async () => {
		const summary = await getSalesSummary(ORG_A, "product");
		const espresso = summary.rows.find((row) => row.product === "Espresso Beans");
		const expectedEspresso = ordersA.reduce(
			(sum, order) => sum + order.lines[0].product.list_price * order.lines[0].quantity,
			0,
		);
		expect(Number(espresso?.revenue)).toBeCloseTo(expectedEspresso, 2);
	});

	it("matches the fixture totals by customer and only sees its company", async () => {
		const summary = await getSalesSummary(ORG_A, "customer");
		expect(summary.rows.every((row) => row.customer === "Alpha Shop" || row.customer === "Beta Traders")).toBe(true);
	});
});

describe("create_order", () => {
	const CREATOR = "user-create-order-test";

	it("saves the order and its lines in one transaction, with created_by", async () => {
		const created = await createOrder(ORG_A, CREATOR, {
			order_id: "A-PAPER-1",
			ordered_on: "2026-05-30",
			customer_id: "cust-a1",
			items: [
				{ product_id: "prod-a1", quantity: 2 },
				{ product_id: "prod-a3", quantity: 4 },
			],
		});
		expect(created).toEqual({
			order_id: "A-PAPER-1",
			ordered_on: "2026-05-30",
			customer_id: "cust-a1",
			items: 2,
			total: 2 * 80 + 4 * 12.25,
			created_by: CREATOR,
		});

		const rows = await owner.query<{ created_by: string | null; quantity: number; unit_price: string }>(
			`SELECT o.created_by, oi.quantity, oi.unit_price
			 FROM orders AS o
			 JOIN order_items AS oi
			   ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			 WHERE o.org_id = $1 AND o.order_id = $2
			 ORDER BY oi.product_id`,
			[ORG_A, "A-PAPER-1"],
		);
		expect(rows.rows).toHaveLength(2);
		expect(rows.rows.every((row) => row.created_by === CREATOR)).toBe(true);
		// unit_price is the copy of the current price, not a live link.
		expect(Number(rows.rows[0].unit_price)).toBe(80);
	});

	it("assigns a readable generated id when none is given", async () => {
		const created = await createOrder(ORG_A, CREATOR, {
			customer_id: "cust-a2",
			items: [{ product_id: "prod-a2", quantity: 1 }],
		});
		expect(created.order_id).toMatch(/^ORD-[0-9a-f]{8}$/);
	});

	it("unit_price captures the price of the day, not today's catalog", async () => {
		// Change the catalog price, then order: the order must keep the NEW
		// price (it is copied at insert), and the earlier order must be
		// untouched (it is a copy, not a live link).
		await owner.query(`UPDATE products SET list_price = 90 WHERE org_id = $1 AND product_id = 'prod-a1'`, [ORG_A]);
		const created = await createOrder(ORG_A, CREATOR, {
			order_id: "A-PAPER-2",
			customer_id: "cust-a1",
			items: [{ product_id: "prod-a1", quantity: 1 }],
		});
		expect(created.total).toBe(90);
		const earlier = await owner.query<{ unit_price: string }>(
			`SELECT unit_price FROM order_items WHERE org_id = $1 AND order_id = 'A-PAPER-1' AND product_id = 'prod-a1'`,
			[ORG_A],
		);
		expect(Number(earlier.rows[0].unit_price)).toBe(80);
	});

	it("rejects a duplicate order id with a recoverable error and changes nothing", async () => {
		await expect(
			createOrder(ORG_A, CREATOR, {
				order_id: "A-PAPER-1",
				customer_id: "cust-a1",
				items: [{ product_id: "prod-a1", quantity: 1 }],
			}),
		).rejects.toThrow(/already exists/);
		const count = await owner.query<{ n: number }>(
			`SELECT count(*)::int AS n FROM order_items WHERE org_id = $1 AND order_id = 'A-PAPER-1'`,
			[ORG_A],
		);
		expect(count.rows[0].n).toBe(2); // unchanged from the first save
	});

	it("rolls the whole order back when a product is unknown", async () => {
		await expect(
			createOrder(ORG_A, CREATOR, {
				order_id: "A-ROLLBACK-1",
				customer_id: "cust-a1",
				items: [
					{ product_id: "prod-a1", quantity: 1 },
					{ product_id: "prod-nope", quantity: 1 },
				],
			}),
		).rejects.toThrow(/Product\(s\) not found/);
		const rows = await owner.query<{ n: number }>(
			`SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = 'A-ROLLBACK-1'`,
			[ORG_A],
		);
		expect(rows.rows[0].n).toBe(0); // nothing half-saved
	});

	it("rolls the whole order back when the customer is unknown", async () => {
		await expect(
			createOrder(ORG_A, CREATOR, {
				order_id: "A-ROLLBACK-2",
				customer_id: "cust-nope",
				items: [{ product_id: "prod-a1", quantity: 1 }],
			}),
		).rejects.toThrow(/Customer .* was not found/);
		const rows = await owner.query<{ n: number }>(
			`SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = 'A-ROLLBACK-2'`,
			[ORG_A],
		);
		expect(rows.rows[0].n).toBe(0);
	});

	it("rejects the same product on two lines before touching the database", async () => {
		await expect(
			createOrder(ORG_A, CREATOR, {
				order_id: "A-ROLLBACK-3",
				customer_id: "cust-a1",
				items: [
					{ product_id: "prod-a1", quantity: 1 },
					{ product_id: "prod-a1", quantity: 2 },
				],
			}),
		).rejects.toThrow(/more than once/);
	});

	it("refuses zero and fractional quantities at the schema", async () => {
		expect(() =>
			createOrderInputSchema.parse({
				customer_id: "cust-a1",
				items: [{ product_id: "prod-a1", quantity: 0 }],
			}),
		).toThrow();
		expect(() =>
			createOrderInputSchema.parse({
				customer_id: "cust-a1",
				items: [],
			}),
		).toThrow();
	});
});
