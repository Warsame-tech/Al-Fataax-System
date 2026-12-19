import os from "node:os";
import fsp from "node:fs/promises";
import { Router } from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { pool, checkDatabase, adminPool } from "../config/db.js";
import { trafficReport } from "../lib/metrics.js";
import { BACKUP_DIR } from "../lib/backups.js";
import { env } from "../config/env.js";
import { audit } from "../middleware/auth.js";
import { ah, id, text, optText, num, badRequest, conflict } from "../lib/http.js";
import { sp } from "../lib/procs.js";
import { ADMIN_ROLES, adminCan, requireAdminPerm, adminAudit, totpValid, newTotpSecret, totpUrl } from "../lib/platform.js";
import { platformRoutes } from "./adminPlatform.js";
import { withTenant, forEachDatabase, registryOf, mirrorToTenant } from "../lib/tenancy.js";
import { tenancyRoutes } from "./adminTenancy.js";

/*
 * Super Admin (platform owner). Completely separate from business users:
 * own table (platform_admins), own cookie, own routes. Business owners never get access.
 * Admins see business summaries and account status — not detailed financial records.
 * Each super admin has a role (lib/platform.js ADMIN_ROLES: owner, admin, technical, billing, support) that decides what they may do;
 * two-step sign-in (authenticator app code) can be switched on per admin in My account.
 */
const router = Router();
const ADMIN_COOKIE = "faatix_admin";

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, handler: (req, res) => res.status(429).json({ code: "tooManyAttempts" }) });
const DUMMY = bcrypt.hashSync("not-a-real-password", 12);

router.post("/sign-in", limiter, ah(async (req, res) => {
  const username = text(req.body?.username, 60).toLowerCase();
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const [[a]] = await pool.query("SELECT id, password_hash, status, totp_enabled, totp_secret FROM platform_admins WHERE username = ? OR email = ?", [username, username]);
  const ok = await bcrypt.compare(password, a ? a.password_hash : DUMMY);
  if (!a || !ok || a.status !== "active") {
    await pool.query("INSERT INTO audit_logs (platform_admin_id, action, meta, ip) VALUES (?, 'admin.login_failed', ?, ?)", [a?.id || null, JSON.stringify({ username }), req.ip]);
    return res.status(401).json({ code: "invalidCredentials" });
  }
  // two-step sign-in: the password was right, now the 6-digit code from the authenticator app
  if (a.totp_enabled) {
    if (!req.body?.code) return res.status(401).json({ code: "twoFactorRequired" });
    if (!totpValid(a.totp_secret, req.body.code)) return res.status(401).json({ code: "twoFactorWrong" });
  }
  await sp(pool, "sp_admin_touch_login", [a.id]);
  await pool.query("INSERT INTO audit_logs (platform_admin_id, action, ip) VALUES (?, 'admin.login', ?)", [a.id, req.ip]);
  setAdminCookie(res, a.id);
  res.json({ code: "signedIn" });
}));

/* the super admin session: 8 hours, its own cookie, scope "platform" (a business session can never be used here) */
function setAdminCookie(res, adminId) {
  const token = jwt.sign({ aid: adminId, scope: "platform" }, env.jwtSecret, { expiresIn: "8h" });
  res.cookie(ADMIN_COOKIE, token, { httpOnly: true, sameSite: "strict", secure: env.isProd, maxAge: 8 * 3600 * 1000, path: "/" });
}

router.post("/sign-out", (req, res) => { res.clearCookie(ADMIN_COOKIE, { path: "/" }); res.json({ code: "signedOut" }); });

/* Everything below requires a platform admin session. */
router.use(ah(async (req, res, next) => {
  try {
    const p = jwt.verify(req.cookies?.[ADMIN_COOKIE] || "", env.jwtSecret);
    if (p.scope !== "platform") throw new Error();
    const [[a]] = await pool.query("SELECT id, username, email, status, role, totp_enabled, sessions_valid_after FROM platform_admins WHERE id = ?", [p.aid]);
    if (!a || a.status !== "active") throw new Error();
    // the password was changed / reset, or the role / status changed, after this session started: sign in again
    if (a.sessions_valid_after && p.iat * 1000 < new Date(`${String(a.sessions_valid_after).replace(" ", "T")}Z`).getTime()) throw new Error();
    delete a.sessions_valid_after;
    req.admin = a;
    next();
  } catch {
    res.status(401).json({ code: "unauthenticated" });
  }
}));

router.get("/me", (req, res) => res.json({ admin: { id: req.admin.id, username: req.admin.username, email: req.admin.email, role: req.admin.role,
  permissions: ADMIN_ROLES[req.admin.role] || [], twoFactor: Boolean(req.admin.totp_enabled) } }));
router.use(requireAdminPerm("view"));   // every page below needs at least "view"

/* GET /api/admin/server — the Server dashboard: machine (CPU, memory, disk), the app, MySQL, the size of every database,
 * backups and live traffic (lib/metrics.js). Read-only; numbers only — no passwords, keys or business records. */
const round1 = (v) => Math.round(Number(v) * 10) / 10;
async function cpuPercent() {
  const snap = () => os.cpus().map((c) => c.times);
  const a = snap(); await new Promise((r) => setTimeout(r, 300)); const b = snap();
  let idle = 0, total = 0;
  b.forEach((t, i) => { const p = a[i]; if (!p) return; for (const k of Object.keys(t)) total += t[k] - p[k]; idle += t.idle - p.idle; });
  return total ? round1(100 * (1 - idle / total)) : null;
}
async function memoryInfo() {
  // Linux: "available" counts the file cache as free (os.freemem does not, so memory would always look full)
  try {
    const info = await fsp.readFile("/proc/meminfo", "utf8");
    const kb = (k) => Number((info.match(new RegExp(`^${k}:\\s+(\\d+)`, "m")) || [])[1] || 0) * 1024;
    if (kb("MemTotal") && kb("MemAvailable")) return { total: kb("MemTotal"), free: kb("MemAvailable"), swapTotal: kb("SwapTotal"), swapFree: kb("SwapFree") };
  } catch { /* not Linux */ }
  return { total: os.totalmem(), free: os.freemem(), swapTotal: 0, swapFree: 0 };
}
async function diskInfo(dir) {
  try { const f = await fsp.statfs(dir); return { total: f.blocks * f.bsize, free: f.bavail * f.bsize }; } catch { return null; }
}
router.get("/server", requireAdminPerm("hosting"), ah(async (req, res) => {
  const [cpu, mem, rootDisk, backupDisk] = await Promise.all([cpuPercent(), memoryInfo(), diskInfo(process.platform === "win32" ? process.cwd().slice(0, 3) : "/"), diskInfo(BACKUP_DIR)]);
  const t0 = Date.now();
  const db = await checkDatabase();
  const pingMs = Date.now() - t0;
  let mysqlInfo;
  try {
    const [[v]] = await adminPool.query("SELECT VERSION() v");
    const [st] = await adminPool.query("SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime', 'Threads_connected', 'Threads_running', 'Max_used_connections', 'Questions', 'Slow_queries', 'Aborted_connects')");
    const [[mc]] = await adminPool.query("SHOW VARIABLES LIKE 'max_connections'");
    const g = Object.fromEntries(st.map((x) => [x.Variable_name, num(x.Value)]));
    mysqlInfo = { version: v.v, uptimeSec: g.Uptime, connections: g.Threads_connected, running: g.Threads_running, maxUsed: g.Max_used_connections, maxConnections: num(mc?.Value),
      queriesPerSec: g.Uptime ? round1(g.Questions / g.Uptime) : 0, slowQueries: g.Slow_queries, abortedConnects: g.Aborted_connects };
  } catch (err) { mysqlInfo = { error: err.code || "failed" }; }
  // sizes: the central database + every business database of its own
  const [reg] = await pool.query("SELECT r.business_id, r.mode, r.db_name, b.name, b.status FROM database_registry r JOIN businesses b ON b.id = r.business_id");
  const own = reg.filter((r) => r.mode === "dedicated" && r.db_name);
  const names = [env.db.database, ...own.map((r) => r.db_name)];
  const [sizes] = await adminPool.query(
    "SELECT table_schema s, SUM(data_length + index_length) bytes FROM information_schema.tables WHERE table_schema IN (?) GROUP BY table_schema", [names]);
  const sizeOf = Object.fromEntries(sizes.map((x) => [x.s, num(x.bytes)]));
  const businessDbs = own.map((r) => ({ businessId: r.business_id, business: r.name, status: r.status, database: r.db_name, bytes: sizeOf[r.db_name] || 0 })).sort((a, b) => b.bytes - a.bytes);
  const [[bk]] = await pool.query(
    `SELECT (SELECT MAX(created_at) FROM backups WHERE status = 'done') lastAt, (SELECT MAX(created_at) FROM backups WHERE status = 'failed') lastFailedAt,
            (SELECT COUNT(*) FROM backups WHERE status = 'done' AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)) week,
            (SELECT COALESCE(SUM(size_bytes), 0) FROM backups WHERE status = 'done') bytes`);
  const [byStatus] = await pool.query("SELECT status, COUNT(*) n FROM businesses GROUP BY status");
  const mu = process.memoryUsage();
  res.json({
    at: new Date().toISOString(),
    machine: { hostname: os.hostname(), os: `${os.type()} ${os.release()}`, arch: os.arch(), cpuModel: os.cpus()[0]?.model?.trim() || "", cores: os.cpus().length,
      cpuPercent: cpu, load: os.loadavg().map(round1), uptimeSec: Math.round(os.uptime()), memory: mem, disk: rootDisk, backupDisk },
    app: { node: process.version, env: env.isProd ? "production" : "development", pid: process.pid, uptimeSec: Math.round(process.uptime()),
      memory: { rss: mu.rss, heapUsed: mu.heapUsed, heapTotal: mu.heapTotal } },
    database: { connected: db.ok, pingMs, mysql: mysqlInfo, central: { name: env.db.database, bytes: sizeOf[env.db.database] || 0, sharedBusinesses: reg.filter((r) => r.mode === "shared").length },
      own: { count: own.length, bytes: businessDbs.reduce((a, x) => a + x.bytes, 0), largest: businessDbs.slice(0, 8) } },
    backups: { lastAt: bk.lastAt, lastFailedAt: bk.lastFailedAt, lastWeek: num(bk.week), bytes: num(bk.bytes) },
    businesses: Object.fromEntries(byStatus.map((x) => [x.status, num(x.n)])),
    traffic: trafficReport()
  });
}));

/* GET /api/admin/overview — platform totals and health */
router.get("/overview", ah(async (req, res) => {
  const db = await checkDatabase();
  const [[c]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM businesses) businesses,
            (SELECT COUNT(*) FROM businesses WHERE status = 'active') active,
            (SELECT COUNT(*) FROM businesses WHERE status = 'suspended') suspended,
            (SELECT COUNT(*) FROM users) users,
            (SELECT COUNT(*) FROM businesses WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)) new30,
            (SELECT COUNT(*) FROM sales) sales, (SELECT COUNT(*) FROM invoices) invoices`);
  // users, sales and invoices of businesses with their own database are counted there
  const extra = await forEachDatabase(async (p, { businessId }) => {
    if (!businessId) return null;
    const [[x]] = await p.query("SELECT (SELECT COUNT(*) FROM users) users, (SELECT COUNT(*) FROM sales) sales, (SELECT COUNT(*) FROM invoices) invoices");
    return x;
  });
  for (const x of extra.filter(Boolean)) for (const k of ["users", "sales", "invoices"]) c[k] = num(c[k]) + num(x[k]);
  const [[size]] = await pool.query("SELECT ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) mb FROM information_schema.tables WHERE table_schema = DATABASE()");
  res.json({ counts: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, num(v)])), health: { database: db.ok ? "connected" : "down", sizeMb: num(size.mb), uptimeSec: Math.round(process.uptime()), node: process.version } });
}));

/* GET /api/admin/businesses?q=&status=&since=<days>&type= (the sidebar's Businesses sub-menus) */
router.get("/businesses", ah(async (req, res) => {
  const where = ["1=1"];
  const params = [];
  const q = text(req.query.q, 80);
  if (q) { where.push("(b.name LIKE ? OR b.phone LIKE ? OR b.owner_name LIKE ?)"); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (BUSINESS_STATUSES.includes(req.query.status)) { where.push("b.status = ?"); params.push(req.query.status); }
  const since = Number(req.query.since);
  if (since > 0 && since <= 3650) { where.push("b.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)"); params.push(since); }
  const type = text(req.query.type, 60);
  if (type) { where.push("b.business_type = ?"); params.push(type); }
  const [rows] = await pool.query(
    `SELECT b.id, b.name, b.slug, b.owner_name, b.phone, b.email, b.business_type, b.logo_path, b.status, b.created_at, dr.mode db_mode,
            (SELECT COUNT(*) FROM users u WHERE u.business_id = b.id AND u.deleted_at IS NULL) users,
            (SELECT COUNT(*) FROM sales s WHERE s.business_id = b.id) + (SELECT COUNT(*) FROM invoices i WHERE i.business_id = b.id) transactions,
            (SELECT MAX(created_at) FROM audit_logs a WHERE a.business_id = b.id) last_activity
       FROM businesses b LEFT JOIN database_registry dr ON dr.business_id = b.id WHERE ${where.join(" AND ")} ORDER BY b.created_at DESC LIMIT 500`, params);
  for (const b of rows.filter((x) => x.db_mode === "dedicated" && x.status !== "pending" && x.status !== "provisioning")) {
    try {
      const [[x]] = await withTenant(b.id, (p) => p.query(
        `SELECT (SELECT COUNT(*) FROM users WHERE business_id = ? AND deleted_at IS NULL) users, (SELECT COUNT(*) FROM sales WHERE business_id = ?) + (SELECT COUNT(*) FROM invoices WHERE business_id = ?) transactions,
                (SELECT MAX(created_at) FROM audit_logs WHERE business_id = ?) last_activity`, [b.id, b.id, b.id, b.id]));
      Object.assign(b, x);
    } catch (err) { b.unreachable = true; console.error(`Business ${b.id} database not reachable:`, err.code || err.message); }
  }
  res.json({ businesses: rows.map((b) => {
    return { id: b.id, name: b.name, slug: b.slug, database: b.db_mode || "shared", owner: b.owner_name, phone: b.phone, email: b.email, type: b.business_type, logoPath: b.logo_path, status: b.status,
      createdAt: b.created_at, users: b.unreachable ? null : num(b.users), transactions: b.unreachable ? null : num(b.transactions), lastActivity: b.last_activity, unreachable: Boolean(b.unreachable) };
  }) });
}));

/* GET /api/admin/businesses/:id — users, roles and usage summary (no line-level financial records) */
router.get("/businesses/:id", ah(async (req, res) => {
  const bid = id(req.params.id);
  const [[b]] = await pool.query("SELECT * FROM businesses WHERE id = ?", [bid || 0]);
  if (!b) return res.status(404).json({ code: "notFound" });
  const ready = !["pending", "provisioning"].includes(b.status);
  const t = ready ? await withTenant(bid, async (tp) => {
  const [users] = await tp.query(
    `SELECT u.id, u.full_name, u.username, u.status, u.last_login_at, r.role, ro.name role_name FROM users u JOIN business_user_roles r ON r.user_id = u.id
       LEFT JOIN roles ro ON ro.id = r.role_id AND ro.business_id = u.business_id
      WHERE u.business_id = ? AND u.deleted_at IS NULL ORDER BY r.role = 'owner' DESC, ro.name, u.full_name`, [bid]);
  const [[usage]] = await tp.query(
    `SELECT (SELECT COUNT(*) FROM products WHERE business_id = ?) products, (SELECT COUNT(*) FROM customers WHERE business_id = ?) customers,
            (SELECT COUNT(*) FROM sales WHERE business_id = ?) sales, (SELECT COUNT(*) FROM invoices WHERE business_id = ?) invoices,
            (SELECT COUNT(*) FROM purchases WHERE business_id = ?) purchases,
            (SELECT COUNT(*) FROM sales WHERE business_id = ? AND sold_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)) sales30`,
    [bid, bid, bid, bid, bid, bid]);
  const [logs] = await tp.query("SELECT a.action, a.created_at, u.full_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id WHERE a.business_id = ? ORDER BY a.id DESC LIMIT 25", [bid]);
  const [[owner]] = await tp.query("SELECT u.id, u.username FROM users u JOIN business_user_roles r ON r.user_id = u.id AND r.role = 'owner' WHERE u.business_id = ? LIMIT 1", [bid]);
  return { users, usage, logs, owner };
  }).catch(() => null) : null;
  const { users = [], usage = {}, logs = [], owner = null } = t || {};
  const r = await registryOf(bid);
  const [[job]] = await pool.query("SELECT status, step, error FROM provisioning_jobs WHERE business_id = ? ORDER BY id DESC LIMIT 1", [bid]);
  // platform side: internal notes, support tickets
  const [notes] = await pool.query("SELECT n.id, n.note, n.created_at, pa.username admin FROM business_notes n LEFT JOIN platform_admins pa ON pa.id = n.admin_id WHERE n.business_id = ? ORDER BY n.id DESC", [bid]);
  const [tickets] = await pool.query("SELECT id, subject, status, priority, updated_at FROM support_tickets WHERE business_id = ? ORDER BY updated_at DESC LIMIT 20", [bid]);
  await pool.query("INSERT INTO audit_logs (platform_admin_id, business_id, action, ip) VALUES (?, ?, 'admin.viewed_business', ?)", [req.admin.id, bid, req.ip]);
  res.json({
    business: { id: b.id, name: b.name, slug: b.slug, owner: b.owner_name, phone: b.phone, email: b.email, type: b.business_type, address: b.address, logoPath: b.logo_path, status: b.status, createdAt: b.created_at,
      maxBranches: b.max_branches, url: env.baseDomain && b.slug ? `https://${b.slug}.${env.baseDomain}` : null, link: b.slug ? `/b/${b.slug}` : null },
    database: r ? { mode: r.mode, name: r.mode === "dedicated" ? r.db_name : null, status: r.status, schemaVersion: r.schema_version, lastBackupAt: r.last_backup_at } : null,
    provisioning: job ? { status: job.status, step: job.step, error: job.error } : null,
    reachable: Boolean(t),
    users: users.map((u) => ({ id: u.id, fullName: u.full_name, username: u.username, status: u.status, role: u.role === 'owner' ? 'owner' : 'staff', roleName: u.role_name || null, lastLoginAt: u.last_login_at })),
    usage: Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, num(v)])),
    activity: logs.map((l) => ({ action: l.action, at: l.created_at, user: l.full_name })),
    notes: notes.map((n) => ({ id: n.id, note: n.note, at: n.created_at, admin: n.admin })),
    tickets: tickets.map((x) => ({ id: x.id, subject: x.subject, status: x.status, priority: x.priority, updatedAt: x.updated_at })),
    owner: owner ? { id: owner.id, username: owner.username } : null
  });
}));

/* PATCH /api/admin/businesses/:id { status: active|suspended|deactivated, reason } */
router.patch("/businesses/:id", requireAdminPerm("businesses"), ah(async (req, res) => {
  const bid = id(req.params.id);
  const status = req.body?.status;
  const reason = text(req.body?.reason, 200);
  if (!["active", "suspended", "expired", "archived", "deactivated"].includes(status)) throw badRequest({ status: "required" });
  if (status !== "active" && !reason) throw badRequest({ reason: "required" });
  const r0 = await registryOf(bid || 0);
  if (status === "active" && r0 && r0.status !== "ready") throw conflict("notProvisioned");
  await sp(pool, "sp_business_set_status", [bid || 0, status]);   // 404 when there is no such business
  await mirrorToTenant(bid);
  await pool.query("INSERT INTO audit_logs (platform_admin_id, business_id, action, meta, ip) VALUES (?, ?, 'admin.business_status', ?, ?)",
    [req.admin.id, bid, JSON.stringify({ status, reason }), req.ip]);
  res.json({ code: "saved" });
}));

const BUSINESS_STATUSES = ["pending", "provisioning", "active", "suspended", "expired", "archived", "deactivated"];
const BUILT_IN_TYPES = ["supermarket", "cosmetics", "fashion", "pharmacy", "electronics", "jewelry", "fabric", "restaurant", "cafe", "fast_food", "bakery", "juice_bar", "food_truck", "takeaway", "food_other"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/* super admin passwords: at least 10 characters, letters and numbers (as for My account → password) */
const adminPasswordOk = (p) => p.length >= 10 && p.length <= 200 && /[A-Za-z]/.test(p) && /[0-9]/.test(p);

/* PUT /api/admin/businesses/:id { name, ownerName, phone, email, address, type } — correct a business's details */
router.put("/businesses/:id", requireAdminPerm("businesses"), ah(async (req, res) => {
  const bid = id(req.params.id);
  const b = req.body || {};
  const d = { name: text(b.name, 150), owner: text(b.ownerName, 150), phone: text(b.phone, 30), email: optText(b.email, 190), address: optText(b.address, 255), type: text(b.type, 60) };
  const e = {};
  if (!d.name) e.name = "required";
  if (!d.owner) e.ownerName = "required";
  if (!d.phone) e.phone = "required";
  if (d.email && !EMAIL.test(d.email)) e.email = "invalidEmail";
  const [[known]] = await pool.query("SELECT code FROM business_types WHERE code = ?", [d.type]);
  if (!known && !BUILT_IN_TYPES.includes(d.type)) e.type = "required";
  if (Object.keys(e).length) throw badRequest(e);
  const [[old]] = await pool.query("SELECT name, owner_name, phone, email, address, business_type FROM businesses WHERE id = ?", [bid || 0]);
  if (!old) return res.status(404).json({ code: "notFound" });
  await sp(pool, "sp_business_update_profile", [bid, d.name, d.owner, d.email, d.phone, d.type, d.address]);
  await mirrorToTenant(bid);
  await adminAudit(pool, { adminId: req.admin.id, businessId: bid, action: "admin.business_edited", meta: { before: old, after: d }, ip: req.ip });
  res.json({ code: "saved" });
}));

/* POST /api/admin/businesses/:id/reset-owner-password { password } — the owner's new password, chosen by the super admin */
router.post("/businesses/:id/reset-owner-password", requireAdminPerm("businesses"), ah(async (req, res) => {
  const bid = id(req.params.id);
  // the super admin types the owner's new password (same rule as business staff passwords)
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password) throw badRequest({ password: "required" });
  if (password.length < 8 || password.length > 200 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) throw badRequest({ password: "weakPassword" });
  const hash = await bcrypt.hash(password, 12);
  const o = await withTenant(bid || 0, async (tp) => {
    const [[u]] = await tp.query("SELECT u.id, u.username FROM users u JOIN business_user_roles r ON r.user_id = u.id AND r.role = 'owner' WHERE u.business_id = ? LIMIT 1", [bid || 0]);
    if (u) await sp(tp, "sp_user_set_password", [bid, u.id, hash, 1]);   // the owner's open sessions end
    return u;
  });
  if (!o) return res.status(404).json({ code: "notFound" });
  await adminAudit(pool, { adminId: req.admin.id, businessId: bid, action: "admin.owner_password_reset", entity: "user", entityId: o.id, ip: req.ip });
  res.json({ username: o.username });
}));

/* POST /api/admin/businesses/:id/sign-out-all — every user of the business is signed out now */
router.post("/businesses/:id/sign-out-all", requireAdminPerm("security"), ah(async (req, res) => {
  const bid = id(req.params.id);
  await sp(pool, "sp_business_sign_out_all", [bid || 0]);
  await adminAudit(pool, { adminId: req.admin.id, businessId: bid, action: "admin.signed_out_all", ip: req.ip });
  res.json({ code: "saved" });
}));

/* notes about a business, seen only by super admins */
router.post("/businesses/:id/notes", requireAdminPerm("notes"), ah(async (req, res) => {
  const bid = id(req.params.id);
  const note = text(req.body?.note, 2000);
  if (!note) throw badRequest({ note: "required" });
  const [[b]] = await pool.query("SELECT id FROM businesses WHERE id = ?", [bid || 0]);
  if (!b) return res.status(404).json({ code: "notFound" });
  await pool.query("INSERT INTO business_notes (business_id, admin_id, note) VALUES (?, ?, ?)", [bid, req.admin.id, note]);
  res.status(201).json({ code: "saved" });
}));
router.delete("/businesses/:id/notes/:noteId", requireAdminPerm("notes"), ah(async (req, res) => {
  await pool.query("DELETE FROM business_notes WHERE id = ? AND business_id = ?", [id(req.params.noteId) || 0, id(req.params.id) || 0]);
  res.json({ code: "saved" });
}));

/* Business types (Super admin → Business types). Built-in types have their own screens in the business app
 * (lib/businessProfiles.js); a type added here uses the general screens.
 *   GET   /api/admin/business-types            every type with how many businesses use it
 *   POST  /api/admin/business-types            { name } — the code is made from the name
 *   PATCH /api/admin/business-types/:code      { name?, isActive? } */
router.get("/business-types", ah(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT t.code, t.name, t.is_active, t.sort_order, t.created_at, COUNT(b.id) n, COALESCE(SUM(b.status = 'active'), 0) active, MAX(b.created_at) latest
       FROM business_types t LEFT JOIN businesses b ON b.business_type = t.code GROUP BY t.code ORDER BY t.sort_order, t.name`);
  // types still used by a business but missing from the list
  const [extra] = await pool.query(
    `SELECT business_type code, COUNT(*) n, SUM(status = 'active') active, MAX(created_at) latest FROM businesses
      WHERE business_type NOT IN (SELECT code FROM business_types) GROUP BY business_type`);
  res.json({ types: [...rows, ...extra.map((x) => ({ ...x, name: x.code, is_active: 0, unlisted: true }))].map((r) => ({
    type: r.code, name: r.name, active: Boolean(r.is_active), builtIn: BUILT_IN_TYPES.includes(r.code), unlisted: Boolean(r.unlisted),
    count: num(r.n), activeBusinesses: num(r.active), latest: r.latest })) });
}));

router.post("/business-types", requireAdminPerm("businesses"), ah(async (req, res) => {
  const name = text(req.body?.name, 80);
  if (name.length < 2) throw badRequest({ name: "required" });
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 34) || "type";
  const [[dupName]] = await pool.query("SELECT code FROM business_types WHERE LOWER(name) = LOWER(?)", [name]);
  if (dupName) throw badRequest({ name: "typeExists" });
  let code = base;
  for (let i = 2; ; i++) {
    const [[t]] = await pool.query("SELECT code FROM business_types WHERE code = ?", [code]);
    if (!t) break;
    code = `${base}_${i}`;
  }
  const [[o]] = await pool.query("SELECT COALESCE(MAX(sort_order), 0) + 1 n FROM business_types");
  await pool.query("INSERT INTO business_types (code, name, sort_order) VALUES (?, ?, ?)", [code, name, o.n]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.business_type_added", meta: { code, name }, ip: req.ip });
  res.status(201).json({ code });
}));

router.patch("/business-types/:code", requireAdminPerm("businesses"), ah(async (req, res) => {
  const [[t]] = await pool.query("SELECT code, name, is_active FROM business_types WHERE code = ?", [String(req.params.code || "")]);
  if (!t) return res.status(404).json({ code: "notFound" });
  const name = req.body?.name === undefined ? t.name : text(req.body.name, 80);
  if (name.length < 2) throw badRequest({ name: "required" });
  const [[dup]] = await pool.query("SELECT code FROM business_types WHERE LOWER(name) = LOWER(?) AND code <> ?", [name, t.code]);
  if (dup) throw badRequest({ name: "typeExists" });
  const active = typeof req.body?.isActive === "boolean" ? req.body.isActive : Boolean(t.is_active);
  await pool.query("UPDATE business_types SET name = ?, is_active = ? WHERE code = ?", [name, active ? 1 : 0, t.code]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.business_type_changed", meta: { code: t.code, name, active }, ip: req.ip });
  res.json({ code: "saved" });
}));

/* GET /api/admin/users?q=&status= — every business user (name, username, business, role, last sign-in) — no passwords */
router.get("/users", ah(async (req, res) => {
  const where = ["u.deleted_at IS NULL"];
  const params = [];
  const q = text(req.query.q, 80);
  if (q) { where.push("(u.full_name LIKE ? OR u.username LIKE ? OR u.phone LIKE ? OR b.name LIKE ?)"); params.push(...Array(4).fill(`%${q}%`)); }
  if (["active", "disabled"].includes(req.query.status)) { where.push("u.status = ?"); params.push(req.query.status); }
  // every database: the central one (shared businesses) and each business's own
  const parts = await forEachDatabase(async (p, { businessId }) => {
    const [x] = await p.query(
      `SELECT u.id, u.full_name, u.username, u.phone, u.status, u.last_login_at, u.created_at, r.role, ro.name role_name, b.id business_id, b.name business
         FROM users u JOIN businesses b ON b.id = u.business_id LEFT JOIN business_user_roles r ON r.user_id = u.id AND r.business_id = u.business_id
         LEFT JOIN roles ro ON ro.id = r.role_id AND ro.business_id = u.business_id
        WHERE ${where.join(" AND ")}${businessId ? " AND u.business_id = " + Number(businessId) : ""} ORDER BY u.last_login_at IS NULL, u.last_login_at DESC LIMIT 500`, params);
    return x;
  });
  const rows = parts.flat().sort((a, z) => String(z.last_login_at || "").localeCompare(String(a.last_login_at || ""))).slice(0, 500);
  res.json({ users: rows.map((u) => ({ id: u.id, name: u.full_name, username: u.username, phone: u.phone, status: u.status, lastLoginAt: u.last_login_at, createdAt: u.created_at,
    role: u.role === "owner" ? "owner" : u.role_name || u.role, businessId: u.business_id, business: u.business })) });
}));

/* GET /api/admin/admins — the platform's super admins */
router.get("/admins", ah(async (req, res) => {
  const [rows] = await pool.query("SELECT id, username, email, role, status, totp_enabled, last_login_at, created_at FROM v_platform_admins ORDER BY id");
  res.json({ roles: Object.keys(ADMIN_ROLES), admins: rows.map((a) => ({ id: a.id, username: a.username, email: a.email, role: a.role, status: a.status, twoFactor: Boolean(a.totp_enabled),
    lastLoginAt: a.last_login_at, createdAt: a.created_at, me: a.id === req.admin.id })) });
}));

/* owners manage super admins: add one (a password is made and shown once), change role / status, reset a password */
const activeOwners = async () => Number((await pool.query("SELECT COUNT(*) n FROM platform_admins WHERE role = 'owner' AND status = 'active'"))[0][0].n);
router.post("/admins", requireAdminPerm("admins"), ah(async (req, res) => {
  const username = text(req.body?.username, 60).toLowerCase();
  const email = optText(req.body?.email, 190);
  const role = req.body?.role;
  const e = {};
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) e.username = "invalidUsername";
  if (email && !EMAIL.test(email)) e.email = "invalidEmail";
  if (!ADMIN_ROLES[role]) e.role = "required";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password) e.password = "required";
  else if (!adminPasswordOk(password)) e.password = "adminPasswordWeak";
  if (Object.keys(e).length) throw badRequest(e);
  const [[taken]] = await pool.query("SELECT id FROM platform_admins WHERE username = ? OR (email IS NOT NULL AND email = ?)", [username, email || ""]);
  if (taken) throw badRequest({ username: "usernameTaken" });
  const r = await sp(pool, "sp_admin_create", [username, email, role, await bcrypt.hash(password, 12)]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.admin_created", entity: "platform_admin", entityId: r.id, meta: { username, role }, ip: req.ip });
  res.status(201).json({ id: r.id, username });   // the password is the one the super admin typed: never sent back
}));
/*
 * Business users (Super admin → Users): disable / enable, or delete an account (the owner never — delete the business).
 * They live in the business's own database (or the central one): withTenant picks it. Through stored procedures only.
 */
const USER_PERM = "businesses";
router.patch("/users/:businessId/:userId", requireAdminPerm(USER_PERM), ah(async (req, res) => {
  const bid = id(req.params.businessId) || 0, uid = id(req.params.userId) || 0;
  const status = req.body?.status;
  if (!["active", "disabled"].includes(status)) throw badRequest({ status: "required" });
  await withTenant(bid, (p) => sp(p, "sp_user_set_status", [bid, uid, status]));
  await adminAudit(pool, { adminId: req.admin.id, businessId: bid, action: "admin.user_status", entity: "user", entityId: uid, meta: { status }, ip: req.ip });
  res.json({ code: "saved" });
}));
router.delete("/users/:businessId/:userId", requireAdminPerm(USER_PERM), ah(async (req, res) => {
  const bid = id(req.params.businessId) || 0, uid = id(req.params.userId) || 0;
  const u = await withTenant(bid, async (p) => {
    const [[row]] = await p.query("SELECT id, full_name, username FROM users WHERE id = ? AND business_id = ? AND deleted_at IS NULL", [uid, bid]);
    if (row) await sp(p, "sp_user_delete", [bid, uid]);
    return row;
  });
  if (!u) return res.status(404).json({ code: "notFound" });
  await adminAudit(pool, { adminId: req.admin.id, businessId: bid, action: "admin.user_deleted", entity: "user", entityId: uid, meta: { name: u.full_name, username: u.username }, ip: req.ip });
  res.json({ code: "deleted" });
}));

/* deleting a super admin (never yourself, never the last active Super Admin) */
router.delete("/admins/:id", requireAdminPerm("admins"), ah(async (req, res) => {
  const aid = id(req.params.id) || 0;
  if (aid === req.admin.id) throw conflict("notYourself");
  const [[a]] = await pool.query("SELECT id, username FROM v_platform_admins WHERE id = ?", [aid]);
  if (!a) return res.status(404).json({ code: "notFound" });
  await sp(pool, "sp_admin_delete", [aid]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.admin_deleted", entity: "platform_admin", entityId: aid, meta: { username: a.username }, ip: req.ip });
  res.json({ code: "deleted" });
}));

/* deleting a business type nobody uses */
router.delete("/business-types/:code", requireAdminPerm("businesses"), ah(async (req, res) => {
  const code = String(req.params.code || "").slice(0, 40);
  await sp(pool, "sp_business_type_delete", [code]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.business_type_deleted", meta: { code }, ip: req.ip });
  res.json({ code: "deleted" });
}));

router.patch("/admins/:id", requireAdminPerm("admins"), ah(async (req, res) => {
  const aid = id(req.params.id);
  const [[a]] = await pool.query("SELECT id, role, status FROM platform_admins WHERE id = ?", [aid || 0]);
  if (!a) return res.status(404).json({ code: "notFound" });
  const role = req.body?.role === undefined ? a.role : req.body.role;
  const status = req.body?.status === undefined ? a.status : req.body.status;
  if (!ADMIN_ROLES[role] || !["active", "disabled"].includes(status)) throw badRequest({ role: "required" });
  if (a.id === req.admin.id && (role !== a.role || status !== "active")) throw conflict("notYourself");   // no locking yourself out
  if (a.role === "owner" && a.status === "active" && (role !== "owner" || status !== "active") && (await activeOwners()) <= 1) throw conflict("lastOwner");
  await sp(pool, "sp_admin_update", [a.id, role, status]);   // the last active Super Admin is protected here too
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.admin_changed", entity: "platform_admin", entityId: a.id, meta: { role, status }, ip: req.ip });
  res.json({ code: "saved" });
}));
router.post("/admins/:id/reset-password", requireAdminPerm("admins"), ah(async (req, res) => {
  const aid = id(req.params.id);
  const [[a]] = await pool.query("SELECT id, username FROM platform_admins WHERE id = ?", [aid || 0]);
  if (!a) return res.status(404).json({ code: "notFound" });
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password) throw badRequest({ password: "required" });
  if (!adminPasswordOk(password)) throw badRequest({ password: "adminPasswordWeak" });
  // a reset also turns two-step sign-in off, so a lost phone can be recovered
  await sp(pool, "sp_admin_set_password", [a.id, await bcrypt.hash(password, 12), 1, 1]);   // two-step off, signed out everywhere
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.admin_password_reset", entity: "platform_admin", entityId: a.id, ip: req.ip });
  res.json({ username: a.username });
}));

/* my two-step sign-in: setup gives a new secret (QR / key for the authenticator app), enable checks a code from it, disable needs the password */
router.post("/me/2fa/setup", ah(async (req, res) => {
  const secret = newTotpSecret();
  await sp(pool, "sp_admin_set_2fa", [req.admin.id, secret, 0]);
  res.json({ secret, url: totpUrl(secret, req.admin.username) });
}));
router.post("/me/2fa/enable", limiter, ah(async (req, res) => {
  const [[a]] = await pool.query("SELECT totp_secret FROM platform_admins WHERE id = ?", [req.admin.id]);
  if (!a?.totp_secret || !totpValid(a.totp_secret, req.body?.code)) throw badRequest({ code: "twoFactorWrong" });
  await sp(pool, "sp_admin_set_2fa", [req.admin.id, a.totp_secret, 1]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.2fa_enabled", ip: req.ip });
  res.json({ code: "saved" });
}));
router.post("/me/2fa/disable", limiter, ah(async (req, res) => {
  const [[a]] = await pool.query("SELECT password_hash FROM platform_admins WHERE id = ?", [req.admin.id]);
  if (!(await bcrypt.compare(String(req.body?.password || ""), a.password_hash))) throw badRequest({ password: "wrongPassword" });
  await sp(pool, "sp_admin_set_2fa", [req.admin.id, null, 0]);
  await adminAudit(pool, { adminId: req.admin.id, action: "admin.2fa_disabled", ip: req.ip });
  res.json({ code: "saved" });
}));

/* POST /api/admin/me/password { current, next } — the signed-in super admin changes their own password */
router.post("/me/password", limiter, ah(async (req, res) => {
  const current = typeof req.body?.current === "string" ? req.body.current : "";
  const next = typeof req.body?.next === "string" ? req.body.next : "";
  const [[a]] = await pool.query("SELECT password_hash FROM platform_admins WHERE id = ?", [req.admin.id]);
  if (!(await bcrypt.compare(current, a.password_hash))) throw badRequest({ current: "wrongPassword" });
  if (next.length < 10 || !/[A-Za-z]/.test(next) || !/\d/.test(next)) throw badRequest({ next: "adminPasswordWeak" });
  // other sessions of this super admin end; this one gets a fresh session
  await sp(pool, "sp_admin_set_password", [req.admin.id, await bcrypt.hash(next, 12), 0, 1]);
  setAdminCookie(res, req.admin.id);
  await pool.query("INSERT INTO audit_logs (platform_admin_id, action, ip) VALUES (?, 'admin.password_changed', ?)", [req.admin.id, req.ip]);
  res.json({ code: "saved" });
}));

/* GET /api/admin/audit?kind=admin|logins — platform-wide audit log (admin: super admin actions; logins: sign-ins) */
router.get("/audit", ah(async (req, res) => {
  const where = req.query.kind === "admin" ? "WHERE a.platform_admin_id IS NOT NULL" : req.query.kind === "logins" ? "WHERE a.action IN ('auth.login', 'auth.login_failed', 'admin.login')" : "";
  const [rows] = await pool.query(
    `SELECT a.action, a.entity, a.entity_id, a.ip, a.created_at, b.name business, u.full_name user_name, pa.username admin_name
       FROM audit_logs a LEFT JOIN businesses b ON b.id = a.business_id LEFT JOIN users u ON u.id = a.user_id LEFT JOIN platform_admins pa ON pa.id = a.platform_admin_id
      ${where} ORDER BY a.id DESC LIMIT 300`);
  res.json({ logs: rows.map((a) => ({ action: a.action, entity: a.entity, entityId: a.entity_id, ip: a.ip, at: a.created_at, business: a.business, user: a.user_name || (a.admin_name ? `admin:${a.admin_name}` : null) })) });
}));

platformRoutes(router);   // support, announcements, reports, security, settings, export (routes/adminPlatform.js)
tenancyRoutes(router);    // register & provision businesses, hosting & domains, databases, backups, branches (routes/adminTenancy.js)

export default router;
export { audit };
