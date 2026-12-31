// Configuration for the Better Auth CLI only (npx auth generate --config src/auth-cli.ts).
//
// The CLI loads this file in plain Node, outside the Workers runtime, so
// the D1 binding does not exist there. Node's built-in in-memory SQLite
// stands in: schema generation only needs the schema shape, and a fresh
// empty database introspects as empty, so the generated migration contains
// every CREATE TABLE. The secret and URL are placeholders the CLI never
// uses. Better Auth accepts a raw DatabaseSync and builds its kysely
// adapter from it, exactly as it does for the D1 binding in the Worker.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { createAuthOptions } from "./auth-options";

export const auth = betterAuth(
	createAuthOptions({
		database: new DatabaseSync(":memory:"),
		secret: "cli-only-placeholder-secret",
		baseURL: "http://localhost:8787",
	}),
);
