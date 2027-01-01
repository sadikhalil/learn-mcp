-- 0002: First normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups such as
-- "Ceramic Mug 350ml; Paper Filters 100ct". The staging sheet breaks 1NF in
-- product_name, category, unit_price and quantity: a few rows hold several
-- products separated by semicolons.
--
-- This migration turns every sheet row into one row per product line, so each
-- cell has a single value. Customer, product and order facts still repeat on
-- every line; the next migration removes those partial dependencies.

CREATE TABLE staging.sales_lines_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  product_name text NOT NULL,
  ordered_on date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  category text NOT NULL,
  unit_price numeric(12, 4) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity <> 0),
  -- One line per product per order: the product belongs to the order as a whole.
  PRIMARY KEY (org_id, order_id, product_name),
  CHECK (btrim(product_name) <> ''),
  CHECK (btrim(customer_name) <> ''),
  CHECK (btrim(customer_email) <> ''),
  CHECK (btrim(customer_city) <> ''),
  CHECK (btrim(category) <> '')
);

COMMENT ON TABLE staging.sales_lines_1nf IS
  'The flat sales sheet after 1NF: one row per order line, each cell a single value.';

-- unnest(...) on several semicolon-separated columns splits them together,
-- pairing each product with its own category, price and quantity.
INSERT INTO staging.sales_lines_1nf (
  org_id,
  order_id,
  product_name,
  ordered_on,
  customer_name,
  customer_email,
  customer_city,
  category,
  unit_price,
  quantity
)
SELECT
  f.org_id,
  f.order_id,
  btrim(part.product_name),
  f.ordered_on,
  btrim(f.customer_name),
  btrim(f.customer_email),
  btrim(f.customer_city),
  btrim(part.category),
  btrim(part.unit_price)::numeric(12, 4),
  btrim(part.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS part(product_name, category, unit_price, quantity);
