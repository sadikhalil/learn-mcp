import { queryRows } from "./db";

export interface SchemaColumn {
	name: string;
	type: string;
	nullable: boolean;
}

export interface SchemaTable {
	schema: string;
	name: string;
	columns: SchemaColumn[];
	primaryKey: string | null;
	foreignKeys: string[];
	uniqueConstraints: string[];
	checks: string[];
}

interface ColumnRow {
	schema_name: string;
	table_name: string;
	column_name: string;
	data_type: string;
	nullable: boolean;
}

interface ConstraintRow {
	schema_name: string;
	table_name: string;
	constraint_name: string;
	constraint_type: string;
	definition: string;
}

// Fixed catalog queries: they describe table shapes and constraints only, never
// row data, and stay readable by the model through describe_schema.
export async function describeSchema(): Promise<SchemaTable[]> {
	const [columns, constraints] = await Promise.all([
		queryRows<ColumnRow>(`
			SELECT
			  n.nspname AS schema_name,
			  c.relname AS table_name,
			  a.attname AS column_name,
			  format_type(a.atttypid, a.atttypmod) AS data_type,
			  NOT a.attnotnull AS nullable
			FROM pg_attribute AS a
			JOIN pg_class AS c ON c.oid = a.attrelid
			JOIN pg_namespace AS n ON n.oid = c.relnamespace
			WHERE n.nspname IN ('public', 'staging')
			  AND c.relkind = 'r'
			  AND c.relname <> 'schema_migrations'
			  AND a.attnum > 0
			  AND NOT a.attisdropped
			ORDER BY n.nspname, c.relname, a.attnum
		`),
		queryRows<ConstraintRow>(`
			SELECT
			  n.nspname AS schema_name,
			  c.relname AS table_name,
			  con.conname AS constraint_name,
			  con.contype::text AS constraint_type,
			  pg_get_constraintdef(con.oid) AS definition
			FROM pg_constraint AS con
			JOIN pg_class AS c ON c.oid = con.conrelid
			JOIN pg_namespace AS n ON n.oid = c.relnamespace
			WHERE n.nspname IN ('public', 'staging')
			  AND c.relname <> 'schema_migrations'
			  AND con.contype IN ('p', 'f', 'u', 'c')
			ORDER BY n.nspname, c.relname, con.contype, con.conname
		`),
	]);

	const tables = new Map<string, SchemaTable>();
	for (const column of columns) {
		const key = `${column.schema_name}.${column.table_name}`;
		let table = tables.get(key);
		if (!table) {
			table = {
				schema: column.schema_name,
				name: column.table_name,
				columns: [],
				primaryKey: null,
				foreignKeys: [],
				uniqueConstraints: [],
				checks: [],
			};
			tables.set(key, table);
		}
		table.columns.push({
			name: column.column_name,
			type: column.data_type,
			nullable: column.nullable,
		});
	}
	for (const constraint of constraints) {
		const table = tables.get(`${constraint.schema_name}.${constraint.table_name}`);
		if (!table) continue;
		switch (constraint.constraint_type) {
			case "p":
				table.primaryKey = constraint.definition;
				break;
			case "f":
				table.foreignKeys.push(constraint.definition);
				break;
			case "u":
				table.uniqueConstraints.push(constraint.definition);
				break;
			case "c":
				table.checks.push(constraint.definition);
				break;
		}
	}
	return [...tables.values()];
}

export function formatSchemaSummary(tables: SchemaTable[]): string {
	if (tables.length === 0) {
		return "No tables were found in the public or staging schema. Run the migrations and try again.";
	}
	const lines: string[] = [];
	for (const table of tables) {
		const columns = table.columns
			.map((column) => `${column.name} ${column.type}${column.nullable ? "" : " NOT NULL"}`)
			.join(", ");
		lines.push(`${table.schema}.${table.name} (${columns})`);
		if (table.primaryKey) lines.push(`  Primary key: ${table.primaryKey}`);
		for (const fk of table.foreignKeys) lines.push(`  Foreign key: ${fk}`);
		for (const unique of table.uniqueConstraints) lines.push(`  Unique: ${unique}`);
		for (const check of table.checks) lines.push(`  Check: ${check}`);
	}
	return lines.join("\n");
}
