// Test-only OAuth helper: runs the real authorization-code flow against
// the Worker's own auth server (Better Auth), so every test call to /mcp
// carries a genuine token the same way Claude does.
//
// The flow exercised here is exactly the one a client runs in a browser:
// register (DCR), authorize with a session cookie, approve consent, then
// exchange the code for a token. Only the browser clicks are replaced by
// direct auth.api calls.
import { env } from "cloudflare:workers";
import { getAuth } from "../src/auth";

// The redirect URI a Claude-like client would register.
export const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

// PKCE S256: the challenge is the base64url SHA-256 of the verifier.
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
	const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

// The MCP resource identifier of the auth instance under test.
export async function mcpResource(): Promise<string> {
	return (await getAuth()).mcpResource;
}

// The origin a real browser fetch from the site's own pages would send:
// the configured baseURL's origin (the site is served from the same
// origin it signs tokens with).
export async function browserOrigin(): Promise<string> {
	const { mcpResource: resource } = await getAuth();
	return new URL(resource).origin;
}

// Registers an OAuth client for the given signed-in user (the RFC 7591
// endpoint on this auth server is session-gated; real clients use CIMD,
// which is not part of these flows).
export async function registerTestClient(user: TestUser): Promise<{
	clientId: string;
	clientSecret: string | null;
}> {
	const { instance: auth } = await getAuth();
	const registered = await auth.api.registerOAuthClient({
		body: {
			redirect_uris: [REDIRECT_URI],
			client_name: `Step 06 test client (${user.email})`,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "client_secret_post",
			application_type: "web",
		},
		headers: new Headers({ cookie: user.sessionCookie }),
	});
	return pickClientFields(registered);
}

// Exchanges an authorization code (plus PKCE verifier and client
// credentials) for the token set.
export async function exchangeCodeForToken(
	client: { clientId: string; clientSecret: string | null },
	code: string,
	verifier: string,
): Promise<{ access_token: string }> {
	const { instance: auth, mcpResource: resource } = await getAuth();
	const token = (await auth.api.oauth2Token({
		body: {
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT_URI,
			client_id: client.clientId,
			client_secret: client.clientSecret ?? "",
			code_verifier: verifier,
			resource,
		},
	})) as unknown as { access_token?: string };
	if (!token?.access_token) {
		throw new Error(`Token exchange returned no access_token: ${JSON.stringify(token)}`);
	}
	return token as { access_token: string };
}

// The generated migration files, inlined at build time by Vite so the
// test (which runs inside the Workers runtime) never needs file access.
// import.meta.glob must be referenced by its full name (the transformer
// replaces it statically); the ambient Workers types don't know it, hence
// the suppression.
// @ts-expect-error import.meta.glob exists in the Vite transform, not in the ambient types
const migrations = import.meta.glob("../better-auth_migrations/*.sql", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

// The test environment's D1 simulation starts empty on every run, so the
// tests provision the auth schema themselves from the generated migration
// files. Idempotent: it only applies them when the tables are missing.
export async function ensureAuthSchema(): Promise<void> {
	const probe = await env.AUTH_DB.prepare(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
	).first();
	if (probe) return;
	const files = Object.keys(migrations).sort();
	if (files.length === 0) throw new Error("No Better Auth migrations found to apply.");
	for (const file of files) {
		await env.AUTH_DB.exec(migrations[file]);
	}
}

function cookiesFrom(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.slice(0, cookie.indexOf(";")))
		.join("; ");
}

function mergeCookies(...cookieHeaders: string[]): string {
	return cookieHeaders.filter((value) => value.length > 0).join("; ");
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface TestUser {
	userId: string;
	orgId: string;
	sessionCookie: string;
	email: string;
}

// A signed-in user who owns a personal company (as admin), the same state
// the /sign-in page produces for a first-time user.
export async function createUserWithCompany(label: string): Promise<TestUser> {
	const { instance: auth } = await getAuth();
	const email = `${label}-${crypto.randomUUID()}@example.com`;
	const signUp = await auth.api.signUpEmail({
		body: { email, password: `Correct-Horse-1-${crypto.randomUUID()}`, name: `Test ${label}` },
		asResponse: true,
	});
	if (!signUp.ok) {
		throw new Error(`signUpEmail failed: ${signUp.status} ${await signUp.text()}`);
	}
	const sessionCookie = cookiesFrom(signUp);
	const headers = new Headers({ cookie: sessionCookie });
	const session = await auth.api.getSession({ headers });
	if (!session?.user) throw new Error("No session after sign-up.");
	const organization = await auth.api.createOrganization({
		body: { name: `Company ${label}`, slug: `co-${label}-${crypto.randomUUID().slice(0, 8)}` },
		headers,
	});
	return { userId: session.user.id, orgId: organization.id, sessionCookie, email };
}

// An admin adds a user to the admin's company with the given role.
export async function addMemberToCompany(
	admin: TestUser,
	user: TestUser,
	role: "admin" | "member" | "owner",
): Promise<void> {
	const { instance: auth } = await getAuth();
	await auth.api.addMember({
		body: { userId: user.userId, organizationId: admin.orgId, role },
		headers: new Headers({ cookie: admin.sessionCookie }),
	});
}

// The user switches the company their session acts for. Takes effect on
// the next token (and, in production, on the next request).
export async function activateOrganization(user: TestUser, orgId: string): Promise<void> {
	const { instance: auth } = await getAuth();
	await auth.api.setActiveOrganization({
		body: { organizationId: orgId },
		headers: new Headers({ cookie: user.sessionCookie }),
	});
}

// A signed-in user with NO company at all (the org step never ran).
export async function createUserWithoutCompany(label: string): Promise<TestUser> {
	const { instance: auth } = await getAuth();
	const email = `${label}-${crypto.randomUUID()}@example.com`;
	const signUp = await auth.api.signUpEmail({
		body: { email, password: `Correct-Horse-1-${crypto.randomUUID()}`, name: `Test ${label}` },
		asResponse: true,
	});
	if (!signUp.ok) {
		throw new Error(`signUpEmail failed: ${signUp.status} ${await signUp.text()}`);
	}
	const sessionCookie = cookiesFrom(signUp);
	const headers = new Headers({ cookie: sessionCookie });
	const session = await auth.api.getSession({ headers });
	if (!session?.user) throw new Error("No session after sign-up.");
	return { userId: session.user.id, orgId: "", sessionCookie, email };
}

function pickClientFields(client: unknown): { clientId: string; clientSecret: string | null } {
	const record = client as Record<string, unknown>;
	const clientId = record.clientId ?? record.client_id;
	const clientSecret = record.clientSecret ?? record.client_secret;
	if (typeof clientId !== "string") throw new Error(`DCR returned no client id: ${JSON.stringify(client)}`);
	return { clientId, clientSecret: typeof clientSecret === "string" ? clientSecret : null };
}

// Mints an access token bound to the MCP resource for this user's
// session, through the full authorization-code flow with PKCE.
export async function mintAccessToken(user: TestUser): Promise<string> {
	const { instance: auth } = await getAuth();
	const client = await registerTestClient(user);

	// Authorize (session cookie, PKCE): expect a redirect to the consent page.
	const { verifier, challenge } = await pkcePair();
	const authorizeQuery = new URLSearchParams({
		response_type: "code",
		client_id: client.clientId,
		redirect_uri: REDIRECT_URI,
		resource: await mcpResource(),
		code_challenge: challenge,
		code_challenge_method: "S256",
	});
	const authorize = await auth.api.oauth2Authorize({
		// The endpoint accepts GET (query) or POST (body); the API's input
		// type demands both, so the body stays empty.
		query: Object.fromEntries(authorizeQuery),
		body: {},
		headers: new Headers({ cookie: user.sessionCookie }),
		asResponse: true,
	});
	const location = authorize.headers.get("location");
	if (authorize.status !== 302 || !location) {
		throw new Error(`authorize did not redirect: ${authorize.status} ${await authorize.text()}`);
	}

	// Consent: the consent page posts the signed query it was given.
	const consentPage = new URL(location, "http://localhost:8787");
	const consent = await auth.api.oauth2Consent({
		body: { accept: true, oauth_query: consentPage.searchParams.toString() },
		headers: new Headers({
			cookie: mergeCookies(user.sessionCookie, cookiesFrom(authorize)),
		}),
	});
	const consentResult = consent as unknown as { redirect?: boolean; url?: string };
	if (!consentResult.redirect || !consentResult.url) {
		throw new Error(`consent did not redirect: ${JSON.stringify(consent)}`);
	}

	// The code arrives on the registered redirect URI.
	const callback = new URL(consentResult.url, "http://localhost:8787");
	const code = callback.searchParams.get("code");
	if (!code) throw new Error(`No code on the redirect: ${consentResult.url}`);

	const token = await exchangeCodeForToken(client, code, verifier);
	return token.access_token;
}
