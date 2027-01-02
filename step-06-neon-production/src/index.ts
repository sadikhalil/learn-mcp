import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
	getTenantContext,
	handleAuthRequest,
	listCompanyMembers,
	requireTenant,
	serveProtectedMcp,
} from "./auth";
import { compareDesigns, formatRow, questionInfo, runQuestion, salesQuestionSchema } from "./sales";
import {
	createOrder,
	CreateOrderError,
	createOrderInputSchema,
	getSalesSummary,
	listOrders,
	salesSummaryInputSchema,
	listOrdersInputSchema,
} from "./orders";
import { describeSchema, formatSchemaSummary } from "./schema-info";
import type { TableResult } from "./db";

const cellSchema = z.union([z.string(), z.number(), z.null()]);

const tableResultSchema = z.object({
	columns: z.array(z.string()).describe("The result column names, in order."),
	rows: z
		.array(z.array(cellSchema))
		.describe("The result rows; each row has one value per column in the same order as columns."),
	rowCount: z.number().int().describe("The number of rows returned."),
});

const orderRowSchema = z.object({
	order_id: z.string().describe("The order's identifier, as stored for the company."),
	ordered_on: z.string().describe("The day the order was placed, YYYY-MM-DD."),
	customer: z.string().describe("The customer's name."),
	customer_email: z.string().describe("The customer's email address."),
	items: z.number().int().describe("How many product lines the order has."),
	total: z.number().describe("The order total: sum of quantity times the unit price each line paid."),
});

const listOrdersOutputSchema = z.object({
	orders: z.array(orderRowSchema).describe("One page of the company's orders, newest first."),
	next_cursor: z
		.union([z.string(), z.null()])
		.describe(
			"Pass this as cursor on the next call to get the page after this one; null means this was the last page.",
		),
});

const salesSummaryOutputSchema = z.object({
	by: salesSummaryInputSchema.shape.by.describe("What the totals are grouped by."),
	title: z.string().describe("A human-readable title for the summary."),
	rows: z
		.array(z.record(z.string(), cellSchema))
		.describe("The summary rows: one row per month, product or customer."),
});

const createdOrderSchema = z.object({
	order_id: z.string().describe("The new order's identifier."),
	ordered_on: z.string().describe("The day the order was placed, YYYY-MM-DD."),
	customer_id: z.string().describe("The customer the order belongs to."),
	items: z.number().int().describe("How many product lines were saved."),
	total: z.number().describe("The order total, using each product's current price as unit_price."),
	created_by: z.string().describe("The signed-in user who created the order (recorded automatically)."),
});

const createOrderOutputSchema = z.object({
	order: createdOrderSchema.describe("The order as saved."),
});

const schemaColumnSchema = z.object({
	name: z.string().describe("The column name."),
	type: z.string().describe("The Postgres data type, including length or precision when it has one."),
	nullable: z.boolean().describe("True when the column accepts NULL."),
});

const schemaTableSchema = z.object({
	schema: z.string().describe("The Postgres schema, public or staging."),
	name: z.string().describe("The table name."),
	columns: z.array(schemaColumnSchema).describe("The table's columns in table order."),
	primaryKey: z.union([z.string().describe("The primary key definition."), z.null().describe("This table has no primary key.")]),
	foreignKeys: z.array(z.string()).describe("Foreign key definitions."),
	uniqueConstraints: z.array(z.string()).describe("Unique constraint definitions."),
	checks: z.array(z.string()).describe("CHECK constraint definitions."),
});

const describeSchemaOutputSchema = z.object({
	tables: z.array(schemaTableSchema).describe("The tables in the public and staging schemas."),
});

const answerBusinessQuestionInputSchema = z.object({
	question: salesQuestionSchema.describe(
		"The business question to answer. Choose one of the ten named questions; the tool runs a fixed query for the chosen name and never accepts SQL text.",
	),
});

const answerBusinessQuestionOutputSchema = z.object({
	question: salesQuestionSchema.describe("The question name that was answered."),
	title: z.string().describe("A human-readable title for the question."),
	result: tableResultSchema.describe("The query result."),
});

const compareDesignsInputSchema = z.object({
	question: salesQuestionSchema.describe(
		"The business question to run against both the normalized tables and the flat staging sheet.",
	),
});

const compareDesignsOutputSchema = z.object({
	question: salesQuestionSchema.describe("The question name that was compared."),
	title: z.string().describe("A human-readable title for the question."),
	matches: z.boolean().describe("True when the normalized tables and the flat sheet returned the same rows."),
	differences: z.array(z.string()).describe("Plain-language differences between the two results."),
	anomalies: z
		.array(
			z.object({
				name: z.string().describe("A short anomaly name."),
				detail: z.string().describe("What goes wrong in the flat design."),
			}),
		)
		.describe("Anomalies of the flat design for this company."),
	normalized: tableResultSchema.describe("The result from the normalized tables."),
	flat: tableResultSchema.describe("The result from the flat staging sheet."),
});

const companyMemberSchema = z.object({
	userId: z.string().describe("The member's user ID."),
	name: z.string().describe("The member's name."),
	email: z.string().describe("The member's email address."),
	role: z.string().describe("The member's role in the company, such as admin or member."),
});

const listCompanyMembersOutputSchema = z.object({
	members: z.array(companyMemberSchema).describe("The company's members, ordered by role then name."),
	count: z.number().int().describe("The number of members returned."),
});

function toolError(message: string) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: message }],
	};
}

function formatTableText(result: TableResult): string {
	if (result.rowCount === 0) return "No rows matched.";
	const lines = [result.columns.join(" | ")];
	for (const row of result.rows) {
		lines.push(formatRow(result.columns, row));
	}
	return lines.join("\n");
}

/**
 * Builds a fresh MCP server for each request.
 * Request-specific data must never be stored in module scope.
 */
function createServer(input: { requestInfo?: Request } = {}): McpServer {
	// Who is calling: resolved from the verified token before the MCP
	// handler ran, keyed by the request itself. Never from a tool
	// argument. Every tool below acts for `caller` only.
	const caller = requireTenant(getTenantContext(input.requestInfo));
	const server = new McpServer({
		name: "learn-mcp-step-06",
		version: "1.0.0",
	});

	server.registerTool(
		"describe_schema",
		{
			title: "Describe schema",
			description:
				"Describe the sales database schema: tables in the public and staging schemas with their columns, data types, primary keys, foreign keys, unique constraints and CHECK constraints. Use this when the user asks how the data is structured, what tables or columns exist, how the tables relate, or why a design satisfies normal forms. Returns schema only, no business rows.",
			inputSchema: z.object({}),
			outputSchema: describeSchemaOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			try {
				const tables = await describeSchema();
				const text = formatSchemaSummary(tables);
				return {
					content: [{ type: "text", text }],
					structuredContent: { tables },
				};
			} catch (error) {
				console.error(
					"describe_schema failed:",
					error instanceof Error ? error.message : String(error),
				);
				return toolError("Could not describe the database schema right now. Please try again.");
			}
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer business question",
			description:
				"Answer one of ten named business questions about the caller's company sales data: monthly_revenue, top_products, best_customers, revenue_by_category, orders_per_month, average_order_value, customers_by_city, revenue_by_city, returning_customers or top_month. Choose the closest question name; the tool runs a fixed, parameterized query scoped to the signed-in user's company. Never accepts raw SQL. Use this for revenue, product, customer, category, monthly or city sales questions.",
			inputSchema: answerBusinessQuestionInputSchema,
			outputSchema: answerBusinessQuestionOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question }) => {
			try {
				const result = await runQuestion(question, caller.orgId, "normalized");
				const { title } = questionInfo(question);
				const text = `${title} for your company:\n${formatTableText(result)}`;
				return {
					content: [{ type: "text", text }],
					structuredContent: { question, title, result },
				};
			} catch (error) {
				console.error(
					"answer_business_question failed:",
					error instanceof Error ? error.message : String(error),
				);
				return toolError(
					`Could not answer the "${question}" question right now. Try again, or call describe_schema to check the database is ready.`,
				);
			}
		},
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare designs",
			description:
				"Run one of the ten named business questions against both the normalized 3NF tables and the messy flat staging.flat_sales sheet, then report whether they match and which anomalies the flat design causes (duplicated groups, a customer recorded in two cities, a product with changing prices). Use this when the user asks why normalization matters, how the old spreadsheet gives different answers, or asks to compare the flat and normalized designs.",
			inputSchema: compareDesignsInputSchema,
			outputSchema: compareDesignsOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question }) => {
			try {
				const comparison = await compareDesigns(question, caller.orgId);
				const { title } = questionInfo(question);
				const lines = [
					`${title}: normalized tables vs flat sheet`,
					"",
					"Normalized tables:",
					formatTableText(comparison.normalized),
					"",
					"Flat sheet:",
					formatTableText(comparison.flat),
					"",
					"Differences:",
					...comparison.differences.map((line) => `- ${line}`),
				];
				if (comparison.anomalies.length === 0) {
					lines.push("", "Flat-sheet anomalies: none found for your company.");
				} else {
					lines.push("", "Flat-sheet anomalies:");
					for (const anomaly of comparison.anomalies) {
						lines.push(`- ${anomaly.name}: ${anomaly.detail}`);
					}
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					structuredContent: { question, title, ...comparison },
				};
			} catch (error) {
				console.error(
					"compare_designs failed:",
					error instanceof Error ? error.message : String(error),
				);
				return toolError(
					`Could not compare the designs for "${question}" right now. Try again, or call describe_schema to check the database is ready.`,
				);
			}
		},
	);

	server.registerTool(
		"list_orders",
		{
			title: "List orders",
			description:
				"List the signed-in user's company's orders, newest first, with optional filters (date range, customer name or email, product name) and a page size of at most 50. Returns one page plus a next_cursor token; pass that token back as cursor to get the next page, because new orders arriving mid-scroll never shift or duplicate pages. Use this when someone asks to see orders, recent sales, or a customer's orders.",
			inputSchema: listOrdersInputSchema,
			outputSchema: listOrdersOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async (input) => {
			try {
				const page = await listOrders(caller.orgId, input);
				const lines = page.orders.map(
					(order) =>
						`${order.ordered_on} ${order.order_id} — ${order.customer} (${order.items} line(s), total ${order.total})`,
				);
				const text =
					page.orders.length === 0
						? "No orders matched."
						: `${page.orders.length} order(s), newest first:\n${lines.join("\n")}` +
							(page.next_cursor ? "\nMore orders follow; call again with the returned next_cursor." : "");
				return {
					content: [{ type: "text", text }],
					structuredContent: { orders: page.orders, next_cursor: page.next_cursor },
				};
			} catch (error) {
				console.error(
					"list_orders failed:",
					error instanceof Error ? error.message : String(error),
				);
				const message = error instanceof Error && /cursor/i.test(error.message)
					? error.message
					: "Could not list orders right now. Please try again.";
				return toolError(message);
			}
		},
	);

	server.registerTool(
		"get_sales_summary",
		{
			title: "Get sales summary",
			description:
				"Compact sales totals for the signed-in user's company, grouped by month, product or customer, reusing the same fixed queries as answer_business_question. Product and customer totals are the top five by revenue. Use this when someone wants the numbers at a glance rather than individual orders.",
			inputSchema: salesSummaryInputSchema,
			outputSchema: salesSummaryOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ by }) => {
			try {
				const summary = await getSalesSummary(caller.orgId, by);
				const lines = summary.rows.map((row) =>
					Object.entries(row)
						.map(([key, value]) => `${key}: ${value ?? "—"}`)
						.join(", "),
				);
				const text =
					summary.rows.length === 0
						? "No sales recorded."
						: `${summary.title}:\n${lines.join("\n")}`;
				return {
					content: [{ type: "text", text }],
					structuredContent: { by: summary.by, title: summary.title, rows: summary.rows },
				};
			} catch (error) {
				console.error(
					"get_sales_summary failed:",
					error instanceof Error ? error.message : String(error),
				);
				return toolError("Could not build the sales summary right now. Please try again.");
			}
		},
	);

	server.registerTool(
		"create_order",
		{
			title: "Create order",
			description:
				"Create an order for the signed-in user's company and save it with its product lines in one transaction, recording you as its creator. Each line's unit_price is copied from the product's current catalog price. Pass order_id only when the order already has a number (for example a paper form); otherwise one is assigned. Quantity must be at least 1. Use this when a salesperson reports a sale; never to modify or delete existing orders.",
			inputSchema: createOrderInputSchema,
			outputSchema: createOrderOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (input) => {
			try {
				const order = await createOrder(caller.orgId, caller.userId, input);
				return {
					content: [
						{
							type: "text",
							text: `Order ${order.order_id} saved for ${order.customer_id}: ${order.items} line(s), total ${order.total}, dated ${order.ordered_on}. Recorded as created by you.`,
						},
					],
					structuredContent: { order },
				};
			} catch (error) {
				if (error instanceof CreateOrderError) {
					// Recoverable by design: the message names exactly what to fix.
					return toolError(error.message);
				}
				console.error(
					"create_order failed:",
					error instanceof Error ? error.message : String(error),
				);
				return toolError("Could not create the order right now. Please try again.");
			}
		},
	);

	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description:
				"List the people in the caller's company with their roles. Admin only: members receive a forbidden error. Use this when an admin asks who else has access, or who holds which role. Never use it to look up individual users for other purposes.",
			inputSchema: z.object({}),
			outputSchema: listCompanyMembersOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			// The role was resolved from the membership table when the request
			// started; the token itself carries no authority.
			if (caller.role !== "admin") {
				return toolError(
					"Forbidden: only company admins can list company members. You are signed in as a member; ask your company's admin if you need this information.",
				);
			}
			try {
				const members = await listCompanyMembers(caller.orgId);
				const lines = members.map((member) => `- ${member.name} (${member.email}) — ${member.role}`);
				const text =
					members.length === 0
						? "Your company has no members, which should be impossible; please report this."
						: `Your company has ${members.length} member${members.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
				return {
					content: [{ type: "text", text }],
					structuredContent: { members, count: members.length },
				};
			} catch {
				return toolError("Could not list company members right now. Please try again.");
			}
		},
	);

	return server;
}

// The handler is created once at module scope. It holds no request-specific data.
// The factory above runs for every request and returns a fresh McpServer.
const handler = createMcpHandler(createServer, { route: "/mcp", responseMode: "json" });

const SIGN_IN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in — Stockroom sales assistant</title>
<style>
	body { font-family: system-ui, sans-serif; max-width: 22rem; margin: 4rem auto; padding: 0 1rem; color: #1a1a2e; }
	h1 { font-size: 1.25rem; }
	form { display: grid; gap: 0.75rem; }
	label { font-size: 0.875rem; display: grid; gap: 0.25rem; }
	input { padding: 0.5rem; border: 1px solid #9996b3; border-radius: 6px; font-size: 1rem; }
	button { padding: 0.55rem; border: 0; border-radius: 6px; background: #4652a8; color: white; font-size: 1rem; cursor: pointer; }
	.tabs { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
	.tabs button { flex: 1; background: #e6e6f0; color: #1a1a2e; }
	.tabs button[aria-selected="true"] { background: #4652a8; color: white; }
	#message { min-height: 1.5rem; font-size: 0.875rem; }
	.error { color: #b3261e; }
	.hidden { display: none; }
</style>
</head>
<body>
<h1>Stockroom sales assistant</h1>
<p>Sign in to connect the app to your company's sales data.</p>
<div class="tabs">
	<button type="button" id="tab-in" aria-selected="true">Sign in</button>
	<button type="button" id="tab-up" aria-selected="false">Create account</button>
</div>
<form id="sign-in">
	<label>Email <input name="email" type="email" required autocomplete="email"></label>
	<label>Password <input name="password" type="password" required autocomplete="current-password"></label>
	<button type="submit">Sign in</button>
</form>
<form id="sign-up" class="hidden">
	<label>Name <input name="name" type="text" required autocomplete="name"></label>
	<label>Email <input name="email" type="email" required autocomplete="email"></label>
	<label>Password (at least 8 characters) <input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
	<button type="submit">Create account</button>
</form>
<p id="message" role="status"></p>
<script>
	// The OAuth flow reaches this page with a signed query string. Both
	// endpoints accept it back as oauth_query and resume the flow, returning
	// JSON { redirect: true, url } for non-navigation requests.
	const oauthQuery = location.search.startsWith("?") ? location.search.slice(1) : "";

	async function post(path, body) {
		const res = await fetch(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const data = await res.json().catch(() => ({}));
		return { ok: res.ok, data };
	}

	function resume(data) {
		if (data && data.redirect && typeof data.url === "string") {
			location.href = data.url;
			return true;
		}
		return false;
	}

	function show(text, isError) {
		const el = document.getElementById("message");
		el.textContent = text;
		el.className = isError ? "error" : "";
	}

	function bindTabs() {
		const signIn = document.getElementById("sign-in");
		const signUp = document.getElementById("sign-up");
		const tabIn = document.getElementById("tab-in");
		const tabUp = document.getElementById("tab-up");
		function select(showSignIn) {
			signIn.classList.toggle("hidden", !showSignIn);
			signUp.classList.toggle("hidden", showSignIn);
			tabIn.setAttribute("aria-selected", String(showSignIn));
			tabUp.setAttribute("aria-selected", String(!showSignIn));
		}
		tabIn.addEventListener("click", () => select(true));
		tabUp.addEventListener("click", () => select(false));
	}

	bindTabs();

	document.getElementById("sign-in").addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = new FormData(event.target);
		show("Signing in…", false);
		const { ok, data } = await post("/api/auth/sign-in/email", {
			email: form.get("email"),
			password: form.get("password"),
			oauth_query: oauthQuery || undefined,
		});
		if (resume(data)) return;
		if (ok) show("Signed in. You can return to the app.");
		else show(data.message || "Sign-in failed. Check your email and password.", true);
	});

	document.getElementById("sign-up").addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = new FormData(event.target);
		show("Creating your account…", false);
		const { ok, data } = await post("/api/auth/sign-up/email", {
			name: form.get("name"),
			email: form.get("email"),
			password: form.get("password"),
			oauth_query: oauthQuery || undefined,
		});
		if (resume(data)) return;
		if (ok) show("Account created and signed in. You can return to the app.");
		else show(data.message || "Could not create the account.", true);
	});
</script>
</body>
</html>`;

const CONSENT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize app — Stockroom sales assistant</title>
<style>
	body { font-family: system-ui, sans-serif; max-width: 22rem; margin: 4rem auto; padding: 0 1rem; color: #1a1a2e; }
	h1 { font-size: 1.25rem; }
	.actions { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
	button { padding: 0.55rem 1.25rem; border: 0; border-radius: 6px; font-size: 1rem; cursor: pointer; }
	#approve { background: #4652a8; color: white; }
	#deny { background: #e6e6f0; color: #1a1a2e; }
	#message { min-height: 1.5rem; font-size: 0.875rem; }
	.error { color: #b3261e; }
</style>
</head>
<body>
<h1>Authorization request</h1>
<p>An app requests your approval to connect to the Stockroom sales assistant on your behalf, with access to your company's sales data.</p>
<div class="actions">
	<button type="button" id="approve">Approve</button>
	<button type="button" id="deny">Deny</button>
</div>
<p id="message" role="status"></p>
<script>
	// The signed query this page was reached with. The consent endpoint
	// verifies its signature, restores the original request, and returns
	// JSON { redirect: true, url } for non-navigation (fetch) requests.
	const oauthQuery = location.search.startsWith("?") ? location.search.slice(1) : "";

	async function decide(accept) {
		const el = document.getElementById("message");
		el.textContent = accept ? "Approving…" : "Denying…";
		el.className = "";
		if (!oauthQuery) {
			el.textContent = "This page must be reached from the app's sign-in flow.";
			el.className = "error";
			return;
		}
		const res = await fetch("/api/auth/oauth2/consent", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ accept, oauth_query: oauthQuery }),
		});
		const data = await res.json().catch(() => ({}));
		if (data && data.redirect && typeof data.url === "string") {
			location.href = data.url;
			return;
		}
		el.textContent = res.status === 401
			? "Your session has expired. Reconnect the app and sign in again."
			: (data.message || "The approval could not be processed. Reconnect the app.");
		el.className = "error";
	}

	document.getElementById("approve").addEventListener("click", () => decide(true));
	document.getElementById("deny").addEventListener("click", () => decide(false));
</script>
</body>
</html>`;

async function pageResponse(html: string): Promise<Response> {
	return new Response(html, { headers: { "content-type": "text/html" } });
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/api/auth/")) {
			return handleAuthRequest(request);
		}
		// OAuth discovery documents: the mcp() plugin's request hook serves
		// /.well-known/oauth-protected-resource (and the /mcp variant) and
		// the OAuth provider serves /.well-known/oauth-authorization-server.
		// They live at the root, so they reach the auth handler from here.
		if (url.pathname.startsWith("/.well-known/")) {
			return handleAuthRequest(request);
		}
		if (url.pathname === "/sign-in" || url.pathname === "/consent") {
			return pageResponse(url.pathname === "/sign-in" ? SIGN_IN_HTML : CONSENT_HTML);
		}
		if (url.pathname === "/mcp") {
			// A CORS preflight carries no token; the MCP handler answers it.
			if (request.method === "OPTIONS") {
				return handler(request, env, ctx);
			}
			// Everything else needs a valid token: the wrapper verifies it,
			// resolves the tenant context, and builds the 401 challenge when
			// the token is missing or invalid.
			return serveProtectedMcp(
				(request_, env_, ctx_) => handler(request_, env_, ctx_),
				env,
				ctx,
			)(request);
		}
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
