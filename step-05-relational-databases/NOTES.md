# Step 05 notes: Relational Databases and Normal Forms with Neon

Live server: https://learn-mcp-step-05.sadia-mcp.workers.dev/mcp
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

## My decisions

- **Tools take a question name, never SQL text.** If the model wrote its own SQL, two
  things could go wrong. If it computed the arithmetic wrong, that wrong number would
  end up in the query instead of the real data. And an SQL tool runs whatever string
  arrives — so the model could send something destructive, or a query without the
  company filter and read another tenant's rows. So every tool takes one of ten named
  questions, each a fixed parameterized query where the org id comes from the verified
  token, never from the model.
- **`order_items.unit_price` stays copied on purpose.** `products.list_price` is the
  current catalog price and can change at any time. If order lines always joined to
  the catalog, a price change would silently rewrite old orders — House Blend would
  suddenly cost 19.05 on last January's invoice. The copy records what was actually
  paid at that moment, so history never changes under us.
- **Tests run on a throwaway Neon branch from `step5`.** Tests write and delete data,
  so they must never touch `dev` (which I am experimenting on) or `production`
  (untouched all step). A fresh branch also proves the migrations work from zero —
  exactly what a real deployment does — instead of hiding bugs behind data that
  already exists. The branch is deleted when the run ends, so nothing accumulates.
- **Each company gets its data seeded separately.** When ChatGPT connected, it signed
  in as its own user with its own company, and the tools returned zero rows — not a
  bug, but tenant isolation: the token decides the company, and the company decides
  which rows exist. The empty answer proved no company's data can leak into another,
  and seeding each org id separately is what gives each company its own copy.

## Reflection

- What I learned: i learned that we should never allow a model to write its own sql , that is for too main reason , 1 . if it computed wrong arithmatic it would have replaced the actual data in sql and 2. an sql tool runs whatever the string arrives , so if model computed to delete from customers , it would have removed data from many tenants . so we added parametarized querry comping from real token and org_id , so the data is protected . 
- What was hard, and how I got past it: when i tried to connect my mcp in chatgpt , it connected , but when i ask it to give me monthly revnue record , it return nothing , and said no revnue record exist for this user , even everything was right at that point . so i searched this and found that when user signed in from chatgpt , t got real token with its company registred and table existed with migration but , rows were missing with that organization id and empty output was just tenant isloation and when i just seeded database , chatgpt model answer with revnue record . 
- What I will learn next on my own: i will learn how neon work with hyperdrive 
