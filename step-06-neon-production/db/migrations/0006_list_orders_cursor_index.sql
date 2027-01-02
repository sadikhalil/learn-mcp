-- Step 06: the index list_orders' keyset pagination walks.
--
-- The tool pages with ORDER BY ordered_on DESC, order_id DESC and advances
-- the cursor with (ordered_on, order_id) < (last seen pair). This index lets
-- Postgres read the rows already in page order instead of sorting the whole
-- order history for every page, so page 50 is as fast as page 1 as the
-- history grows.
CREATE INDEX IF NOT EXISTS orders_cursor_idx
	ON orders (org_id, ordered_on DESC, order_id DESC);

COMMENT ON INDEX orders_cursor_idx IS
	'Keyset pagination order for list_orders: newest order of a company first, stable tiebreak on order_id.';
