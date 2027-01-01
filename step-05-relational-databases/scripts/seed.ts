// Copies the demo company's sales data into a company of your own, so your
// signed-in account can see it through the tools. Run with:
//   npm run db:seed -- --org <your-org-id>
// Find your org id in the Cloudflare D1 console or with:
//   npx cf d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
// (or add --local if you signed in only on your computer).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { copyDemoCompany } from "../db/seed.ts";
import { resolveDatabaseUrl } from "./env.ts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function targetOrgId(): string {
	const args = process.argv.slice(2);
	const flagIndex = args.indexOf("--org");
	if (flagIndex >= 0 && args[flagIndex + 1]) return args[flagIndex + 1].trim();
	// npm on Windows sometimes drops the "--org" flag and forwards only the
	// bare value, so a lone positional argument is accepted as well.
	const positional = args.find((arg) => !arg.startsWith("--"));
	if (positional?.trim()) return positional.trim();
	const fromEnv = process.env.SEED_ORG_ID?.trim();
	if (fromEnv) return fromEnv;
	throw new Error(
		"Pass the company (organization) id: npm run db:seed -- --org <your-org-id>. You can also set SEED_ORG_ID.",
	);
}

async function main(): Promise<void> {
	const url = await resolveDatabaseUrl(projectRoot);
	const orgId = targetOrgId();
	const client = new Client({ connectionString: url });
	client.on("error", (error) => {
		console.error("Postgres client error:", error instanceof Error ? error.message : String(error));
	});
	try {
		await client.connect();
		const result = await copyDemoCompany(client, orgId);
		if (!result.copied) {
			console.log(
				`Company ${orgId} already has data (${result.counts.customers} customers, ${result.counts.orders} orders); nothing copied.`,
			);
		} else {
			console.log(
				`Copied the demo data into company ${orgId}: ${result.counts.categories} categories, ${result.counts.customers} customers, ${result.counts.products} products, ${result.counts.orders} orders, ${result.counts.orderItems} order items, plus ${result.counts.flatRows} flat sheet rows for compare_designs.`,
			);
		}
	} finally {
		await client.end().catch(() => {
			// Connection may already be closed.
		});
	}
}

await main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
