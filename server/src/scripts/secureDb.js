/*
 * Brings every database up to date and applies the database security (docs/SECURITY.md), without starting the server.
 *   npm run db:secure
 * 1. the central database: tables, stored procedures, triggers, views (ADMIN account)
 * 2. the application account (DB_APP_USER): created / password set / exactly its rights
 * 3. every business's own database: the same, and its own account's rights
 * Safe to run any number of times (e.g. as a deploy step before the server starts).
 */
import { adminPool, runWithPool, corePool } from "../config/db.js";
import { migrate } from "../config/migrate.js";
import { ensureAppAccount } from "../lib/dbSecurity.js";
import { migrateAllBusinessDbs } from "../lib/provisioning.js";

try {
  await runWithPool({ pool: adminPool, businessId: null, dedicated: false }, () => migrate());
  const app = await ensureAppAccount();
  console.log(app ? `App account: ${app.granted} rights granted, ${app.revoked} removed.` : "No DB_APP_USER: the server uses one database account.");
  const dbs = await migrateAllBusinessDbs();
  for (const d of dbs) console.log(`Business ${d.businessId}: ${d.ok ? "ok" : d.skipped ? "skipped" : `FAILED ${d.error}`}`);
  await Promise.all([adminPool.end(), adminPool !== corePool && corePool.end()]);
  process.exit(dbs.some((d) => d.ok === false) ? 1 : 0);
} catch (err) {
  console.error("db:secure failed:", err.sqlMessage || err.code || err.message);
  process.exit(1);
}
