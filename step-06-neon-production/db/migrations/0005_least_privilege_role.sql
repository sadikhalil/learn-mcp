-- Step 06: the least-privilege connector role the Worker logs in as.
--
-- Created here, in a committed migration with NOBYPASSRLS, never in the
-- Neon console: roles made in the console or API join neon_superuser and
-- get BYPASSRLS, which silently skips every row-level security policy.
-- Roles created with SQL get only the basic public schema privileges and
-- must be granted exactly what the server needs.
--
-- Neon branches copy roles from their parent, so every branch created from
-- step-06 after this migration has run there (the dev branch, and every
-- throwaway test branch) already carries this role. The DO block keeps the
-- migration idempotent: a plain CREATE ROLE would fail on those branches.
--
-- The password is deliberately NOT set here. A committed password would be
-- public in the learner's fork; it is set outside migrations, per branch,
-- in the owner's own terminal.

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
		CREATE ROLE stockroom_app LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
	END IF;
END
$$;

COMMENT ON ROLE stockroom_app IS
	'Connector role the learn-mcp Worker logs in as. Read/write on business rows only: no DDL, no TRUNCATE, no BYPASSRLS. Password is set outside migrations and never committed.';

-- Schema access: the Worker reads business tables in public and the flat
-- sheet behind compare_designs in staging. USAGE lets it resolve names; it
-- grants no object rights and no CREATE (so it cannot add tables).
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Row access: exactly what today's tools need. No DELETE (no tool deletes),
-- no TRUNCATE (row-level security does not apply to it), no DDL rights.
GRANT SELECT, INSERT, UPDATE ON
	customers,
	products,
	categories,
	orders,
	order_items,
	staging.flat_sales,
	staging.sales_lines_1nf
TO stockroom_app;
