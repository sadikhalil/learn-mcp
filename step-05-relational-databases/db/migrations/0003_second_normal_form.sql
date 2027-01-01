-- 0003: Second normal form (2NF).
--
-- Rule: in a table with a composite key, every non-key column depends on the
-- WHOLE key, not on part of it. In staging.sales_lines_1nf the key is
-- (org_id, order_id, product_name):
--   * ordered_on depends only on (org_id, order_id) -> orders
--   * customer_name, customer_email and customer_city describe the customer,
--     not the product line -> customers
--   * category, category_description and list_price describe the product,
--     not the order -> products
--   * quantity and unit_price depend on the whole key -> order_items
--
-- products still carries category_description next to category. That is a
-- transitive dependency (product -> category -> description), which the next
-- migration (3NF) moves into its own categories table.
--
-- Customer and product ids are deterministic within a company (C-001, P-001)
-- so the seed script can copy the demo rows into another company unchanged;
-- because every key includes org_id, the same id may exist in many companies.

CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email),
  CHECK (btrim(name) <> ''),
  CHECK (position('@' IN email) > 1),
  CHECK (btrim(city) <> '')
);

COMMENT ON TABLE customers IS
  'One row per customer per company. A customer''s name, email and city are stored once.';

CREATE TABLE products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  name text NOT NULL,
  category text NOT NULL,
  category_description text NOT NULL,
  list_price numeric(12, 4) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  CHECK (btrim(name) <> ''),
  CHECK (btrim(category) <> '')
);

COMMENT ON TABLE products IS
  'One row per product per company. list_price follows the catalog; order_items keeps the price paid.';

CREATE TABLE orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  ordered_on date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id),
  CHECK (btrim(order_id) <> '')
);

COMMENT ON TABLE orders IS
  'One row per order per company, pointing at the customer who placed it.';

CREATE TABLE order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity <> 0),
  unit_price numeric(12, 4) NOT NULL CHECK (unit_price >= 0),
  -- The composite key includes org_id, so an order line can never point at
  -- another company's order or product.
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

COMMENT ON TABLE order_items IS
  'One row per product line on an order. unit_price is a deliberate copy of the price paid.';

-- Customers: one row per company and email. When a customer moved, the most
-- recent order carries the current city; the older city stays only in the
-- flat staging sheet, which is exactly what normalized storage fixes.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT
  latest.org_id,
  'C-' || lpad(row_number() OVER (PARTITION BY latest.org_id ORDER BY latest.email)::text, 3, '0'),
  latest.customer_name,
  latest.email,
  latest.customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email)
    org_id,
    customer_email AS email,
    customer_name,
    customer_city
  FROM staging.sales_lines_1nf
  ORDER BY org_id, customer_email, ordered_on DESC, order_id DESC
) AS latest;

-- Products: one row per company and product name. list_price is the latest
-- price the product sold at (the July price rise for House Blend Coffee 1kg
-- becomes the catalog price; earlier order lines keep what was paid).
INSERT INTO products (org_id, product_id, name, category, category_description, list_price)
SELECT
  latest.org_id,
  'P-' || lpad(row_number() OVER (PARTITION BY latest.org_id ORDER BY latest.product_name)::text, 3, '0'),
  latest.product_name,
  latest.category,
  CASE latest.category
    WHEN 'Coffee' THEN 'Roasted coffee beans and ground coffee'
    WHEN 'Tea' THEN 'Loose-leaf tea, chai blends and green tea'
    WHEN 'Equipment' THEN 'Brewing equipment, grinders and cold brew bottles'
    WHEN 'Accessories' THEN 'Filters, cloths and storage for coffee service'
    WHEN 'Tableware' THEN 'Cups, mugs and serving ware'
    ELSE 'Other products'
  END,
  latest.unit_price
FROM (
  SELECT DISTINCT ON (org_id, product_name)
    org_id,
    product_name,
    category,
    unit_price
  FROM staging.sales_lines_1nf
  ORDER BY org_id, product_name, ordered_on DESC, order_id DESC
) AS latest;

-- Orders: one row per company and order, pointing at its customer.
INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
SELECT DISTINCT
  line.org_id,
  line.order_id,
  customer.customer_id,
  line.ordered_on
FROM staging.sales_lines_1nf AS line
JOIN customers AS customer
  ON customer.org_id = line.org_id
 AND customer.email = line.customer_email;

-- Order lines: quantity and the price paid on that sale.
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  line.org_id,
  line.order_id,
  product.product_id,
  line.quantity,
  line.unit_price
FROM staging.sales_lines_1nf AS line
JOIN products AS product
  ON product.org_id = line.org_id
 AND product.name = line.product_name;
