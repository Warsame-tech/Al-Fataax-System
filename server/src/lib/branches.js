/*
 * Branches. Every business has a main branch (made on first use; existing records and stock locations become the
 * main branch's). A branch sells from its own stock location and owns its storage locations, orders, sales, invoices,
 * purchases, expenses, cashier shifts, tables, reservations, employees and waste.
 *
 * Which branch a request works in (req.branch, set by requireAuth):
 *   staff assigned to a branch (business_user_roles.branch_id) — always that branch;
 *   others (owner, head office) — the branch chosen in the app (X-Branch header), or all branches: lists and reports
 *   then show every branch (consolidated) and new records go to the main branch.
 *   req.branch = { id (for new records), filterId (null = all), fixed, locationId (selling location), mainId, list,
 *     only (branch ids of staff tied to branches; null = may work in every branch) }
 */
import { defaultLocationId } from "./stock.js";
import { withTx, ensureOwned } from "./http.js";

export const BRANCH_TABLES = ["stock_locations", "sales", "invoices", "purchases", "expenses", "other_income", "cash_sessions",
  "food_orders", "food_tables", "reservations", "employees", "waste_records"];
const cache = new Map();   // businessId → { at, list }
export const forgetBranches = (businessId) => cache.delete(businessId);

export async function branchesOf(db, businessId) {
  const hit = cache.get(businessId);
  if (hit && Date.now() - hit.at < 30000) return hit.list;
  let [rows] = await db.query("SELECT * FROM branches WHERE business_id = ? ORDER BY is_main DESC, name", [businessId]);
  if (!rows.length) {
    const loc = await defaultLocationId(db, businessId);
    const [x] = await db.query("INSERT IGNORE INTO branches (business_id, name, sell_location_id, is_main) VALUES (?, 'Main branch', ?, 1)", [businessId, loc]);
    if (x.insertId) {
      // everything recorded before branches existed belongs to the main branch
      for (const t of BRANCH_TABLES) await db.query(`UPDATE ${t} SET branch_id = ? WHERE business_id = ? AND branch_id IS NULL`, [x.insertId, businessId]);
    }
    [rows] = await db.query("SELECT * FROM branches WHERE business_id = ? ORDER BY is_main DESC, name", [businessId]);
  }
  cache.set(businessId, { at: Date.now(), list: rows });
  return rows;
}

export async function resolveBranch(db, businessId, fixedId, chosen, allowed = null) {
  const all = await branchesOf(db, businessId);
  if (allowed?.length) {
    // a user with several branches (user_branch_access): only those, always one of them (never "all branches")
    const mine = all.filter((b) => allowed.includes(b.id) && b.is_active);
    if (mine.length) {
      const main = all.find((b) => b.is_main) || all[0];
      const at = mine.find((b) => b.id === Number(chosen)) || mine.find((b) => b.id === Number(fixedId)) || mine[0];
      return { id: at.id, filterId: at.id, fixed: mine.length === 1, only: mine.map((b) => b.id), locationId: at.sell_location_id || null, mainId: main.id,
        list: mine.map((b) => ({ id: b.id, name: b.name, isMain: Boolean(b.is_main) })) };
    }
  }
  const list = all;
  const main = list.find((b) => b.is_main) || list[0];
  const pick = (v) => list.find((b) => b.id === Number(v) && b.is_active) || null;
  const fixed = fixedId ? pick(fixedId) || list.find((b) => b.id === Number(fixedId)) : null;
  const cur = fixed || (chosen ? pick(chosen) : null);
  const at = cur || main;
  return { id: at.id, filterId: cur ? cur.id : null, fixed: Boolean(fixed), only: fixed ? [fixed.id] : null, locationId: at.sell_location_id || null, mainId: main.id,
    list: list.filter((b) => b.is_active).map((b) => ({ id: b.id, name: b.name, isMain: Boolean(b.is_main) })) };
}

/** " AND x.branch_id = 5" when the request looks at one branch (an integer from the server, safe inline), else "". */
export const branchSql = (req) => (alias = "") => (req.branch?.filterId ? ` AND ${alias ? `${alias}.` : ""}branch_id = ${Number(req.branch.filterId)}` : "");

/** " AND l.branch_id …" for stock locations: a location without a branch belongs to the main branch. ids: one id or a list; null = no limit. */
export const locationSql = (req, ids, alias = "l") => (ids === null || ids === undefined ? "" :
  ` AND COALESCE(${alias}.branch_id, ${Number(req.branch?.mainId) || 0}) IN (${[].concat(ids).map(Number).join(", ") || 0})`);

/** The selling location of a branch (its own stock), or the business's default location. */
export async function branchLocation(db, businessId, branchId) {
  if (branchId) {
    const [[b]] = await db.query("SELECT sell_location_id FROM branches WHERE id = ? AND business_id = ?", [branchId, businessId]);
    if (b?.sell_location_id) return b.sell_location_id;
  }
  return defaultLocationId(db, businessId);
}

/**
 * Creates a branch with its selling location (a new shop location of the same name, or an existing one) in one transaction.
 * d: { name, code, managerUserId, address, phone, sellLocationId }. actor: { userId?, adminId?, ip? } for the audit log.
 * Runs on the current request's database (`pool`), so the super admin calls it inside withTenant().
 */
export async function createBranch(businessId, d, actor = {}) {
  const r = await withTx(async (conn) => {
    await branchesOf(conn, businessId);   // the main branch exists first
    const [x] = await conn.query("INSERT INTO branches (business_id, name, code, manager_user_id, address, phone) VALUES (?, ?, ?, ?, ?, ?)",
      [businessId, d.name, d.code || null, d.managerUserId || null, d.address || null, d.phone || null]);
    let loc = d.sellLocationId;
    if (loc) {
      const l = await ensureOwned(conn, "stock_locations", loc, businessId, true);
      await conn.query("UPDATE stock_locations SET branch_id = ? WHERE id = ?", [x.insertId, l.id]);
    } else {
      const [l] = await conn.query("INSERT INTO stock_locations (business_id, name, kind, address, branch_id) VALUES (?, ?, 'shop', ?, ?)", [businessId, d.name, d.address || null, x.insertId]);
      loc = l.insertId;
    }
    await conn.query("UPDATE branches SET sell_location_id = ? WHERE id = ?", [loc, x.insertId]);
    await conn.query("INSERT INTO audit_logs (business_id, user_id, platform_admin_id, action, entity, entity_id, meta, ip) VALUES (?, ?, ?, 'branch.created', 'branch', ?, ?, ?)",
      [businessId, actor.userId || null, actor.adminId || null, x.insertId, JSON.stringify(d), actor.ip || null]);
    return { id: x.insertId, sellLocationId: loc };
  });
  forgetBranches(businessId);
  return r;
}
