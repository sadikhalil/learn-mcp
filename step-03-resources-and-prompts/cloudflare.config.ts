import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-27",
		entrypoint,
		env: {
			// Shared notes store: every copy of the Worker reads and writes this namespace.
			NOTES: bindings.kv({ id: "16cde23db2f04953a09741a8076f017b" }),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});
