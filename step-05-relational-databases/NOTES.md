# Step 05 notes: Relational Databases and Normal Forms with Neon

Live server: (pending — prompt 7 deploy)
Route: On my own
Hours: in class ___ · at home ___ · total ___
Defence video: (milestone 8 — fill in later)

## What I built and how to run it

Step 05 replaces the KV notes tools with a real business database: Neon Postgres,
reached from the Worker with `pg` through a `DATABASE_URL` secret (D1 stays auth-only).
Four numbered SQL migrations in `db/migrations/` take the client's messy spreadsheet
to a normalized schema, and three read-only tools expose it to the model:

- `describe_schema` — tables, columns, primary/foreign keys, UNIQUE and CHECK constraints
  in the `public` and `staging` schemas. Schema only, never rows.
- `answer_business_question` — an enum of ten named questions (`monthly_revenue`,
  `top_products`, `best_customers`, `revenue_by_category`, `orders_per_month`,
  `average_order_value`, `customers_by_city`, `revenue_by_city`, `returning_customers`,
  `top_month`), each one fixed, parameterized SQL scoped to the caller's company.
  The model can never send SQL text.
- `compare_designs` — runs the same question against both the normalized tables and
  `staging.flat_sales`, reports whether they agree, and lists the flat sheet's anomalies.

Commands (run inside `step-05-relational-databases/`):

```
npm run db:migrate                # apply db/migrations/*.sql in order, record checksums
npm run db:seed -- --org <org-id> # copy the demo company's data into your company
npm test                          # throwaway Neon branch from step5, deleted afterwards
npm run typecheck                 # cf workers types && tsc
npm run deploy                    # prompt 7
```

The migration runner writes each applied file's name and CRLF-normalized SHA-256
checksum into `public.schema_migrations`. Re-running skips applied files and refuses
to run if an applied file was edited — history in git stays history in the database.

## The walkthrough: flat sheet to 3NF

**0001 — `staging.flat_sales` (the problem, in a table).** One row per line of the
client's spreadsheet, all text, keyed by `(org_id, sheet_row_no)`. Customer facts
(name, email, city) and product facts (name, category, price) repeat on every row,
and three rows pack several products into one cell (`Ceramic Mug 350ml; Paper Filters 100ct`).
77 rows hold a year of sales: 40 orders, Jan–Dec 2026, demo-company.

**0002 — 1NF: `staging.sales_lines_1nf`.** Rule: every cell holds one value; no
repeating groups. Broken by the multi-product cells. The migration splits them with
`unnest` over four semicolon-separated arrays in one `CROSS JOIN LATERAL`, so each
product keeps its own category, price and quantity: 77 rows become 80 order lines,
keyed `(org_id, order_id, product_name)`. Customer and order facts still repeat.

**0003 — 2NF: `customers`, `products`, `orders`, `order_items`.** Rule: in a table
with a composite key, every non-key column depends on the *whole* key. In the 1NF
table (key `(org_id, order_id, product_name)`): `ordered_on` depends only on
`(org_id, order_id)`; `customer_name/email/city` describe the customer, not the line;
`category/description/list_price` describe the product. So four tables, each with the
company in its key: `customers (org_id, customer_id)`, `products (org_id, product_id)`,
`orders (org_id, order_id)` → FK to customers, `order_items (org_id, order_id, product_id)`
→ FKs to orders and products. Customer city = the most recent order's city
(`DISTINCT ON`); product `list_price` = the latest price it sold at. Deterministic ids
(`C-001`, `P-001`) make the seed copy possible, and every FK includes `org_id`, so a
row can never point at another company's row.

**0004 — 3NF: `categories`.** Rule: no non-key column depends on another non-key
column. `products` had `product_id → category → category_description`: the description
describes the category, not the product. Moved to `categories (org_id, category_id)`
with `UNIQUE (org_id, name)`; `products` now carries `category_id` as a FK.

**The one deliberate copy.** `order_items.unit_price` stays, on purpose: it is the
price paid on that sale, not a copy of `products.list_price`. A catalog price change
must not rewrite old invoices. "Store a fact once" applies to facts about the entity
(a customer's city, a product's category); a sale's price is a fact about the sale.

## The anomalies, with evidence from the dev branch

Counts after the run: flat 77 rows → 80 1NF lines → 10 customers, 12 products,
5 categories, 40 orders, 80 order items.

- **Update anomaly — Maple Street Cafe.** In the flat sheet it appears with two cities
  (`Portland, Seattle` across 8 rows); "where does this customer live?" depends on which
  row you read. Normalized: one `customers` row, `city = Seattle` (most recent order).
  Updating the address: 8 sheet rows vs 1 table row.
- **Price change — House Blend Coffee 1kg.** Two prices in the sheet (18.50 early,
  19.05 from July). Normalized: `list_price = 19.05`, while each `order_items.unit_price`
  keeps what was paid.
- **Delete anomaly — Pour-Over Kettle 1L.** Appears in exactly one order
  (SO-2026-022). Delete that order in the flat design and the product vanishes; the
  normalized `products` table holds it regardless.
- **Insert anomaly.** Sunrise Office Catering's facts repeat on 10 rows; the flat
  design cannot record a customer or product with no orders yet.

## ER diagram

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--o{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold on"
    CATEGORIES ||--o{ PRODUCTS : "groups"

    CUSTOMERS {
        text org_id PK "part of composite key"
        text customer_id PK "C-001..."
        text name
        text email "UNIQUE per org"
        text city
    }
    ORDERS {
        text org_id PK
        text order_id PK "SO-2026-001..."
        text customer_id FK "composite FK includes org_id"
        date ordered_on
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id FK
        text product_id FK
        integer quantity "CHECK <> 0"
        numeric unit_price "price paid — deliberate copy"
    }
    PRODUCTS {
        text org_id PK
        text product_id PK "P-001..."
        text name "UNIQUE per org"
        text category_id FK "added by 3NF"
        numeric list_price "current catalog price"
    }
    CATEGORIES {
        text org_id PK
        text category_id PK "CAT-001..."
        text name "UNIQUE per org"
        text description "stored once"
    }
    FLAT_SALES {
        text org_id PK
        integer sheet_row_no PK
        text order_id
        date ordered_on
        text customer_name
        text customer_email
        text customer_city
        text product_name "may pack several products"
        text category
        text unit_price
        text quantity
    }
```

(`staging.flat_sales` and `staging.sales_lines_1nf` sit in the `staging` schema, kept
on purpose so `compare_designs` can demonstrate why the normalized design is better.)

## Test results

`npm test` — 4 files, 41 tests, all passing, against a throwaway Neon branch created
from `step5` and deleted afterwards (dev and production never touched):

- auth: 401 challenges, self-heal, full browser sign-up/consent/token flow
- tools list: tight input schemas, output schemas, `readOnlyHint` annotations
- `describe_schema`: the seven tables, keys, FKs, CHECKs, no rows returned
- all ten named questions match the expected numbers for the demo data
- `compare_designs`: revenue_by_city disagrees (Seattle 1223.20/8 orders vs flat
  Seattle 984.80/6 + Portland 238.40/2), monthly_revenue agrees, anomalies reported
- validation: unknown question names rejected; extra arguments (including raw SQL)
  ignored — fixed queries only
- cross-tenant: a second company sees zero rows, no anomalies
- migrations: idempotent re-run, CRLF/LF treated equal, edited-migration refusal,
  rollback probe leaves nothing behind, name/duplicate validation
- seed: `copyDemoCompany` idempotent, correct counts, demo company safe

One test-side fix during the run: `SELECT DISTINCT ... ORDER BY oi.unit_price` is
invalid Postgres (ordered expression must be in the select list) — changed to
`ORDER BY 1`.

## What is still pending

- [ ] Deploy (prompt 7): `npm run deploy` → set the deployed `DATABASE_URL` secret
      with `npx cf workers secrets update DATABASE_URL` (run it myself in my terminal;
      the earlier 404 was expected because the Worker did not exist yet)
- [ ] Test in Claude and ChatGPT against the deployed `/mcp`
- [ ] Reflection (mine, below)
- [ ] Practice questions line
- [ ] Cleanup when convenient: the unused `learn-mcp-step-05-notes` KV namespace can
      be deleted in the Cloudflare dashboard

## My decisions

(fill in: what I chose myself, anything Claude proposed that I changed or refused, and why)

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
