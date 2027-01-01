-- 0001: load the messy flat sales spreadsheet into staging.
--
-- One row is one line of the sheet. Customer facts (name, email, city) and
-- product facts (name, category, price) repeat on every row, and a few rows
-- put several products in one cell (for example
-- 'Ceramic Mug 350ml; Paper Filters 100ct'). That repetition and those
-- multi-value cells are exactly what the 1NF, 2NF and 3NF migrations fix.
--
-- The sheet holds text because a spreadsheet cell can mix products and prices.
-- The normalized tables added next will give each column a proper type and
-- constraints.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id text NOT NULL,
  sheet_row_no integer NOT NULL,
  order_id text NOT NULL,
  ordered_on date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  unit_price text NOT NULL,
  quantity text NOT NULL,
  PRIMARY KEY (org_id, sheet_row_no)
);

COMMENT ON TABLE staging.flat_sales IS
  'Raw sales sheet before normalization. Every row is owned by a company (org_id).';

INSERT INTO staging.flat_sales (
  org_id,
  sheet_row_no,
  order_id,
  ordered_on,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  unit_price,
  quantity
)
SELECT
  'demo-company',
  v.sheet_row_no,
  v.order_id,
  v.ordered_on::date,
  v.customer_name,
  v.customer_email,
  v.customer_city,
  v.product_name,
  v.category,
  v.unit_price,
  v.quantity
FROM (VALUES
  -- January 2026
  (2,  'SO-2026-001', '2026-01-09', 'Maple Street Cafe',       'orders@maplestreet.example',   'Portland',    'House Blend Coffee 1kg',          'Coffee',      '18.5000', '6'),
  (3,  'SO-2026-001', '2026-01-09', 'Maple Street Cafe',       'orders@maplestreet.example',   'Portland',    'Paper Filters 100ct',             'Accessories', '4.2000',  '10'),
  (4,  'SO-2026-002', '2026-01-16', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '4'),
  (5,  'SO-2026-003', '2026-01-23', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Chai Latte Mix 1kg',              'Tea',         '15.4000', '5'),
  (6,  'SO-2026-003', '2026-01-23', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '24'),
  -- February 2026
  (7,  'SO-2026-004', '2026-02-04', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'House Blend Coffee 1kg',          'Coffee',      '18.5000', '12'),
  (8,  'SO-2026-004', '2026-02-04', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Paper Filters 100ct',             'Accessories', '4.2000',  '20'),
  (9,  'SO-2026-005', '2026-02-12', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '3'),
  (10, 'SO-2026-005', '2026-02-12', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Burr Grinder',                    'Equipment',   '89.0000', '1'),
  (11, 'SO-2026-006', '2026-02-20', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Decaf Roast 500g',                'Coffee',      '12.2500', '6'),
  (12, 'SO-2026-006', '2026-02-20', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Green Tea Sencha 250g',           'Tea',         '9.8000',  '3'),
  -- March 2026
  (13, 'SO-2026-007', '2026-03-03', 'Northside Bookshop Cafe', 'cafe@northsidebooks.example',  'Minneapolis', 'House Blend Coffee 1kg',          'Coffee',      '18.5000', '4'),
  (14, 'SO-2026-007', '2026-03-03', 'Northside Bookshop Cafe', 'cafe@northsidebooks.example',  'Minneapolis', 'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '8'),
  (15, 'SO-2026-008', '2026-03-11', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'Cold Brew Bottle 1L',             'Equipment',   '16.0000', '5'),
  (16, 'SO-2026-008', '2026-03-11', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'House Blend Coffee 1kg',          'Coffee',      '18.5000', '5'),
  (17, 'SO-2026-009', '2026-03-19', 'Maple Street Cafe',       'orders@maplestreet.example',   'Portland',    'Chai Latte Mix 1kg',              'Tea',         '15.4000', '3'),
  (18, 'SO-2026-009', '2026-03-19', 'Maple Street Cafe',       'orders@maplestreet.example',   'Portland',    'Green Tea Sencha 250g',           'Tea',         '9.8000',  '4'),
  -- April 2026
  (19, 'SO-2026-010', '2026-04-02', 'Cornerstone Coworking',   'admin@cornerstone.example',    'Raleigh',     'House Blend Coffee 1kg',          'Coffee',      '18.5000', '10'),
  (20, 'SO-2026-010', '2026-04-02', 'Cornerstone Coworking',   'admin@cornerstone.example',    'Raleigh',     'Paper Filters 100ct',             'Accessories', '4.2000',  '15'),
  (21, 'SO-2026-011', '2026-04-09', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '6'),
  (22, 'SO-2026-011', '2026-04-09', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'Barista Cloth Set',               'Accessories', '11.5000', '2'),
  (23, 'SO-2026-012', '2026-04-17', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Green Tea Sencha 250g',           'Tea',         '9.8000',  '8'),
  (24, 'SO-2026-012', '2026-04-17', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '36'),
  -- May 2026
  (25, 'SO-2026-013', '2026-05-05', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Decaf Roast 500g',                'Coffee',      '12.2500', '10'),
  (26, 'SO-2026-013', '2026-05-05', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Paper Filters 100ct',             'Accessories', '4.2000',  '30'),
  (27, 'SO-2026-014', '2026-05-13', 'Brightside Events',       'events@brightside.example',    'Tampa',       'Cold Brew Bottle 1L',             'Equipment',   '16.0000', '12'),
  (28, 'SO-2026-014', '2026-05-13', 'Brightside Events',       'events@brightside.example',    'Tampa',       'House Blend Coffee 1kg',          'Coffee',      '18.5000', '8'),
  (29, 'SO-2026-014', '2026-05-13', 'Brightside Events',       'events@brightside.example',    'Tampa',       'Ceramic Mug 350ml; Paper Filters 100ct', 'Tableware; Accessories', '7.5000; 4.2000', '18; 12'),
  (30, 'SO-2026-015', '2026-05-21', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'House Blend Coffee 1kg',          'Coffee',      '18.5000', '5'),
  -- June 2026
  (31, 'SO-2026-016', '2026-06-02', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '2'),
  (32, 'SO-2026-016', '2026-06-02', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Chai Latte Mix 1kg',              'Tea',         '15.4000', '2'),
  (33, 'SO-2026-017', '2026-06-10', 'Northside Bookshop Cafe', 'cafe@northsidebooks.example',  'Minneapolis', 'Decaf Roast 500g',                'Coffee',      '12.2500', '4'),
  (34, 'SO-2026-017', '2026-06-10', 'Northside Bookshop Cafe', 'cafe@northsidebooks.example',  'Minneapolis', 'Green Tea Sencha 250g',           'Tea',         '9.8000',  '2'),
  (35, 'SO-2026-018', '2026-06-18', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'House Blend Coffee 1kg',          'Coffee',      '18.5000', '7'),
  (36, 'SO-2026-018', '2026-06-18', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'Stainless Steel Container 2L',    'Accessories', '21.9000', '2'),
  -- July 2026
  (37, 'SO-2026-019', '2026-07-01', 'Cornerstone Coworking',   'admin@cornerstone.example',    'Raleigh',     'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '12'),
  (38, 'SO-2026-019', '2026-07-01', 'Cornerstone Coworking',   'admin@cornerstone.example',    'Raleigh',     'House Blend Coffee 1kg; Chai Latte Mix 1kg', 'Coffee; Tea', '19.0500; 15.4000', '6; 2'),
  (39, 'SO-2026-020', '2026-07-09', 'Maple Street Cafe',       'orders@maplestreet.example',   'Seattle',     'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '5'),
  (40, 'SO-2026-020', '2026-07-09', 'Maple Street Cafe',       'orders@maplestreet.example',   'Seattle',     'Cold Brew Bottle 1L',             'Equipment',   '16.0000', '3'),
  (41, 'SO-2026-021', '2026-07-17', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'House Blend Coffee 1kg',          'Coffee',      '19.0500', '8'),
  (42, 'SO-2026-021', '2026-07-17', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'Paper Filters 100ct',             'Accessories', '4.2000',  '12'),
  (43, 'SO-2026-022', '2026-07-25', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Pour-Over Kettle 1L',             'Equipment',   '42.0000', '2'),
  -- August 2026
  (44, 'SO-2026-023', '2026-08-04', 'Brightside Events',       'events@brightside.example',    'Tampa',       'Chai Latte Mix 1kg',              'Tea',         '15.4000', '4'),
  (45, 'SO-2026-023', '2026-08-04', 'Brightside Events',       'events@brightside.example',    'Tampa',       'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '20'),
  (46, 'SO-2026-024', '2026-08-12', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'House Blend Coffee 1kg',          'Coffee',      '19.0500', '15'),
  (47, 'SO-2026-024', '2026-08-12', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Stainless Steel Container 2L',    'Accessories', '21.9000', '3'),
  (48, 'SO-2026-025', '2026-08-20', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '4'),
  (49, 'SO-2026-025', '2026-08-20', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Burr Grinder',                    'Equipment',   '89.0000', '1'),
  -- September 2026
  (50, 'SO-2026-026', '2026-09-01', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Decaf Roast 500g',                'Coffee',      '12.2500', '5'),
  (51, 'SO-2026-027', '2026-09-09', 'Northside Bookshop Cafe', 'cafe@northsidebooks.example',  'Minneapolis', 'House Blend Coffee 1kg',          'Coffee',      '19.0500', '6'),
  (52, 'SO-2026-027', '2026-09-09', 'Northside Bookshop Cafe', 'cafe@northsidebooks.example',  'Minneapolis', 'Chai Latte Mix 1kg; Green Tea Sencha 250g', 'Tea; Tea', '15.4000; 9.8000', '2; 4'),
  (53, 'SO-2026-028', '2026-09-17', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'Cold Brew Bottle 1L',             'Equipment',   '16.0000', '4'),
  (54, 'SO-2026-028', '2026-09-17', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'Paper Filters 100ct',             'Accessories', '4.2000',  '8'),
  (55, 'SO-2026-029', '2026-09-25', 'Cornerstone Coworking',   'admin@cornerstone.example',    'Raleigh',     'Decaf Roast 500g',                'Coffee',      '12.2500', '3'),
  (56, 'SO-2026-029', '2026-09-25', 'Cornerstone Coworking',   'admin@cornerstone.example',    'Raleigh',     'Green Tea Sencha 250g',           'Tea',         '9.8000',  '5'),
  -- October 2026
  (57, 'SO-2026-030', '2026-10-03', 'Maple Street Cafe',       'orders@maplestreet.example',   'Seattle',     'House Blend Coffee 1kg',          'Coffee',      '19.0500', '9'),
  (58, 'SO-2026-030', '2026-10-03', 'Maple Street Cafe',       'orders@maplestreet.example',   'Seattle',     'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '12'),
  (59, 'SO-2026-031', '2026-10-11', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'Stainless Steel Container 2L',    'Accessories', '21.9000', '2'),
  (60, 'SO-2026-031', '2026-10-11', 'Blue Harbor Bistro',      'buying@blueharbor.example',    'Seattle',     'Barista Cloth Set',               'Accessories', '11.5000', '3'),
  (61, 'SO-2026-032', '2026-10-19', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '7'),
  (62, 'SO-2026-032', '2026-10-19', 'Rosewood Hotel Kitchen',  'kitchen@rosewood.example',     'Boston',      'Chai Latte Mix 1kg',              'Tea',         '15.4000', '4'),
  (63, 'SO-2026-033', '2026-10-27', 'Brightside Events',       'events@brightside.example',    'Tampa',       'Paper Filters 100ct',             'Accessories', '4.2000',  '25'),
  (64, 'SO-2026-033', '2026-10-27', 'Brightside Events',       'events@brightside.example',    'Tampa',       'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '30'),
  -- November 2026
  (65, 'SO-2026-034', '2026-11-05', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Green Tea Sencha 250g',           'Tea',         '9.8000',  '6'),
  (66, 'SO-2026-034', '2026-11-05', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Decaf Roast 500g',                'Coffee',      '12.2500', '4'),
  (67, 'SO-2026-035', '2026-11-13', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'House Blend Coffee 1kg',          'Coffee',      '19.0500', '8'),
  (68, 'SO-2026-035', '2026-11-13', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Cold Brew Bottle 1L',             'Equipment',   '16.0000', '2'),
  (69, 'SO-2026-036', '2026-11-21', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '3'),
  (70, 'SO-2026-036', '2026-11-21', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Barista Cloth Set',               'Accessories', '11.5000', '1'),
  -- December 2026
  (71, 'SO-2026-037', '2026-12-02', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'House Blend Coffee 1kg',          'Coffee',      '19.0500', '18'),
  (72, 'SO-2026-037', '2026-12-02', 'Sunrise Office Catering', 'orders@sunriseoffice.example', 'Austin',      'Ceramic Mug 350ml',               'Tableware',   '7.5000',  '24'),
  (73, 'SO-2026-038', '2026-12-10', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '6'),
  (74, 'SO-2026-038', '2026-12-10', 'The Daily Grind',         'manager@dailygrind.example',   'Denver',      'Chai Latte Mix 1kg',              'Tea',         '15.4000', '2'),
  (75, 'SO-2026-039', '2026-12-18', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Decaf Roast 500g',                'Coffee',      '12.2500', '8'),
  (76, 'SO-2026-039', '2026-12-18', 'Oak & Elm Bakery',        'hello@oakandelm.example',      'Chicago',     'Green Tea Sencha 250g',           'Tea',         '9.8000',  '4'),
  (77, 'SO-2026-040', '2026-12-22', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'Single Origin Espresso 1kg',      'Coffee',      '24.7500', '4'),
  (78, 'SO-2026-040', '2026-12-22', 'Green Leaf Deli',         'supply@greenleafdeli.example', 'San Diego',   'Barista Cloth Set',               'Accessories', '11.5000', '2')
) AS v(
  sheet_row_no,
  order_id,
  ordered_on,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  unit_price,
  quantity
);
