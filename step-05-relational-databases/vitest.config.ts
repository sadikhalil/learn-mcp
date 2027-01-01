import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest(({ inject }) => ({
			config: true,
			miniflare: {
				// Replace the DATABASE_URL secret with the test run's own database,
				// so tests never touch the dev or production branch.
				bindings: {
					DATABASE_URL: inject("testDatabaseUrl"),
				},
			},
		})),
	],
	test: {
		globalSetup: ["./vitest.global-setup.ts"],
	},
});
