// One-off helper: creates the Hyperdrive config by passing hyperdrive.json's
// content to `cf` as a proper argument. We do not use
// `npx cf hyperdrive create --body (Get-Content ...)` because PowerShell's
// argument quoting strips the embedded double quotes and cf rejects the
// result as invalid JSON. Node's child_process quotes argv itself, so the
// body arrives intact.
//
// Run it in your own terminal (it reads the password from hyperdrive.json,
// which is git-ignored and deleted after the run):
//   node scripts/hyperdrive-create.mjs
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const body = readFileSync(join(projectRoot, "hyperdrive.json"), "utf8");

// Run the installed CLI's entry script directly with exact argv (no shell),
// so the JSON arrives byte-for-byte. `npx cf` goes through a .cmd shim, which
// re-quotes the body and breaks the embedded double quotes.
const result = spawnSync(
	process.execPath,
	[
		join(projectRoot, "node_modules", "cf", "bin", "cf"),
		"hyperdrive",
		"create",
		"--body",
		body,
		...process.argv.slice(2),
	],
	{ stdio: "inherit" },
);
process.exitCode = result.status ?? 1;
