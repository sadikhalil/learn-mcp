Live MCP URL: https://learn-mcp-step-04.sadia-mcp.workers.dev/mcp

# Step 04 notes

## Testing videos and screenshots

- Claude testing video: (drop the file in this folder, e.g. `step4 claude test video.mp4`, or paste the link here)
- ChatGPT testing video: (drop the file in this folder or paste the link here)
- Screenshots for the submission checklist: save `claude.png` (the consent screen or the connected connector in Claude) and `chatgpt.png` (ChatGPT with the tools) in this folder.

## What was built (prompts 4–8)

- **Prompt 4 — Better Auth as the OAuth server.** `src/auth-options.ts` (pure config, shared by runtime and CLI): `mcp()` from `@better-auth/mcp` is the OAuth provider (no `oauthProvider()` added), `cimd()` with `metadataProfile: "mcp-2026-07-28"`, `jwt({ disableSettingJwtHeader: true })`, `organization({ creatorRole: "admin" })`, `emailAndPassword`, `trustedOrigins` = claude.ai / claude.com / chatgpt.com, D1 wired through the Kysely adapter (`{ db, type: "sqlite", transaction: false }` — D1 has no transactions). `/sign-in` (with sign-up tab) and `/consent` pages post the signed `oauth_query` back as JSON and follow `{ redirect, url }`. Schema generated with `npx auth generate --config src/auth-cli.ts`, applied locally with `cf d1 migrations apply --dir better-auth_migrations --local`, then to the remote D1 once at deploy time.
- **Prompt 5 — /mcp protected.** `requireMcpAuth` verifies the bearer token (JWKS, issuer, audience = the `mcpResource` constant, expiry) and answers unauthenticated calls with the RFC 9728 401 challenge (`resource_metadata` pointer). Tenant context (`userId`, `orgId`, `role`) is resolved from the verified token's `sub` + `sid`: the session row carries `activeOrganizationId` and the role is re-read from the `member` table on every request, so a removal or demotion takes effect on the next call. Both claims are cross-checked against the same session row.
- **Prompt 6 — per-user notes + admin tool.** Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, built only from the tenant context (never from tool arguments). `list_company_members` is admin-only and returns a Forbidden-style error for members.
- **Prompt 7 — deploy + real client test.** Deployed at the URL above; connected from Claude; a note was created through the real OAuth flow (verified in KV and D1 — see "Proof" below).
- **Prompt 8 — security review.** Findings and fixes listed below; new `test/cimd.test.ts` covers the CIMD transport rules.

## Bugs found during deploy/test, and the fixes (the real lessons)

1. **Workerd evaluates module top-level before any request, when bindings are not populated.** Reading `env.AUTH_DB` at module scope crashed the deploy ("Illegal constructor" from `node:sqlite`). Fix: auth is built lazily on first request (`getAuth()`, memoized per isolate); the Better Auth CLI got its own tiny config, `src/auth-cli.ts` (its `cloudflare:workers` stub turns bindings into proxy functions, and schema generation needs a real sqlite — Node's built-in `DatabaseSync(":memory:")`).
2. **CIMD fetcher, two layers.** The `@better-auth/cimd/node` fetcher is built on `node:https`/`node:dns` (absent in workerd). A bare `fetch` also failed: workerd's fetch is `this`-sensitive and the plugin calls the fetcher detached, so every fetch threw "Illegal invocation", reported by Claude as a misleading "Failed to fetch metadata document". Fix: `fetchClientMetadataResource: (input, init) => fetch(input, { ...init, redirect: "manual" })`.
3. **Production-only cookie name.** Over HTTPS Better Auth sets `__Secure-better-auth.session_token`; our marker matched the bare name with `startsWith`, so the personal-company step never ran in production — all tests (plain HTTP, no prefix) stayed green. Fix: `cookie.includes("better-auth.session_token=")`.
4. **Self-heal for old sessions.** A session created before the fix had no active company, and the server refused the user. Now `resolveTenantContext` creates the personal company on the first MCP call (server path of `createOrganization`, then points the session row at it) or activates the oldest membership.
5. **CSRF guard in tests.** Better Auth rejects cookie-authenticated POSTs without an `Origin` header; the browser-shaped test mirrors the browser by sending its own origin.

## Deviation from the README (corrected)

The earlier draft of this note said "CIMD only". That was wrong — the final setup is **CIMD primary, DCR as the spec-allowed fallback**: `mcp({ allowDynamicClientRegistration: true })`. Claude and ChatGPT both connect via CIMD (their documents: `https://claude.ai/oauth/mcp-oauth-client-metadata`, ChatGPT's `oauth/client.json`); DCR exists for older clients and is session-gated (this auth server only lets signed-in users register clients).

## Design decisions

- **No data migration for the new note keys.** This step's KV namespace was never deployed with the old `note:<id>` scheme and holds no user data, so nothing is dropped and no migration script was built. When notes move to Neon (step 5), a one-time script picks a deliberate owner and rewrites keys.
- **Company on the session, not in the token.** The token proves who (sub) and which sign-in session (sid); the active company lives on the session row and the role on the membership table, both re-read per request — a company switch takes effect on the next call.
- **Diagnosis pattern that cracked the CIMD bug:** `cf observability tail --worker` for live events, plus a temporary debug route that called the real registered `clientDiscovery.resolve` and printed the true error (a TypeError hidden behind a generic message). Both removed after use.

## Proof from the real client (Claude)

- KV holds `org:Cc1JTCCkWzWIRanQr5UsFAzaPyx66SED:user:LG7ygaKPcsiBcqYTX4bRT1kBKgVRldII:note:2521a0e2-…` ("Call the landlord about the lease").
- D1 confirms the matching rows: organization "Personal" (slug `personal-LG7y…`) and a `member` row with role `admin` for the same user.

## Verification

- `tsc --noEmit` clean; **26/26 tests** green (tools, 401/403 protections, cross-user isolation, member refused on the admin tool, browser-shaped OAuth flow, CIMD redirect/304 suite).
- Live checks: 401 challenge on `/mcp`, discovery documents on the real domain, full e2e (authorize → sign-up → consent → token → `tools/list` 200), and the real Claude connector creating a note.

## Security review (prompt 8)

- Token validation: signature/issuer/audience/expiry via JWKS; session and role re-checked per request; sub↔sid cross-check added.
- Redirect URIs: from validated CIMD documents (client_id must equal the document URL) or DCR with scheme rules; trusted origins limited to the two clients.
- Secrets: `BETTER_AUTH_SECRET` as a Worker secret; `.dev.vars` gitignored; placeholders fake.
- CORS: allowlisted on `/mcp`; Better Auth origin/CSRF guard on auth POSTs (proven by a test).
- CIMD transport forced to `redirect: "manual"`; tests: 301/302/303/307/308 refused, 304 revalidation accepted with `If-None-Match`, client_id/URL mismatch refused.
- Known accepted risk: the DCR fallback lets any signed-in user register a client (spec-allowed, session-gated) — revisited in step 16.

## Reflection (my own words)

- What I learned: Authorization server , that let people sign in and issues a token . thats better auth with its data mounted at D1 cloudflare . while resources server , the part had actual data for that company member , and actually fetch all the notes linked to that persons id and token. 
- What was hard and how I got past it: the hard part was to get the exact auth url for claude code , and this step took too much time and also hard decisions too make , 1st i choose to use CIMD only with DCR as fallback for older clients . and the fetching error comes to me , i've to choose between whether the hook should run before the user sign or after sign in . i choose it before sign in , because user is signing in before the hook exist , so we sould have to skip plugin api and create a company internally for user by ourselves .. so it was more convenient  to call the function CreateOrganization with real session . 
- What I will learn next on my own:  read the MCP authorization spec section on Enterprise-Managed Authorization 
