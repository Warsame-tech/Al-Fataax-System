import { Router } from "express";
import { pool } from "../config/db.js";
import { requireAuth, audit } from "../middleware/auth.js";
import { can, requirePerm } from "../lib/permissions.js";
import { ah, id, money, quantity, withTx, ensureOwned, badRequest, conflict, num, round2, METHODS, text, optText, range, HttpError, today } from "../lib/http.js";
import { nextNumber, lockProducts, moveStock, moneyMove, resolveAccount } from "../lib/ledger.js";
import { methodForPayment } from "./paymentMethods.js";
import { vatFor } from "../lib/vat.js";
import { unitsPer, packOf } from "../lib/packaging.js";
import { isTracked, sellDevices, returnSoldDevices, deviceLabel } from "../lib/devices.js";
import { createWarranties, voidWarranties } from "../lib/warranties.js";
import { defaultLocationId } from "../lib/stock.js";
import { currentRates, weightPrice, unsellable } from "../lib/jewelry.js";
import { isRoll, toMeters, toYards, YARD, attachRolls, takeFrom, poolLength, cutLine, returnCuts, cutsByItem, returnLength, snapLength, freeLength } from "../lib/rolls.js";
import { viaRecipe, consumeForSale, restoreConsumption } from "../lib/food.js";
import { activePromotions, applyPromotions, checkDiscount, readApproval } from "../lib/promotions.js";
import { branchSql, branchLocation } from "../lib/branches.js";
import { canChangePrice, priceTierOf, priceChanges } from "../lib/pricing.js";
import { productName } from "../lib/productName.js";

const router = Router();
router.use(requireAuth);

/*
 * Validates and prices cart lines against locked products. Shared by POS and invoices.
 * A line may be sold in a pack of the product (unit: "Box", "Strip"… — lib/packaging.js): qty and unitPrice are then
 * per pack, stock is taken in base units (qty × units per pack) and the pack is kept on the line (sell).
 * A pack's price is its own price, or the base price × units per pack.
 * Fabric sold from rolls (price per meter): a line is a length in yards (exact: 1 yd = 0.9144 m) or meters, cut from whichever
 * rolls have it (it.pool from attachRolls; line.cuts says how much from each). A line may still name one roll (rollId).
 * Food: a line from a food order carries it.menu (priced by the server: size + extras, routes/food.js); menu items and
 * extras use their recipe's ingredients when sold (lib/food.js), and a sold-out item can't be sold.
 */
/*
 * Fabric price for one unit sold (a meter, a yard or the whole roll):
 *   a roll's own price (remnant / second quality) wins; otherwise the product's meter / yard / whole-roll prices,
 *   wholesale ones with the wholesale price list. An empty yard price = meter price × 0.9144; an empty whole-roll rate = meter price.
 */
export function fabricPrice(p, roll, unit, per, priceList) {
  const opt = (v) => (v === null || v === undefined ? null : num(v));
  const wholesale = priceList === "wholesale";
  const override = opt(roll?.price_override);
  const meter = override ?? (wholesale ? opt(p.wholesale_price) ?? num(p.selling_price) : num(p.selling_price));
  if (unit === "roll") return round2((override ?? (wholesale ? meter : opt(p.roll_rate) ?? meter)) * per);
  if (unit === "yard") {
    const yard = override === null ? (wholesale ? opt(p.wholesale_yard_price) : opt(p.yard_price)) : null;
    return yard ?? round2(meter * Number(YARD));
  }
  return meter;
}

/*
 * Prices (lib/pricing.js): the line starts at the price list's price; a different unitPrice is allowed by the product's
 * price mode (fixed / editable / permission). Below the minimum selling price the user needs prices.approve or a manager's
 * approval (priceApprover: the approving user from the approval token). Each line keeps listPrice, priceChanged, belowMin, approvedBy.
 */
export function priceLines(items, products, { user, userId = null, priceList = "retail", rates = null, priceApprover = null }) {
  const lines = [];
  const errors = {};
  const cut = new Map();   // roll id → meters cut by the lines before (two cuts of one roll on a receipt)
  items.forEach((it, i) => {
    const p = products.get(it.productId);
    const qty = quantity(it.qty);
    if (!p || !p.is_active) { errors[`items.${i}.productId`] = "required"; return; }
    if (Number.isNaN(qty)) { errors[`items.${i}.qty`] = "invalidAmount"; return; }
    if (unsellable(p)) { errors[`items.${i}.productId`] = "itemNotSellable"; return; }
    if (viaRecipe(p) && !Number(p.available ?? 1)) { errors[`items.${i}.productId`] = "soldOut"; return; }
    if (it.menu) {
      lines.push({ product: p, qty, unitPrice: it.menu.unitPrice, unitCost: num(p.cost_price), lineTotal: round2(qty * it.menu.unitPrice), sell: null, menu: it.menu, priceDetail: null, warrantyMonths: null });
      return;
    }
    // jewelry sold by weight: today's price (net weight × rate + making + extra), recorded with its breakdown
    const live = weightPrice(p, rates);
    const unit = typeof it.unit === "string" && it.unit && it.unit !== p.unit ? it.unit : null;
    const roll = isRoll(p);
    let per = 1;
    let baseQty;
    if (roll) {
      if (it.roll && it.roll.product_id !== p.id) { errors[`items.${i}.rollId`] = "rollNotFound"; return; }
      if (unit && !["yard", "roll"].includes(unit)) { errors[`items.${i}.unit`] = "required"; return; }
      if (unit === "roll") {
        if (!it.rollId) { errors[`items.${i}.unit`] = "required"; return; }
        per = it.roll ? num(it.roll.remaining) : 0;
        if (!(per > 0)) { errors[`items.${i}.rollId`] = "rollNotFound"; return; }
        if (qty !== 1) { errors[`items.${i}.qty`] = "wholeRoll"; return; }
        if (it.roll && num(it.roll.reserved) > 0) { errors[`items.${i}.rollId`] = "rollReserved"; return; }
        baseQty = per;
      } else if (unit === "yard") { per = Number(YARD); baseQty = toMeters(qty, "yard"); }
      else baseQty = Math.round(qty * 10000) / 10000;
      if (it.roll) {
        baseQty = snapLength(baseQty, freeLength(it.roll) - (cut.get(it.roll.id) || 0));   // the last yards of a roll finish it exactly
        cut.set(it.roll.id, (cut.get(it.roll.id) || 0) + baseQty);
      }
      if (!it.rollId) {
        const got = takeFrom(it.pool || [], baseQty);
        if (!got) throw new HttpError(409, "fabricTooShort", null, { product: productName(p), available: toYards(poolLength(it.pool)) });
        if (!(got.meters > 0)) { errors[`items.${i}.qty`] = "invalidAmount"; return; }
        baseQty = got.meters;
        it.cuts = got.cuts;
        it.cutCost = Math.round((got.cuts.reduce((s, c) => s + c.meters * (c.cost ?? num(p.cost_price)), 0) / got.meters) * 10000) / 10000;
      }
      // shortest length the shop cuts, for a cut from a named roll (a whole roll is always allowed)
      if (it.rollId && unit !== "roll" && p.min_cut !== null && p.min_cut !== undefined && baseQty < num(p.min_cut) - 0.00005) { errors[`items.${i}.qty`] = "belowMinCut"; return; }
    } else {
      per = unit ? unitsPer(p, unit) : 1;
      if (!per || (unit && !packOf(p, unit)?.sell)) { errors[`items.${i}.unit`] = "required"; return; }
    }
    const basePrice = live ? live.price : priceList === "wholesale" && p.wholesale_price !== null ? num(p.wholesale_price) : num(p.selling_price);
    const pack = unit ? packOf(p, unit) : null;
    const listPrice = roll ? fabricPrice(p, it.roll, unit, per, priceList) : pack && pack.price !== null && priceList !== "wholesale" ? num(pack.price) : round2(basePrice * per);
    let unitPrice = listPrice;
    // an invoice edit keeps a line's earlier price (it.keepPrice): it was allowed when the invoice was made
    const kept = it.keepPrice !== undefined && it.unitPrice !== undefined && Math.abs(Number(it.unitPrice) - it.keepPrice) < 0.00005;
    if (it.unitPrice !== undefined && it.unitPrice !== null && it.unitPrice !== "" && Math.abs(Number(it.unitPrice) - listPrice) > 0.00005) {
      if (!kept && !canChangePrice(user, p)) { errors[`items.${i}.unitPrice`] = (p.price_edit || "permission") === "fixed" ? "priceFixed" : "priceLocked"; return; }
      unitPrice = money(it.unitPrice);
      if (Number.isNaN(unitPrice)) { errors[`items.${i}.unitPrice`] = "invalidAmount"; return; }
    }
    if (!roll) baseQty = Math.round(qty * per * 10000) / 10000;
    // serial / IMEI products are sold as whole units, each one a chosen device
    if (isTracked(p) && (unit || !Number.isInteger(baseQty))) { errors[`items.${i}.qty`] = "wholeUnits"; return; }
    // never below the cost price (per base unit; fabric: the roll's own cost per meter) — for everyone, with or without approval
    const cost = it.cuts ? it.cutCost : roll && it.roll?.cost_per_meter != null ? num(it.roll.cost_per_meter) : num(p.cost_price);
    // a price per yard compared with a cost per meter: each is rounded once, so equal amounts may differ by 0.0001
    const tol = roll ? 0.00011 : 0.00005;
    if (!kept && cost > 0 && unitPrice / per < cost - tol) { errors[`items.${i}.unitPrice`] = "belowCost"; return; }
    // minimum selling price (per base unit): below it only with prices.approve or a manager's approval
    const belowMin = !kept && p.min_price !== null && p.min_price !== undefined && unitPrice / per < num(p.min_price) - tol;
    const approvedBy = !belowMin ? null : can(user, "prices.approve") ? userId : priceApprover;
    if (belowMin && !approvedBy) { errors[`items.${i}.unitPrice`] = "belowMinPrice"; return; }
    const warrantyMonths = it.warrantyMonths === undefined || it.warrantyMonths === null || it.warrantyMonths === "" ? null : Number(it.warrantyMonths);
    if (warrantyMonths !== null && (!Number.isInteger(warrantyMonths) || warrantyMonths < 0 || warrantyMonths > 240)) { errors[`items.${i}.warrantyMonths`] = "invalidAmount"; return; }
    lines.push({
      deviceIds: it.deviceIds, rollId: roll ? it.rollId || null : null, cuts: it.cuts, warrantyMonths, priceDetail: live ? { ...live.detail, unitPrice: unitPrice } : null,
      product: p, qty: baseQty, unitPrice: unit ? (roll ? Math.round((unitPrice / per) * 10000) / 10000 : round2(unitPrice / per)) : unitPrice, unitCost: it.cuts ? it.cutCost : num(p.cost_price), lineTotal: round2(qty * unitPrice),
      sell: unit ? { unit, qty, price: unitPrice } : null,
      listPrice, priceChanged: unitPrice !== listPrice, belowMin, approvedBy
    });
  });
  if (Object.keys(errors).length) throw badRequest(errors);
  return lines;
}

/* what the goods on the bill cost (menu items are costed from their recipes later, so they are left out) */
export const goodsCost = (lines) => round2(lines.reduce((s, l) => s + (l.menu ? 0 : l.qty * num(l.unitCost)), 0));

function readItems(body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 200).map((x) => ({ productId: id(x?.productId), qty: x?.qty, unitPrice: x?.unitPrice, unit: x?.unit,
    deviceIds: x?.deviceIds, rollId: x?.rollId, warrantyMonths: x?.warrantyMonths })) : [];
  if (!items.length) throw badRequest({ items: "required" });
  return items;
}

/*
 * Split payments (POS payment screen): payments = [{ paymentMethodId, amount }]
 * (a business's own methods, e.g. "E-Dahab (136227)") or [{ method: cash|mobile_money|bank, bankAccountId?, amount }].
 * - More than the total is allowed only when cash covers the change (change is given in cash).
 * - keepExtra: the customer leaves the part over the total with the business (POS "Keep extra amount"): no change, the
 *   extra is taken out of the payments (cash first) and returned separately, to be booked as other income (tips).
 * - Less than the total leaves the rest on credit, which needs a customer.
 * Returns the money actually kept per payment for the sale, the change, the extra kept, and the sale-level method.
 */
async function readSplitPayments(conn, businessId, list, total, customerId, keepExtra = false) {
  const payments = [];
  for (const [i, x] of list.slice(0, 10).entries()) {
    const amount = money(x?.amount);
    if (Number.isNaN(amount) || amount <= 0) throw badRequest({ [`payments.${i}.amount`]: "invalidAmount" });
    if (x?.paymentMethodId !== undefined && x?.paymentMethodId !== null) {
      const pm = await methodForPayment(conn, businessId, id(x.paymentMethodId));
      if (!pm) throw badRequest({ [`payments.${i}.paymentMethodId`]: "required" });
      payments.push({ method: pm.kind, paymentMethodId: pm.id, account: pm.account, amount });
      continue;
    }
    const method = x?.method;
    if (!METHODS.includes(method)) throw badRequest({ [`payments.${i}.method`]: "required" });
    if (method === "bank" && !id(x?.bankAccountId)) throw badRequest({ [`payments.${i}.bankAccountId`]: "required" });
    payments.push({ method, bankAccountId: id(x?.bankAccountId), amount });
  }
  const sum = round2(payments.reduce((t, x) => t + x.amount, 0));
  let change = 0;
  const extras = [];
  if (sum > total && keepExtra) {
    // the sale keeps only what is owed; the rest (cash first, then the other methods) is the extra, in the account it came into
    let left = round2(sum - total);
    for (const x of [...payments.filter((p) => p.method === "cash"), ...payments.filter((p) => p.method !== "cash")]) {
      if (left <= 0) break;
      const cut = Math.min(x.amount, left);
      if (cut <= 0) continue;
      x.amount = round2(x.amount - cut);
      left = round2(left - cut);
      extras.push({ method: x.method, paymentMethodId: x.paymentMethodId || null, account: x.account, bankAccountId: x.bankAccountId, amount: round2(cut) });
    }
  } else if (sum > total) {
    change = round2(sum - total);
    const cash = round2(payments.filter((x) => x.method === "cash").reduce((t, x) => t + x.amount, 0));
    if (cash < change) throw badRequest({ payments: "changeNeedsCash" });
    // keep only what is owed: take the change out of the cash payments
    let left = change;
    for (const x of payments) {
      if (x.method !== "cash" || left <= 0) continue;
      const cut = Math.min(x.amount, left);
      x.amount = round2(x.amount - cut);
      left = round2(left - cut);
    }
  }
  const kept = payments.filter((x) => x.amount > 0);
  const paid = round2(kept.reduce((t, x) => t + x.amount, 0));
  if (paid < total && !customerId) throw badRequest({ customerId: "requiredForCredit" });
  const biggest = kept.slice().sort((a, b) => b.amount - a.amount)[0];
  const method = paid < total || !biggest ? "credit" : biggest.method;
  return { kept, paid, change, extras, method };
}

/*
 * Creates a POS sale in one transaction: number, lines, stock out, payment(s), money in, audit.
 * body: { items:[{productId, qty, unitPrice?}], customerId?, discount?,
 *         payments?: [{method, bankAccountId?, amount}]                          (split payments, POS payment screen)
 *         or paymentMethod: cash|mobile_money|bank|credit, amountReceived?, paidMethod? (for credit), bankAccountId?,
 *         keepExtra?: true — money received over the total is kept by the business (not change), extraNote? }
 * Change and extra are never sales: the sale records only its total; the extra is booked as other income ("tips").
 */
export async function createSale(conn, ctx, body) {
  const { businessId, userId, role } = ctx;
  // ctx.items: lines built by the server (food orders: size, extras and price already worked out); ctx.fee: { amount, label }
  const items = ctx.items || readItems(body);
  // cashier shifts: when the business requires one, the seller must have an open shift (routes/shifts.js)
  const [[st]] = await conn.query("SELECT require_shift FROM business_settings WHERE business_id = ?", [businessId]);
  if (st?.require_shift) {
    const [[open]] = await conn.query("SELECT id FROM cash_sessions WHERE business_id = ? AND user_id = ? AND status = 'open'", [businessId, userId]);
    if (!open) throw conflict("shiftNotOpen");
  }
  const split = Array.isArray(body.payments);
  let method = split ? null : body.paymentMethod;
  if (!split && ![...METHODS, "credit"].includes(method)) throw badRequest({ paymentMethod: "required" });
  const manualDiscount = body.discount ? money(body.discount) : 0;
  if (Number.isNaN(manualDiscount)) throw badRequest({ discount: "invalidAmount" });
  if (manualDiscount > 0 && !can(role, "sales.discount")) throw badRequest({ discount: "forbidden" });

  let customerId = id(body.customerId);
  if (customerId) await ensureOwned(conn, "customers", customerId, businessId);
  if (!split && method === "credit" && !customerId) throw badRequest({ customerId: "requiredForCredit" });

  const products = await lockProducts(conn, businessId, items.map((i) => i.productId).filter(Boolean));
  const rates = [...products.values()].some((p) => p.pricing_mode === "weight") ? await currentRates(conn, businessId) : null;
  await attachRolls(conn, businessId, items, { products, locationId: ctx.branch?.locationId || await defaultLocationId(conn, businessId) });
  // the customer's price type picks retail or wholesale prices (walk-in: retail)
  const priceList = await priceTierOf(conn, businessId, customerId);
  const lines = priceLines(items, products, { user: role, userId, priceList, rates, priceApprover: readApproval(body.priceApprovalToken, businessId, "price") });
  // promotions (lib/promotions.js): item promotions lower their lines, an order promotion adds to the discount
  const promos = await activePromotions(conn, businessId);
  const promo = applyPromotions(promos, lines.map((l) => ({ productId: l.product.id, categoryId: l.product.category_id, qty: l.qty, unitPrice: l.qty ? l.lineTotal / l.qty : 0, lineTotal: l.lineTotal })));
  lines.forEach((l, i) => { const d = promo.lines[i]?.discount || 0; if (d > 0) { l.discount = d; l.promo = { ...promo.lines[i].promo, amount: d }; l.lineTotal = round2(l.lineTotal - d); } });
  const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
  const fee = ctx.fee?.amount > 0 ? round2(ctx.fee.amount) : 0;  // e.g. delivery fee
  // A walk-in sale (no customer) paid with less than the total: the part not paid is taken off as a discount
  // (permission and discount limits apply), but the amount paid can never be below the cost of the goods.
  // With a customer the part not paid stays on their account (credit), as before.
  let paidLess = 0;
  if (split && !customerId) {
    const offered = round2(body.payments.slice(0, 10).reduce((s, x) => s + (Number(x?.amount) > 0 ? Number(x.amount) : 0), 0));
    const due = round2(subtotal - manualDiscount - promo.order.discount);
    const vatRate = vatFor(body.vat, 100).rate;
    if (offered > 0 && offered < round2(due + vatFor(body.vat, due).amount + fee) - 0.00005) {
      paidLess = Math.max(0, round2(due - (offered - fee) / (1 + vatRate / 100)));
      if (!can(role, "sales.discount")) throw badRequest({ payments: "paidLessForbidden" });
    }
  }
  const manual = round2(manualDiscount + paidLess);
  // a manual discount: within the business limits, above the approval level only with a manager approval
  const approvedBy = await checkDiscount(conn, { businessId, role, discount: manual, base: subtotal, approvalToken: body.approvalToken });
  const discount = round2(manual + promo.order.discount);
  if (discount > subtotal) throw badRequest(paidLess ? { payments: "paidBelowCost" } : { discount: "tooLarge" });
  if (manual > 0 && round2(subtotal - discount) < goodsCost(lines) - 0.005) throw badRequest(paidLess ? { payments: "paidBelowCost" } : { discount: "belowCost" });
  const vat = vatFor(body.vat, round2(subtotal - discount));   // optional 5% VAT on the amount after discount
  // paid less: the bill is exactly what was paid (VAT is the rest after the goods)
  if (paidLess && vat.rate > 0) vat.amount = Math.max(0, round2(body.payments.slice(0, 10).reduce((s, x) => s + (Number(x?.amount) > 0 ? Number(x.amount) : 0), 0) - fee - (subtotal - discount)));
  const total = round2(subtotal - discount + vat.amount + fee);
  const promoDetail = promo.order.promo || lines.some((l) => l.promo) || paidLess
    ? { order: promo.order.promo ? { ...promo.order.promo, amount: promo.order.discount } : null, items: round2(lines.reduce((s, l) => s + (l.discount || 0), 0)), manual, ...(paidLess ? { paidLess } : {}) } : null;

  // Money actually collected now (one entry per payment method).
  // "Keep extra amount" only when the cashier chose it (never automatic)
  const keepExtra = body.keepExtra === true;
  let paid; let paidMethod; let change = 0;
  let collected = [];
  let extras = [];
  if (split) {
    const r = await readSplitPayments(conn, businessId, body.payments, total, customerId, keepExtra);
    ({ paid, change, method } = r);
    collected = r.kept;
    extras = r.extras;
  } else if (method === "credit") {
    paid = body.amountReceived ? money(body.amountReceived) : 0;
    if (Number.isNaN(paid) || paid > total) throw badRequest({ amountReceived: "invalidAmount" });
    paidMethod = METHODS.includes(body.paidMethod) ? body.paidMethod : "cash";
  } else {
    const received = body.amountReceived === undefined || body.amountReceived === "" ? total : money(body.amountReceived);
    if (Number.isNaN(received) || received < total) throw badRequest({ amountReceived: "notEnough" });
    paid = total;
    paidMethod = method;
    if (keepExtra && received > total) extras = [{ method, bankAccountId: id(body.bankAccountId), amount: round2(received - total) }];
    else change = round2(received - total);
  }
  const extra = round2(extras.reduce((t, x) => t + x.amount, 0));
  const extraNote = extra > 0 ? optText(body.extraNote, 160) : null;
  if (!split && paid > 0) collected = [{ method: paidMethod, bankAccountId: id(body.bankAccountId), amount: paid }];

  const receiptNo = await nextNumber(conn, businessId, "receipt");
  // walk-in customer (no customer chosen): the name / phone typed at the POS, to find their sales later
  const walkIn = customerId ? null : { name: optText(body.walkIn?.name, 120), phone: optText(body.walkIn?.phone, 30) };
  const [s] = await conn.query(
    `INSERT INTO sales (business_id, receipt_no, customer_id, walkin_name, walkin_phone, user_id, subtotal, discount, discount_approved_by, promo_detail, vat_rate, vat_amount, fee_amount, fee_label, total, amount_paid, change_amount, extra_amount, extra_note, payment_method, price_list, sold_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, UTC_TIMESTAMP()))`,
    [businessId, receiptNo, customerId, walkIn?.name || null, walkIn?.phone || null, userId, subtotal, discount, approvedBy, promoDetail ? JSON.stringify(promoDetail) : null, vat.rate, vat.amount, fee, fee ? ctx.fee.label || null : null, total, paid, change, extra, extraNote, method, priceList, ctx.at || null]
  );
  const saleId = s.insertId;
  // the branch's own stock (ctx.branch, lib/branches.js), or the default location
  const loc = ctx.branch?.locationId || await defaultLocationId(conn, businessId);
  if (ctx.branch) await conn.query("UPDATE sales SET branch_id = ? WHERE id = ?", [ctx.branch.id, saleId]);
  for (const [i, l] of lines.entries()) {
    // menu items / extras: the recipe's ingredients leave stock; the cost of what was used stays on the line
    const food = await consumeForSale(conn, { businessId, userId, product: l.product, qty: l.qty, menu: l.menu, locationId: loc, refType: "sale", refId: saleId, note: receiptNo });
    if (food) { l.unitCost = food.unitCost; l.priceDetail = food.detail; }
    if (l.promo) l.priceDetail = { ...(l.priceDetail || {}), promo: l.promo };
    const [it] = await conn.query(
      `INSERT INTO sale_items (business_id, sale_id, product_id, qty, unit_price, unit_cost, discount, line_total, sell_unit, sell_qty, sell_price, price_detail, list_price, price_approved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [businessId, saleId, l.product.id, l.qty, l.unitPrice, l.unitCost, l.discount || 0, l.lineTotal, l.sell?.unit || null, l.sell?.qty ?? null, l.sell?.price ?? null, l.priceDetail ? JSON.stringify(l.priceDetail) : null,
        l.priceChanged || l.belowMin ? l.listPrice : null, l.approvedBy || null]
    );
    const devices = await sellDevices(conn, { businessId, userId, product: l.product, line: l, index: i, locationId: loc, refType: "sale", refId: saleId, itemId: it.insertId, customerId });
    if (isRoll(l.product)) await cutLine(conn, { businessId, product: l.product, line: l, locationId: loc, refType: "sale", refId: saleId, itemId: it.insertId, userId, field: `items.${i}.rollId` });
    if (!food) await moveStock(conn, { businessId, userId, product: l.product, qtyChange: -l.qty, type: "sale", refType: "sale", refId: saleId, locationId: loc, devices: true });
    await createWarranties(conn, { businessId, product: l.product, devices, qty: l.qty, months: l.warrantyMonths, customerId, refType: "sale", refId: saleId, userId, date: ctx.at || null });
    if (Number(l.product.unique_item) && Number(l.product.stock_qty) <= 0) await conn.query("UPDATE products SET item_status = 'sold' WHERE id = ?", [l.product.id]);
  }
  for (const pay of collected) {
    const [p] = await conn.query(
      `INSERT INTO customer_payments (business_id, customer_id, sale_id, amount, method, payment_method_id, paid_at, user_id) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, UTC_TIMESTAMP()), ?)`,
      [businessId, customerId, saleId, pay.amount, pay.method, pay.paymentMethodId || null, ctx.at || null, userId]
    );
    await moneyMove(conn, { businessId, userId, direction: "in", method: pay.method, bankAccountId: pay.bankAccountId, account: pay.account, amount: pay.amount, refType: "customer_payment", refId: p.insertId, description: receiptNo, at: ctx.at || null });
  }
  // the extra kept: other income (tips) in the account the money came into, linked to the sale (accounting: Other income)
  for (const x of extras) {
    const acc = x.account || await resolveAccount(conn, businessId, x.method, x.bankAccountId);
    const [inc] = await conn.query(
      `INSERT INTO other_income (business_id, category, amount, income_date, method, cash_account_id, bank_account_id, description, user_id, sale_id, branch_id)
       VALUES (?, 'tips', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [businessId, x.amount, ctx.at ? String(ctx.at).slice(0, 10) : today(), x.method, acc.cash_account_id, acc.bank_account_id,
        `${receiptNo} extra${extraNote ? ` · ${extraNote}` : ""}`.slice(0, 255), userId, saleId, ctx.branch?.id || null]
    );
    await moneyMove(conn, { businessId, userId, direction: "in", account: acc, amount: x.amount, refType: "other_income", refId: inc.insertId, description: `${receiptNo} extra`, at: ctx.at || null });
  }
  await audit(conn, { businessId, userId, action: "sale.created", entity: "sale", entityId: saleId, meta: { total, method, priceList, ...(discount ? { discount, approvedBy } : {}), ...(promoDetail ? { promo: promoDetail } : {}),
    ...(change ? { change } : {}), ...(extra ? { extraKept: extra, extraNote } : {}) } });
  const changed = priceChanges(lines);
  if (changed.length) await audit(conn, { businessId, userId, action: "price.changed", entity: "sale", entityId: saleId, meta: { ref: receiptNo, priceList, lines: changed } });
  return { id: saleId, receiptNo, total, paid, change, extra };
}

/*
 * POST /api/sales/price-check { items, customerId?, priceList?, discount?, pos? } — before paying: which lines are priced below
 * their cost, and whether the manual discount takes the bill below the cost of its goods. Only yes / no: the cost itself
 * stays hidden from staff without costs.view. pos: the running promotions count too (as on the POS).
 */
router.post("/price-check", (req, res, next) => (can(req.user, "sales.create") || can(req.user, "invoices.create") ? next() : res.status(403).json({ code: "forbidden" })), ah(async (req, res) => {
  const bid = req.business.id;
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items.slice(0, 200).map((x) => ({ productId: id(x?.productId), qty: x?.qty, unitPrice: x?.unitPrice, unit: x?.unit, rollId: x?.rollId })) : [];
  if (!items.length) return res.json({ lines: [], bill: false });
  const customerId = id(b.customerId);
  const priceList = ["retail", "wholesale"].includes(b.priceList) ? b.priceList : await priceTierOf(pool, bid, customerId);
  const [rows] = await pool.query("SELECT * FROM products WHERE business_id = ? AND id IN (?)", [bid, items.map((i) => i.productId).filter(Boolean).concat(0)]);
  const products = new Map(rows.map((p) => [p.id, p]));
  const rates = rows.some((p) => p.pricing_mode === "weight") ? await currentRates(pool, bid) : null;
  await attachRolls(pool, bid, items, { products, locationId: req.branch?.locationId || await defaultLocationId(pool, bid), lock: false });
  // price each line on its own: a line below its cost is reported; other problems are left to the sale itself
  const lines = [];
  const below = [];
  items.forEach((it, i) => {
    try { lines.push(priceLines([it], products, { user: req.user, userId: req.user.id, priceList, rates, priceApprover: req.user.id })[0]); }
    catch (err) { if (err.errors?.["items.0.unitPrice"] === "belowCost") below.push(i); }
  });
  let subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
  if (b.pos && lines.length) {
    const promo = applyPromotions(await activePromotions(pool, bid), lines.map((l) => ({ productId: l.product.id, categoryId: l.product.category_id, qty: l.qty, unitPrice: l.qty ? l.lineTotal / l.qty : 0, lineTotal: l.lineTotal })));
    subtotal = round2(subtotal - promo.lines.reduce((s, x) => s + (x.discount || 0), 0) - promo.order.discount);
  }
  const discount = Number(b.discount) > 0 ? Number(b.discount) : 0;
  res.json({ lines: below, bill: discount > 0 && !below.length && lines.length === items.length && round2(subtotal - discount) < goodsCost(lines) - 0.005 });
}));

router.post("/", requirePerm("sales.create"), ah(async (req, res) => {
  const result = await withTx((conn) => createSale(conn, { businessId: req.business.id, userId: req.user.id, role: req.user, branch: req.branch }, req.body || {}));
  res.status(201).json(result);
}));

/* GET /api/sales?from=&to=&q= */
router.get("/", requirePerm("sales.view"), ah(async (req, res) => {
  const r = range(req.query, 7);
  const q = text(req.query.q, 60);
  const [rows] = await pool.query(
    `SELECT s.id, s.receipt_no, s.total, s.amount_paid, s.payment_method, s.status, s.sold_at, c.name customer, s.walkin_name, s.walkin_phone, u.full_name cashier,
            (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) lines_count
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id JOIN users u ON u.id = s.user_id
      WHERE s.business_id = ?${branchSql(req)("s")} AND s.sold_at BETWEEN ? AND ? ${q ? "AND (s.receipt_no LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR s.walkin_name LIKE ? OR s.walkin_phone LIKE ?)" : ""}
      ORDER BY s.sold_at DESC, s.id DESC LIMIT 500`,
    q ? [req.business.id, r.start, r.end, ...Array(5).fill(`%${q}%`)] : [req.business.id, r.start, r.end]
  );
  // walk-in sales show the name / phone typed at the POS
  res.json({ range: r, sales: rows.map((s) => ({ id: s.id, number: s.receipt_no, total: num(s.total), paid: num(s.amount_paid), method: s.payment_method, status: s.status, at: s.sold_at, customer: s.customer, cashier: s.cashier, lines: num(s.lines_count),
    walkIn: s.customer ? null : (s.walkin_name || s.walkin_phone ? { name: s.walkin_name || "", phone: s.walkin_phone || "" } : null) })) });
}));

/* GET /api/sales/:id — receipt */
router.get("/:id", requirePerm("sales.view"), ah(async (req, res) => {
  const bid = req.business.id;
  const s = await ensureOwned(pool, "sales", id(req.params.id), bid);
  const [items] = await pool.query(
    `SELECT si.id, si.product_id, si.qty, si.unit_price, si.line_total, si.sell_unit, si.sell_qty, si.sell_price, si.price_detail, p.unit base_unit, CONCAT_WS(' ', p.name, NULLIF(p.size, ''), NULLIF(p.shade, ''), NULLIF(p.fragrance, ''), NULLIF(p.formula, ''), NULLIF(p.pack_size, '')) name, p.sku FROM sale_items si JOIN products p ON p.id = si.product_id AND p.business_id = si.business_id
      WHERE si.sale_id = ? AND si.business_id = ? ORDER BY si.id`, [s.id, bid]);
  const [[cust]] = s.customer_id ? await pool.query("SELECT name, phone FROM customers WHERE id = ? AND business_id = ?", [s.customer_id, bid]) : [[null]];
  const [devs] = await pool.query("SELECT id, serial_no, imei1, imei2, sold_item_id FROM devices WHERE business_id = ? AND sold_ref_type = 'sale' AND sold_ref_id = ?", [bid, s.id]);
  const cuts = await cutsByItem(pool, bid, "sale", s.id);
  const [wars] = await pool.query("SELECT id, product_id, device_id, months, end_date, status FROM warranties WHERE business_id = ? AND ref_type = 'sale' AND ref_id = ?", [bid, s.id]);
  const [[cashier]] = await pool.query("SELECT full_name FROM users WHERE id = ? AND business_id = ?", [s.user_id, bid]);
  const [payments] = await pool.query(
    `SELECT cp.amount, cp.method, cp.paid_at, pm.name pm_name, pm.number pm_number
       FROM customer_payments cp LEFT JOIN payment_methods pm ON pm.id = cp.payment_method_id AND pm.business_id = cp.business_id
      WHERE cp.sale_id = ? AND cp.business_id = ? ORDER BY cp.id`, [s.id, bid]);
  res.json({
    business: req.business,
    sale: { id: s.id, number: s.receipt_no, at: s.sold_at, status: s.status, method: s.payment_method, subtotal: num(s.subtotal), discount: num(s.discount), vatRate: num(s.vat_rate || 0), vat: num(s.vat_amount || 0),
      fee: num(s.fee_amount || 0), feeLabel: s.fee_label || null, promo: s.promo_detail ? JSON.parse(s.promo_detail) : null, total: num(s.total), paid: num(s.amount_paid), change: num(s.change_amount || 0), extra: num(s.extra_amount || 0), extraNote: s.extra_note || null, balance: round2(num(s.total) - num(s.amount_paid)), customer: cust, cashier: cashier?.full_name,
      walkIn: !cust && (s.walkin_name || s.walkin_phone) ? { name: s.walkin_name || "", phone: s.walkin_phone || "" } : null, priceList: s.price_list || "retail" },
    // sold in a pack: shown as e.g. 2 Strip × 1.50 (qty / unitPrice); baseQty is the stock that left
    items: items.map((i) => ({ id: i.id, productId: i.product_id, name: i.name, sku: i.sku, qty: i.sell_unit ? num(i.sell_qty) : num(i.qty), unitPrice: i.sell_unit ? num(i.sell_price) : num(i.unit_price),
      unit: i.sell_unit || null, baseQty: num(i.qty), baseUnit: i.base_unit, total: num(i.line_total),
      devices: devs.filter((d) => d.sold_item_id === i.id).map((d) => ({ id: d.id, label: deviceLabel(d) })), rolls: cuts.get(i.id) || [],
      priceDetail: i.price_detail ? JSON.parse(i.price_detail) : null,
      warranty: (() => { const w = wars.find((x) => x.product_id === i.product_id); return w ? { months: w.months, endDate: w.end_date, status: w.status } : null; })() })),
    payments: payments.map((p) => ({ amount: num(p.amount), method: p.method, label: p.pm_name ? (p.pm_number ? `${p.pm_name} (${p.pm_number})` : p.pm_name) : null, at: p.paid_at }))
  });
}));

/*
 * PUT /api/sales/:id/walk-in { name, phone } — the walk-in customer of a finished sale, added or changed at any time (Sales
 * history or the receipt → More). Only for a sale without a customer account, by the cashier who made it (or a manager
 * who can cancel sales); listed under Customers → Walk-in customers.
 */
router.put("/:id/walk-in", requirePerm("sales.create"), ah(async (req, res) => {
  const bid = req.business.id;
  const s = await ensureOwned(pool, "sales", id(req.params.id), bid);
  if (req.branch?.filterId && s.branch_id && Number(s.branch_id) !== Number(req.branch.filterId)) throw new HttpError(404, "notFound");
  if (s.user_id !== req.user.id && !can(req.user, "sales.cancel")) throw new HttpError(403, "forbidden");
  if (s.customer_id) throw badRequest({ walkIn: "hasCustomer" });
  if (s.status === "cancelled") throw conflict("alreadyCancelled");
  const name = optText(req.body?.name, 120), phone = optText(req.body?.phone, 30);
  await pool.query("UPDATE sales SET walkin_name = ?, walkin_phone = ? WHERE id = ? AND business_id = ?", [name, phone, s.id, bid]);
  await audit(pool, { businessId: bid, userId: req.user.id, action: "sale.walkIn", entity: "sale", entityId: s.id, meta: { name, phone }, ip: req.ip });
  res.json({ walkIn: name || phone ? { name: name || "", phone: phone || "" } : null });
}));

/* POST /api/sales/:id/cancel  { reason } — restores stock, refunds money received, keeps an audit record */
router.post("/:id/cancel", requirePerm("sales.cancel"), ah(async (req, res) => {
  const reason = text(req.body?.reason, 200);
  if (!reason) throw badRequest({ reason: "required" });
  const bid = req.business.id;
  const uid = req.user.id;
  await withTx(async (conn) => {
    const s = await ensureOwned(conn, "sales", id(req.params.id), bid, true);
    if (s.status !== "completed") throw conflict("alreadyCancelled");
    const loc = await branchLocation(conn, bid, s.branch_id);   // back into the stock it was sold from
    const [items] = await conn.query("SELECT product_id, qty, unit_price, unit_cost, line_total, price_detail FROM sale_items WHERE sale_id = ? AND business_id = ?", [s.id, bid]);
    const products = await lockProducts(conn, bid, items.map((i) => i.product_id));
    const [ret] = await conn.query(
      "INSERT INTO returns (business_id, type, sale_id, total, refund_amount, reason, user_id, approved_by, returned_at) VALUES (?, 'sale', ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())",
      [bid, s.id, s.total, s.amount_paid, reason, uid, uid]
    );
    for (const i of items) {
      await conn.query("INSERT INTO return_items (business_id, return_id, product_id, qty, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [bid, ret.insertId, i.product_id, i.qty, i.unit_price, i.unit_cost, i.line_total]);
      // dishes: the ingredients they used come back; other products come back themselves
      if (viaRecipe(products.get(i.product_id))) await restoreConsumption(conn, { businessId: bid, userId: uid, detail: JSON.parse(i.price_detail || "{}"), refType: "sale", refId: s.id, locationId: loc, note: reason });
      else await moveStock(conn, { businessId: bid, userId: uid, product: products.get(i.product_id), qtyChange: num(i.qty), type: "return_in", refType: "sale", refId: s.id, locationId: loc, note: reason, devices: true });
      if (Number(products.get(i.product_id).unique_item)) await conn.query("UPDATE products SET item_status = 'returned' WHERE id = ?", [i.product_id]);
    }
    // sold devices come back to stock; the sale's warranties become void
    await returnSoldDevices(conn, { businessId: bid, userId: uid, refType: "sale", refId: s.id, locationId: loc, note: reason });
    // cut fabric comes back as a piece waiting for inspection before it can be sold again
    await returnCuts(conn, { businessId: bid, refType: "sale", refId: s.id, locationId: loc, userId: uid, note: reason });
    await voidWarranties(conn, { businessId: bid, refType: "sale", refId: s.id, userId: uid, reason });
    // Refund each payment through the same method and account (negative payment keeps "money received" accurate).
    const [payments] = await conn.query("SELECT id, method, payment_method_id, amount FROM customer_payments WHERE sale_id = ? AND business_id = ? AND amount > 0 ORDER BY id", [s.id, bid]);
    // money already given back (partial fabric returns) is not refunded again
    const [[before]] = await conn.query("SELECT COALESCE(-SUM(amount), 0) v FROM customer_payments WHERE sale_id = ? AND business_id = ? AND amount < 0", [s.id, bid]);
    let skip = num(before.v);
    for (const p of payments) {
      const amount = round2(num(p.amount) - Math.min(skip, num(p.amount)));
      skip = round2(Math.max(0, skip - num(p.amount)));
      if (amount <= 0) continue;
      await conn.query("INSERT INTO customer_payments (business_id, customer_id, sale_id, amount, method, payment_method_id, reference, paid_at, user_id) VALUES (?, ?, ?, ?, ?, ?, 'REFUND', UTC_TIMESTAMP(), ?)",
        [bid, s.customer_id, s.id, -amount, p.method, p.payment_method_id, uid]);
      const [[orig]] = await conn.query("SELECT cash_account_id, bank_account_id FROM cash_transactions WHERE business_id = ? AND ref_type = 'customer_payment' AND ref_id = ? LIMIT 1", [bid, p.id]);
      await moneyMove(conn, { businessId: bid, userId: uid, direction: "out", method: p.method, account: orig || undefined, amount, refType: "refund", refId: ret.insertId, description: `${s.receipt_no} refund` });
    }
    // the extra the customer left (Keep extra amount) goes back with the sale: money out of the same account, and the
    // income is set to 0 (records are never deleted; the books post a reversal)
    const [tips] = await conn.query("SELECT id, amount, method, cash_account_id, bank_account_id FROM other_income WHERE business_id = ? AND sale_id = ? AND amount > 0 FOR UPDATE", [bid, s.id]);
    let extraBack = 0;
    for (const x of tips) {
      await moneyMove(conn, { businessId: bid, userId: uid, direction: "out", account: { cash_account_id: x.cash_account_id, bank_account_id: x.bank_account_id }, amount: num(x.amount), refType: "other_income", refId: x.id, description: `${s.receipt_no} extra refund` });
      await conn.query("UPDATE other_income SET amount = 0, description = LEFT(CONCAT(COALESCE(description, ''), ' (refunded)'), 255) WHERE id = ?", [x.id]);
      extraBack = round2(extraBack + num(x.amount));
    }
    await conn.query("UPDATE sales SET status = 'cancelled', amount_paid = 0 WHERE id = ? AND business_id = ?", [s.id, bid]);
    await audit(conn, { businessId: bid, userId: uid, action: "sale.cancelled", entity: "sale", entityId: s.id, meta: { reason, refunded: num(s.amount_paid), ...(extraBack ? { extraRefunded: extraBack } : {}) }, ip: req.ip });
  });
  res.json({ code: "saved" });
}));

/*
 * POST /api/sales/:id/return-length { itemId, length, lengthUnit: meter | yard, reason } — fabric: part of a cut comes back.
 * The line and the receipt shrink by that share (with its share of discount and VAT, so reports stay right), the money is
 * refunded through the receipt's payment method, and the length becomes a piece waiting for inspection.
 */
router.post("/:id/return-length", requirePerm("sales.cancel"), ah(async (req, res) => {
  const b = req.body || {};
  const reason = text(b.reason, 200);
  const length = Number(b.length);
  const e = {};
  if (!reason) e.reason = "required";
  if (!id(b.itemId)) e.itemId = "required";
  if (!Number.isFinite(length) || length <= 0) e.length = "invalidAmount";
  if (Object.keys(e).length) throw badRequest(e);
  let meters = toMeters(length, b.lengthUnit === "yard" ? "yard" : "meter");
  const bid = req.business.id;
  const uid = req.user.id;
  const result = await withTx(async (conn) => {
    const s = await ensureOwned(conn, "sales", id(req.params.id), bid, true);
    if (s.status !== "completed") throw conflict("alreadyCancelled");
    const [[it]] = await conn.query("SELECT * FROM sale_items WHERE id = ? AND sale_id = ? AND business_id = ? FOR UPDATE", [id(b.itemId), s.id, bid]);
    if (!it) throw badRequest({ itemId: "required" });
    const product = (await lockProducts(conn, bid, [it.product_id])).get(it.product_id);
    if (!isRoll(product)) throw badRequest({ itemId: "notFabric" });
    const loc = await branchLocation(conn, bid, s.branch_id);
    const back = await returnLength(conn, { businessId: bid, refType: "sale", refId: s.id, itemId: it.id, meters, locationId: loc, userId: uid, note: reason });
    meters = back.meters;
    await moveStock(conn, { businessId: bid, userId: uid, product, qtyChange: meters, type: "return_in", refType: "sale", refId: s.id, locationId: loc, note: reason, devices: true });
    // the share of the line, and of the receipt's discount and VAT, that comes back
    const part = num(it.qty) > 0 ? meters / num(it.qty) : 1;
    const lineValue = round2(num(it.line_total) * part);
    const ratio = num(s.subtotal) > 0 ? lineValue / num(s.subtotal) : 0;
    const dDisc = round2(num(s.discount) * ratio);
    const dVat = round2(num(s.vat_amount) * ratio);
    const refund = round2(lineValue - dDisc + dVat);
    const q = (v) => Math.round(v * 10000) / 10000;
    await conn.query("UPDATE sale_items SET qty = ?, line_total = ?, sell_qty = ? WHERE id = ?",
      [q(num(it.qty) - meters), round2(num(it.line_total) - lineValue), it.sell_qty === null ? null : q(num(it.sell_qty) * (1 - part)), it.id]);
    // money back: up to what was paid (the rest lowers what a credit customer owes)
    const cash = round2(Math.min(refund, num(s.amount_paid)));
    await conn.query("UPDATE sales SET subtotal = ?, discount = ?, vat_amount = ?, total = ?, amount_paid = ? WHERE id = ?",
      [round2(num(s.subtotal) - lineValue), round2(num(s.discount) - dDisc), round2(num(s.vat_amount) - dVat), round2(num(s.total) - refund), round2(num(s.amount_paid) - cash), s.id]);
    const [ret] = await conn.query(
      "INSERT INTO returns (business_id, type, sale_id, total, refund_amount, reason, user_id, approved_by, returned_at) VALUES (?, 'sale', ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())",
      [bid, s.id, refund, cash, reason, uid, uid]);
    await conn.query("INSERT INTO return_items (business_id, return_id, product_id, qty, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [bid, ret.insertId, it.product_id, meters, it.unit_price, it.unit_cost, lineValue]);
    if (cash > 0) {
      const [[p]] = await conn.query("SELECT id, method, payment_method_id FROM customer_payments WHERE sale_id = ? AND business_id = ? AND amount > 0 ORDER BY id DESC LIMIT 1", [s.id, bid]);
      await conn.query("INSERT INTO customer_payments (business_id, customer_id, sale_id, amount, method, payment_method_id, reference, paid_at, user_id) VALUES (?, ?, ?, ?, ?, ?, 'REFUND', UTC_TIMESTAMP(), ?)",
        [bid, s.customer_id, s.id, -cash, p?.method || "cash", p?.payment_method_id || null, uid]);
      const [[orig]] = p ? await conn.query("SELECT cash_account_id, bank_account_id FROM cash_transactions WHERE business_id = ? AND ref_type = 'customer_payment' AND ref_id = ? LIMIT 1", [bid, p.id]) : [[null]];
      await moneyMove(conn, { businessId: bid, userId: uid, direction: "out", method: p?.method || "cash", account: orig || undefined, amount: cash, refType: "refund", refId: ret.insertId, description: `${s.receipt_no} refund` });
    }
    await audit(conn, { businessId: bid, userId: uid, action: "sale.returned", entity: "sale", entityId: s.id, meta: { item: it.id, meters, refund, cash, reason }, ip: req.ip });
    return { meters, refund, cashRefund: cash, pieceId: back.pieceId };
  });
  res.status(201).json(result);
}));

export default router;
