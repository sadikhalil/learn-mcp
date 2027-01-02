-- Step 06: row-level security on every business table.
--
-- The policy applies to ALL roles (not just the connector): ENABLE turns
-- filtering on, FORCE applies it to the table's owner too, and one policy per
-- table filters every read (USING) and every write (WITH CHECK) on the same
-- expression. A query with no company set — or an empty one — matches
-- nothing: NULLIF turns '' into NULL, and org_id = NULL is never true, so a
-- forgotten or leaked tenant setting fails closed instead of showing
-- everything.
--
-- Two things row-level security does NOT cover, closed elsewhere:
--   * TRUNCATE ignores policies entirely. The connector role is never
--     granted it (tested in test/role.test.ts). The owner inherently keeps
--     every right on Neon; the owner is migration/seed scripts only, and the
--     query check fails if a tool's SQL ever mentions TRUNCATE, DELETE or
--     DROP.
--   * The owner role on Neon has BYPASSRLS (verified in step planning). So
--     seed and migration scripts, and any test fixture seeding, must set
--     app.tenant_id themselves — the FORCE clause cannot stop a bypassing
--     owner. Migrations 0001-0004 predate this policy and run only on fresh
--     branches, where they build the tables they insert into.

DO $$
DECLARE
	target text;
BEGIN
	FOREACH target IN ARRAY ARRAY[
		'public.customers',
		'public.products',
		'public.categories',
		'public.orders',
		'public.order_items',
		'staging.flat_sales',
		'staging.sales_lines_1nf'
	]
	LOOP
		-- %s on purpose: the targets are fixed constants in this file
		-- (qualified names like public.customers), not user input; %I would
		-- quote the whole qualified name as a single identifier and fail.
		EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
		EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
		-- Postgres has no CREATE POLICY IF NOT EXISTS, so idempotency comes
		-- from drop-then-create: safe on branches that already carry the
		-- policy (copied from a parent branch).
		EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', target);
		EXECUTE format(
			$policy$
				CREATE POLICY tenant_isolation ON %s
				USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
				WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
			$policy$,
			target
		);
	END LOOP;
END
$$;

COMMENT ON POLICY tenant_isolation ON public.orders IS
	'One policy for all roles: a row is visible and writable only when app.tenant_id (set per transaction, from the verified token) equals the row''s org_id. No setting means no rows.';
