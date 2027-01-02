// Shared helpers for scripts that run on Node (not inside the Worker).
// The connection string is read from the shell if set, otherwise from the
// git-ignored .dev.vars file, so a password is never typed into a command
// line or printed.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function readKeyValueFile(filePath: string): Promise<Record<string, string>> {
	let text: string;
	try {
		text = await readFile(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const values: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		const equals = line.indexOf("=");
		if (equals <= 0) continue;
		const key = line.slice(0, equals).trim();
		let value = line.slice(equals + 1).trim();
		if (
			value.length >= 2 &&
			((value.startsWith('"') && value.endsWith('"')) ||
				(value.startsWith("'") && value.endsWith("'")))
		) {
			value = value.slice(1, -1);
		}
		values[key] = value;
	}
	return values;
}

export async function resolveDatabaseUrl(projectRoot: string): Promise<string> {
	const fromShell = process.env.DATABASE_URL?.trim();
	if (fromShell) return fromShell;
	const local = await readKeyValueFile(join(projectRoot, ".dev.vars"));
	const value = local.DATABASE_URL?.trim();
	if (!value) {
		throw new Error(
			"DATABASE_URL is not set. Add DATABASE_URL=<your dev branch connection string> to .dev.vars (git-ignored), or set DATABASE_URL in your shell for another branch.",
		);
	}
	return value;
}
