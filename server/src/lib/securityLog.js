/*
 * Security events in the central audit log (Super admin → Activity log / Security), action "security.<kind>":
 *   security.forbidden      an API request was refused (403: missing permission, module off, CSRF header missing)
 *   security.rate_limited   too many requests from one address (429)
 *   security.tenant_mismatch a session was used on another business's address
 *   security.db_denied      the database refused the application account (a write that bypasses the procedures / rights)
 * The same kind from the same address is written at most once a minute (no log flooding). Never throws.
 */
import { corePool } from "../config/db.js";

const recent = new Map();   // "kind|ip" → time
export function securityEvent(req, kind, meta = {}) {
  const ip = req?.ip || null;
  const key = `${kind}|${ip}`;
  const now = Date.now();
  if (now - (recent.get(key) || 0) < 60000) return;
  recent.set(key, now);
  if (recent.size > 5000) for (const [k, t] of recent) if (now - t > 60000) recent.delete(k);
  const info = { method: req?.method, path: String(req?.originalUrl || "").split("?")[0].slice(0, 200), ...meta };
  corePool.query("INSERT INTO audit_logs (business_id, user_id, action, meta, ip) VALUES (?, ?, ?, ?, ?)",
    [req?.business?.id || null, req?.user?.id || null, `security.${kind}`, JSON.stringify(info), ip])
    .catch((err) => console.error("security log failed:", err.code || err.message));
  console.warn(`SECURITY ${kind}`, ip, info.method, info.path);
}
