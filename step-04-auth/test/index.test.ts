import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import notesWorker from "../src/index.ts";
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
	type TestUser,
} from "./oauth.ts";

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
			arguments?: Array<{ name: string; description?: string; required?: boolean }>;
		}>;
		resources?: Array<{
			uri: string;
			name: string;
			title?: string;
			description?: string;
			mimeType?: string;
		}>;
		resourceTemplates?: Array<{
			uriTemplate: string;
			name: string;
			title?: string;
			description?: string;
			mimeType?: string;
		}>;
		contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
		prompts?: Array<{
			name: string;
			title?: string;
			description?: string;
			arguments?: Array<{ name: string; description?: string; required?: boolean }>;
		}>;
		messages?: Array<{
			role: string;
			content: { type: string; text?: string };
		}>;
		description?: string;
		capabilities?: {
			resources?: { listChanged?: boolean };
			prompts?: { listChanged?: boolean };
		};
	};
	params?: {
		_meta?: { "io.modelcontextprotocol/subscriptionId"?: number | string };
	};
	error?: { code?: number; message: string; data?: Record<string, unknown> };
}

// The access token every /mcp call carries. Set in beforeAll by running
// the real OAuth flow (see test/oauth.ts); undefined in the tests that
// deliberately call without a token.
let authToken: string | undefined;

// The signed-in user behind authToken; its org/user prefix locates the
// suite's notes in the shared KV binding.
let owner: TestUser | undefined;

function ownerNoteKey(id: string): string {
	if (!owner) throw new Error("The owner user was not created.");
	return `org:${owner.orgId}:user:${owner.userId}:note:${id}`;
}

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
						name: "learn-mcp-step-04-test",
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
						name: "learn-mcp-step-04-test",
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
	const nameField =
		method === "tools/call" || method === "prompts/get"
			? "name"
			: method === "resources/read"
				? "uri"
				: undefined;
	const nameValue = nameField === undefined ? undefined : params[nameField];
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
						name: "learn-mcp-step-04-test",
						version: "1.0.0",
					},
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

async function callMethod(
	id: number,
	method: string,
	params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
	const response = await exports.default.fetch(createMcpRequest(id, method, params));
	return readJsonRpc(response);
}

function createSseMessageReader(response: Response) {
	if (response.body === null) throw new Error("Expected an SSE response body.");

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const queued: JsonRpcResponse[] = [];
	let buffer = "";

	return {
		async next(): Promise<JsonRpcResponse> {
			while (queued.length === 0) {
				const { value, done } = await reader.read();
				if (done) throw new Error(`SSE stream closed before the next message. Buffered: ${buffer}`);
				buffer += decoder.decode(value, { stream: true });

				let boundary = buffer.match(/\r?\n\r?\n/);
				while (boundary?.index !== undefined) {
					const rawEvent = buffer.slice(0, boundary.index);
					buffer = buffer.slice(boundary.index + boundary[0].length);
					const data = rawEvent
						.split(/\r?\n/)
						.filter((line) => line.startsWith("data:"))
						.map((line) => line.slice("data:".length).trim())
						.join("\n");
					if (data.length > 0 && data !== "[DONE]") {
						queued.push(JSON.parse(data) as JsonRpcResponse);
					}
					boundary = buffer.match(/\r?\n\r?\n/);
				}
			}

			const next = queued.shift();
			if (!next) throw new Error("SSE queue was unexpectedly empty.");
			return next;
		},
		async close(): Promise<void> {
			await reader.cancel();
		},
	};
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

async function clearNotes(): Promise<void> {
	// Note keys are org/user-prefixed, so clear the whole namespace.
	let cursor: string | undefined;
	do {
		const listed = await env.NOTES.list({ cursor });
		await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
		cursor = listed.list_complete ? undefined : listed.cursor;
	} while (cursor !== undefined);
}

beforeEach(async () => {
	await clearNotes();
});

beforeAll(async () => {
	await ensureAuthSchema();
});

describe("learn-mcp-step-04 protected /mcp endpoint", () => {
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
		const authorize = await notesWorker.fetch(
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
		const signUp = await notesWorker.fetch(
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
			const consent = await notesWorker.fetch(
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
		const mcpResponse = await notesWorker.fetch(
			createMcpRequest(53, "tools/list", {}, `Bearer ${token.access_token}`),
			env,
			{} as ExecutionContext,
		);
		const mcpBody = await readJsonRpc(mcpResponse);
		expect(mcpBody.error).toBeUndefined();
	});
});

describe("learn-mcp-step-04 per-user and per-company isolation", () => {
	it("keeps one user's notes invisible to another user", async () => {
		const userA = await createUserWithCompany("user-a");
		const userB = await createUserWithCompany("user-b");
		const tokenA = `Bearer ${await mintAccessToken(userA)}`;
		const tokenB = `Bearer ${await mintAccessToken(userB)}`;

		const createdResponse = await exports.default.fetch(
			createToolCallRequest(60, "create_note", { title: "Private to A", text: "Only A sees this." }, tokenA),
		);
		const created = await readJsonRpc(createdResponse);
		expect(created.result?.isError).not.toBe(true);
		const note = created.result?.structuredContent?.note as Record<string, unknown>;

		// B asks for A's note ID directly: not found, and none of A's text leaks.
		const readB = await readJsonRpc(
			await exports.default.fetch(createToolCallRequest(61, "get_note", { id: note.id as string }, tokenB)),
		);
		expect(readB.result?.isError).toBe(true);
		expect(toolText(readB)).toContain("not found");
		expect(toolText(readB)).not.toContain("Only A sees this.");

		// B's list and resource list show only B's own (empty) set.
		const listB = await readJsonRpc(
			await exports.default.fetch(createToolCallRequest(62, "list_notes", {}, tokenB)),
		);
		expect(listB.result?.structuredContent).toEqual({ notes: [], count: 0, nextCursor: null });

		const resourcesB = await readJsonRpc(
			await exports.default.fetch(createMcpRequest(63, "resources/list", {}, tokenB)),
		);
		expect(resourcesB.error).toBeUndefined();
		expect(resourcesB.result?.resources ?? []).toHaveLength(0);
	});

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

describe("learn-mcp-step-04 notes tools", () => {
	beforeAll(async () => {
		owner = await createUserWithCompany("owner");
		authToken = `Bearer ${await mintAccessToken(owner)}`;
	});
	it("publishes output schemas and safety annotations for every tool", async () => {
		const response = await exports.default.fetch(createToolsListRequest(300));
		const body = await readJsonRpc(response);

		expect(body.error).toBeUndefined();
		const tools = body.result?.tools ?? [];
		const byName = new Map(tools.map((tool) => [tool.name, tool]));

		expect([...byName.keys()].sort()).toEqual([
			"create_note",
			"delete_note",
			"get_note",
			"list_company_members",
			"list_notes",
		]);

		for (const tool of tools) {
			expect(tool.description?.length).toBeGreaterThan(20);
			expect(tool.inputSchema).toBeDefined();
			expect(tool.outputSchema).toBeDefined();
		}

		const listOutput = byName.get("list_notes")?.outputSchema as {
			properties?: Record<string, { type?: unknown; anyOf?: unknown[] }>;
		};
		const nextCursorSchema = listOutput.properties?.nextCursor;
		expect(Array.isArray(nextCursorSchema?.type)).toBe(false);
		expect(nextCursorSchema?.anyOf).toEqual([
			expect.objectContaining({ type: "string" }),
			expect.objectContaining({ type: "null" }),
		]);

		expect(byName.get("list_notes")?.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
		});
		expect(byName.get("get_note")?.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
		});
		expect(byName.get("create_note")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
		});
		expect(byName.get("delete_note")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
		});
	});

	it("lists an empty notebook", async () => {
		const body = await callTool(1, "list_notes", {});

		expect(body.error).toBeUndefined();
		expect(body.result?.isError).not.toBe(true);
		expect(body.result?.structuredContent).toEqual({ notes: [], count: 0, nextCursor: null });
		expect(toolText(body)).toContain("No notes found");
	});

	it("creates a note in Workers KV and reads it back", async () => {
		const title = "Call Ali at Karachi Foods";
		const text = "Wants a price list on Friday.";

		const created = await callTool(2, "create_note", { title, text });
		expect(created.result?.isError).not.toBe(true);

		const note = created.result?.structuredContent?.note as Record<string, unknown>;
		expect(typeof note.id).toBe("string");
		expect(note.title).toBe(title);
		expect(note.text).toBe(text);
		expect(typeof note.createdAt).toBe("string");

		// The note lives in the shared KV binding under the caller's
		// org/user prefix, not in module memory.
		const stored = await env.NOTES.get(ownerNoteKey(note.id as string), "json");
		expect(stored).toMatchObject({ id: note.id, title, text, createdAt: note.createdAt });

		const fetched = await callTool(3, "get_note", { id: note.id as string });
		expect(fetched.result?.isError).not.toBe(true);
		expect(fetched.result?.structuredContent).toEqual({ note });
		expect(toolText(fetched)).toContain(title);
		expect(toolText(fetched)).toContain(text);
	});

	it("returns a recoverable error when a note does not exist", async () => {
		const body = await callTool(4, "get_note", { id: "missing-note-id" });

		expect(body.result?.isError).toBe(true);
		expect(toolText(body)).toContain("missing-note-id");
		expect(toolText(body)).toContain("not found");
		expect(toolText(body)).toContain("list_notes");
	});

	it("returns a clear validation error for empty or whitespace-only input", async () => {
		const emptyTitle = await callTool(5, "create_note", { title: "", text: "Some text" });
		expect(emptyTitle.result?.isError).toBe(true);
		expect(toolText(emptyTitle).toLowerCase()).toContain("title");

		const blankTitle = await callTool(6, "create_note", { title: "   ", text: "Some text" });
		expect(blankTitle.result?.isError).toBe(true);
		expect(toolText(blankTitle)).toContain("non-space character");
	});

	it("returns actionable validation errors for missing or out-of-range input", async () => {
		const missingId = await callTool(14, "get_note", {});
		expect(missingId.result?.isError).toBe(true);
		expect(toolText(missingId)).toContain("Note ID is required");
		expect(toolText(missingId)).toContain("list_notes");

		const missingTitle = await callTool(15, "create_note", { text: "Some text" });
		expect(missingTitle.result?.isError).toBe(true);
		expect(toolText(missingTitle)).toContain("Title is required");

		const badLimit = await callTool(16, "list_notes", { limit: 0 });
		expect(badLimit.result?.isError).toBe(true);
		expect(toolText(badLimit)).toContain("Limit must be at least 1");
	});

	it("pages note summaries with a cursor, without returning full text", async () => {
		const createdIds: string[] = [];
		for (const title of ["First note", "Second note", "Third note"]) {
			const created = await callTool(7, "create_note", { title, text: `Body of ${title}` });
			const note = created.result?.structuredContent?.note as Record<string, unknown>;
			createdIds.push(note.id as string);
		}

		const firstPage = await callTool(8, "list_notes", { limit: 2 });
		const firstContent = firstPage.result?.structuredContent as {
			notes: Array<Record<string, unknown>>;
			count: number;
			nextCursor: string | null;
		};
		expect(firstContent.count).toBe(2);
		expect(firstContent.notes).toHaveLength(2);
		expect(typeof firstContent.nextCursor).toBe("string");
		for (const summary of firstContent.notes) {
			expect(summary.text).toBeUndefined();
			expect(typeof summary.id).toBe("string");
			expect(typeof summary.title).toBe("string");
			expect(typeof summary.createdAt).toBe("string");
		}

		const secondPage = await callTool(9, "list_notes", {
			limit: 2,
			cursor: firstContent.nextCursor as string,
		});
		const secondContent = secondPage.result?.structuredContent as {
			notes: Array<Record<string, unknown>>;
			count: number;
			nextCursor: string | null;
		};
		expect(secondContent.count).toBe(1);
		expect(secondContent.nextCursor).toBeNull();

		const returnedIds = [...firstContent.notes, ...secondContent.notes].map((note) => note.id);
		expect(new Set(returnedIds)).toEqual(new Set(createdIds));
	});

	it("deletes a note and reports when it is already gone", async () => {
		const created = await callTool(10, "create_note", {
			title: "Temporary note",
			text: "Delete me.",
		});
		const note = created.result?.structuredContent?.note as Record<string, unknown>;
		const id = note.id as string;

		const deleted = await callTool(11, "delete_note", { id });
		expect(deleted.result?.isError).not.toBe(true);
		expect(deleted.result?.structuredContent).toEqual({ deleted: true, id });
		expect(await env.NOTES.get(ownerNoteKey(id))).toBeNull();

		const fetched = await callTool(12, "get_note", { id });
		expect(fetched.result?.isError).toBe(true);
		expect(toolText(fetched)).toContain("not found");

		const deletedAgain = await callTool(13, "delete_note", { id });
		expect(deletedAgain.result?.isError).toBe(true);
		expect(toolText(deletedAgain)).toContain("nothing was deleted");
	});

	it("keeps concurrent note creations separate in KV", async () => {
		const titles = Array.from({ length: 20 }, (_, index) => `Concurrent note ${index + 1}`);

		const responses = await Promise.all(
			titles.map((title, index) =>
				callTool(100 + index, "create_note", { title, text: `Body for ${title}` }),
			),
		);

		const ids = responses.map((body) => {
			expect(body.result?.isError).not.toBe(true);
			const note = body.result?.structuredContent?.note as Record<string, unknown>;
			expect(typeof note.id).toBe("string");
			return note.id as string;
		});
		expect(new Set(ids).size).toBe(titles.length);

		const listed = await callTool(200, "list_notes", { limit: 50 });
		const content = listed.result?.structuredContent as {
			notes: Array<Record<string, unknown>>;
			count: number;
			nextCursor: string | null;
		};
		expect(content.count).toBe(titles.length);
		expect(new Set(content.notes.map((note) => note.title))).toEqual(new Set(titles));
	});

	it("publishes each note as a resource and reads its text back", async () => {
		const notes = [
			{ id: 20, title: "Karachi Foods", text: "Wants a price list by Friday." },
			{ id: 21, title: "Lahore Retail", text: "Asked about bulk discounts." },
		];
		const created: Array<{ id: string; title: string; text: string }> = [];
		for (const note of notes) {
			const response = await callTool(note.id, "create_note", {
				title: note.title,
				text: note.text,
			});
			const stored = response.result?.structuredContent?.note as Record<string, unknown>;
			created.push({ id: stored.id as string, title: note.title, text: note.text });
		}

		const templates = await callMethod(22, "resources/templates/list");
		expect(templates.error).toBeUndefined();
		expect(templates.result?.resourceTemplates).toEqual([
			expect.objectContaining({
				name: "note",
				uriTemplate: "note://{id}",
				title: "Saved note",
				mimeType: "text/plain",
			}),
		]);

		const listed = await callMethod(23, "resources/list");
		expect(listed.error).toBeUndefined();
		expect(listed.result?.resources).toHaveLength(2);
		for (const note of created) {
			expect(listed.result?.resources).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						uri: `note://${note.id}`,
						name: note.title,
						mimeType: "text/plain",
					}),
				]),
			);
		}

		const first = created[0];
		const read = await callMethod(24, "resources/read", { uri: `note://${first.id}` });
		expect(read.error).toBeUndefined();
		expect(read.result?.contents).toEqual([
			{
				uri: `note://${first.id}`,
				mimeType: "text/plain",
				text: first.text,
			},
		]);

		const missing = await callMethod(25, "resources/read", { uri: "note://missing-note-id" });
		expect(missing.result).toBeUndefined();
		expect(missing.error?.code).toBe(-32602);
		expect(missing.error?.message).toContain("missing-note-id");
		expect(missing.error?.message).toContain("not found");
	});

	it("lists summarize_notes and returns a message template with its tag filled in", async () => {
		const listed = await callMethod(30, "prompts/list");
		expect(listed.error).toBeUndefined();
		const prompt = listed.result?.prompts?.find((item) => item.name === "summarize_notes");
		expect(prompt).toBeDefined();
		expect(prompt?.title).toBe("Summarize notes");
		const tagArgument = prompt?.arguments?.find((argument) => argument.name === "tag");
		expect(tagArgument).toBeDefined();
		expect(tagArgument?.required).not.toBe(true);

		const withoutTag = await callMethod(31, "prompts/get", { name: "summarize_notes" });
		expect(withoutTag.error).toBeUndefined();
		const baseMessage = withoutTag.result?.messages?.[0];
		expect(baseMessage?.role).toBe("user");
		expect(baseMessage?.content.type).toBe("text");
		expect(baseMessage?.content.text).toContain("list_notes");
		expect(baseMessage?.content.text).toContain("get_note");
		expect(baseMessage?.content.text).toContain("note://{id}");
		expect(baseMessage?.content.text).not.toContain('tag "');

		const withTag = await callMethod(32, "prompts/get", {
			name: "summarize_notes",
			arguments: { tag: "pricing" },
		});
		expect(withTag.error).toBeUndefined();
		expect(withTag.result?.messages?.[0]?.content.text).toContain('tag "pricing"');
		expect(withTag.result?.description).toContain("pricing");
	});

	it("advertises list-changed support for resources and prompts", async () => {
		const discovered = await callMethod(40, "server/discover");
		expect(discovered.error).toBeUndefined();
		expect(discovered.result).toMatchObject({
			capabilities: {
				resources: { listChanged: true },
				prompts: { listChanged: true },
			},
		});
	});

	it("notifies open subscription streams when notes are created and deleted", async () => {
		// Call the Worker object directly so the listen stream and the tool calls
		// share one test I/O context while the stream is open.
		const ctx = {} as ExecutionContext;
		const listenResponse = await notesWorker.fetch(
			createMcpRequest(41, "subscriptions/listen", {
				notifications: { resourcesListChanged: true },
			}),
			env,
			ctx,
		);
		expect(listenResponse.status).toBe(200);
		const stream = createSseMessageReader(listenResponse);

		try {
			const acknowledged = await stream.next();
			expect(acknowledged.method).toBe("notifications/subscriptions/acknowledged");

			const created = await notesWorker.fetch(
				createMcpRequest(
					42,
					"tools/call",
					{ name: "create_note", arguments: { title: "Notification test note", text: "Created while a client was listening." } },
				),
				env,
				ctx,
			);
			const createdBody = (await readJsonRpc(created)) as JsonRpcResponse;
			expect(createdBody.result?.isError).not.toBe(true);
			const note = createdBody.result?.structuredContent?.note as Record<string, unknown>;
			const id = note.id as string;

			const changedAfterCreate = await stream.next();
			expect(changedAfterCreate.method).toBe("notifications/resources/list_changed");

			const deletedResponse = await notesWorker.fetch(
				createMcpRequest(43, "tools/call", { name: "delete_note", arguments: { id } }),
				env,
				ctx,
			);
			const deleted = await readJsonRpc(deletedResponse);
			expect(deleted.result?.isError).not.toBe(true);

			const changedAfterDelete = await stream.next();
			expect(changedAfterDelete.method).toBe("notifications/resources/list_changed");
		} finally {
			await stream.close();
		}
	});
});
