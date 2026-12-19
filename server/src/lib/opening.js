import { audit } from "../middleware/auth.js";
import { optText, id, quantity, badRequest, conflict, num } from "./http.js";
import { moveStock } from "./ledger.js";
import { activeLocation, defaultLocationId } from "./stock.js";
import { productName } from "./productName.js";
import { readBatch } from "./batches.js";
import { isTracked, readNewDevices, addDevices } from "./devices.js";
import { isRoll, readNewRolls, addRolls, sumMeters, refreshRollCost } from "./rolls.js";

/*
 * Opening stock of one product at one location — once per product and location (reverse it to redo).
 * Used by Stock → Opening stock and by Add product (the product and its opening stock save in one transaction).
 * `product` is the locked product row (lockProducts). `b` = { locationId?, qty, reference?, notes?, batchNo?, expiryDate?,
 * devices?: [{ serial, imei… }] (serial / IMEI products), rolls?: [{ code?, declared?, verified }] + lengthUnit (fabric rolls) }.
 * qtyField: the field a bad quantity is reported on.
 */
export async function recordOpening(conn, { businessId, userId, ip, product, b, qtyField = "qty" }) {
  // no location chosen → the default one (created on first use)
  const loc = await activeLocation(conn, businessId, id(b.locationId) || await defaultLocationId(conn, businessId));
  if (!loc) throw badRequest({ locationId: "required" });
  let qty = quantity(b.qty);
  const rolls = isRoll(product) ? readNewRolls(product, b.rolls, b.lengthUnit, "rolls") : null;
  if (rolls) qty = sumMeters(rolls, "verified");
  if (Number.isNaN(qty)) throw badRequest({ [qtyField]: "invalidAmount" });
  const [[dup]] = await conn.query(
    `SELECT m.id FROM stock_movements m WHERE m.business_id = ? AND m.product_id = ? AND m.location_id = ? AND m.type = 'opening'
        AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reversal_of = m.id) LIMIT 1`, [businessId, product.id, loc.id]);
  if (dup) throw conflict("openingExists", { product: productName(product), location: loc.name });
  const devices = isTracked(product) ? readNewDevices(product, b.devices, qty, "devices") : null;
  const m = await moveStock(conn, { businessId, userId, product, qtyChange: qty, type: "opening", refType: "stock",
    locationId: loc.id, reason: "opening", reference: optText(b.reference, 80), note: optText(b.notes, 255), batches: readBatch(b, qty), devices: true });
  if (devices) await addDevices(conn, { businessId, product, locationId: loc.id, devices, cost: num(product.cost_price), userId, event: "opening", refType: "stock", refId: m.id });
  if (rolls) await addRolls(conn, { businessId, product, locationId: loc.id, rolls, costPerMeter: num(product.cost_price), userId, source: "opening", refType: "stock", refId: m.id });
  if (rolls) await refreshRollCost(conn, businessId, product.id);
  await audit(conn, { businessId, userId, action: "stock.opening", entity: "product", entityId: product.id, meta: { location: loc.name, qty }, ip });
  return m;
}
