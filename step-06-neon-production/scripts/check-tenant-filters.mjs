// Static query check (book lesson 19.12): every SQL fragment in the tool
// modules that touches a business table must carry an org_id filter (or run
// under the tenant setting). Plain Node, because the Workers test runtime
// cannot read source files; wired in as npm's pretest so `npm test` runs it
// first.
//
// What this catches that the data matrix cannot: a query with no org_id
// filter still returns the right rows through row-level security, so the
// matrix sees nothing wrong. This search looks at the queries themselves.
// The runtime companion runs the ten named questions through the owner (who
// bypasses row-level security) in test/tenant-isolation.test.ts.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["src/sales.ts", "src/orders.ts", "src/schema-info.ts"];

// A whole word that is one of the business tables, only where a query would
// actually name it (after FROM/JOIN/INTO/UPDATE, optional schema prefix) —
// so an alias like "AS orders" or prose mentioning "customers" does not count.
const tableAfterKeyword =
	/(?:\bfrom\b|\bjoin\b|\binto\b|\bupdate\b)\s+(?:staging\.)?(customers|products|categories|orders|order_items|flat_sales|sales_lines_1nf)\b/i;

let failures = 0;

for (const file of files) {
	let text;
	try {
		text = await readFile(join(projectRoot, file), "utf8");
	} catch {
		continue; // The file may legitimately not exist in a given step.
	}
	const fragments = [...text.matchAll(/`((?:[^`\\]|\\.)*)`/gs)].map((match) => match[1]);
	for (const fragment of fragments) {
		// Only fragments that are actually SQL: a message like "list orders to
		// find it" mentions a table word but is not a query.
		if (!/\b(select|insert|update|delete|alter|create)\b/i.test(fragment)) continue;
		// A fragment may compose other constants (for example
		// ${FLAT_LINES_CTE}, which is checked on its own); judge the text
		// this fragment itself contains.
		const ownText = fragment.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "");
		if (!tableAfterKeyword.test(ownText)) continue;
		// org_id in the SQL, or set_config (the fragment runs inside a
		// forTenant transaction that set the tenant already). Anything else
		// touching business rows is a leak waiting for one wrong policy.
		if (!/org_id|set_config/.test(fragment)) {
			failures += 1;
			console.error(
				`FAIL ${file}: SQL fragment touches business tables without an org filter:\n${fragment
					.split("\n")
					.map((line) => `    ${line}`)
					.join("\n")}`,
			);
		}
	}
}

if (failures > 0) {
	console.error(`\n${failures} SQL fragment(s) missing an org_id filter. Fix them before committing.`);
	process.exit(1);
}
console.log("Tenant filter check: every business-table SQL fragment carries an org_id filter.");
