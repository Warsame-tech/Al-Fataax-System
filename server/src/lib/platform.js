/*
 * Platform (super admin) services: admin roles, platform settings, two-step sign-in (TOTP), blocked IPs,
 * and the branch limit.
 */
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { pool, corePool } from "../config/db.js";
import { env } from "../config/env.js";
import { conflict } from "./http.js";

/* ---------- platform roles (stored codes kept for existing accounts) ----------
 * owner     Super Admin       — everything, including other super admins, the data export and databases
 * admin     Platform Manager  — businesses (register, edit, suspend), support, reports, settings, domains
 * technical Technical Admin   — provisioning, hosting & domains, databases, migrations, backups, security
 * billing   Finance Admin     — reports
 * support   Support Agent     — look around, answer support / messages, announcements, notes
 * The roles and their permissions are also written to platform_roles / platform_permissions (config/migrate.js). */
export const ADMIN_ROLES = {
  owner: ["view", "businesses", "provision", "billing", "support", "announcements", "reports", "security", "settings", "admins", "export", "hosting", "databases", "backups"],
  admin: ["view", "businesses", "provision", "billing", "support", "announcements", "reports", "security", "settings", "hosting"],
  technical: ["view", "provision", "hosting", "databases", "backups", "security", "reports"],
  billing: ["view", "billing", "reports"],
  support: ["view", "support", "announcements", "notes"]
};
export const ADMIN_ROLE_INFO = {
  owner: { name: "Super Admin", description: "Everything, including super admins, data export and databases" },
  admin: { name: "Platform Manager", description: "Businesses, payments, reports, settings and domains" },
  technical: { name: "Technical Admin", description: "Provisioning, hosting & domains, databases, migrations, backups and security" },
  billing: { name: "Finance Admin", description: "Business payments and reports" },
  support: { name: "Support Agent", description: "Support tickets, website messages, announcements and notes" }
};
export const adminCan = (admin, perm) => Boolean(ADMIN_ROLES[admin?.role]?.includes(perm) || (perm === "notes" && ADMIN_ROLES[admin?.role]?.includes("businesses")));
export const requireAdminPerm = (perm) => (req, res, next) => (adminCan(req.admin, perm) ? next() : res.status(403).json({ code: "forbidden" }));

/** A platform activity log entry made by a super admin (or by the system: adminId null). */
export async function adminAudit(db, { adminId = null, businessId = null, action, entity = null, entityId = null, meta = null, ip = null }) {
  await db.query("INSERT INTO audit_logs (platform_admin_id, business_id, action, entity, entity_id, meta, ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [adminId, businessId, action, entity, entityId, meta ? JSON.stringify(meta) : null, ip]);
}

/* ---------- platform settings (key / value) ---------- */
export const SETTING_DEFAULTS = {
  contact: { phones: [], emails: [], whatsapp: "", address: "" },   // empty: the website's own (client config/site.js)
  disabledTypes: [],              // business types new sign-ups can't choose
  dailyBackups: false,            // back up the central database and every own business database once a day
  keepBackups: 14                 // how many automatic backups of each database are kept
};
let cache = null;
export async function platformSettings(db = corePool) {
  if (cache && Date.now() - cache.at < 30000) return cache.value;
  const [rows] = await db.query("SELECT name, value FROM platform_settings");
  const value = { ...SETTING_DEFAULTS };
  for (const r of rows) { try { value[r.name] = JSON.parse(r.value); } catch { /* default kept */ } }
  cache = { at: Date.now(), value };
  return value;
}
export async function savePlatformSettings(db, values) {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in SETTING_DEFAULTS)) continue;
    await db.query("INSERT INTO platform_settings (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)", [k, JSON.stringify(v)]);
  }
  cache = null;
}

/* ---------- two-step sign-in: TOTP (RFC 6238 — Google Authenticator, Microsoft Authenticator…) ---------- */
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function newTotpSecret() {
  const bytes = crypto.randomBytes(20);
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function base32Decode(s) {
  let bits = "";
  for (const c of String(s).replace(/=+$/, "").toUpperCase()) { const v = B32.indexOf(c); if (v >= 0) bits += v.toString(2).padStart(5, "0"); }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totpCode(secret, step = Math.floor(Date.now() / 30000)) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, "0");
}
/** A code is accepted for the current 30 seconds and one step either side (clock drift). */
export function totpValid(secret, code) {
  const c = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c) || !secret) return false;
  const now = Math.floor(Date.now() / 30000);
  return [-1, 0, 1].some((d) => crypto.timingSafeEqual(Buffer.from(totpCode(secret, now + d)), Buffer.from(c)));
}
export const totpUrl = (secret, username) => `otpauth://totp/${encodeURIComponent(`Faatix Admin:${username}`)}?secret=${secret}&issuer=Faatix%20Admin&algorithm=SHA1&digits=6&period=30`;

/* ---------- blocked IPs: requests from them get 403 (business app, public site, sign-in; not the super admin area) ---------- */
let blocked = { at: 0, set: new Set() };
export async function blockedIps() {
  if (Date.now() - blocked.at < 30000) return blocked.set;
  const [rows] = await corePool.query("SELECT ip FROM blocked_ips WHERE expires_at IS NULL OR expires_at > UTC_TIMESTAMP()");
  blocked = { at: Date.now(), set: new Set(rows.map((r) => r.ip)) };
  return blocked.set;
}
export const forgetBlockedIps = () => { blocked = { at: 0, set: new Set() }; };
export function blockIpMiddleware() {
  return async (req, res, next) => {
    if (req.path.startsWith("/admin") || req.path.startsWith("/health")) return next();
    try { if ((await blockedIps()).has(req.ip)) return res.status(403).json({ code: "ipBlocked" }); } catch { /* table not ready yet */ }
    next();
  };
}

/* ---------- branch limit ----------
 * Super admin can limit how many branches a business may have (businesses.max_branches, Branch overview / business page).
 * Throws branchLimit when adding one more would go over it. */
export async function checkBranchLimit(db, businessId, adding = 1) {
  const [[b]] = await corePool.query("SELECT max_branches FROM businesses WHERE id = ?", [businessId]);
  if (b?.max_branches === null || b?.max_branches === undefined) return;
  const [[c]] = await db.query("SELECT COUNT(*) n FROM branches WHERE business_id = ? AND is_active = 1", [businessId]);
  if (Number(c.n) + adding > Number(b.max_branches)) throw conflict("branchLimit", { kind: "branches", limit: Number(b.max_branches) });
}

/* ---------- a short-lived step between password and code (two-step sign-in) ---------- */
export const signPending = (adminId) => jwt.sign({ aid: adminId, scope: "admin-2fa" }, env.jwtSecret, { expiresIn: "5m" });
export function readPending(token) {
  try { const p = jwt.verify(String(token || ""), env.jwtSecret); return p.scope === "admin-2fa" ? p.aid : null; } catch { return null; }
}
