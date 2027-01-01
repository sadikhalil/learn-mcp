import { jwt } from "better-auth/plugins";
import { organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { BetterAuthOptions } from "@better-auth/core";

// The Better Auth configuration, shared by the Worker runtime (src/auth.ts)
// and the Better Auth CLI (src/auth-cli.ts). Pure data: no environment
// access here, so both plain Node and the Workers runtime can load it.
export function createAuthOptions(input: {
	database: BetterAuthOptions["database"];
	secret: string;
	baseURL: string;
}) {
	return {
		// A bare Kysely instance plus its type: the runtime builds its kysely
		// adapter from it, and the CLI's migration builder can read it too
		// (an adapter factory would be opaque to it). transaction: false,
		// because D1 has no transactions; operations run sequentially.
		database: input.database,
		secret: input.secret,
		// baseURL comes from the environment (BETTER_AUTH_URL) in production;
		// in dev it is set in .dev.vars.
		baseURL: input.baseURL,
		// Origins of the MCP clients' callback pages. The exact OAuth
		// redirect_uri values are validated against the clients' own
		// registered redirect URIs (from their CIMD documents).
		trustedOrigins: ["https://claude.ai", "https://claude.com", "https://chatgpt.com"],
		// The JWT plugin's /token endpoint is not used by MCP clients.
		disabledPaths: ["/token"],
		// Email and password sign-in, for the /sign-in page.
		emailAndPassword: { enabled: true },
		plugins: [
			// The JWT plugin is required by mcp(): it provides the signing
			// key and the /jwks endpoint that resource servers use.
			//
			// Note: the active-company claim is NOT set here. The jwt plugin's
			// definePayload hook only feeds its own /token endpoint, which MCP
			// access tokens do not use (mcp()'s OAuth provider mints those).
			// Instead the token carries the session id (sid), and the tenant
			// resolver in src/auth.ts reads the session row — where the
			// organization plugin stores the active company — per request.
			jwt({ disableSettingJwtHeader: true }),
			mcp({
				// Tokens are bound to this resource identifier.
				resource: `${input.baseURL}/mcp`,
				loginPage: "/sign-in",
				consentPage: "/consent",
				// DCR stays available as the spec-allowed fallback; CIMD is primary.
				allowDynamicClientRegistration: true,
			}),
			cimd({
				// The CIMD fetcher must fit the runtime. The package's /node
				// fetcher pins DNS and connections with node:https/node:dns,
				// which do not exist in the Workers runtime. Standard fetch is
				// the right primitive here: workerd refuses private addresses
				// by platform, and honors redirect: "manual", so the plugin
				// keeps its spec rule of refusing 3xx while accepting 304.
				//
				// The wrapper matters twice over. First, workerd's fetch is
				// `this`-sensitive (a detached fetch(...) throws "Illegal
				// invocation"), and the plugin calls the fetcher detached
				// from any scope — passing the bare function broke every
				// metadata fetch with a misleading "network error". Second,
				// the wrapper FORCES redirect: "manual": the CIMD spec rule
				// (refuse 301/302/303/307/308, let 304 revalidation through)
				// then holds even if a future plugin version stopped passing
				// it. workerd refuses private addresses by platform, so the
				// Node fetcher's DNS pinning is covered too.
				fetchClientMetadataResource: (input, init) =>
					fetch(input, { ...init, redirect: "manual" }),
				metadataProfile: "mcp-2026-07-28",
			}),
			organization({ creatorRole: "admin" }),
		],
	};
}
