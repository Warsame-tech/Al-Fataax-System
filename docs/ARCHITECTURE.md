# Faatix architecture (November 2026)

## The three parts

| Part | Folder | What it is |
| --- | --- | --- |
| Website | `faatix-website/` | Public marketing site (Vite + React). "Request a demo" → contact form → Super admin → Support → Website messages. "Sign in" → the app. Not deployed yet. |
| App | `client/` | Business app + super admin. Opens on the sign-in page. Built into `client/dist` and served by the API server. |
| API | `server/` | Express + MySQL. One code base for every business. |

## Databases

```
                    ┌────────────────────────────── central database (DB_NAME, "faatix_core") ──────────────────────────────┐
                    │ platform: businesses (registry: slug, status), business_types, business_domains, database_registry,       │
                    │           platform_admins (+ view platform_users), platform_roles, platform_permissions,                    │
                    │           provisioning_jobs, backups, business_modules, business_payments, support_*, announcements,         │
                    │           contact_messages, blocked_ips, platform_settings (+ view system_settings), audit_logs              │
                    │ data of "shared" businesses (everything registered before the update, with business_id on every row)      │
                    └──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
   faatix_prodima_db             faatix_<slug>_db  …     one per business registered with "Its own database"
   (same tables as the business part of the schema; only that business's rows; the businesses row has the same id as in the core)
```

* `database_registry` says where each business lives: `mode` = `shared` | `dedicated`, database name, host, user,
  **password encrypted with AES-256-GCM** (`TENANT_DB_KEY`), status, schema version, last migration, last backup.
* Each dedicated database has its own MySQL user with rights on that database only.
* Every database has `schema_versions`; the code's version is `SCHEMA_VERSION` in `server/src/config/migrate.js`.
  On start the server migrates the core, then every dedicated database. Super admin → Databases can run it again.

## Hosting

Contabo VPS (one server: Nginx → Node → MySQL on 127.0.0.1): **docs/DEPLOY-CONTABO.md**, with deploy/nginx-faatix.conf,
deploy/faatix.service and deploy/backup-mysql.sh. After importing data on a new MySQL server: npm run db:accounts (each business's
own account again) and npm run db:secure.

## Security

See **docs/SECURITY.md**: two database accounts (admin for migrations / provisioning, a restricted app account for requests),
stored procedures for the identity and access tables (server/src/config/routines.js), an append-only audit log, secure views,
session, header, rate-limit and backup-encryption settings, the test results and the remaining risks.

## How a request finds its database

`server/src/config/db.js` exports `pool`, a stand-in that forwards each call to the current request's database
(AsyncLocalStorage). `lib/tenancy.js → tenantContext` picks it, on the server only:

1. the signed session cookie (its business id), then
2. the host: `<slug>.<BASE_DOMAIN>` or a verified custom domain (`business_domains`), then
3. the `X-Tenant` header (the slug), sent by the app after opening the branded link `/b/<slug>`.

A session used on another business's address is refused (401). Business status (active / suspended / …) and
"sign everyone out" are always read from the central registry. Platform data (registry, support, settings) is always read
from the core (`corePool`).

## Registering a business (Super admin → Businesses → Register a business)

1. Form: business (name, subdomain, type, phone…, logo), owner (username and the password the super admin types),
   branches (first branch, branch limit), data (own database or shared), review.
2. `POST /api/admin/businesses`: one transaction in the core — business `pending`, registry row,
   provisioning job (the owner's password only as a bcrypt hash, removed when the job succeeds).
3. The job (`lib/provisioning.js`): **database → user → schema → data → activate**. Each step can run again.
   A failure keeps the business inactive (`provisioning`), records the error, and Super admin can **Try again**.
   It can't be activated by hand before that (`notProvisioned`).

## Business statuses

`pending` → `provisioning` → `active`; then `suspended`, `expired`, `archived`, `deactivated` (older). Only `active` can sign in.

## Branches

All branches of a business share its database. **Only Faatix adds and changes branches**: Super admin → Branches
(add, edit name / code / address / phone / open, delete an empty branch; `routes/adminTenancy.js`). The business app has no
Branches page, and `POST` / `PUT /api/branches` answer 403 `branchesByFaatix`. In the business app: the header branch picker,
Staff & roles → **Branches** tab (which branch each staff member works in; shown with 2+ branches) and Reports → **Branches**
(each branch and the consolidated total). Branch limit per business: `businesses.max_branches`
(Super admin → Branch overview / business page; empty = no limit) — checked when a branch is added or reopened (`branchLimit`).
Staff: own branch (`business_user_roles.branch_id`) plus extra branches (`user_branch_access`); with extra branches they
switch only between those (enforced in `middleware/auth.js`). Owners always see all branches. Branches have a code and a manager.

## Platform roles

| Code | Name | Can |
| --- | --- | --- |
| owner | Super Admin | everything |
| admin | Platform Manager | businesses, register, payments, support, reports, settings, domains |
| technical | Technical Admin | register / retry setup, hosting & domains, databases, migrations, backups, security |
| billing | Finance Admin | business payments, reports |
| support | Support Agent | support, messages, announcements, notes |

## Server dashboard

Super admin → Hosting & data → **Server** (`/admin/health`, perm `hosting`; `GET /api/admin/server`): CPU, memory (Linux: MemAvailable),
disk, MySQL status (version, connections, queries/s, slow queries), the size of the central database and of every business database,
backups (last, failed, last 7 days), the app process, and requests per minute for the last 60 minutes. Traffic is counted in memory by
`lib/metrics.js` (counts and times only, nothing about who) and starts again when the app restarts. The page refreshes every 15 s.

## Backups

`lib/backups.js` writes gzip JSON-lines files (`{table,row}` per line) to `BACKUP_DIR`: the core, or one business
(its own database, or its rows in the core). Manual (Super admin → Backups) or daily (System settings). Download and
delete from the same page.

**Restore** (manual, on purpose): create an empty database, run the server's migrations on it (or `npm run db:init`
with that DB_NAME), then insert the rows from the file table by table (each line is one row; `{ "$base64": … }` marks
binary data such as stored images). Check it, then point `database_registry` at it. Faatix never restores over live data.

## Production / DNS checklist

* `TENANT_DB_KEY` — 64 hex characters, set once, kept safe (losing it means the dedicated databases' passwords can't be read).
* MySQL user of the server (`DB_USER`) needs `CREATE`, `CREATE USER`, `GRANT OPTION` (and `ALL` with grant on new databases).
  On a host without them set `TENANT_DB_MODE=shared` (or `TENANT_DB_USERS=false` to skip the per-business users).
* `BASE_DOMAIN=faatix.com`; DNS: `app.faatix.com` (or the apex) and wildcard `*.faatix.com` → the Railway service; add both as
  Railway custom domains (wildcard domains need DNS verification there). Without it, use the `/b/<slug>` links.
* Custom domains: the business adds a TXT record `_faatix-verify.<domain>` (value on the Hosting page) and a CNAME to the server.
* `BACKUP_DIR` on a Railway volume, so backups survive deploys.
* `WEBSITE_ORIGIN` when the website is deployed.

## Plans, subscriptions and trials: removed (December 2026)

Faatix no longer has plans, subscriptions, subscription payments or trials (no screens, no API, no tables).
On start, every database that still has `plans`, `subscriptions`, `subscription_payments` or `trial_records`
first saves all their rows to `BACKUP_DIR/removed-billing-<database>-<time>.jsonl` (one `{table,row}` per line),
then drops those tables and the views `subscription_plans` and `platform_payments` (`dropRetired` in `server/src/config/migrate.js`).

## Super admin menu, payments and business types

* The sidebar is one list without sub-menus: Dashboard, Businesses, Register a business, Business types, Branches, Payments,
  Hosting & domains, Databases, Users, Super admins, Activity log, Security, Settings, Export data (each shown only with its permission).
  My account opens from the name in the top bar. Support, announcements, reports and backups have no menu item; their pages still open from links.
* **Payments** (`business_payments`, central database, permission `billing`): the super admin records what a business paid Faatix
  for a month (amount in USD, method, date paid, reference, note). The page shows every business for the chosen month, paid or not,
  that month's payments and the last 12 months. The dashboard shows this month's total and how many active businesses have not paid.
  Payments stay in the central database when a business moves to its own database.
* **Business types** (`business_types`): add a type by name (its code is made from the name), rename an added type, stop / start offering
  any type. Built-in types have their own screens in the business app; an added type uses the general screens.

## Deleting a business

Super admin → Businesses (row menu) or the business page → **Delete business** (permission businesses). The exact business name
must be typed and a reason given. The server (lib/provisioning.js deleteBusiness, admin account) first makes a backup of the
business (refused if that fails, unless "delete without a backup" is ticked), then removes every row of the business from the
central database in one transaction, then drops its own database and its MySQL account. The audit log and the backup stay.
Cannot be undone (restore from the backup by hand, see Backups).

## Moving a shared business into its own database

Super admin → Databases → **Move to own database** (Technical Admin / Super Admin). A job with 8 steps, shown live:
pause (status `provisioning`: its users wait) → backup → create database → restricted user → tables → copy every row
(tables with business_id, and their child tables through the parent row) → compare row counts → switch the registry, give the
old status back and remove the old rows from the central database (images stay there as well, so old image links keep working).
Any failure drops the half-made database and puts everything back as it was. Users' sessions keep working (same ids).
After the move, its staff sign in on the business's own address (subdomain or /b/<slug>).

## Modules per business

Super admin → business page → **Modules**: invoices, customers, suppliers, purchases, promotions, shifts, expenses, cashbook,
reports, HR, branches, devices, warranties, rolls, tailoring, waste (`server/src/lib/modules.js`). Off = hidden in the business's app, and the
API refuses every change under its paths (403 `moduleDisabled`); reading stays allowed because other screens share those lists.

## Accounting (Phase 1 done)

One double-entry engine for every business: server/src/lib/accounting.js (books), server/src/lib/statements.js (ledger, trial balance and statements, shared by the screens and the PDF / Excel exports), routes/accounting.js (API), client/src/app/Accounting.jsx (screens).

* **Switched on per business** by the super admin (business page, Modules: Accounting on/off, Simple or Advanced). Off closes the whole module (reading too).
* **Three sections:** General ledger, Trial balance, Financial reports. Settings (cash or accrual basis, financial year) and, in **Advanced** mode, the Chart of accounts are buttons in the page header. Income, expenses, cash & bank and debts have their own pages in the app (Money & reports), not tabs here.
* **General ledger:** every account with opening, debit, credit and closing for the period; click one for its statement (date, reference, description, type, debit, credit, running balance), filtered by transaction type and reference / text, 50 lines a page; each line opens its journal entry.
* **Trial balance:** opening, the period's movements and closing, debit and credit columns, totals, Balanced or the difference.
* **Financial reports:** profit & loss (revenue, cost of goods, gross profit, operating expenses, operating profit, other income, other expenses, net), balance sheet (current / non-current assets, current / long-term liabilities, equity with profit to date), cash flow (direct method from the cash and bank accounts: operating, investing, financing, transfers, opening and closing cash), financial position summary (key figures and ratios), income, expenses, cash & bank, customer and supplier debts, transaction history. Presets: today, week, month, last month, quarter, year, financial year, last financial year, all time, custom.
* **Exports:** PDF, Excel (CSV) and print on every screen, through the Report center catalogue (trial_balance, gl_summary, general_ledger, income_statement, balance_sheet, cash_flow, financial_position, income_summary, expense_summary): same numbers, same template.
* **Automatic:** the books are built from the records the modules already keep (sales, invoices, purchases, returns, expenses, other income, waste, stock adjustments and every money movement). Nothing is typed twice; a sale is never also income, a transfer is never income or expense.
* **Safe:** each source record posts once (unique key on source and revision). When a record changes or is cancelled, a reversal entry and a new revision are added; posted entries are never edited or deleted. Every entry balances (checked before it is saved); a batch is one database transaction; one lock per business.
* **Fresh:** the books catch up before any accounting page is read, at once after anything is saved.
* **Tables (in each business database):** acc_accounts, acc_entries, acc_lines, acc_settings.
* **Permissions:** accounting.view (roles that could see reports get it), accounting.manage (owner).

Next phases (not built yet): opening balances wizard, unpaid / partly paid expenses, cash registers per branch, multi-currency with exchange rates, tax management, branch accounting report, manual journal entries and custom accounts, period closing, bank reconciliation.

## PDF reports (Report center)

Money & reports, then Report center (client/src/app/PdfReports.jsx). Two categories:

* **Individual:** one customer (profile, statement, history, payments, outstanding), supplier (the same), product (details, stock history, sales, purchases, profitability), invoice, purchase, expenses, payment records, one branch.
* **Summary & consolidated:** business performance (day / week / month / year), profit and loss, customer and supplier directories, balances, performance; product catalog, inventory valuation, stock summary, low stock, best and least selling, profitability comparison, stock movements; sales summary, by branch, by payment method; purchasing summary and returns; income statement, balance sheet, trial balance, general ledger, cash flow, receivables and payables, expense analysis; branch performance, sales and inventory comparisons.

* **Data:** server/src/routes/pdfReports.js holds the catalogue. Each report is one function over the business’s own records (its database, its business_id) and returns sections, columns, rows and totals. Statements reuse partyStatement (routes/parties.js); finance reports reuse the accounting books (routes/accounting.js) after bringing them up to date.
* **Access:** each report has a permission; cost and profit columns need costs.view; finance needs the accounting module (and Advanced mode for the books); branch-bound users stay in their branches.
* **PDF:** client/src/app/reportPdf.js (jsPDF + jspdf-autotable) is one template for all reports: the logo, name and contacts, title, subject, period, generated date, summary figures, details, and tables whose headers repeat on every page, with totals; the footer has the business name and page x of y. Preview on screen, Download PDF, Print.

## Product import (Products → Import & export)

* **Template:** "Download Excel template" gives an .xlsx with one column per field of this business type's product form (the business's own words, e.g. Strength in a pharmacy), plus Opening stock and Photo. Required columns are orange; Unit, Status, Yes / No and other fixed choices are drop-downs; SKU and barcode are text (leading zeros kept). Sheets: Products, Instructions, Lists (categories). Files in other layouts (e.g. Product Name · Product Barcode · Product Image · … · Product Opening Quantity) are read too: columns are matched by name, the longest known name winning ("Product Barcode" is the barcode, not the SKU). Chosen photos are matched to rows by barcode, SKU or product name (e.g. "737730.jpg").
* **Import products** is a four-step window (client/src/app/ProductImport.jsx): File (the template or another system's .xlsx / .csv, and photos) → Columns (each column matched to a product field, guessed from the column names; the person checks it) → Check (every row tried, nothing saved) → Import (rows without problems saved; rows with problems are skipped and listed with the reason).
* **Server:** server/src/routes/productImport.js, server/src/lib/productImport.js (fields per business type, template, column guessing, photo links), server/src/lib/xlsx.js (Excel read / write without a library). Every row goes through prepareProduct + insertProduct, the same code as the Add product form (routes/products.js), so the same rules apply (codes, prices, cost permission, opening stock with stock.add, serial / roll / menu rules). Rows run in one transaction, each in a savepoint; Check rolls everything back. Check and Import run in the background and the window follows their progress.
* **Photos:** a picture in the Photo cell (or placed over the row), a web link, or a photo file chosen in the window. Chosen photos match the file name written in the Photo cell, or — when the cell is empty — the product name ("Red Shampoo.jpg" → product "Red Shampoo"); case, punctuation, spaces and the picture extension are ignored (`photoKey`). The Check step lists chosen photos that matched no row. Google Drive file share links are turned into the file's download address and Dropbox `dl=0` into `raw=1` (`shareLink`); a Drive folder link is refused with a warning, and a Drive file not shared as "Anyone with the link" gives `photo_drivePrivate`. Links are downloaded by the server: http / https only, public addresses only (every DNS answer checked; no local or private networks), 2 MB, PNG / JPG / WEBP, 10 s, 3 redirects.
* The uploaded file is kept in memory for 30 minutes, for the user who sent it only. Up to 3,000 rows per file.

## Archiving and deleting products

* **Archive** (products.edit; row menu): the product is hidden from sales, purchases and stock entry; its history stays. Archived products are found with the status filter "Archived products" (or "All products") and come back with **Restore**.
* **Delete** (permission `products.delete`: the owner, or a role the owner gives it; row menu): always asks for confirmation in a box. `GET /api/products/:id/delete-check` says first whether it can be deleted. Only a product never used in a business record can be — no sale, invoice, purchase, return, transfer, kitchen order, waste, gold buy, warranty, menu-item recipe. Its opening stock and stock corrections, batches, devices, rolls, barcodes and own recipe go with it; its other variants are kept (the first leads the group); the photo is removed unless a variant shares it; the activity log keeps `product.deleted` with its name, codes and stock. A product with history can't be deleted (409 `productHasHistory`): the box explains why and offers **Archive instead**. The delete itself is the database procedure `sp_product_delete` (docs/SECURITY.md), which checks the history again.

## POS payments: change, extra amount, selling price

* **Selling price:** staff allowed by the product's price mode change a line's price in the cart (above or below the registered price; below the minimum needs `prices.approve` or a manager's approval; never below cost). The sale uses the actual price; the registered price is kept internally on the line (`list_price`) with its cost, and the activity log has `price.changed`. A price set higher than the registered price is all sales — not change or extra.
* **Change the price (payment screen):** a third choice when more than the total is received — raises one item's price (an item with qty 1 first) so the total equals the money received, before discount % and VAT; shown locked without the price permission; not offered with promotions or food bills. It stays chosen and the options stay visible: the price follows the last amount entered (never below the item's own price); choosing Return change / Keep extra, or closing the payment window, puts the own price back.
* **Return change (default):** received over the total is change (cash only; mobile / bank over-payment without "Keep extra" is refused with `changeNeedsCash`). Only the total enters the books; change is never revenue.
* **Keep extra amount:** only when the cashier picks it on the payment screen (`keepExtra: true`, optional `extraNote`): no change; the extra is stored on the sale (`extra_amount`, `extra_note`) and booked as other income, category **tips**, in the account the money came into (cash first), linked by `other_income.sale_id` — accounting shows it under Other income, not Sales. Cancelling the sale gives the extra back too (money out of the same account, the income set to 0 with "(refunded)").
* **Discount and VAT are separate from the money received:** a payment amount Faatix filled in (clicking a method) follows the new total when the discount or VAT changes, so they never create "extra" money; an amount the cashier typed stays; "Change the price" is undone when they change.
* **After a sale** (shop and restaurant POS) the receipt opens straight away — no "sale completed" window and no walk-in pop-up; its Back returns to the POS. A walk-in customer's phone / name (both optional) is added or changed at any time from **Sales history** (Add customer / pencil in the Customer column) or the receipt's **More** menu (`PUT /api/sales/:id/walk-in`).
* **Walk-in customers** (Customers page) are one line per person: the phone's last 9 digits, however it was typed (0617204265, 252617204265, +252 61 720 4265 → 617204265; no phone → the name), with all their visits and receipts together; a search finds the person with all visits.
* **Customer receipt** (screen, print, PDF): business, receipt no, date, cashier, items with the price charged, subtotal, discount, VAT, total, payment method, cash / amount received, extra amount, change, thank-you. Never the registered price, cost or profit — the receipt API does not send them.

## Not done yet

* Putting a business database on another MySQL server (the registry can hold host / port per business, but registering and
  moving always create the database on the main server).
* Online ordering links (/order/<code>) of an own-database business work on its subdomain or custom domain only.
