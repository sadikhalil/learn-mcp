import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		// The pinned workerd binary supports dates up to 2026-12-31; today is 2027-01-01 UTC.
		compatibilityDate: "2026-12-31",
		entrypoint,
		env: {
			// Step 05's auth-only D1 database for Better Auth.
			AUTH_DB: bindings.d1({ id: "ab26e670-804b-4f43-a445-e61b3e005850" }),
			// Neon Postgres connection string for the business database. The value
			// is a secret: locally it comes from .dev.vars, deployed it is set with
			// `npx cf workers secrets update DATABASE_URL`. Step 06 replaces direct
			// access with a Hyperdrive binding.
			DATABASE_URL: bindings.secret(),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});
