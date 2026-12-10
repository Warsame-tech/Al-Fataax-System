/*
 * After moving Faatix to a NEW MySQL server (e.g. Railway → Contabo), run once after importing the .sql file:
 *   npm run db:accounts
 * Every business that has its own database gets its own MySQL account again, on this server: a new random password
 * (stored encrypted with THIS server's TENANT_DB_KEY, so the old key is not needed) and the same restricted rights
 * (lib/dbSecurity.js). Safe to run again: it simply gives new passwords. Uses the ADMIN database account.
 */
import crypto from "node:crypto";
import { adminPool, corePool } from "../config/db.js";
import { env } from "../config/env.js";
import { encryptSecret } from "../lib/tenancy.js";
import { securePerBusinessAccount } from "../lib/dbSecurity.js";

const userFor = (slug, id) => `fx${id}_${String(slug || "b").replace(/[^a-z0-9]/gi, "")}`.slice(0, 32);
let failed = 0;
try {
  const [rows] = await adminPool.query(
    `SELECT r.business_id, r.db_name, r.db_user, b.name, b.slug FROM database_registry r JOIN businesses b ON b.id = r.business_id
      WHERE r.mode = 'dedicated' AND r.db_name IS NOT NULL ORDER BY r.business_id`);
  if (!rows.length) console.log("No business has its own database — nothing to do.");
  const [have] = await adminPool.query("SELECT SCHEMA_NAME s FROM information_schema.SCHEMATA");
  const exists = new Set(have.map((x) => x.s));
  for (const r of rows) {
    const label = `#${r.business_id} ${r.name} (${r.db_name})`;
    if (!exists.has(r.db_name)) { console.log(`MISSING  ${label}: the database is not on this server — import it first.`); failed++; continue; }
    try {
      if (!env.tenantDbUsers) {
        await adminPool.query("UPDATE database_registry SET db_user = NULL, db_password_enc = NULL WHERE business_id = ?", [r.business_id]);
        console.log(`OK       ${label}: uses the app account (TENANT_DB_USERS=false)`);
        continue;
      }
      const user = r.db_user || userFor(r.slug, r.business_id);
      const password = crypto.randomBytes(24).toString("base64url");
      await adminPool.query("CREATE USER IF NOT EXISTS ?@? IDENTIFIED BY ?", [user, env.tenantDbUserHost, password]);
      await adminPool.query("ALTER USER ?@? IDENTIFIED BY ?", [user, env.tenantDbUserHost, password]);
      await adminPool.query("UPDATE database_registry SET db_user = ?, db_password_enc = ?, db_host = NULL, db_port = NULL, last_error = NULL WHERE business_id = ?",
        [user, encryptSecret(password), r.business_id]);
      const g = await securePerBusinessAccount(r.db_name, user);
      console.log(`OK       ${label}: account ${user}, ${g?.granted ?? 0} rights`);
    } catch (err) {
      failed++;
      console.log(`FAILED   ${label}: ${err.sqlMessage || err.code || err.message}`);
    }
  }
} catch (err) {
  failed++;
  console.error("db:accounts failed:", err.sqlMessage || err.code || err.message);
}
await Promise.all([...new Set([adminPool, corePool])].map((p) => p.end().catch(() => {})));
process.exit(failed ? 1 : 0);
