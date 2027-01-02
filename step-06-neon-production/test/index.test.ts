import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import worker from "../src/index.ts";
import { createDatabaseClient } from "../src/db.ts";
import { copyDemoCompany } from "../db/seed.ts";
import { SALES_QUESTIONS } from "../src/sales.ts";
import type { SalesQuestion } from "../src/sales.ts";
import {
	addMemberToCompany,
	activateOrganization,
	browserOrigin,
	createUserWithCompany,
	createUserWithoutCompany,
	ensureAuthSchema,
	exchangeCodeForToken,
	mcpResource,
	mintAccessToken,
	pkcePair,
	REDIRECT_URI,
	registerTestClient,
} from "./oauth.ts";
import type { TestUser } from "./oauth.ts";

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id?: number;
	method?: string;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
		tools?: Array<{
			name: string;
			title?: string;
			description?: string;
			inputSchema?: Record<string, unknown>;
			outputSchema?: Record<string, unknown>;
			annotations?: Record<string, unknown>;
		}>;
	};
	error?: { code?: number; message: string; data?: Record<string, unknown> };
}

interface TableResultShape {
	columns: string[];
	rows: Array<Array<string | number | null>>;
	rowCount: number;
}

interface SchemaTableShape {
	schema: string;
	name: string;
	columns: Array<{ name: string; type: string; nullable: boolean }>;
	primaryKey: string | null;
	foreignKeys: string[];
	uniqueConstraints: string[];
	checks: string[];
}

// The access token every /mcp call carries. Set in beforeAll by running
// the real OAuth flow (see test/oauth.ts); undefined in the tests that
// deliberately call without a token.
let authToken: string | undefined;

// The signed-in user behind authToken. Their company is seeded with the
// demo sales data before the sales tool tests run.
let owner: TestUser | undefined;

function createToolCallRequest(
	id: number,
	name: string,
	argumentsValue: Record<string, unknown>,
	authorization: string | undefined = authToken,
): Request {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": "tools/call",
		"Mcp-Name": name,
	};
	if (authorization) headers.authorization = authorization;
	return new Request("https://example.com/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: {
				name,
				arguments: argumentsValue,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": {
						name: "learn-mcp-step-06-test",
						version: "1.0.0",
					},
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

function createToolsListRequest(id: number, authorization: string | undefined = authToken): Request {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": "tools/list",
	};
	if (authorization) headers.authorization = authorization;
	return new Request("https://example.com/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/list",
			params: {
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": {
						name: "learn-mcp-step-06-test",
						version: "1.0.0",
					},
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

function createMcpRequest(
	id: number,
	method: string,
	params: Record<string, unknown> = {},
	authorization: string | undefined = authToken,
): Request {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": method,
	};
	if (authorization) headers.authorization = authorization;
	const nameValue = method === "tools/call" ? params.name : undefined;
	if (typeof nameValue === "string") {
		headers["Mcp-Name"] = nameValue;
	}

	return new Request("https://example.com/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": {
						name: "learn-mcp-step-06-test",
						version: "1.0.0",
					},
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

async function readJsonRpc(response: Response): Promise<JsonRpcResponse> {
	const contentType = response.headers.get("content-type") ?? "";
	const bodyText = await response.text();

	if (contentType.includes("text/event-stream")) {
		const dataLines = bodyText
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice("data:".length).trim())
			.filter((line) => line.length > 0 && line !== "[DONE]");

		const last = dataLines.at(-1);
		if (!last) {
			throw new Error(`No JSON-RPC data event found in SSE response: ${bodyText}`);
		}
		return JSON.parse(last) as JsonRpcResponse;
	}

	return JSON.parse(bodyText) as JsonRpcResponse;
}

async function callTool(
	id: number,
	name: string,
	argumentsValue: Record<string, unknown>,
): Promise<JsonRpcResponse> {
	const response = await exports.default.fetch(createToolCallRequest(id, name, argumentsValue));
	return readJsonRpc(response);
}

function toolText(body: JsonRpcResponse): string {
	return body.result?.content?.find((part) => part.type === "text")?.text ?? "";
}

async function seedCompany(orgId: string): Promise<void> {
	const client = createDatabaseClient(env.DATABASE_URL);
	try {
		await client.connect();
		await copyDemoCompany(client, orgId);
	} finally {
		await client.end().catch(() => {
			// Connection may already be closed.
		});
	}
}

beforeAll(async () => {
	await ensureAuthSchema();
});

describe("learn-mcp-step-06 protected /mcp endpoint", () => {
	it("returns a 401 challenge with discovery info when no token is sent", async () => {
		const response = await exports.default.fetch(createMcpRequest(50, "tools/list", {}, undefined));
		expect(response.status).toBe(401);
		const challenge = response.headers.get("www-authenticate") ?? "";
		expect(challenge).toContain("Bearer");
		expect(challenge).toContain("/.well-known/oauth-protected-resource");
		const body = await readJsonRpc(response);
		expect(body.error?.code).toBe(-32000);
	});

	it("returns a 401 challenge for an invalid token", async () => {
		const response = await exports.default.fetch(
			createMcpRequest(51, "tools/list", {}, "Bearer not-a-real-token"),
		);
		expect(response.status).toBe(401);
		const challenge = response.headers.get("www-authenticate") ?? "";
		expect(challenge).toContain("invalid_token");
	});

	it("self-heals a session with no active company on the first MCP call", async () => {
		// createUserWithoutCompany now self-heals on the first MCP call
		// (the personal-company step runs for the session), so build the
		// no-company state directly: a user whose session never got an
		// active organization and whose personal company never ran.
		const user = await createUserWithoutCompany("no-org");
		// Mint the token FIRST (the token binds to the session; no MCP
		// call has happened yet, so nothing has self-healed).
		const token = await mintAccessToken(user);
		const response = await exports.default.fetch(
			createMcpRequest(52, "tools/list", {}, `Bearer ${token}`),
		);
		// The tenant resolver self-heals: the personal company is created
		// on this first call and the tool list comes back, not a refusal.
		expect(response.status).toBe(200);
		const body = await readJsonRpc(response);
		expect(body.error).toBeUndefined();
		expect(body.result?.tools?.length).toBeGreaterThan(0);
	});

	// The exact HTTP requests the /sign-in and /consent pages make, for a
	// FIRST-TIME user: authorize (no session) redirects to the sign-in page
	// with a signed query; the pages send it back as oauth_query and
	// navigate to the JSON response's url. Proves the deployed pages can
	// complete the flow Claude starts.
	it("completes the browser flow: sign-up page, consent page, token", async () => {
		// A registered client stands in for Claude (its registration is not
		// part of the browser flow under test).
		const registrar = await createUserWithCompany("registrar");
		const client = await registerTestClient(registrar);

		// A user that does not exist yet: the browser flow must create it.
		const email = `browser-${crypto.randomUUID()}@example.com`;
		const password = `Correct-Horse-1-${crypto.randomUUID()}`;

		// 1. Claude's browser opens authorize with no session: 302 to the
		// sign-in page, carrying the signed query.
		const { verifier, challenge } = await pkcePair();
		const authorizeQuery = new URLSearchParams({
			response_type: "code",
			client_id: client.clientId,
			redirect_uri: REDIRECT_URI,
			resource: await mcpResource(),
			code_challenge: challenge,
			code_challenge_method: "S256",
		});
		const authorize = await worker.fetch(
			new Request(`https://example.com/api/auth/oauth2/authorize?${authorizeQuery}`),
			env,
			{} as ExecutionContext,
		);
		expect(authorize.status).toBe(302);
		const signInUrl = new URL(authorize.headers.get("location")!, "https://example.com");
		expect(signInUrl.pathname).toBe("/sign-in");

		// 2. The sign-in page posts the credentials plus its signed query
		// (the user picks "Create account" on the first visit). A browser
		// fetch always sends its own Origin, which Better Auth's CSRF guard
		// checks on cookie-authenticated POSTs; the test mirrors that with
		// the test baseURL's origin.
		const origin = await browserOrigin();
		const signUp = await worker.fetch(
			new Request("https://example.com/api/auth/sign-up/email", {
				method: "POST",
				headers: { "content-type": "application/json", origin },
				body: JSON.stringify({
					name: "Browser Flow User",
					email,
					password,
					oauth_query: signInUrl.search.slice(1),
				}),
			}),
			env,
			{} as ExecutionContext,
		);
		const signUpText = await signUp.text();
		if (signUp.status !== 200) {
			throw new Error(`sign-up failed: ${signUp.status} ${signUpText.slice(0, 300)}`);
		}
		const signUpBody = JSON.parse(signUpText) as { redirect?: boolean; url?: string };
		expect(signUpBody.redirect).toBe(true);
		expect(typeof signUpBody.url).toBe("string");

		// 3. The url is the consent page (first-time client and user): the
		// consent page posts its own signed query back. A real browser sends
		// the session cookie automatically; the test replays the cookies the
		// sign-up response set.
		const sessionCookies = signUp.headers
			.getSetCookie()
			.map((cookie) => cookie.slice(0, cookie.indexOf(";")))
			.join("; ");
		const consentUrl = new URL(signUpBody.url!, "https://example.com");
		let callbackUrl: URL;
		if (consentUrl.pathname === "/consent") {
			const consent = await worker.fetch(
				new Request("https://example.com/api/auth/oauth2/consent", {
					method: "POST",
					headers: { "content-type": "application/json", cookie: sessionCookies, origin },
					body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
				}),
				env,
				{} as ExecutionContext,
			);
			const consentText = await consent.text();
			if (consent.status !== 200) {
				throw new Error(`consent failed: ${consent.status} ${consentText.slice(0, 300)}`);
			}
			const consentBody = JSON.parse(consentText) as { redirect?: boolean; url?: string };
			expect(consentBody.redirect).toBe(true);
			callbackUrl = new URL(consentBody.url!, "https://example.com");
		} else {
			callbackUrl = consentUrl;
		}
		expect(callbackUrl.origin).toBe("https://claude.ai");
		const code = callbackUrl.searchParams.get("code");
		expect(code).toBeTruthy();

		// 4. The client exchanges the code; the token is minted for the
		// user who just signed up in the browser.
		const token = await exchangeCodeForToken(client, code!, verifier);
		const mcpResponse = await worker.fetch(
			createMcpRequest(53, "tools/list", {}, `Bearer ${token.access_token}`),
			env,
			{} as ExecutionContext,
		);
		const mcpBody = await readJsonRpc(mcpResponse);
		expect(mcpBody.error).toBeUndefined();
	});
});

describe("learn-mcp-step-06 company membership", () => {
	it("lets an admin list company members but refuses a member with a forbidden error", async () => {
		const admin = await createUserWithCompany("admin-iso");
		const member = await createUserWithCompany("member-iso");
		await addMemberToCompany(admin, member, "member");
		// The member now works inside the admin's company; the role there
		// is "member", which is what the tool must refuse.
		await activateOrganization(member, admin.orgId);
		const adminToken = `Bearer ${await mintAccessToken(admin)}`;
		const memberToken = `Bearer ${await mintAccessToken(member)}`;

		const refused = await readJsonRpc(
			await exports.default.fetch(
				createToolCallRequest(70, "list_company_members", {}, memberToken),
			),
		);
		expect(refused.result?.isError).toBe(true);
		expect(toolText(refused)).toContain("Forbidden");

		const allowed = await readJsonRpc(
			await exports.default.fetch(
				createToolCallRequest(71, "list_company_members", {}, adminToken),
			),
		);
		expect(allowed.result?.isError).not.toBe(true);
		const content = allowed.result?.structuredContent as {
			members: Array<{ email: string; role: string }>;
			count: number;
		};
		expect(content.count).toBe(2);
		expect(new Set(content.members.map((entry) => entry.email))).toEqual(
			new Set([admin.email, member.email]),
		);
	});
});

describe("learn-mcp-step-06 schema and sales tools", () => {
	beforeAll(async () => {
		owner = await createUserWithCompany("owner");
		authToken = `Bearer ${await mintAccessToken(owner)}`;
		await seedCompany(owner.orgId);
	});

	it("publishes output schemas, tight input schemas and read-only annotations", async () => {
		const response = await exports.default.fetch(createToolsListRequest(300));
		const body = await readJsonRpc(response);

		expect(body.error).toBeUndefined();
		const tools = body.result?.tools ?? [];
		const byName = new Map(tools.map((tool) => [tool.name, tool]));

		expect([...byName.keys()].sort()).toEqual([
			"answer_business_question",
			"compare_designs",
			"create_order",
			"describe_schema",
			"get_sales_summary",
			"list_company_members",
			"list_orders",
		]);

		for (const tool of tools) {
			expect(tool.description?.length).toBeGreaterThan(20);
			expect(tool.inputSchema).toBeDefined();
			expect(tool.outputSchema).toBeDefined();
			// create_order is the server's one write tool; everything else reads.
			if (tool.name === "create_order") {
				expect(tool.annotations).toMatchObject({
					readOnlyHint: false,
					destructiveHint: false,
					idempotentHint: false,
				});
			} else {
				expect(tool.annotations).toMatchObject({
					readOnlyHint: true,
					destructiveHint: false,
				});
			}
		}

		const answerInput = byName.get("answer_business_question")?.inputSchema as {
			properties?: Record<string, { enum?: string[] }>;
			required?: string[];
		};
		expect(Object.keys(answerInput.properties ?? {})).toEqual(["question"]);
		expect(answerInput.properties?.question?.enum).toEqual([...SALES_QUESTIONS]);
		expect(answerInput.required).toEqual(["question"]);

		const compareInput = byName.get("compare_designs")?.inputSchema as {
			properties?: Record<string, unknown>;
		};
		expect(Object.keys(compareInput.properties ?? {})).toEqual(["question"]);

		const describeInput = byName.get("describe_schema")?.inputSchema as {
			properties?: Record<string, unknown>;
		};
		expect(Object.keys(describeInput.properties ?? {})).toEqual([]);

		const answerOutput = byName.get("answer_business_question")?.outputSchema as {
			properties?: Record<string, unknown>;
		};
		expect(Object.keys(answerOutput.properties ?? {}).sort()).toEqual([
			"question",
			"result",
			"title",
		]);
	});

	it("describes the normalized and staging tables, keys and constraints without returning rows", async () => {
		const body = await callTool(301, "describe_schema", {});
		expect(body.result?.isError).not.toBe(true);
		const content = body.result?.structuredContent as { tables: SchemaTableShape[] };
		const tableNames = content.tables.map((table) => `${table.schema}.${table.name}`).sort();
		expect(tableNames).toEqual([
			"public.categories",
			"public.customers",
			"public.order_items",
			"public.orders",
			"public.products",
			"staging.flat_sales",
			"staging.sales_lines_1nf",
		]);

		const customers = content.tables.find((table) => table.name === "customers")!;
		expect(customers.columns.map((column) => column.name)).toEqual(
			expect.arrayContaining(["org_id", "customer_id", "name", "email", "city"]),
		);
		expect(customers.primaryKey).toContain("org_id");
		expect(customers.primaryKey).toContain("customer_id");
		expect(customers.uniqueConstraints.join(" ")).toContain("email");

		const products = content.tables.find((table) => table.name === "products")!;
		expect(products.columns.map((column) => column.name)).not.toContain("category");
		expect(products.foreignKeys.join(" ")).toContain("categories");

		const orderItems = content.tables.find((table) => table.name === "order_items")!;
		expect(orderItems.columns.map((column) => column.name)).toContain("unit_price");
		expect(orderItems.foreignKeys).toHaveLength(2);
		expect(orderItems.checks.join(" ")).toContain("quantity");

		const flatSales = content.tables.find((table) => table.name === "flat_sales")!;
		expect(flatSales.schema).toBe("staging");
		expect(flatSales.primaryKey).toContain("sheet_row_no");

		expect(toolText(body)).toContain("public.customers");
		expect(toolText(body)).toContain("staging.flat_sales");
	});

	const expectedAnswers: Record<
		SalesQuestion,
		{
			rowCount: number;
			firstRow?: Array<string | number | null>;
			lastRow?: Array<string | number | null>;
		}
	> = {
		monthly_revenue: {
			rowCount: 12,
			firstRow: ["2026-01", 3, 509],
			lastRow: ["2026-12", 4, 961.4],
		},
		top_products: {
			rowCount: 5,
			firstRow: ["House Blend Coffee 1kg", 2388, 127],
			lastRow: ["Decaf Roast 500g", 490, 40],
		},
		best_customers: {
			rowCount: 5,
			firstRow: ["Sunrise Office Catering", "orders@sunriseoffice.example", 5, 1536.65],
			lastRow: ["Maple Street Cafe", "orders@maplestreet.example", 4, 671.6],
		},
		revenue_by_category: {
			rowCount: 5,
			firstRow: ["Coffee", 3967, 211],
			lastRow: ["Equipment", 678, 30],
		},
		orders_per_month: {
			rowCount: 12,
			firstRow: ["2026-01", 3, 169.67],
			lastRow: ["2026-12", 4, 240.35],
		},
		average_order_value: {
			rowCount: 1,
			firstRow: [40, 7547.1, 188.68],
		},
		customers_by_city: {
			rowCount: 9,
			firstRow: ["Seattle", 2],
			lastRow: ["Tampa", 1],
		},
		revenue_by_city: {
			rowCount: 9,
			firstRow: ["Austin", 1536.65, 5],
			lastRow: ["Minneapolis", 386.9, 3],
		},
		returning_customers: {
			rowCount: 10,
			firstRow: ["Sunrise Office Catering", "orders@sunriseoffice.example", 5, 1536.65],
			lastRow: ["Northside Bookshop Cafe", "cafe@northsidebooks.example", 3, 386.9],
		},
		top_month: {
			rowCount: 1,
			firstRow: ["2026-12", 961.4],
		},
	};

	for (const question of SALES_QUESTIONS) {
		it(`answers the ${question} question from the signed-in company's data`, async () => {
			const body = await callTool(310, "answer_business_question", { question });
			expect(body.error).toBeUndefined();
			expect(body.result?.isError).not.toBe(true);

			const content = body.result?.structuredContent as {
				question: string;
				title: string;
				result: TableResultShape;
			};
			expect(content.question).toBe(question);
			expect(content.title.length).toBeGreaterThan(0);

			const expected = expectedAnswers[question];
			expect(content.result.rowCount).toBe(expected.rowCount);
			expect(content.result.rows).toHaveLength(expected.rowCount);
			if (expected.firstRow) expect(content.result.rows[0]).toEqual(expected.firstRow);
			if (expected.lastRow) expect(content.result.rows.at(-1)).toEqual(expected.lastRow);
			expect(toolText(body)).toContain(content.title);
		});
	}

	it("rejects an unknown question name for answer_business_question", async () => {
		const body = await callTool(330, "answer_business_question", { question: "drop_all_tables" });
		expect(body.result?.isError).toBe(true);
		expect(toolText(body)).toContain("answer_business_question");
	});

	it("rejects an unknown question name for compare_designs", async () => {
		const body = await callTool(331, "compare_designs", {
			question: "SELECT * FROM customers",
		});
		expect(body.result?.isError).toBe(true);
		expect(toolText(body)).toContain("compare_designs");
	});

	it("ignores extra arguments such as raw SQL and still runs the fixed query", async () => {
		const body = await callTool(332, "answer_business_question", {
			question: "top_month",
			sql: "DROP TABLE customers",
		});
		expect(body.result?.isError).not.toBe(true);
		const content = body.result?.structuredContent as { result: TableResultShape };
		expect(content.result.rows).toEqual([["2026-12", 961.4]]);
	});

	it("compares the normalized tables with the flat sheet and reports the flat-sheet anomalies", async () => {
		const body = await callTool(340, "compare_designs", { question: "revenue_by_city" });
		expect(body.result?.isError).not.toBe(true);
		const content = body.result?.structuredContent as {
			question: string;
			matches: boolean;
			differences: string[];
			anomalies: Array<{ name: string; detail: string }>;
			normalized: TableResultShape;
			flat: TableResultShape;
		};
		expect(content.question).toBe("revenue_by_city");
		expect(content.matches).toBe(false);
		expect(content.normalized.rowCount).toBe(9);
		expect(content.flat.rowCount).toBe(10);
		expect(content.normalized.rows).toContainEqual(["Seattle", 1223.2, 8]);
		expect(content.flat.rows).toContainEqual(["Seattle", 984.8, 6]);
		expect(content.flat.rows).toContainEqual(["Portland", 238.4, 2]);
		expect(content.differences.join("\n")).toContain("disagree");

		const names = content.anomalies.map((anomaly) => anomaly.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"repeating_groups",
				"customer_city_conflict",
				"product_price_change",
			]),
		);
		const details = content.anomalies.map((anomaly) => anomaly.detail).join("\n");
		expect(details).toContain("77 rows for 80 order lines");
		expect(details).toContain("Maple Street Cafe");
		expect(details).toContain("Portland, Seattle");
		expect(details).toContain("House Blend Coffee 1kg");
		expect(details).toContain("18.5 to 19.05");
	});

	it("reports matching rows when the flat sheet gives the same answer", async () => {
		const body = await callTool(341, "compare_designs", { question: "monthly_revenue" });
		expect(body.result?.isError).not.toBe(true);
		const content = body.result?.structuredContent as {
			matches: boolean;
			differences: string[];
			normalized: TableResultShape;
			flat: TableResultShape;
		};
		expect(content.matches).toBe(true);
		expect(content.normalized.rows).toHaveLength(12);
		expect(content.normalized.rows).toEqual(content.flat.rows);
		expect(content.differences).toEqual(["Both designs produced the same rows for this question."]);
	});

	it("shows the extra Portland customer city in the flat design for customers_by_city", async () => {
		const body = await callTool(342, "compare_designs", { question: "customers_by_city" });
		expect(body.result?.isError).not.toBe(true);
		const content = body.result?.structuredContent as {
			matches: boolean;
			normalized: TableResultShape;
			flat: TableResultShape;
		};
		expect(content.matches).toBe(false);
		expect(content.normalized.rows).toContainEqual(["Seattle", 2]);
		expect(content.normalized.rows).not.toContainEqual(["Portland", 1]);
		expect(content.flat.rows).toContainEqual(["Portland", 1]);
	});

	it("keeps one company's sales data invisible to another company", async () => {
		const other = await createUserWithCompany("sales-other");
		const otherToken = `Bearer ${await mintAccessToken(other)}`;

		const topResponse = await exports.default.fetch(
			createToolCallRequest(350, "answer_business_question", { question: "top_products" }, otherToken),
		);
		const topBody = await readJsonRpc(topResponse);
		expect(topBody.result?.isError).not.toBe(true);
		const topContent = topBody.result?.structuredContent as { result: TableResultShape };
		expect(topContent.result.rowCount).toBe(0);
		expect(topContent.result.rows).toEqual([]);

		const compareResponse = await exports.default.fetch(
			createToolCallRequest(351, "compare_designs", { question: "customers_by_city" }, otherToken),
		);
		const compareBody = await readJsonRpc(compareResponse);
		expect(compareBody.result?.isError).not.toBe(true);
		const compareContent = compareBody.result?.structuredContent as {
			matches: boolean;
			anomalies: unknown[];
			normalized: TableResultShape;
			flat: TableResultShape;
		};
		expect(compareContent.matches).toBe(true);
		expect(compareContent.anomalies).toEqual([]);
		expect(compareContent.normalized.rows).toEqual([]);
		expect(compareContent.flat.rows).toEqual([]);
	});

	it("returns a recoverable error when the database is not configured", async () => {
		const envRecord = env as unknown as Record<string, unknown>;
		const originalDatabaseUrl = envRecord.DATABASE_URL;
		const originalHyperdrive = envRecord.HYPERDRIVE;
		envRecord.DATABASE_URL = "";
		// Clear the Hyperdrive stand-in too: step 06 resolves the connection
		// from HYPERDRIVE first, so only clearing DATABASE_URL would prove
		// nothing.
		envRecord.HYPERDRIVE = undefined;
		try {
			const body = await callTool(360, "describe_schema", {});
			expect(body.result?.isError).toBe(true);
			expect(toolText(body)).toContain("Could not describe the database schema");
		} finally {
			envRecord.DATABASE_URL = originalDatabaseUrl;
			envRecord.HYPERDRIVE = originalHyperdrive;
		}
	});
});
