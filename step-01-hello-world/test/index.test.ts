import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
	};
	error?: { message: string };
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
						name: "learn-mcp-step-01-test",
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

async function readToolText(response: Response): Promise<string> {
	const body = await readJsonRpc(response);
	const text = body.result?.content?.find((part) => part.type === "text")?.text;
	return text ?? "";
}

describe("learn-mcp-step-01", () => {
	it("keeps concurrent greet requests isolated", async () => {
		const names = Array.from({ length: 20 }, (_, index) => `User-${index + 1}`);

		const responses = await Promise.all(
			names.map((name, index) =>
				exports.default.fetch(createToolCallRequest(index + 1, "greet", { name })),
			),
		);

		const texts = await Promise.all(responses.map((response) => readToolText(response)));

		texts.forEach((text, index) => {
			const name = names[index];
			expect(text).toContain(`Hello, ${name}!`);
			for (const otherName of names) {
				if (otherName !== name) {
					expect(text).not.toContain(`Hello, ${otherName}!`);
				}
			}
		});
	});

	it("returns the current UTC time by default", async () => {
		const response = await exports.default.fetch(createToolCallRequest(100, "get_time", {}));

		const body = await readJsonRpc(response);
		const text = body.result?.content?.find((part) => part.type === "text")?.text ?? "";

		expect(body.error).toBeUndefined();
		expect(text).toContain("UTC");
		expect(body.result?.structuredContent?.timezone).toBe("UTC");
		expect(typeof body.result?.structuredContent?.iso).toBe("string");
	});

	it("returns a clear error for an invalid timezone", async () => {
		const response = await exports.default.fetch(
			createToolCallRequest(101, "get_time", { timezone: "Mars/Phobos" }),
		);

		const body = await readJsonRpc(response);
		const text = body.result?.content?.find((part) => part.type === "text")?.text ?? "";

		expect(body.result?.isError).toBe(true);
		expect(text).toContain("Invalid IANA timezone");
		expect(text).toContain("Mars/Phobos");
	});
});
