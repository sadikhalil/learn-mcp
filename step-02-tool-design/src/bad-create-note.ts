import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately badly designed version of `create_note`, for comparison only.
 *
 * This file is illustrative and is not imported by `src/index.ts`, so the bad
 * tool is never registered on the running MCP server.
 */
export function registerBadCreateNote(server: McpServer): void {
	server.registerTool(
		"manage",
		{
			// Deliberately missing: title, description, outputSchema and annotations.
			inputSchema: z.object({
				// Deliberately loose: no title/text fields, no required fields and
				// no limits, so the model has no idea what to send.
				data: z.any().optional(),
			}),
		},
		async ({ data }) => {
			// A real vague tool would have to guess what "data" means.
			return {
				content: [
					{
						type: "text" as const,
						text: `Received: ${JSON.stringify(data)}`,
					},
				],
			};
		},
	);
}
