-- Step 06: who created each order.
--
-- create_order records the signed-in user's id here, taken from the verified
-- token (never from tool input), so authorship cannot be forged and no role
-- can create orders for someone else. Nullable: seeded and imported history
-- predates the tool and has no author.
--
-- No foreign key: users live in the D1 auth database, a different store from
-- this Neon business database, so referential integrity for users is
-- enforced by the request path (the token) instead of the schema.
ALTER TABLE orders ADD COLUMN created_by text;

COMMENT ON COLUMN orders.created_by IS
	'User id of the signed-in user who created the order, from the verified token. NULL for seeded or imported history.';
