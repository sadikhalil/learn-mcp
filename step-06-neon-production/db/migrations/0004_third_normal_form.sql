-- 0004: Third normal form (3NF).
--
-- Rule: no non-key column depends on another non-key column. In products,
-- product_id -> category -> category_description: the description describes
-- the category, not the product. Keeping it on every product repeats the same
-- category facts on every product row and makes a category change a
-- multi-row update. Move categories to their own table and reference them.
--
-- unit_price on order_items stays on purpose: it is the price paid on that
-- sale, not a copy of products.list_price. A catalog price change must not
-- rewrite old invoices, so this is the one deliberate exception to 3NF.

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name),
  CHECK (btrim(name) <> ''),
  CHECK (btrim(description) <> '')
);

COMMENT ON TABLE categories IS
  'One row per product category per company, with its description stored once.';

INSERT INTO categories (org_id, category_id, name, description)
SELECT
  org_id,
  'CAT-' || lpad(row_number() OVER (PARTITION BY org_id ORDER BY category)::text, 3, '0'),
  category,
  category_description
FROM (
  SELECT DISTINCT org_id, category, category_description
  FROM products
) AS distinct_categories;

ALTER TABLE products ADD COLUMN category_id text;

UPDATE products AS product
SET category_id = category.category_id
FROM categories AS category
WHERE category.org_id = product.org_id
  AND category.name = product.category;

ALTER TABLE products ALTER COLUMN category_id SET NOT NULL;

ALTER TABLE products
  ADD CONSTRAINT products_category_fk
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id);

ALTER TABLE products
  DROP COLUMN category,
  DROP COLUMN category_description;
