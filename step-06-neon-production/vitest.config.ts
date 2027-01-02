import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest(({ inject }) => ({
			config: true,
			miniflare: {
				// Replace the DATABASE_URL secret with the test run's own database,
				// so tests never touch the dev or production branch. HYPERDRIVE is
				// a duck-typed stand-in for the real binding: the Worker reads
				// .connectionString, so the tests exercise the deployed code path
				// as the least-privilege connector role (password generated per
				// run by the global setup).
				bindings: {
					DATABASE_URL: inject("testDatabaseUrl"),
					HYPERDRIVE: { connectionString: inject("connectorDatabaseUrl") },
				},
			},
		})),
	],
	test: {
		globalSetup: ["./vitest.global-setup.ts"],
		// Seeding fixtures and creating throwaway Neon branches are network
		// round-trips, so hooks get a wider budget than the default 10s.
		hookTimeout: 60_000,
	},
});
