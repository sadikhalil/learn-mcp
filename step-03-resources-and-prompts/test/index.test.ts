import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import notesWorker from "../src/index.ts";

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

function createToolCallRequest(id: number, name: string, argumentsValue: Record<string, unknown>): Request {
	return new Request("https://example.com/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": "tools/call",
			"Mcp-Name": name,
		},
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
						name: "learn-mcp-step-03-test",
						version: "1.0.0",
					},
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

function createToolsListRequest(id: number): Request {
	return new Request("https://example.com/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": "tools/list",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/list",
			params: {
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": {
						name: "learn-mcp-step-03-test",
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
): Request {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": method,
	};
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
						name: "learn-mcp-step-03-test",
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
	let cursor: string | undefined;
	do {
		const listed = await env.NOTES.list({ prefix: "note:", cursor });
		await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
		cursor = listed.list_complete ? undefined : listed.cursor;
	} while (cursor !== undefined);
}

beforeEach(async () => {
	await clearNotes();
});

describe("learn-mcp-step-03 notes tools", () => {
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

		// The note lives in the shared KV binding, not in module memory.
		const stored = await env.NOTES.get(`note:${note.id as string}`, "json");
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
		expect(await env.NOTES.get(`note:${id}`)).toBeNull();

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
