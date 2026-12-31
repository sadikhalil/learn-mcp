// CIMD transport tests: our auth setup must refuse redirecting metadata
// documents (301, 302, 303, 307, 308) but accept 304 Not Modified
// revalidation, because Better Auth's CIMD plugin revalidates a cached
// document with If-None-Match.
//
// The tests drive the REAL cimd client discovery (the same code path a
// Claude sign-in exercises) with a recording stub in place of the network.
// The stub returns what a redirect:"manual" fetch returns — the redirect
// response untouched — so the plugin's own refusal rules are what is under
// test. No outbound network is involved: the stub fabricates every
// Response, and the document URLs are fake HTTPS hosts the fetcher never
// contacts.
import { describe, expect, it } from "vite-plus/test";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

const BASE_URL = "https://auth.example.test";

// A minimal valid MCP-profile metadata document for a fake client. The
// client_id MUST equal the document URL (the plugin checks the binding).
function metadataDocument(clientIdUrl: string): string {
	return JSON.stringify({
		client_id: clientIdUrl,
		client_name: "Stub Client",
		redirect_uris: ["https://client.example.test/callback"],
		token_endpoint_auth_method: "none",
		grant_types: ["authorization_code"],
		response_types: ["code"],
	});
}

type RecordedCall = { url: string; init: RequestInit | undefined };

// The stub fetcher. Behavior is set per test case; every call is recorded
// so tests can assert the transport contract (manual redirects, conditional
// revalidation headers).
let stubBehavior: (url: string, init: RequestInit | undefined) => Response;
const recordedCalls: RecordedCall[] = [];

const stubFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	recordedCalls.push({ url, init });
	return Promise.resolve(stubBehavior(url, init));
};

// A dedicated auth instance for the transport tests: in-memory database,
// no Cloudflare bindings, the stub fetcher. The revalidation interval is
// 1 second (production uses 60 minutes), so the 304 test only needs a
// short wait before its second resolution revalidates.
const auth = betterAuth({
	baseURL: BASE_URL,
	plugins: [
		jwt({ disableSettingJwtHeader: true }),
		mcp({ resource: `${BASE_URL}/mcp`, loginPage: "/sign-in", consentPage: "/consent", allowDynamicClientRegistration: true }),
		cimd({
			// Mirrors the production wrapper in src/auth-options.ts: manual
			// redirects, whatever the caller asked for.
			fetchClientMetadataResource: (input, init) => stubFetch(input, { ...init, redirect: "manual" }),
			metadataProfile: "mcp-2026-07-28",
			metadataFetchPolicy: { minimumFetchInterval: 0 },
			metadataRevalidationInterval: 1,
		}),
		organization({ creatorRole: "admin" }),
	],
});

interface CimdDiscovery {
	id: string;
	matches: (clientId: string) => boolean;
	resolve: (ctx: unknown, clientId: string, previous: unknown) => Promise<unknown>;
}

async function getCimdDiscovery(): Promise<CimdDiscovery> {
	const context = await auth.$context;
	const plugins = (context.options as { plugins?: Array<Record<string, unknown>> }).plugins ?? [];
	for (const plugin of plugins) {
		const options = (plugin.options ?? {}) as Record<string, unknown>;
		const extensions = (options.extensions ?? []) as Array<Record<string, unknown>>;
		for (const extension of extensions) {
			const discovery = extension.clientDiscovery as CimdDiscovery | undefined;
			if (discovery?.id === "cimd") return discovery;
		}
	}
	throw new Error("The cimd client discovery was not registered.");
}

async function resolveClient(clientId: string, previous: unknown = null): Promise<unknown> {
	const context = await auth.$context;
	const discovery = await getCimdDiscovery();
	// The previous client is what production's getClient passes back: a
	// 304 response carries no metadata and is joined with this entry.
	return discovery.resolve({ context }, clientId, previous);
}

// Pulls the OAuth error body out of the APIError the resolver throws.
function errorBody(error: unknown): { error?: string; error_description?: string } {
	return ((error as { body?: unknown })?.body ?? {}) as {
		error?: string;
		error_description?: string;
	};
}

describe("cimd transport: redirects and revalidation", () => {
	it.each([301, 302, 303, 307, 308])("refuses a redirecting document (HTTP %i)", async (status) => {
		recordedCalls.length = 0;
		const clientId = `https://metadata.example/redirect-${status}/client.json`;
		stubBehavior = () =>
			new Response(null, {
				status,
				headers: { location: `https://metadata.example/redirect-${status}/target.json` },
			});

		let caught: unknown;
		try {
			await resolveClient(clientId);
		} catch (error) {
			caught = error;
		}
		const body = errorBody(caught);
		expect(body.error).toBe("invalid_client");
		expect(body.error_description).toContain(`HTTP ${status}`);

		// The transport contract: exactly one fetch attempt, no follow-up
		// request to the redirect target, and manual redirect mode.
		expect(recordedCalls).toHaveLength(1);
		expect(recordedCalls[0].init?.redirect).toBe("manual");
		expect(recordedCalls[0].url).toBe(clientId);
	});

	it("revalidates a cached document with If-None-Match and accepts 304", async () => {
		recordedCalls.length = 0;
		const clientId = "https://metadata.example/revalidate/client.json";
		let firstCall = true;
		stubBehavior = (url, init) => {
			if (firstCall) {
				return new Response(metadataDocument(url), {
					status: 200,
					headers: { "content-type": "application/json", etag: '"v1"' },
				});
			}
			// The revalidation: the plugin must present the stored ETag.
			const headers = new Headers(init?.headers);
			expect(headers.get("if-none-match")).toBe('"v1"');
			return new Response(null, { status: 304 });
		};

		const first = (await resolveClient(clientId)) as { name?: string; clientId?: string } | null;
		// The stored client record exposes the document's client_name as
		// the provider's `name` column.
		expect(
			first?.name,
			`DIAG first=${JSON.stringify(first)?.slice(0, 300)} calls=${recordedCalls.length}`,
		).toBe("Stub Client");
		expect(first?.clientId).toBe(clientId);

		// Wait past the 1-second test revalidation interval, so the second
		// resolution must revalidate instead of serving the fresh cache.
		await new Promise((resolve) => setTimeout(resolve, 1200));

		firstCall = false;
		const second = (await resolveClient(clientId, first)) as { name?: string } | null;
		expect(second?.name).toBe("Stub Client");

		// Two fetches total: the initial document and its 304 revalidation.
		expect(recordedCalls).toHaveLength(2);
	});

	it("refuses a document whose client_id does not match its URL", async () => {
		recordedCalls.length = 0;
		const clientId = "https://metadata.example/mismatch/client.json";
		stubBehavior = () =>
			new Response(
				JSON.stringify({
					client_id: "https://metadata.example/someone-else/client.json",
					client_name: "Impostor",
					redirect_uris: ["https://client.example.test/callback"],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		let caught: unknown;
		try {
			await resolveClient(clientId);
		} catch (error) {
			caught = error;
		}
		const body = errorBody(caught);
		expect(body.error).toBe("invalid_client");
		expect(body.error_description).toContain("does not match");
	});
});
