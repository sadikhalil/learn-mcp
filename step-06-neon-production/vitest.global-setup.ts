// Vitest global setup. It runs in Node before the Workers test pool starts.
//
// The tests need a real Postgres database: a mock cannot catch a wrong SQL
// statement. This file gives each test run its own database:
//   * If TEST_DATABASE_URL is set (in the shell or in .env.test), use that
//     dedicated, disposable test database (for example a local Postgres
//     database or a separate Neon branch).
//   * Otherwise create a throwaway Neon branch from NEON_PARENT_BRANCH
//     (default: step6), apply db/migrations to it, and delete the branch when
//     the run ends, even if tests fail.
//
// After the migrations, the setup also gives the connector role
// (stockroom_app) a fresh random password, kept only in this process's
// memory, and provides the tests a connection string for that role. That is
// how tests exercise the Worker's real, least-privilege access without any
// password living in a file, a log or the repository.
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { runMigrations } from "./db/migrate.ts";
import type { MigrationFile } from "./db/migrate.ts";
import { readKeyValueFile } from "./scripts/env.ts";

const projectRoot = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(projectRoot, "db", "migrations");
const neonApiBase = "https://console.neon.tech/api/v2";

// The connector role migration 0005 creates. Its password never lives in a
// file or a migration: each test run generates one in memory and ALTERs the
// role to it through the owner connection.
const CONNECTOR_ROLE = "stockroom_app";

// Vitest passes the root TestProject to global setup. We only need provide().
interface GlobalSetupProject {
	provide(key: "testDatabaseUrl", value: string): void;
	provide(key: "connectorDatabaseUrl", value: string): void;
}

interface TestEnvironment {
	testDatabaseUrl?: string;
	neonApiKey?: string;
	neonProjectId?: string;
	neonParentBranch?: string;
}

interface NeonBranch {
	id: string;
	name: string;
}

interface NeonOperation {
	id: string;
	status: string;
}

interface NeonCreateBranchResponse {
	branch: NeonBranch;
	operations?: NeonOperation[];
	roles?: Array<{ name: string }>;
	databases?: Array<{ name: string; owner_name?: string }>;
}

async function readTestEnvironment(): Promise<TestEnvironment> {
	const fileValues = await readKeyValueFile(join(projectRoot, ".env.test"));
	const pick = (key: string): string | undefined => {
		const fromShell = process.env[key]?.trim();
		if (fromShell) return fromShell;
		const fromFile = fileValues[key]?.trim();
		return fromFile || undefined;
	};
	return {
		testDatabaseUrl: pick("TEST_DATABASE_URL"),
		neonApiKey: pick("NEON_API_KEY"),
		neonProjectId: pick("NEON_PROJECT_ID"),
		neonParentBranch: pick("NEON_PARENT_BRANCH"),
	};
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function neonRequest<T>(
	apiKey: string,
	path: string,
	init: { method?: string; body?: string } = {},
): Promise<T> {
	const response = await fetch(`${neonApiBase}${path}`, {
		method: init.method ?? "GET",
		headers: {
			authorization: `Bearer ${apiKey}`,
			accept: "application/json",
			...(init.body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: init.body,
	});
	const text = await response.text();
	if (!response.ok) {
		const detail = text.trim().slice(0, 500);
		throw new Error(
			`Neon API ${init.method ?? "GET"} ${path} failed (${response.status})${detail ? `: ${detail}` : ""}`,
		);
	}
	return (text.length === 0 ? undefined : JSON.parse(text)) as T;
}

async function resolveParentBranchId(
	apiKey: string,
	projectId: string,
	parentNameOrId: string,
): Promise<string> {
	if (parentNameOrId.startsWith("br-")) return parentNameOrId;
	const result = await neonRequest<{ branches?: NeonBranch[] }>(
		apiKey,
		`/projects/${projectId}/branches`,
	);
	const branches = result.branches ?? [];
	const match = branches.find((branch) => branch.name === parentNameOrId);
	if (!match) {
		const names = branches.map((branch) => branch.name).sort().join(", ") || "(none)";
		throw new Error(
			`Neon branch "${parentNameOrId}" was not found in project ${projectId}. Available branches: ${names}. Set NEON_PARENT_BRANCH in .env.test to one of those names, or to a branch id starting with br-.`,
		);
	}
	return match.id;
}

async function waitForNeonOperations(
	apiKey: string,
	projectId: string,
	operations: NeonOperation[],
): Promise<void> {
	const deadline = Date.now() + 120_000;
	for (const operation of operations) {
		let status = operation.status;
		while (status !== "finished" && status !== "skipped") {
			if (["failed", "error", "cancelled"].includes(status)) {
				throw new Error(
					`Neon operation ${operation.id} ended with status "${status}". Check the Neon console for details.`,
				);
			}
			if (Date.now() > deadline) {
				throw new Error(
					`Timed out waiting for Neon operation ${operation.id} (last status: "${status}").`,
				);
			}
			await delay(1000);
			const updated = await neonRequest<{ operation: { status: string } }>(
				apiKey,
				`/projects/${projectId}/operations/${operation.id}`,
			);
			status = updated.operation.status;
		}
	}
}

async function deleteNeonBranch(
	apiKey: string,
	projectId: string,
	branchId: string,
): Promise<void> {
	await neonRequest(apiKey, `/projects/${projectId}/branches/${branchId}`, { method: "DELETE" });
}

async function createTestBranch(
	apiKey: string,
	projectId: string,
	parentNameOrId: string,
): Promise<{ branchId: string; url: string }> {
	const parentId = await resolveParentBranchId(apiKey, projectId, parentNameOrId);
	const branchName = `test-step05-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const created = await neonRequest<NeonCreateBranchResponse>(
		apiKey,
		`/projects/${projectId}/branches`,
		{
			method: "POST",
			body: JSON.stringify({
				branch: { name: branchName, parent_id: parentId },
				endpoints: [{ type: "read_write" }],
			}),
		},
	);
	const branchId = created.branch.id;
	try {
		await waitForNeonOperations(apiKey, projectId, created.operations ?? []);
		const database = created.databases?.[0];
		const databaseName = database?.name ?? "neondb";
		const roleName =
			database?.owner_name ??
			created.roles?.find(
				(role) => !["authenticator", "anonymous", "authenticated"].includes(role.name),
			)?.name ??
			"neondb_owner";
		const query = new URLSearchParams({
			branch_id: branchId,
			database_name: databaseName,
			role_name: roleName,
		});
		const uri = await neonRequest<{ uri: string }>(
			apiKey,
			`/projects/${projectId}/connection_uri?${query}`,
		);
		return { branchId, url: uri.uri };
	} catch (error) {
		await deleteNeonBranch(apiKey, projectId, branchId).catch(() => {
			// Keep the original error; the branch id is in the message below.
		});
		throw error;
	}
}

async function applyMigrations(databaseUrl: string): Promise<string> {
	const names = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
	if (names.length === 0) {
		throw new Error(`No migration files were found in ${migrationsDir}.`);
	}
	const files: MigrationFile[] = await Promise.all(
		names.map(async (name) => ({
			name,
			sql: await readFile(join(migrationsDir, name), "utf8"),
		})),
	);
	const client = new Client({ connectionString: databaseUrl });
	client.on("error", (error) => {
		console.error(
			"Test database client error:",
			error instanceof Error ? error.message : String(error),
		);
	});
	try {
		await client.connect();
		const result = await runMigrations(client, files);
		if (result.applied.length > 0) {
			console.log(`Test database: applied migrations ${result.applied.join(", ")}.`);
		}
		const connectorUrl = await setConnectorPassword(client, databaseUrl);
		return connectorUrl;
	} finally {
		await client.end().catch(() => {
			// Connection may already be closed.
		});
	}
}

/**
 * Gives the connector role a fresh random password for this run and returns
 * the connection string that logs in with it.
 *
 * The password is generated in memory (24 random bytes, hex — no SQL
 * metacharacters, so the interpolation below is safe), ALTERed through the
 * owner connection, and never written anywhere. Each run re-randomizes it,
 * so a password that leaked from one run is worthless for the next.
 */
async function setConnectorPassword(owner: Client, ownerUrl: string): Promise<string> {
	const password = randomBytes(24).toString("hex");
	await owner.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD '${password}'`);
	const url = new URL(ownerUrl);
	url.username = CONNECTOR_ROLE;
	url.password = password;
	return url.toString();
}

export default async function setup(
	project: GlobalSetupProject,
): Promise<() => Promise<void>> {
	const environment = await readTestEnvironment();

	if (environment.testDatabaseUrl) {
		await applyMigrations(environment.testDatabaseUrl);
		project.provide("testDatabaseUrl", environment.testDatabaseUrl);
		console.log("Test database: using the dedicated database in TEST_DATABASE_URL.");
		return async () => {};
	}

	if (!environment.neonApiKey || !environment.neonProjectId) {
		throw new Error(
			[
				"Tests need a real Postgres test database, and none is configured.",
				"Option 1 (recommended): create a git-ignored .env.test file in step-06-neon-production/ with:",
				"  NEON_API_KEY=<your Neon API key>",
				"  NEON_PROJECT_ID=<your Neon project id>",
				"  NEON_PARENT_BRANCH=step6",
				"Each test run then creates a throwaway Neon branch from step6, applies db/migrations and deletes the branch afterwards.",
				"Option 2: set TEST_DATABASE_URL=<connection string for a dedicated, disposable test database> in .env.test or your shell.",
				"Never point TEST_DATABASE_URL at your dev or production branch: the tests write data to it.",
			].join("\n"),
		);
	}

	const apiKey = environment.neonApiKey;
	const projectId = environment.neonProjectId;
	let branch: { branchId: string; url: string } | undefined;
	try {
		branch = await createTestBranch(
			apiKey,
			projectId,
			environment.neonParentBranch ?? "step6",
		);
		const connectorUrl = await applyMigrations(branch.url);
		project.provide("testDatabaseUrl", branch.url);
		project.provide("connectorDatabaseUrl", connectorUrl);
		console.log(`Test database: created Neon branch ${branch.branchId} and applied migrations.`);
	} catch (error) {
		if (branch) {
			await deleteNeonBranch(apiKey, projectId, branch.branchId).catch(() => {
				// Keep the original setup error.
			});
		}
		throw error;
	}

	const branchToDelete = branch;
	return async () => {
		try {
			await deleteNeonBranch(apiKey, projectId, branchToDelete.branchId);
			console.log(`Test database: deleted Neon branch ${branchToDelete.branchId}.`);
		} catch (error) {
			console.warn(
				`Could not delete the test Neon branch ${branchToDelete.branchId}: ${error instanceof Error ? error.message : String(error)}. Delete it in the Neon console.`,
			);
		}
	};
}
