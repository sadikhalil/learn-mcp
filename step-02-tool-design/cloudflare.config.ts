import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-26",
		entrypoint,
		env: {
			// Shared notes store: every copy of the Worker reads and writes this namespace.
			NOTES: bindings.kv({ id: "e20660024c6848a1959b7d59720019c9" }),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});
