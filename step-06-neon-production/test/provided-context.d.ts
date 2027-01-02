// vitest.global-setup.ts provides the test database URL under this key, and
// vitest.config.ts injects it into the Worker's DATABASE_URL binding.
import "vitest";

declare module "vitest" {
	export interface ProvidedContext {
		testDatabaseUrl: string;
		/** Connection string for the least-privilege connector role (stockroom_app), password generated per run. */
		connectorDatabaseUrl: string;
	}
}
