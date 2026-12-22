# Faatix security architecture (December 2026, phase 1)

This describes what protects Faatix today, how it is configured, how it was tested, and what is still open.
No system is "completely secure": these are layered, industry-standard controls that shrink what an attacker or a
mistake can do, each one tested.

## 1. Layers at a glance

| Layer | Control |
| --- | --- |
| Database | Two accounts: an **admin** account (migrations, procedures, provisioning) and a restricted **app** account for every request. Identity and access tables are written only through **stored procedures**. The **audit log is append-only** (rights + triggers). The app account cannot DELETE money, stock or sales records, cannot change the schema, cannot grant rights, cannot read other databases or files. |
| Backend | bcrypt (cost 12) passwords; signed httpOnly SameSite=Strict session cookies; sessions end on password change / reset, on "sign everyone out", when a user / business is disabled; permission checks on every route (RBAC + per-permission roles); server-side validation; parameterised SQL everywhere; rate limits; safe errors; security event log. |
| API | Tenant (business) taken only from the signed session, never from the request; every query filtered by it; IDOR probes refused; CSRF header; CORS limited to the app's own origin; uploads checked by content. |
| Frontend | No tokens or secrets in the browser (httpOnly cookie only); React escaping; no inline scripts (strict Content-Security-Policy); hidden buttons are never the protection — the API decides. |
| Infrastructure | HTTPS (Railway), HSTS, security headers, private database networking, encrypted backups (BACKUP_KEY), encrypted per-business database passwords (TENANT_DB_KEY). |

## 2. Database tables reviewed

All tables of the central database and of each business database (≈120: `database/schema.sql` + `server/src/config/migrate.js`).
Grouped by how the application account may use them:

| Group | Tables | App account rights |
| --- | --- | --- |
| Identity & access (procedures only) | users, business_user_roles, user_branch_access, roles, businesses, platform_admins, business_payments | SELECT |
| Audit (append-only) | audit_logs | SELECT, INSERT |
| Deletable (the code really deletes rows there) | catalog_options, backups, work_shifts, stored_files, product_barcodes, payroll_runs, payroll_lines, invoice_items, drafts, cash_transactions, business_notes, business_domains, blocked_ips, announcements | SELECT, INSERT, UPDATE, DELETE |
| Schema bookkeeping | app_migrations, schema_versions, schema_routines | SELECT |
| Everything else (sales, invoices, purchases, stock, products, customers, suppliers, money, accounting, HR, food, …) | | SELECT, INSERT, UPDATE — **no DELETE** (records are cancelled / reversed, never removed) |
| Views | all | SELECT |
| Database | | EXECUTE (procedures) only — no CREATE, ALTER, DROP, INDEX, TRIGGER, GRANT; no global rights |

The lists live in `server/src/config/routines.js` (`PROC_ONLY_TABLES`, `APPEND_ONLY_TABLES`, `DELETABLE_TABLES`).

## 3. Stored procedures (server/src/config/routines.js)

Every procedure validates its input, checks that the record exists **and belongs to the business it is given**
(tenant isolation inside the database), and refuses with `SIGNAL SQLSTATE '45000' 'fx:<code>[:<field>]'`
(turned into the normal API answer by `server/src/lib/procs.js`). Password hashes must be bcrypt hashes — a plain password
can never be stored. Procedures never start or commit transactions themselves: the caller's transaction (`withTx` / `spTx`)
keeps multi-table changes together; all checks run before the first write.

Business databases (central + each own database):

| Procedure | Does |
| --- | --- |
| sp_user_create | user + role in one step (username unique, staff role must belong to the business, one owner) |
| sp_user_update_profile, sp_user_set_language, sp_user_touch_login | own profile, language, last sign-in |
| sp_user_set_password | bcrypt hash only; optionally ends the user's other sessions |
| sp_user_set_status | active / disabled; the owner can never be disabled |
| sp_user_set_role | staff role (never the owner's); role must belong to the business |
| sp_user_set_branches | own branch + extra branches, all checked to belong to the business; owner always all branches |
| sp_role_create, sp_role_update, sp_role_delete, sp_roles_link_templates | roles; permissions must be a JSON list and may **never** contain owner-only permissions; a role in use cannot be deleted |
| sp_product_delete | the only way to delete a product (the app account has no DELETE on products or stock): refused (`productHasHistory`) if any sale, invoice, purchase, return, kitchen order, waste, gold buy, warranty or recipe uses it, or it has stock movements other than opening stock and corrections; those go with it (route: `DELETE /api/products/:id`, permission `products.delete`) |
| sp_user_delete | deletes a staff account (never the owner): signed out, hidden, username freed; its past records keep its name |
| sp_branch_delete | deletes a branch only when nothing was recorded in it and no staff work there; never the main branch |
| sp_business_create, sp_business_update_profile, sp_business_set_logo, sp_business_set_status, sp_business_set_slug, sp_business_set_branch_limit, sp_business_sign_out_all, sp_business_sync | the business row: the business itself can change only its profile — never its status, slug, limits or sessions |

Central database only:

| Procedure | Does |
| --- | --- |
| sp_admin_create, sp_admin_update | super admins; there is always at least one active Super Admin; a role / status change ends that admin's sessions |
| sp_admin_set_password, sp_admin_set_2fa, sp_admin_touch_login | password (optionally resets two-step and ends sessions), two-step secret, last sign-in |
| sp_admin_delete | deletes a super admin (never the last active Super Admin): signed out, hidden, history keeps the name |
| sp_business_type_delete | deletes a business type no business uses |
| sp_payment_create, sp_payment_delete | business payments (month format, amount > 0, method, date, business must exist) |

Triggers: `trg_audit_logs_no_update`, `trg_audit_logs_no_delete` — the audit log cannot be changed or deleted, not even
by the admin account, unless a maintenance job opens it for its own connection (`SET @faatix_audit_maintenance = 1`:
only the "move business to its own database" job and the sample-data reset).

**Exceptions (documented on purpose):** provisioning a business, moving a business, migrations and the operator scripts
(`admin:password`, `db:seed`) run with the **admin** account and write directly — they are platform maintenance processes,
never reachable with a business or super admin session's data alone. All other modules (sales, invoices, stock, money,
accounting …) still write with parameterised SQL through the app account (phase 2, see §11) — but cannot delete, cannot
touch identity tables and cannot change the schema.

## 4. Views

| View | Database | Used by |
| --- | --- | --- |
| v_user_accounts | every | Staff list, branch staff list (users with role / branch, **without password hash**) |
| v_role_usage | every | Roles page (roles with staff count) |
| v_sales_monthly | every | sales per business and month (dashboards / reports) |
| v_platform_admins | central | Super admins list (**without password hash or two-step secret**) |
| v_business_payment_months | central | Payments page (last 12 months) |
| v_audit_trail | central | audit trail with business / user / admin names |
| platform_users, platform_audit_logs, system_settings | central | older read-only views (kept) |

Views carry `business_id`; the API always filters them by the business of the signed-in session. They are `SQL SECURITY DEFINER`
and the app account has SELECT on them only.

## 5. Database accounts and permission configuration

* **Admin account** = `DB_USER` / `DB_PASSWORD` (or Railway's `MYSQLUSER` / `MYSQLPASSWORD`). Used for: migrations, creating
  procedures / triggers / views (it is their DEFINER), creating business databases and their accounts, moving a business,
  database sizes on the Databases page, operator scripts.
* **App account** = `DB_APP_USER` / `DB_APP_PASSWORD` (`DB_APP_HOST`, default `%`). Created by the server at start-up and
  after every migration given exactly the rights in §2 (`server/src/lib/dbSecurity.js` compares with what it has and only
  adds / removes the difference). Required in production (the server warns without it; a password under 16 characters
  stops it).
* **Per-business accounts** (`fx<id>_<slug>`): one per own database, same restricted rights, on that database only
  (no more `GRANT ALL`). Their passwords are random and stored AES-256-GCM encrypted (`TENANT_DB_KEY`).
* `npm run db:secure` — migrates every database and applies all rights without starting the server (can be a deploy step).

## 6. Backend improvements (this phase)

* Restricted database account; identity writes through procedures; append-only audit log (above).
* Sessions: a password change ends the user's other sessions (and renews the current one); an owner password reset by the
  super admin ends the owner's sessions; a super admin's password reset / role or status change ends that admin's sessions;
  business sessions renew daily while in use (idle sessions expire after `SESSION_DAYS`); a super admin token is refused as
  a business session and vice versa.
* Rate limits: 1,200 API requests / minute / address (flood ceiling), sign-in 10 / 15 min, super admin sign-in and two-step
  10 / 15 min, password change 10 / 15 min, contact form 5 / hour, online orders 15 / 10 min, discount approvals 20 / 15 min.
* Security event log (`security.*` in the audit log, at most once a minute per address and kind): refused requests (403),
  rate limits (429), a session used on another business's address, the database refusing the app account.
* Errors: procedure refusals become the usual answers; database permission errors are logged and answered `serverError`;
  no SQL or stack trace ever reaches the client.
* Backups can be encrypted (AES-256-GCM, `BACKUP_KEY`); files are written with mode 600; `npm run backup:decrypt` for restores.
* Already in place and re-checked: bcrypt cost 12 with a dummy hash for unknown users (no username probing by timing),
  parameterised queries everywhere, server-side validation, permission middleware on every route, module switches enforced
  by the API, uploads validated by their bytes (not the file name), 1 MB JSON limit, `trust proxy` for correct addresses.

## 7. API

* The business comes only from the signed session (`req.business.id`); a business id in the query or body is ignored.
* Every record lookup uses `id AND business_id` (`ensureOwned`) — another business's id answers 404.
* A session used on another business's subdomain / custom domain / branded link is refused (401, logged).
* State-changing calls need the `X-Requested-With: faatix` header (CSRF), the session cookie is SameSite=Strict,
  CORS allows only the app's own origin (the website may call the contact form only, without cookies).
* API answers are `Cache-Control: no-store`.

## 8. Frontend

* No tokens, secrets or database details in the browser: the session is an httpOnly cookie; `localStorage` holds only
  preferences (language, branch, camera, paper size) — never trusted by the server.
* No `dangerouslySetInnerHTML` with user data (only our own icons and translation strings); print windows escape every value.
* The two print windows (kitchen ticket, roll labels) no longer use inline scripts, so the strict CSP applies everywhere.
* Pages and buttons follow the permissions, but only for convenience — every action is checked again by the API.

## 9. Server and infrastructure (Railway)

Implemented in the app: HTTPS-only cookies in production, HSTS (1 year), CSP, X-Frame-Options, nosniff, Referrer-Policy,
Permissions-Policy (camera only for the barcode scanner), COOP / CORP, no X-Powered-By.

To do in Railway (cannot be done from the code):

1. **MySQL service → Settings → Networking: remove the public TCP proxy** (keep only the private network). The database must not
   be reachable from the internet.
2. Set `DB_APP_USER`, `DB_APP_PASSWORD` (≥ 16 random characters), `BACKUP_KEY` (64 hex), and keep `TENANT_DB_KEY`, `JWT_SECRET`
   long and random. Use Railway's variable references; never commit `.env`.
3. Optional: set the deploy's pre-deploy command to `npm run db:secure`.
4. Mount a volume for `BACKUP_DIR`, switch on daily backups (Super admin → Settings), and download a backup regularly to a
   second place (with the BACKUP_KEY stored separately).
5. Turn on two-step sign-in for every super admin (My account).
6. Keep dependencies updated (`npm audit` in server and client) and redeploy for MySQL / Node security updates.
7. Railway access: only the people who need it, with 2FA on their Railway / GitHub accounts.

On a VPS instead of Railway: firewall with only 80/443 (and SSH from known addresses) open, SSH keys only (no passwords,
no root login), MySQL bound to localhost / the private network, automatic security updates, fail2ban or similar,
the app running as an unprivileged user owning only its folder.

## 10. Testing (results)

Run on 1–2 December 2026 against a fresh test database, the server using the **restricted app account** (`DB_APP_USER`):

| Test | Result |
| --- | --- |
| Database permission probe (direct INSERT / UPDATE / DELETE on identity tables refused; DELETE of sales, invoices, stock, products refused; audit log UPDATE / DELETE refused, INSERT allowed; DROP / CREATE / ALTER / TRUNCATE / CREATE PROCEDURE / GRANT / CREATE USER refused; `mysql.*` unreadable; LOAD_FILE reads nothing; procedures allowed and they refuse another business's records, plain-text passwords, owner-only permissions in roles, disabling the owner, bad amounts / statuses; SQL in a value stays a value; audit rows undeletable even for the admin account; database rights = EXECUTE only; no global rights) | 41 / 41 |
| Attack probe (cross-business reads / changes by id on products, customers, statements, payments, search, query-string business id; session on another business's address; cashier → staff, roles, settings, audit, accounting; owner-only permissions into a role; business ↔ super admin session swap; super admin token in the business cookie; CSRF without header; SQL injection in search; non-numeric ids; script tags stored as data; a PHP file disguised as a PNG; CSP / frame / sniffing / referrer headers; no X-Powered-By; `no-store` on the API; no SQL in errors; weak password refused; sign-in brute force → 429; failed sign-ins audited) | 45 / 45 |
| Tenancy & provisioning (own database, restricted per-business account with table rights on its database only, sessions ending after an owner password reset, moves, suspension, branch limits …) | 63 / 63 |
| Move to own database (audit rows moved with the maintenance flag, payments kept central) | 22 / 22 |
| Accounting 23/23 · PDF reports 13/13 · Payments & business types 22/22 · Branches 12/12 · Invoice editing 32/32 · History 24/24 · Bulk products 17/17 + 1 · Cost permissions 12/12 · Super admin pages 16/16 · Paid invoices 9/9 · Search 18/18 · Split payments 9/9 · Logos 8/8 · Passwords 13/13 | all passed |
| Server log during all suites | no `security.db_denied` (the app never needed a right it does not have) |
| `npm audit` server | 0 known vulnerabilities (Express 4.22.3, mysql2 3.26.0) |
| `npm audit` client | 6 left — see §11 |

Not tested automatically: the pages in a real browser (the CSP and the print windows should be checked once by hand
after deploying — any blocked resource shows in the browser console).

## 11. Remaining risks and next phases

* **Phase 2 — procedures for the business modules** (sales, invoices, purchases, stock, money, accounting, HR, food …): today
  they write through the app account with parameterised SQL. They cannot delete records, touch identity tables or change the
  schema, but an application bug could still insert or update rows in its own business's tables wrongly. Move them module
  by module, each with its tests.
* **More reporting views**: business reports still use parameterised queries in code (accurate, tenant-filtered); moving each
  report to a view needs its own accuracy tests.
* The admin database credentials are present in the server's environment (needed to create business databases at run time).
  A compromise of the server process itself would expose them. Mitigation: keep the server patched; consider running
  provisioning in a separate worker later.
* **Client libraries with known advisories** (December 2026): jsPDF 2.5.2 (critical), jspdf-autotable 3.8.4, html2pdf.js 0.10
  (and their DOMPurify), react-router 6 (moderate; fixed only in 7). In Faatix they only build PDFs in the user's own browser from
  the business's own data and route the app's own pages, which limits the impact, but they should be upgraded (jsPDF 4,
  autotable 5, html2pdf 0.14, React Router 7) with a check of every PDF and page — breaking changes, so not done blind.
* Content-Security-Policy allows inline **styles** (React style attributes); scripts are strict.
* Rate limits are per server instance (in memory); with several instances use a shared store.
* Brute force is limited per address, not per account (an attacker with many addresses is slowed, not stopped) — two-step
  sign-in for super admins is the real protection there.
* Session tokens cannot be revoked one by one (only per user / per business, by time).

## 12. Keeping it secure (maintenance rules)

1. Never write to an identity table with plain SQL in a route — add or extend a procedure in `config/routines.js`
   (the app account would be refused anyway).
2. A new feature that must delete rows from a table adds it to `DELETABLE_TABLES` — think twice: cancelling is usually better.
3. Every new query filters by `req.business.id`; every lookup by id uses `ensureOwned`.
4. Every new route has a permission (`requirePerm`) and validates its input on the server.
5. Changing a procedure, trigger or view: edit `config/routines.js`; the server re-creates what changed at the next start.
6. Never log passwords, hashes, tokens or database passwords.
7. Run the permission probe and the end-to-end suites with `DB_APP_USER` set before each release.
