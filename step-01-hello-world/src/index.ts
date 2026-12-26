import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

interface Env {}

const greetInputSchema = z.object({
	name: z
		.string()
		.min(1, "name is required")
		.describe("Name of the person to greet."),
});

const getTimeInputSchema = z.object({
	timezone: z
		.string()
		.min(1)
		.optional()
		.describe("IANA timezone name, such as Asia/Karachi. Defaults to UTC."),
});

function formatCurrentTime(timezone: string): { timezone: string; iso: string; formatted: string } {
	const now = new Date();

	// Validate the IANA timezone and format in one place.
	const formatter = new Intl.DateTimeFormat("en-US", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
		timeZoneName: "short",
	});

	const parts = formatter.formatToParts(now);
	const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
		parts.find((part) => part.type === type)?.value ?? "";

	const formatted = `${getPart("year")}-${getPart("month")}-${getPart("day")} ${getPart("hour")}:${getPart("minute")}:${getPart("second")} ${getPart("timeZoneName")}`.trim();

	return {
		timezone,
		iso: now.toISOString(),
		formatted,
	};
}

/**
 * Builds a fresh MCP server for each request.
 * Request-specific data must never be stored in module scope.
 */
function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "1.0.0",
	});

	server.registerTool(
		"greet",
		{
			title: "Greet",
			description:
				"Return a friendly greeting for a person. Use this when the user asks to greet someone by name.",
			inputSchema: greetInputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
			return {
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting, name },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get time",
			description:
				"Return the current time. Use this when the user asks for the current time, optionally in a specific IANA timezone. Defaults to UTC when no timezone is provided.",
			inputSchema: getTimeInputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ timezone }) => {
			const requestedTimezone = timezone ?? "UTC";

			try {
				const result = formatCurrentTime(requestedTimezone);
				const text = `Current time (${result.timezone}): ${result.formatted} (ISO: ${result.iso})`;
				return {
					content: [{ type: "text", text }],
					structuredContent: result,
				};
			} catch (error) {
				const message =
					error instanceof RangeError
						? `Invalid IANA timezone: "${requestedTimezone}". Use a valid IANA name such as "UTC", "Asia/Karachi", or "America/New_York".`
						: "Could not get the current time. Please try again.";

				return {
					isError: true,
					content: [{ type: "text", text: message }],
					structuredContent: {
						error: message,
						requestedTimezone,
					},
				};
			}
		},
	);

	return server;
}

// The handler is created once at module scope. It holds no request-specific data.
// The factory above runs for every request and returns a fresh McpServer.
const handler = createMcpHandler(createServer, { route: "/mcp", responseMode: "json" });

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
