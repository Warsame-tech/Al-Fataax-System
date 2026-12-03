import "dotenv/config";

const isProd = process.env.NODE_ENV === "production";

if (isProd && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  throw new Error("JWT_SECRET must be set to a long random value in production.");
}

/*
 * Database settings. Our own DB_* variables win; otherwise the hosting provider's
 * MySQL variables are used (Railway: MYSQLHOST, MYSQLPORT, MYSQLUSER, MYSQLPASSWORD,
 * MYSQLDATABASE, or a single MYSQL_URL / DATABASE_URL like mysql://user:pass@host:port/db).
 */
function dbConfig() {
  const url = process.env.MYSQL_URL || process.env.DATABASE_URL;
  let fromUrl = {};
  if (url && /^mysql:\/\//i.test(url)) {
    try {
      const u = new URL(url);
      fromUrl = {
        host: u.hostname, port: u.port, user: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password), database: u.pathname.replace(/^\//, "")
      };
    } catch { /* ignore a malformed URL */ }
  }
  const pick = (...values) => values.find((v) => v !== undefined && v !== null && v !== "");
  /*
   * How the password is protected on the way to MySQL (MySQL 8+/9 "caching_sha2_password" needs TLS or the server's RSA key
   * the first time an account signs in — e.g. a new business's own account at "Activate the business"):
   *   DB_SSL=true                 TLS to MySQL (DB_SSL_CA = the server's CA certificate; DB_SSL_VERIFY=false for a self-signed one)
   *   DB_SERVER_PUBLIC_KEY=<PEM>  the server's RSA public key, pinned (SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key')
   *   otherwise                   the key is fetched from the server (fine on a private network: Railway's internal network,
   *                               or MySQL on the same VPS at 127.0.0.1 — keep MySQL off the public internet)
   */
  const transport = process.env.DB_SSL === "true"
    ? { ssl: { rejectUnauthorized: process.env.DB_SSL_VERIFY !== "false", ...(process.env.DB_SSL_CA ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, "\n") } : {}) } }
    : process.env.DB_SERVER_PUBLIC_KEY ? { serverPublicKey: process.env.DB_SERVER_PUBLIC_KEY.replace(/\\n/g, "\n") }
      : { allowPublicKeyRetrieval: true };
  return {
    ...transport,
    host: pick(process.env.DB_HOST, process.env.MYSQLHOST, fromUrl.host) || "localhost",
    port: Number(pick(process.env.DB_PORT, process.env.MYSQLPORT, fromUrl.port)) || 3306,
    user: pick(process.env.DB_USER, process.env.MYSQLUSER, fromUrl.user) || "root",
    password: pick(process.env.DB_PASSWORD, process.env.MYSQLPASSWORD, fromUrl.password) || "",
    database: pick(process.env.DB_NAME, process.env.MYSQLDATABASE, fromUrl.database) || "faatix"
  };
}

/*
 * Two database accounts (lib/dbSecurity.js):
 *   the ADMIN account  — the DB_* / MYSQL* settings above: migrations, stored procedures, creating business databases, moves.
 *   the APP account    — DB_APP_USER / DB_APP_PASSWORD: every request. No DDL, no GRANT, SELECT-only on the identity tables
 *                        (written through stored procedures), insert-only on the audit log, DELETE only where the app deletes.
 *                        The server creates it and keeps its rights up to date at start-up.
 * Without DB_APP_USER everything runs with the one account (development); production warns.
 */
const dbMain = dbConfig();
const appUser = (process.env.DB_APP_USER || "").trim();
if (appUser) {
  if (!/^[A-Za-z0-9_]{3,32}$/.test(appUser)) throw new Error("DB_APP_USER: 3–32 letters, digits or _.");
  if (appUser === dbMain.user) throw new Error("DB_APP_USER must be a different account from the admin database user.");
  if (isProd && (process.env.DB_APP_PASSWORD || "").length < 16) throw new Error("DB_APP_PASSWORD must be at least 16 characters in production.");
}
const dbApp = appUser ? { ...dbMain, user: appUser, password: process.env.DB_APP_PASSWORD || "" } : null;

export const env = {
  isProd,
  dbApp,
  // where the app account may connect from ('%' = anywhere on the database's network; e.g. 10.% on a private network)
  dbAppHost: process.env.DB_APP_HOST || "%",
  port: Number(process.env.PORT) || 5000,
  clientOrigin: process.env.CLIENT_ORIGIN || "http://localhost:5173",
  // the public website(s) allowed to call the contact endpoints, comma separated (e.g. https://faatix.com,https://www.faatix.com)
  websiteOrigins: (process.env.WEBSITE_ORIGIN || (process.env.NODE_ENV === "production" ? "" : "http://localhost:5174")).split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean),
  jwtSecret: process.env.JWT_SECRET || "dev-only-secret-change-me",
  sessionDays: Number(process.env.SESSION_DAYS) || 7,
  db: dbMain,
  /* ---- multi-tenancy (lib/tenancy.js, lib/provisioning.js) ---- */
  // businesses open at <slug>.<BASE_DOMAIN>, e.g. prodima.faatix.com (empty: only /b/<slug> links and custom domains)
  baseDomain: (process.env.BASE_DOMAIN || "").trim().toLowerCase().replace(/^\.+|\/+$/g, ""),
  // key that encrypts the per-business database passwords (AES-256-GCM). Required in production for own databases.
  tenantDbKey: process.env.TENANT_DB_KEY || "",
  // "dedicated" (own database per new business, default) or "shared" (new businesses use the central database)
  tenantDbMode: process.env.TENANT_DB_MODE === "shared" ? "shared" : "dedicated",
  // create a separate, restricted MySQL user per business database (needs CREATE USER / GRANT); "false" = reuse the main user
  tenantDbUsers: process.env.TENANT_DB_USERS !== "false",
  // the host the per-business MySQL users may connect from ('%' = anywhere; set e.g. 10.% on a private network)
  tenantDbUserHost: process.env.TENANT_DB_USER_HOST || "%",
  // where backups are written (JSON + gzip). On Railway mount a volume here.
  backupDir: process.env.BACKUP_DIR || ""
};
