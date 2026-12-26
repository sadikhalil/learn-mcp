# Step 01 notes

Minimal remote MCP server for Stockroom (Step 01). It exposes two tools (`greet`, `get_time`) over Streamable HTTP at `/mcp` using a Cloudflare Worker.

## Setup

```bash
cd step-01-hello-world
npm install
```

## Run locally

```bash
npm run dev
```

This starts the Worker locally with `cf dev` (Vite/Cloudflare dev server). The local MCP endpoint is:

```text
http://localhost:8787/mcp
```

To inspect it with MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Then connect with transport **Streamable HTTP** and URL `http://localhost:8787/mcp`.

## Test

```bash
npm test
```

Runs Vitest with `@cloudflare/vitest-plugin` (Worker runtime). The tests call the exported Worker `fetch` handler directly and check MCP `tools/call` responses.

Typecheck:

```bash
npm run typecheck
```

## Deploy

Sign in first (opens browser approval):

```bash
npx cf auth login
```

Then deploy:

```bash
npm run deploy
```

`npm run deploy` runs `cf deploy` and publishes the Worker named `learn-mcp-step-01` from `cloudflare.config.ts`.

After a successful deploy, the MCP URL is:

```text
https://learn-mcp-step-01.<your-workers-subdomain>.workers.dev/mcp
```

Use the `/mcp` path in clients. The Worker root URL (`/`) returns `Not Found` because only `/mcp` is handled.

## Notes

- No secrets are required for Step 01. `.dev.vars.example` is a placeholder for later steps.
- Do not commit `.dev.vars`, `node_modules/`, or `.cloudflare/` output.
