import jwt from "jsonwebtoken";
import { ALL_PERMISSIONS, permissionsFor } from "../lib/permissions.js";
import { parsePermissions } from "../lib/roles.js";
import { pool, corePool, currentTenant } from "../config/db.js";
import { env } from "../config/env.js";
import { profileFor } from "../lib/businessProfiles.js";
import { resolveBranch } from "../lib/branches.js";
import { disabledModules, blockedModule } from "../lib/modules.js";
import { forgetSync } from "../lib/accounting.js";
import { securityEvent } from "../lib/securityLog.js";

export const SESSION_COOKIE = "faatix_session";

export function setSessionCookie(res, payload) {
  const token = jwt.sign(payload, env.jwtSecret, { expiresIn: `${env.sessionDays}d` });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",          // blocks cross-site requests carrying the cookie (CSRF)
    secure: env.isProd,          // HTTPS-only in production
    maxAge: env.sessionDays * 24 * 60 * 60 * 1000,
    path: "/"
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

/*
 * Requires a signed-in business user. Re-reads the user and business on every
 * request so suspended accounts lose access immediately, and attaches:
 *   req.user     { id, fullName, username, role, language }
 *   req.business { id, name, ... }
 * Every business query MUST filter by req.business.id (tenant isolation).
 */
export async function requireAuth(req, res, next) {
  try {
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) return res.status(401).json({ code: "unauthenticated" });

    let payload;
    try {
      payload = jwt.verify(token, env.jwtSecret);
    } catch {
      clearSessionCookie(res);
      return res.status(401).json({ code: "unauthenticated" });
    }
    // only a business session (a super admin token has scope "platform" and is never accepted here)
    if (payload.scope === "platform" || !payload.uid || !payload.bid) { clearSessionCookie(res); return res.status(401).json({ code: "unauthenticated" }); }
    // the address names another business (prodima.faatix.com, a custom domain or the branded sign-in): not this session
    if (req.tenant && req.tenant.id !== payload.bid) { securityEvent(req, "tenant_mismatch", { session: payload.bid, address: req.tenant.id }); return res.status(401).json({ code: "unauthenticated" }); }

    const [rows] = await pool.query(
      `SELECT u.id, u.full_name, u.username, u.language, u.status AS user_status, u.sessions_valid_after AS user_sessions_valid_after,
              r.role, r.role_id, r.branch_id AS user_branch_id, ro.name AS role_name, ro.permissions AS role_permissions,
              b.id AS business_id, b.name AS business_name, b.status AS business_status,
              b.logo_path, b.phone, b.email, b.address, b.business_type, b.sessions_valid_after,
              s.currency, s.invoice_prefix, s.invoice_footer, s.allow_duplicate_codes, s.weight_decimals
         FROM users u
         JOIN businesses b ON b.id = u.business_id
         JOIN business_user_roles r ON r.user_id = u.id AND r.business_id = b.id
         LEFT JOIN roles ro ON ro.id = r.role_id AND ro.business_id = b.id
         LEFT JOIN business_settings s ON s.business_id = b.id
        WHERE u.id = ? AND b.id = ?`,
      [payload.uid, payload.bid]
    );
    const row = rows[0];
    if (!row || row.user_status !== "active") {
      clearSessionCookie(res);
      return res.status(401).json({ code: "unauthenticated" });
    }
    // a business with its own database: status and "sign everyone out" are decided in the central registry
    if (currentTenant()?.dedicated) {
      const [[c]] = await corePool.query("SELECT status, sessions_valid_after FROM businesses WHERE id = ?", [row.business_id]);
      if (c) { row.business_status = c.status; row.sessions_valid_after = c.sessions_valid_after; }
    }
    if (row.business_status !== "active") {
      return res.status(403).json({ code: "businessSuspended" });
    }
    // a super admin signed everyone out of this business: sessions started before that end now
    if (row.sessions_valid_after && payload.iat && payload.iat * 1000 < new Date(`${String(row.sessions_valid_after).replace(" ", "T")}Z`).getTime()) {
      clearSessionCookie(res);
      return res.status(401).json({ code: "unauthenticated" });
    }
    // this user's password was changed or reset after the session started: sign in again
    if (row.user_sessions_valid_after && payload.iat && payload.iat * 1000 < new Date(`${String(row.user_sessions_valid_after).replace(" ", "T")}Z`).getTime()) {
      clearSessionCookie(res);
      return res.status(401).json({ code: "unauthenticated" });
    }

    // Owner: everything. Staff: the permissions of their business role (none if the role is missing).
    const isOwner = row.role === "owner";
    const permissions = isOwner ? ALL_PERMISSIONS
      : row.role_id ? (row.role_name ? parsePermissions(row.role_permissions) : [])
      : permissionsFor(row.role);   // not linked yet: the old fixed role of the same name
    req.user = {
      id: row.id, fullName: row.full_name, username: row.username, language: row.language,
      role: isOwner ? "owner" : row.role, roleId: row.role_id || null,
      roleName: isOwner ? null : row.role_name || null, permissions
    };
    req.business = {
      id: row.business_id, name: row.business_name, logoPath: row.logo_path, phone: row.phone,
      email: row.email, address: row.address, type: row.business_type,
      currency: row.currency || "USD", invoicePrefix: row.invoice_prefix, invoiceFooter: row.invoice_footer,
      allowDuplicateCodes: Boolean(row.allow_duplicate_codes),
      weightDecimals: row.weight_decimals === null || row.weight_decimals === undefined ? 3 : Number(row.weight_decimals),
      profile: profileFor(row.business_type)        // this business type's own interface (lib/businessProfiles.js)
    };
    // the branch this request works in (lib/branches.js): the staff member's own branch, or the one chosen in the app
    // staff may also be given extra branches (user_branch_access): then they work only in those
    let allowed = null;
    if (!isOwner) {
      const [acc] = await pool.query("SELECT branch_id FROM user_branch_access WHERE user_id = ? AND business_id = ?", [row.id, row.business_id]);
      if (acc.length) allowed = [...new Set([row.user_branch_id, ...acc.map((a) => a.branch_id)].filter(Boolean).map(Number))];
    }
    req.branch = await resolveBranch(pool, row.business_id, row.user_branch_id, req.get("X-Branch"), allowed);
    // modules the super admin switched off for this business: no changes through their API (lib/modules.js)
    req.business.disabledModules = await disabledModules(row.business_id);
    const blocked = blockedModule(req.business.disabledModules, req.method, req.originalUrl);
    if (blocked) return res.status(403).json({ code: "moduleDisabled", module: blocked });
    // anything saved may change the books: the next accounting page brings them up to date at once
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) res.on("finish", () => forgetSync(row.business_id));
    // sliding session: a session in use is renewed once a day, so only an idle session expires (SESSION_DAYS)
    if (payload.iat && Date.now() / 1000 - payload.iat > 24 * 3600) setSessionCookie(res, { uid: row.id, bid: row.business_id });
    next();
  } catch (err) {
    next(err);
  }
}

/** Allows only the listed roles, e.g. requireRole("owner", "manager"). */
export function requireRole(...roles) {
  return (req, res, next) => (roles.includes(req.user?.role) ? next() : res.status(403).json({ code: "forbidden" }));
}

/** Writes an audit record. Never throws (auditing must not break the request). */
export async function audit(conn, { businessId = null, userId = null, action, entity = null, entityId = null, meta = null, ip = null }) {
  try {
    await (conn || pool).query(
      "INSERT INTO audit_logs (business_id, user_id, action, entity, entity_id, meta, ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [businessId, userId, action, entity, entityId, meta ? JSON.stringify(meta) : null, ip]
    );
  } catch (err) {
    console.error("audit failed:", err.message);
  }
}
