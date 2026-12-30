/*
 * Fabric rolls. A product sold from rolls has tracking = "roll" and its stock in meters (base unit).
 * Each roll keeps the supplier-declared length, the verified length on receipt and the remaining length;
 * roll_events keeps every change (received, sold, returned, inspected, measured, waste, damaged, transferred…).
 * The product's stock at a location = remaining meters of its rolls there that are available or pending inspection.
 *
 * Lengths: 1 yd = 0.9144 m exactly. Conversions use whole units of 1/10,000 m (BigInt) so nothing drifts.
 * moveStock refuses roll products unless the caller moved the rolls too (devices: true — "items handled").
 */
import { HttpError, badRequest, conflict } from "./http.js";
import { units, toNumber } from "./jewelry.js";
import { productName } from "./productName.js";

export const isRoll = (p) => p?.tracking === "roll";
export const YARD = "0.9144";
const SCALE = 10000n;
/** a length in meter / yard → meters (exact to 0.1 mm) */
export function toMeters(value, unit) {
  const v = units(value);
  if (unit !== "yard") return toNumber(v);
  const p = v * units(YARD);
  return toNumber((p + SCALE / 2n) / SCALE);
}
/** meters → yards (for display), 4 decimals */
export const toYards = (m) => toNumber((units(m) * SCALE + units(YARD) / 2n) / units(YARD));
const q4 = (v) => Math.round(Number(v) * 10000) / 10000;
/** a length as people read it: "49.213 yd" (3 decimals) */
export const yardText = (m) => `${Math.round((Number(m) / Number(YARD)) * 1000) / 1000} yd`;
/**
 * A length typed in yards never lands exactly on a roll kept in meters (49.213 yd = 45.0004 m). When it is within half a
 * millimeter of what is there, it means "all of it": the exact length is used, so no invisible rest stays on the roll
 * and the last cut is never refused.
 */
const SAME = 0.00051;
export const snapLength = (meters, whole) => (whole > 0 && Math.abs(Number(meters) - Number(whole)) <= SAME ? q4(whole) : meters);
export const freeLength = (r) => q4(Number(r.remaining) - Number(r.reserved || 0));

/* next automatic roll ID: the highest number used with this prefix + 1 (never repeats, even after removals) */
async function nextRollCode(conn, businessId, prefix) {
  const [[m]] = await conn.query(
    "SELECT MAX(CAST(SUBSTRING(roll_code, ?) AS UNSIGNED)) n FROM fabric_rolls WHERE business_id = ? AND roll_code LIKE ? FOR UPDATE",
    [prefix.length + 1, businessId, `${prefix}%`]);
  return `${prefix}${String(Number(m.n || 0) + 1).padStart(6, "0")}`;
}

async function event(conn, rollId, e) {
  await conn.query(
    `INSERT INTO roll_events (roll_id, event, length_change, remaining_after, ref_type, ref_id, item_id, location_id, note, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [rollId, e.event, e.change || 0, e.remaining, e.refType || null, e.refId || null, e.itemId || null, e.locationId || null, e.note || null, e.userId || null]);
}

/**
 * Rolls coming in: [{ code?, declared?, verified }] in unit (meter | yard) → meters.
 * verified is required (what really came in); declared defaults to verified. field = error key prefix.
 */
export function readNewRolls(product, list, unit, field) {
  const rolls = (Array.isArray(list) ? list : []).map((r) => ({
    code: typeof r?.code === "string" ? r.code.trim().slice(0, 40) : "",
    declared: r?.declared === "" || r?.declared == null ? null : Number(r.declared),
    verified: r?.verified === "" || r?.verified == null ? null : Number(r.verified),
    cost: r?.cost === "" || r?.cost == null ? null : Number(r.cost),             // what the whole roll cost (optional)
    dyeLot: typeof r?.dyeLot === "string" ? r.dyeLot.trim().slice(0, 40) : ""
  })).filter((r) => r.code || r.declared !== null || r.verified !== null);
  if (!rolls.length) throw new HttpError(400, "validation", { [field]: "rollsRequired" }, { product: productName(product) });
  const seen = new Set();
  rolls.forEach((r, i) => {
    if (r.verified === null || !Number.isFinite(r.verified) || r.verified <= 0) throw badRequest({ [`${field}.${i}.verified`]: "invalidAmount" });
    if (r.declared !== null && (!Number.isFinite(r.declared) || r.declared <= 0)) throw badRequest({ [`${field}.${i}.declared`]: "invalidAmount" });
    if (r.cost !== null && (!Number.isFinite(r.cost) || r.cost < 0)) throw badRequest({ [`${field}.${i}.cost`]: "invalidAmount" });
    if (r.code) { if (seen.has(r.code.toLowerCase())) throw badRequest({ [`${field}.${i}.code`]: "duplicateRoll" }); seen.add(r.code.toLowerCase()); }
  });
  const out = rolls.map((r) => {
    const verified = toMeters(r.verified, unit);
    return { code: r.code, declared: toMeters(r.declared ?? r.verified, unit), verified, dyeLot: r.dyeLot || null, costPerMeter: r.cost === null ? null : q4(r.cost / verified) };
  });
  // the declared length as typed (meters or yards): what a supplier bills
  out.typed = toNumber(rolls.reduce((s, r) => s + units(r.declared ?? r.verified), 0n));
  return out;
}
export const sumMeters = (rolls, key) => toNumber(rolls.reduce((s, r) => s + units(r[key]), 0n));

/** New rolls into stock at a location (the caller moves the stock: + verified meters). Codes: given or R-000001. */
export async function addRolls(conn, { businessId, product, locationId, rolls, purchaseId = null, supplierId = null, costPerMeter = null, userId, source, refType, refId }) {
  const ids = [];
  for (const r of rolls) {
    let code = r.code;
    if (code) {
      const [[dup]] = await conn.query("SELECT id FROM fabric_rolls WHERE business_id = ? AND roll_code = ?", [businessId, code]);
      if (dup) throw conflict("rollCodeExists", { roll: code });
    } else {
      code = await nextRollCode(conn, businessId, "R-");
    }
    const [x] = await conn.query(
      `INSERT INTO fabric_rolls (business_id, product_id, roll_code, supplier_id, purchase_id, declared_length, verified_length, remaining, cost_per_meter, dye_lot, location_id, status, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?)`,
      [businessId, product.id, code, supplierId, purchaseId, r.declared, r.verified, r.verified, purchaseId ? costPerMeter : r.costPerMeter ?? costPerMeter, r.dyeLot || null, locationId, source]);
    await event(conn, x.insertId, { event: "received", change: r.verified, remaining: r.verified, refType, refId, locationId, userId,
      note: r.declared !== r.verified ? `declared ${yardText(r.declared)}, verified ${yardText(r.verified)}` : null });
    ids.push(x.insertId);
  }
  return ids;
}

/** Lock a roll of this product (and, if given, at that location). */
export async function lockRoll(conn, { businessId, product, rollId, locationId = null, statuses = ["available"], field = "rollId" }) {
  const [[r]] = await conn.query("SELECT * FROM fabric_rolls WHERE id = ? AND business_id = ? FOR UPDATE", [Number(rollId) || 0, businessId]);
  if (!r || (product && r.product_id !== product.id)) throw badRequest({ [field]: "rollNotFound" });
  if (!statuses.includes(r.status)) throw conflict("rollUnavailable", { status: r.status });
  if (locationId && r.location_id !== locationId) throw conflict("rollElsewhere");
  return r;
}

/*
 * Selling and moving fabric by length only: nobody chooses a roll. poolRolls lists what can be cut from each product's rolls
 * at a location (available, less what is held for orders); takeFrom cuts a length from that pool.
 */
export async function poolRolls(db, businessId, productIds, locationId, { lock = true } = {}) {
  const pools = new Map();
  const ids = [...new Set(productIds)];
  if (!ids.length || !locationId) return pools;
  const [rows] = await db.query(
    `SELECT id, product_id, remaining, reserved, cost_per_meter FROM fabric_rolls
      WHERE business_id = ? AND product_id IN (?) AND location_id = ? AND status = 'available' AND remaining > reserved ORDER BY id${lock ? " FOR UPDATE" : ""}`, [businessId, ids, locationId]);
  for (const r of rows) {
    if (!pools.has(r.product_id)) pools.set(r.product_id, []);
    pools.get(r.product_id).push({ rollId: r.id, free: freeLength(r), remaining: q4(r.remaining), cost: r.cost_per_meter === null ? null : Number(r.cost_per_meter) });
  }
  return pools;
}
/**
 * Which rolls a length comes from: the shortest roll it fits on (opened rolls are used up first); when no roll is long
 * enough, the longest ones and the rest from another. The pool goes down by what is taken, so a second line of the same
 * fabric sees what the first one left. null = there is not that much. → { cuts: [{ rollId, meters, cost, whole }], meters }
 */
export function takeFrom(pool, meters) {
  if (Number(meters) > poolLength(pool) + SAME) return null;
  const cuts = [];
  let need = q4(meters);
  while (need > 0) {
    const open = pool.filter((r) => r.free > 0);
    if (!open.length) break;   // less than half a millimeter over: that was all of it
    const fits = open.filter((r) => r.free >= need - SAME);
    const r = fits.length ? fits.reduce((a, b) => (b.free < a.free ? b : a)) : open.reduce((a, b) => (b.free > a.free ? b : a));
    const take = fits.length ? snapLength(need, r.free) : r.free;
    cuts.push({ rollId: r.rollId, meters: take, cost: r.cost, whole: take === r.remaining });
    r.free = q4(r.free - take);
    r.remaining = q4(r.remaining - take);
    need = fits.length ? 0 : q4(need - take);
  }
  return { cuts, meters: q4(cuts.reduce((s, c) => s + c.meters, 0)) };
}
export const poolLength = (pool) => q4((pool || []).reduce((s, r) => s + r.free, 0));
/** The cuts of a sale / invoice line. One line may be cut from several rolls: its cost is then their average (already on the line). */
export async function cutLine(conn, { line, ...ctx }) {
  if (!line.cuts) return cutFromRoll(conn, { ...ctx, rollId: line.rollId, meters: line.qty });
  for (const c of line.cuts) await cutFromRoll(conn, { ...ctx, rollId: c.rollId, meters: c.meters, keepCost: true });
}

/** Cut a length (meters) from a roll for a sale / invoice line. A length beyond what is left is refused. */
export async function cutFromRoll(conn, { businessId, product, rollId, meters, locationId, refType, refId, itemId, userId, field, keepCost = false }) {
  const r = await lockRoll(conn, { businessId, product, rollId, locationId, field });
  const left = units(r.remaining) - units(meters);
  // length held for an order (reserved) is not sold to anyone else
  if (left < units(r.reserved || 0)) throw new HttpError(409, "rollTooShort", null, { available: toYards(freeLength(r)) });
  const remaining = toNumber(left);
  await conn.query("UPDATE fabric_rolls SET remaining = ?, status = ? WHERE id = ?", [remaining, remaining === 0 ? "finished" : "available", r.id]);
  await event(conn, r.id, { event: "sold", change: -meters, remaining, refType, refId, itemId, locationId, userId });
  // the line's cost is what this roll cost per meter (rolls bought at different prices give different profits)
  const table = { sale: "sale_items", invoice: "invoice_items" }[refType];
  if (!keepCost && table && itemId && r.cost_per_meter !== null) await conn.query(`UPDATE ${table} SET unit_cost = ? WHERE id = ?`, [r.cost_per_meter, itemId]);
  return r;
}

/**
 * A length is cut off a roll into a new roll (same fabric, cost and dye lot) at another location — moving part of a roll
 * to a branch. The caller moves the product stock (transfer out / in). Returns the new roll { id, code }.
 */
export async function cutOffPiece(conn, { businessId, product, rollId, meters, fromId, toId, userId, refId, note, field }) {
  const r = await lockRoll(conn, { businessId, product, rollId, locationId: fromId, field });
  const left = units(r.remaining) - units(meters);
  if (units(meters) <= 0n || left < units(r.reserved || 0)) throw new HttpError(409, "rollTooShort", null, { available: toYards(freeLength(r)) });
  const remaining = toNumber(left);
  await conn.query("UPDATE fabric_rolls SET remaining = ?, status = ? WHERE id = ?", [remaining, remaining === 0 ? "finished" : "available", r.id]);
  await event(conn, r.id, { event: "cut_off", change: -meters, remaining, refType: "transfer", refId, locationId: fromId, userId, note });
  const code = await nextRollCode(conn, businessId, "R-");
  const [x] = await conn.query(
    `INSERT INTO fabric_rolls (business_id, product_id, roll_code, supplier_id, purchase_id, declared_length, verified_length, remaining, cost_per_meter, dye_lot, parent_roll_id, location_id, status, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', 'cut')`,
    [businessId, r.product_id, code, r.supplier_id, r.purchase_id, meters, meters, meters, r.cost_per_meter, r.dye_lot, r.id, toId]);
  await event(conn, x.insertId, { event: "received", change: meters, remaining: meters, refType: "transfer", refId, locationId: toId, userId, note: note ? note.slice(0, 255) : null });
  return { id: x.insertId, code };
}

/** Weighted average cost per meter of the rolls on hand (null when none has a cost). */
export async function averageRollCost(conn, businessId, productId) {
  const [[a]] = await conn.query(
    `SELECT SUM(remaining * cost_per_meter) v, SUM(remaining) m FROM fabric_rolls
      WHERE business_id = ? AND product_id = ? AND status IN ('available', 'pending_inspection') AND cost_per_meter IS NOT NULL AND remaining > 0`, [businessId, productId]);
  return Number(a.m) > 0 ? q4(Number(a.v) / Number(a.m)) : null;
}

/** Stock value of roll products at cost: each roll's remaining meters × its own cost. Map(`${productId}|${locationId}` → value) */
export async function rollValues(db, businessId) {
  const [rows] = await db.query(
    `SELECT r.product_id, r.location_id, SUM(r.remaining * COALESCE(r.cost_per_meter, p.cost_price)) v FROM fabric_rolls r JOIN products p ON p.id = r.product_id
      WHERE r.business_id = ? AND r.status IN ('available', 'pending_inspection') GROUP BY r.product_id, r.location_id`, [businessId]);
  return new Map(rows.map((x) => [`${x.product_id}|${x.location_id}`, Number(x.v)]));
}

/**
 * A sale / invoice is cancelled: the cut fabric comes back as a returned piece waiting for inspection
 * (counted in stock, but not sellable until approved). Returns the new piece's ids.
 */
export async function returnCuts(conn, { businessId, refType, refId, locationId, userId, note }) {
  const [cuts] = await conn.query(
    `SELECT e.roll_id, e.item_id, e.length_change, r.product_id, r.roll_code, r.cost_per_meter, r.dye_lot FROM roll_events e JOIN fabric_rolls r ON r.id = e.roll_id
      WHERE r.business_id = ? AND e.ref_type = ? AND e.ref_id = ? AND e.event = 'sold'`, [businessId, refType, refId]);
  const ids = [];
  for (const c of cuts) {
    // a length already returned from this cut (partial return) is not returned twice
    const back = await returnedFrom(conn, businessId, refType, refId, c.roll_id, c.item_id);
    const meters = q4(Math.abs(Number(c.length_change)) - back);
    if (meters <= 0) continue;
    ids.push(await returnPiece(conn, { businessId, cut: c, meters, refType, refId, locationId, userId, note }));
  }
  return ids;
}

/* meters already brought back from one cut (pieces made from that roll for that document line) */
async function returnedFrom(conn, businessId, refType, refId, rollId, itemId) {
  const [[b]] = await conn.query(
    `SELECT COALESCE(SUM(e.length_change), 0) m FROM roll_events e JOIN fabric_rolls r ON r.id = e.roll_id
      WHERE r.business_id = ? AND r.parent_roll_id = ? AND e.event = 'returned' AND e.ref_type = ? AND e.ref_id = ? AND (e.item_id <=> ?)`,
    [businessId, rollId, refType, refId, itemId]);
  return Number(b.m);
}

/* a returned length becomes a new piece (RET-…) of the same fabric, waiting for inspection, linked to its roll */
async function returnPiece(conn, { businessId, cut, meters, refType, refId, locationId, userId, note }) {
  const code = await nextRollCode(conn, businessId, "RET-");
  const [x] = await conn.query(
    `INSERT INTO fabric_rolls (business_id, product_id, roll_code, declared_length, verified_length, remaining, cost_per_meter, dye_lot, parent_roll_id, location_id, status, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_inspection', 'return')`,
    [businessId, cut.product_id, code, meters, meters, meters, cut.cost_per_meter, cut.dye_lot || null, cut.roll_id, locationId]);
  await event(conn, x.insertId, { event: "returned", change: meters, remaining: meters, refType, refId, itemId: cut.item_id, locationId, userId, note: note || null });
  return x.insertId;
}

/**
 * Part of a cut comes back (customer return of one line): meters ≤ what the line cut and has not returned yet.
 * Returns { pieceId, meters }.
 */
export async function returnLength(conn, { businessId, refType, refId, itemId, meters, locationId, userId, note }) {
  const [cuts] = await conn.query(
    `SELECT e.roll_id, e.item_id, e.length_change, r.product_id, r.roll_code, r.cost_per_meter, r.dye_lot FROM roll_events e JOIN fabric_rolls r ON r.id = e.roll_id
      WHERE r.business_id = ? AND e.ref_type = ? AND e.ref_id = ? AND e.item_id = ? AND e.event = 'sold' ORDER BY e.id`, [businessId, refType, refId, itemId]);
  if (!cuts.length) throw badRequest({ itemId: "rollNotFound" });
  // a line cut from several rolls: what comes back is put back piece by piece, the last cut first
  for (const c of cuts) c.left = q4(Math.abs(Number(c.length_change)) - await returnedFrom(conn, businessId, refType, refId, c.roll_id, c.item_id));
  const left = q4(cuts.reduce((s, c) => s + Math.max(0, c.left), 0));
  meters = snapLength(meters, left);
  if (meters > left + 0.00005) throw new HttpError(409, "returnTooLong", null, { available: toYards(left) });
  let need = q4(meters);
  let pieceId = null;
  for (const c of cuts.reverse()) {
    const part = q4(Math.min(need, c.left));
    if (part <= 0) continue;
    pieceId = await returnPiece(conn, { businessId, cut: c, meters: part, refType, refId, locationId, userId, note });
    need = q4(need - part);
  }
  return { pieceId, meters };
}

/**
 * Selling: each fabric line gets the rolls it can be cut from (it.pool, shared by the lines of one product). A line that
 * names a roll (rollId: carts saved before, the API) keeps being cut from that roll (it.roll). lock: false = only looking.
 */
export async function attachRolls(conn, businessId, items, { products, locationId, lock = true }) {
  const free = items.filter((it) => !it.rollId && isRoll(products.get(it.productId)));
  const pools = await poolRolls(conn, businessId, free.map((it) => it.productId), locationId, { lock });
  for (const it of free) it.pool = pools.get(it.productId) || [];
  for (const it of items) {
    if (!it.rollId) continue;
    const [[r]] = await conn.query(`SELECT * FROM fabric_rolls WHERE id = ? AND business_id = ?${lock ? " FOR UPDATE" : ""}`, [Number(it.rollId) || 0, businessId]);
    it.roll = r || null;
  }
}

/** Roll codes cut for each line of a sale / invoice: Map(itemId → [{ code, meters }]) */
export async function cutsByItem(db, businessId, refType, refId) {
  const [rows] = await db.query(
    `SELECT e.item_id, r.roll_code, -e.length_change meters FROM roll_events e JOIN fabric_rolls r ON r.id = e.roll_id
      WHERE r.business_id = ? AND e.ref_type = ? AND e.ref_id = ? AND e.event = 'sold' ORDER BY e.id`, [businessId, refType, refId]);
  const out = new Map();
  for (const x of rows) out.set(x.item_id, [...(out.get(x.item_id) || []), { code: x.roll_code, meters: q4(x.meters) }]);
  return out;
}

/** The meters a cancelled document gave back per product (to move the stock back). */
export async function cutsOf(conn, businessId, refType, refId) {
  const [rows] = await conn.query(
    `SELECT r.product_id, SUM(-e.length_change) meters FROM roll_events e JOIN fabric_rolls r ON r.id = e.roll_id
      WHERE r.business_id = ? AND e.ref_type = ? AND e.ref_id = ? AND e.event = 'sold' GROUP BY r.product_id`, [businessId, refType, refId]);
  return new Map(rows.map((x) => [x.product_id, q4(x.meters)]));
}

export { event as rollEvent };

/* a product sold from rolls: its cost price follows the average cost of the rolls in stock */
export async function refreshRollCost(conn, businessId, productId) {
  const avg = await averageRollCost(conn, businessId, productId);
  if (avg !== null) await conn.query("UPDATE products SET cost_price = ? WHERE id = ? AND business_id = ?", [avg, productId, businessId]);
}
