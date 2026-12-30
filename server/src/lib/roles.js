/*
 * Business roles stored in the database (Staff & roles → Roles).
 * Each business starts with Manager, Cashier and Stockkeeper (DEFAULT_ROLES); a fabric business with Branch Manager,
 * Salesperson, Inventory Officer and Accountant (FABRIC_ROLES);
 * existing staff with those old fixed roles are linked to them automatically.
 */
import { pool } from "../config/db.js";
import { sp } from "./procs.js";
import { startingRoles, normalizePermissions } from "./permissions.js";
import { profileFor } from "./businessProfiles.js";

export function parsePermissions(json) {
  try { return normalizePermissions(JSON.parse(json || "[]")); } catch { return []; }
}

/** Creates the starting roles once and links staff that still use the old fixed role names. */
export async function ensureDefaultRoles(bid, db = pool) {
  const [[has]] = await db.query("SELECT COUNT(*) n FROM roles WHERE business_id = ?", [bid]);
  if (!has.n) {
    const [[b]] = await db.query("SELECT business_type FROM businesses WHERE id = ?", [bid]);
    for (const r of startingRoles(profileFor(b?.business_type))) await sp(db, "sp_role_create", [bid, r.name, r.description, JSON.stringify(r.permissions), r.key, 1]);
  }
  await sp(db, "sp_roles_link_templates", [bid]);
}

/** At server start: link every business's existing staff to roles. */
export async function linkAllBusinesses() {
  const [rows] = await pool.query(
    "SELECT DISTINCT business_id FROM business_user_roles WHERE role <> 'owner' AND role_id IS NULL"
  );
  for (const r of rows) await ensureDefaultRoles(r.business_id);
}
