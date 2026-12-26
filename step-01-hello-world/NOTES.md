Live MCP URL: https://learn-mcp-step-01.sadia-mcp.workers.dev/mcp

# Step 01 notes

## What I built

A minimal remote MCP server for Stockroom (Step 01), deployed as a Cloudflare Worker named `learn-mcp-step-01`. It serves MCP over Streamable HTTP at `/mcp` using Cloudflare's stateless `createMcpHandler` (from `agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`). The handler is created once at module scope; for every request the factory creates a fresh `McpServer` and registers the tools.

The server exposes two read-only tools:
- `greet` — takes a required `name` (string) and returns a greeting.
- `get_time` — takes an optional IANA `timezone` (defaults to UTC) and returns the current time; invalid timezones return a clear error.

## Choices I made

- Used `createMcpHandler` in stateless JSON mode (`responseMode: "json"`, route `/mcp`) and kept request handling per-request (no request data in module scope).
- Validated tool inputs/outputs with Zod 4 `z.object(...)` schemas and returned structured content plus a short text summary.
- Added Vitest tests with `@cloudflare/vitest-plugin` that call the Worker `fetch` export directly, including 20 concurrent `greet` calls to confirm responses stay isolated.
- Kept the project minimal (no auth, no database, no secrets).

## How to run

```bash
cd step-01-hello-world
npm install
npm run dev
```

Local MCP endpoint: `http://localhost:8787/mcp` (use Streamable HTTP in MCP Inspector: `npx @modelcontextprotocol/inspector`).

## How to test

```bash
npm run typecheck
npm test
```

## How to deploy

```bash
npx cf auth login   # approve in browser
npm run deploy      # publishes learn-mcp-step-01
```

Deployed MCP URL: `https://learn-mcp-step-01.sadia-mcp.workers.dev/mcp` 

## Reflection

- What I learned: creating 2 tools name greet and get-time in typescript . using cloudflare to run the workers tool , testing them locally with mcpinspector and mcp a program that expose tolls . and /mcp an address where chatgpt and claude sent a request , tools are called and then response is generated . 
- What was hard :  it tool time to sit in my mind that , statlessness means server percieve each request seperately and for that we created one function handler , that recieve the request and to reply each request seperately and for the purpose that data dont get mixed with each other we created createserver9() function , that create a new MCP server for every client and that end automatically after the request finishes. 
- What I will learn next on my own: i would try to learn each and evry single concept by own and also to understand code by my own first and then by the help of ai . 


