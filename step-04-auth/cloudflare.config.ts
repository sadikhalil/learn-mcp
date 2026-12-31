import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-27",
		entrypoint,
		env: {
			// Step 04's own notes store, separate from Step 03 so earlier steps stay live.
			NOTES: bindings.kv({ id: "db85a07a89b64ba0be52b984ce2cf3d7" }),
			// Step 04's auth-only D1 database for Better Auth.
			AUTH_DB: bindings.d1({ id: "84e2513b-5db7-4348-b15a-4dca2e9a27bf" }),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});
