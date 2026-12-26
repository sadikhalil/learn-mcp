Live MCP URL: https://learn-mcp-step-02.sadia-mcp.workers.dev/mcp

# Step 02 notes

## What I built

A notes MCP server for Stockroom, deployed as the Cloudflare Worker `learn-mcp-step-02`. It serves Streamable HTTP MCP at `/mcp` using Cloudflare's stateless `createMcpHandler` and creates a fresh `McpServer` for each request.

The server exposes four notes tools:

- `list_notes` — lists paginated note summaries (ID, title, creation time), newest first within each page, without returning full text.
- `get_note` — reads one note's title and full text by ID.
- `create_note` — saves a new note with a title and text.
- `delete_note` — permanently deletes a note by ID.

Notes are stored in the Workers KV namespace bound as `NOTES` (`learn-mcp-step-02-notes`). Each note is stored under `note:<id>` with summary metadata for listing.

## Design choices

- Every tool has a clear name and description, a Zod 4 input schema, a declared output schema, and structured content alongside a short text summary.
- Read tools are annotated `readOnlyHint: true`; `delete_note` is annotated `destructiveHint: true`.
- `list_notes` returns `nextCursor` as a union of `string` and `null` with described branches, so Zod emits `anyOf` instead of the less portable `type: ["string", "null"]`.
- Errors are returned as recoverable `isError: true` results with next-step guidance instead of being thrown.
- No delete confirmation is implemented in this step; Step 02 teaches annotations, while server-enforced confirmation comes in Step 16.
- A deliberately bad tool design (`src/bad-create-note.ts`) and comparison (`TOOL-DESIGN-COMPARISON.md`) are included for learning but the bad tool is not registered on the server.
- Added `--testTimeout=30000` to the test script because the first tests can take close to Vitest's default 5-second timeout while the local Workers runtime and KV simulation warm up.

## How to run locally

Run all commands from `step-02-tool-design/`.

```bash
npm install
npm run dev
```

Local MCP endpoint: the URL printed by `cf dev`, previously `http://localhost:8787/mcp` (use Streamable HTTP in MCP Inspector: `npx @modelcontextprotocol/inspector`).

## How to test

```bash
npm run typecheck
npm test
```

- `npm run typecheck` passed.
- `npm test` passed: 9 tests.
- Tested in Claude and ChatGPT with custom connectors using the live URL; all five prompts selected the expected notes tool.

## How to deploy

```bash
npm run deploy
```

Deployed Worker: `learn-mcp-step-02`  
Deployed MCP URL: https://learn-mcp-step-02.sadia-mcp.workers.dev/mcp  
Current Version ID: `96ca1387-2ed1-44b4-985e-0ed392dfb485`

## Client test prompts

Tested in both Claude and ChatGPT:

1. "Save a quick note: Ali at Karachi Foods wants our price list by Friday." → `create_note`
2. "What notes do I have saved right now?" → `list_notes`
3. "Read me the full text of the Karachi Foods note." → `get_note`
4. "Delete the note about Ali at Karachi Foods — I already sent it." → `delete_note`
5. "Show me what notes are left." → `list_notes`

Screenshots: `claude.png` and `chatgpt.png`.

## Reflection

- What I learned: how to create differnet tools ,and the difference between a good and vague tool . what things are required for tool to be called by model ,at the time of request by host , tested all the four tools through chatgpt plugins and claude custom connector 
- What was hard: nothing in this step 
- What I will learn next on my own: i would be more cautious while building tools next time . 
