/*
 * Least-privilege database accounts (docs/SECURITY.md).
 *
 * The application's account (DB_APP_USER on the central database; the per-business account on each business's own
 * database) gets, table by table:
 *   identity & access tables (PROC_ONLY_TABLES)   SELECT                    — written only through stored procedures
 *   audit_logs                                    SELECT, INSERT            — append-only (triggers refuse UPDATE / DELETE)
 *   tables the app deletes from (DELETABLE_TABLES) SELECT, INSERT, UPDATE, DELETE
 *   schema bookkeeping (READ_ONLY_TABLES)         SELECT
 *   every other table                             SELECT, INSERT, UPDATE    — no DELETE: records are cancelled / reversed
 *   views                                         SELECT
 *   the database                                  EXECUTE (stored procedures) — nothing else: no CREATE / ALTER / DROP /
 *                                                 INDEX / TRIGGER / GRANT, no global rights, no other databases
 * applyGrants() compares with what the account has now (information_schema) and only adds / removes the difference,
 * so it is safe to run at every start and never leaves a gap while requests are running.
 */
import { adminPool, accountsSplit } from "../config/db.js";
import { env } from "../config/env.js";
import { PROC_ONLY_TABLES, APPEND_ONLY_TABLES, DELETABLE_TABLES } from "../config/routines.js";

const READ_ONLY_TABLES = ["app_migrations", "schema_versions", "schema_routines"];
const q = (name) => "`" + String(name).replace(/`/g, "") + "`";
const ALL = ["SELECT", "INSERT", "UPDATE", "DELETE"];

function wanted(table, type) {
  if (type === "VIEW") return ["SELECT"];
  if (PROC_ONLY_TABLES.includes(table) || READ_ONLY_TABLES.includes(table)) return ["SELECT"];
  if (APPEND_ONLY_TABLES.includes(table)) return ["SELECT", "INSERT"];
  if (DELETABLE_TABLES.includes(table)) return ALL;
  return ["SELECT", "INSERT", "UPDATE"];
}

/** Gives `user@host` exactly the rights above on database `dbName` (admin connection). Returns what changed. */
export async function applyGrants(dbName, user, host, admin = adminPool) {
  const grantee = `'${user}'@'${host}'`;
  const changes = { granted: 0, revoked: 0 };
  // rights on the whole database: only EXECUTE (older business accounts had ALL PRIVILEGES — removed below, after the table rights exist)
  const [objs] = await admin.query("SELECT TABLE_NAME n, TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [dbName]);
  const [have] = await admin.query("SELECT TABLE_NAME n, PRIVILEGE_TYPE p FROM information_schema.TABLE_PRIVILEGES WHERE GRANTEE = ? AND TABLE_SCHEMA = ?", [grantee, dbName]);
  const current = new Map();
  for (const r of have) { if (!current.has(r.n)) current.set(r.n, new Set()); current.get(r.n).add(r.p); }
  for (const o of objs) {
    const want = wanted(o.n, o.t === "VIEW" ? "VIEW" : "TABLE");
    const cur = current.get(o.n) || new Set();
    const add = want.filter((p) => !cur.has(p));
    const remove = [...cur].filter((p) => !want.includes(p));
    if (add.length) { await admin.query(`GRANT ${add.join(", ")} ON ${q(dbName)}.${q(o.n)} TO ?@?`, [user, host]); changes.granted += add.length; }
    if (remove.length) { await admin.query(`REVOKE ${remove.join(", ")} ON ${q(dbName)}.${q(o.n)} FROM ?@?`, [user, host]); changes.revoked += remove.length; }
  }
  // database-level rights: "_" is a wildcard there, so the grant uses the escaped name (faatix\_x\_db); an older grant may use the plain one
  const escaped = dbName.replace(/_/g, "\\_");
  const [dbPrivs] = await admin.query("SELECT TABLE_SCHEMA s, PRIVILEGE_TYPE p FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE = ? AND TABLE_SCHEMA IN (?, ?)", [grantee, escaped, dbName]);
  const wrong = dbPrivs.filter((r) => r.p !== "EXECUTE" || r.s !== escaped);
  if (wrong.length) {
    for (const pattern of new Set(wrong.map((r) => r.s))) await admin.query(`REVOKE ALL PRIVILEGES ON ${q(pattern)}.* FROM ?@?`, [user, host]);
    changes.revoked += wrong.length;
  }
  if (!dbPrivs.some((r) => r.p === "EXECUTE" && r.s === escaped) || wrong.some((r) => r.s === escaped)) {
    await admin.query(`GRANT EXECUTE ON ${q(escaped)}.* TO ?@?`, [user, host]);
    changes.granted += 1;
  }
  return changes;
}

/** Start-up (after the central database is migrated): the app account exists, has its password and exactly its rights. */
export async function ensureAppAccount() {
  if (!accountsSplit) {
    if (env.isProd) console.warn("SECURITY: the application uses the admin database account. Set DB_APP_USER and DB_APP_PASSWORD (docs/SECURITY.md).");
    return null;
  }
  const { user, password } = env.dbApp;
  const host = env.dbAppHost;
  await adminPool.query("CREATE USER IF NOT EXISTS ?@? IDENTIFIED BY ?", [user, host, password]);
  await adminPool.query("ALTER USER ?@? IDENTIFIED BY ?", [user, host, password]);
  const changes = await applyGrants(env.db.database, user, host);
  if (changes.granted || changes.revoked) console.log(`Database security: app account ${user} — ${changes.granted} rights granted, ${changes.revoked} removed`);
  return changes;
}

/** A business's own database account gets the same restricted rights on its database. */
export async function securePerBusinessAccount(dbName, user) {
  if (!user) return null;
  return applyGrants(dbName, user, env.tenantDbUserHost);
}
