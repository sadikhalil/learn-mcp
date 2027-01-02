import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		// The pinned workerd binary supports dates up to 2026-12-31; today is 2027-01-01 UTC.
		compatibilityDate: "2026-12-31",
		entrypoint,
		env: {
			// Step 06's auth-only D1 database for Better Auth
			// (learn-mcp-step-06-auth, created for this step so no resource is
			// shared with the earlier steps while they are graded).
			AUTH_DB: bindings.d1({ id: "0ef95438-02bb-4036-a333-8ef665924bab" }),
			// Neon Postgres connection string for the business database. The value
			// is a secret: locally it comes from .dev.vars, deployed it is set with
			// `npx cf workers secrets update DATABASE_URL`. Step 06 replaces direct
			// access with a Hyperdrive binding.
			DATABASE_URL: bindings.secret(),
			// Pooled, cached-free connection pool in front of the production
			// Neon branch (step6), created by the learner with the connector
			// role's credentials. Query caching is disabled on this config: the
			// cache cannot see app.tenant_id, so a cached answer could hand one
			// company another company's rows. The temporary DATABASE_URL secret
			// above stays until the deploy proves Hyperdrive alone works, then
			// it is deleted.
			HYPERDRIVE: bindings.hyperdrive({ id: "981a29fbdf5a4c35a8293c2aa0796325" }),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});
