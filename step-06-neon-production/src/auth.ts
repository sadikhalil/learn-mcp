import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { createKyselyAdapter } from "@better-auth/kysely-adapter";
import { requireMcpAuth } from "@better-auth/mcp";
import type { Kysely } from "kysely";
import type { JWTPayload } from "jose";
import type { BetterAuthOptions } from "@better-auth/core";
import { createAuthOptions } from "./auth-options";

// The auth instance is built lazily, on first use. The Workers runtime
// evaluates a module's top-level code before any request, when bindings
// and secrets are NOT yet populated (a deploy-time startup check proved
// this: reading env.AUTH_DB at module scope returned nothing usable and
// the module crashed). Everything that touches env therefore happens
// inside getAuth(), which the request path awaits. Memoized per isolate:
// the Kysely connection holds no request-specific data.

function buildAuth(input: {
	database: BetterAuthOptions["database"];
	secret: string;
	baseURL: string;
}) {
	return betterAuth(createAuthOptions(input));
}

export type AuthInstance = ReturnType<typeof buildAuth>;

export interface AuthState {
	instance: AuthInstance;
	// Kysely<any>: the connection is schema-less; Better Auth builds its
	// queries from the plugin schemas, not from a typed database interface.
	kysely: Kysely<any>;
	mcpResource: string;
}

let authStatePromise: Promise<AuthState> | undefined;

export function getAuth(): Promise<AuthState> {
	authStatePromise ??= (async (): Promise<AuthState> => {
		// The generated Env type does not declare the auth secrets yet.
		const envWithSecrets = env as typeof env & {
			BETTER_AUTH_SECRET: string;
			BETTER_AUTH_URL: string;
		};
		// In production BETTER_AUTH_URL is set (a deployed URL); the localhost
		// fallback covers local dev and the test environment, where no
		// .dev.vars value is loaded. The fallback matches the origin the
		// Cloudflare Vite plugin serves cf dev on (5173; 8787 was the
		// wrangler-era default and would point the OAuth challenge at a dead
		// port, which crashed the runtime with an unhandled fetch error).
		const configuredUrl =
			typeof envWithSecrets.BETTER_AUTH_URL === "string" ? envWithSecrets.BETTER_AUTH_URL : undefined;
		const baseURL = configuredUrl || "http://localhost:5173";
		const mcpResource = `${baseURL}/mcp`;

		// Connect the auth database (D1) through Kysely. createKyselyAdapter
		// wraps a database in a Kysely connection; it knows the D1 binding
		// shape (batch/exec/prepare).
		const { kysely } = await createKyselyAdapter({ database: env.AUTH_DB });
		if (!kysely) {
			throw new Error("Failed to create a Kysely connection for the AUTH_DB binding.");
		}

		const instance = buildAuth({
			database: { db: kysely, type: "sqlite", transaction: false },
			secret: envWithSecrets.BETTER_AUTH_SECRET,
			baseURL,
		});
		return { instance, kysely, mcpResource };
	})();
	return authStatePromise;
}

// ---------------------------------------------------------------------------
// Personal company rule: after sign-in, a user with no membership gets
// their own company and becomes its admin.
// ---------------------------------------------------------------------------

export async function ensurePersonalOrganization(headers: Headers): Promise<void> {
	const { instance: auth, kysely } = await getAuth();
	const session = await auth.api.getSession({ headers });
	if (!session?.user) return;
	// A plain DB read: the organization endpoints either need an active
	// organization already (listMembers without an organizationId throws
	// NO_ACTIVE_ORGANIZATION) or answer differently than we need, and a
	// brand-new user has no active organization by definition.
	const membership = await kysely
		.selectFrom("member")
		.select("id")
		.where("userId", "=", session.user.id)
		.executeTakeFirst();
	if (!membership) {
		await auth.api.createOrganization({
			// The slug must be unique across every organization, so each
			// user's personal company gets its own.
			body: { name: "Personal", slug: `personal-${session.user.id}` },
			headers,
		});
	}
}

// Better Auth's session cookie. In production (HTTPS) it is set with the
// __Secure- prefix; in local dev and tests over plain HTTP it is not, so
// match the bare name anywhere in the cookie string. (The prefix variant
// was missed here once: the personal-company step silently never ran in
// production while every test stayed green.)
const SESSION_COOKIE_MARKER = "better-auth.session_token=";

// Runs a request through Better Auth, and whenever the response
// establishes a session (sign-in, sign-up, or any OAuth/SSO callback)
// makes sure the user has a personal organization. Matching the
// session cookie rather than a URL covers every sign-in path. Also
// serves the OAuth discovery documents at the root (/.well-known/*).
export async function handleAuthRequest(request: Request): Promise<Response> {
	const { instance: auth } = await getAuth();
	const response = await auth.handler(request);
	const setCookies = response.headers.getSetCookie();
	if (setCookies.some((cookie) => cookie.includes(SESSION_COOKIE_MARKER))) {
		// Replay the cookies just set, so the plugin API runs with the
		// fresh session. An organization failure must not lose the
		// sign-in: log it and let the next sign-in retry (this step is
		// idempotent).
		try {
			const cookieHeader = setCookies
				.map((cookie) => cookie.slice(0, cookie.indexOf(";")))
				.join("; ");
			await ensurePersonalOrganization(new Headers({ cookie: cookieHeader }));
		} catch (error) {
			console.error("ensurePersonalOrganization failed:", error);
		}
	}
	return response;
}

// ---------------------------------------------------------------------------
// Tenant context: who is calling, and for which company.
//
// The user comes from the VERIFIED token (the sub claim), never from a
// tool argument. The company is read from the session row the token's
// sid points at, and the role from the membership table — both re-read
// on every request, so a company switch, a removal or a demotion takes
// effect on the next call.
// ---------------------------------------------------------------------------

export interface TenantContext {
	userId: string;
	orgId: string;
	role: string;
}

// Per-request tenant contexts, keyed by the request the auth wrapper
// verified. The MCP server factory reads the context back through the
// request the SDK hands it; nothing enters from tool input.
const tenantContexts = new WeakMap<Request, TenantContext>();

export function getTenantContext(request: Request | undefined): TenantContext | undefined {
	return request ? tenantContexts.get(request) : undefined;
}

// A clear, recoverable JSON-RPC error for callers the server must refuse.
function jsonRpcError(status: number, message: string): Response {
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }),
		{ status, headers: { "content-type": "application/json" } },
	);
}

// Self-heal: a valid session whose active company was never set (an
// account created before the personal-company step ran, or whose org
// step failed once) gets one on its next MCP request, instead of
// refusing the user for a state they cannot fix from Claude's side.
// The organization plugin's server path (userId in the body, no request
// context) creates the company and the admin membership without a
// session; the session row is then pointed at the company directly.
// Returns the active org id, or null when nothing could be activated.
async function ensureActiveOrganizationForSession(
	sessionId: string,
	userId: string,
): Promise<string | null> {
	const { instance: auth, kysely } = await getAuth();
	const memberships = await kysely
		.selectFrom("member")
		.select(["organizationId", "createdAt"])
		.where("userId", "=", userId)
		.orderBy("createdAt", "asc")
		.execute();
	let orgId: string | null = null;
	if (memberships.length === 0) {
		const organization = (await auth.api.createOrganization({
			// Server path: userId in the body creates the company for that
			// user without a session; creatorRole makes them its admin.
			body: { name: "Personal", slug: `personal-${userId}`, userId },
		})) as unknown as { id?: string };
		orgId = organization?.id ?? null;
	} else {
		// The user belongs to a company already (added by an admin); the
		// oldest membership is a sensible default, and a company switch
		// can change it later.
		orgId = memberships[0].organizationId as string;
	}
	if (!orgId) return null;
	await kysely
		.updateTable("session")
		.set({ activeOrganizationId: orgId })
		.where("id", "=", sessionId)
		.execute();
	return orgId;
}

// Resolve the tenant context from verified token claims. The token binds
// the user (sub) to the sign-in session it was minted for (sid); the
// session row carries the company the user chose when they connected
// (activeOrganizationId, set by the organization plugin). Returns a
// Response (a refusal with a clear reason) instead of a context when the
// caller has no right to use the server.
async function resolveTenantContext(claims: JWTPayload): Promise<TenantContext | Response> {
	const { kysely } = await getAuth();
	const userId = typeof claims.sub === "string" ? claims.sub : undefined;
	const sessionId = typeof claims.sid === "string" ? claims.sid : undefined;
	if (!userId || !sessionId) {
		return jsonRpcError(
			403,
			"Your token is not bound to a sign-in session, so the server cannot tell which company it acts for.",
		);
	}
	const session = await kysely
		.selectFrom("session")
		.select(["activeOrganizationId", "expiresAt"])
		.where("id", "=", sessionId)
		.where("userId", "=", userId)
		.executeTakeFirst();
	if (!session || new Date(session.expiresAt as string) <= new Date()) {
		return jsonRpcError(403, "Your sign-in session has expired or was signed out. Reconnect the app.");
	}
	let orgId = session.activeOrganizationId as string | null;
	if (!orgId) {
		orgId = await ensureActiveOrganizationForSession(sessionId, userId);
		if (!orgId) {
			return jsonRpcError(
				403,
				"Your session has no company on it and none could be created. Sign in again to retry.",
			);
		}
	}
	const member = await kysely
		.selectFrom("member")
		.select("role")
		.where("userId", "=", userId)
		.where("organizationId", "=", orgId)
		.executeTakeFirst();
	if (!member) {
		// The membership row is gone (removed) or names a company the user
		// never belonged to.
		return jsonRpcError(403, "You are no longer a member of that company.");
	}
	return { userId, orgId, role: String(member.role) };
}

// Guards a tool handler: every tool requires a resolved tenant context.
// In normal operation the auth wrapper always provides one; if that
// plumbing ever breaks, the tool fails loudly instead of acting on
// unknown authority.
export function requireTenant(tenant: TenantContext | undefined): TenantContext {
	if (!tenant) {
		throw new Error("No tenant context: the request reached a tool without a verified token.");
	}
	return tenant;
}

// The members of one company, with their names and emails — data for the
// admin-only list_company_members tool. Reads only; role decisions were
// already made in resolveTenantContext.
export interface CompanyMember {
	userId: string;
	name: string;
	email: string;
	role: string;
}

export async function listCompanyMembers(orgId: string): Promise<CompanyMember[]> {
	const { kysely } = await getAuth();
	const rows = await kysely
		.selectFrom("member")
		.innerJoin("user", "user.id", "member.userId")
		.select(["member.userId", "member.role", "user.name", "user.email"])
		.where("member.organizationId", "=", orgId)
		.orderBy("member.role", "asc")
		.orderBy("user.name", "asc")
		.execute();
	return rows.map((row) => ({
		userId: String(row.userId),
		name: String(row.name),
		email: String(row.email),
		role: String(row.role),
	}));
}

// Wraps the MCP handler so that every request it serves has a verified
// token and a tenant context. Unauthenticated requests get the RFC 9728
// challenge (a JSON-RPC 401 with a WWW-Authenticate header naming the
// discovery URL); verified requests get the tenant context stored under
// the request itself, and refusals (no company, no membership) become a
// 403 with a clear reason.
export function serveProtectedMcp(
	mcpHandler: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>,
	env: Env,
	ctx: ExecutionContext,
): (request: Request) => Promise<Response> {
	return async (request) => {
		const { instance: auth, mcpResource: resource } = await getAuth();
		return requireMcpAuth(
			auth,
			async (request_, claims) => {
				const tenant = await resolveTenantContext(claims);
				if (tenant instanceof Response) return tenant;
				tenantContexts.set(request_, tenant);
				return mcpHandler(request_, env, ctx);
			},
			{ resource },
		)(request);
	};
}
