import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import Icon from "../../components/Icon.jsx";
import { useLanguage } from "../../i18n/LanguageContext.jsx";
import { apiRequest, fileUrl } from "../../services/api.js";
import { PageHeader, Tabs, useApi, usePerm, useSubmit, useMoney, useErrorText, FormError, Money, EmptyState, Loading, SearchBox, StatusBadge, DateRange, daysAgo, isoDate, Modal, Field } from "../ui.jsx";
import { fill, qty, date } from "../format.js";
import CameraScanner from "../CameraScanner.jsx";
import { VAT_RATE, vatOf } from "../vat.js";
import { useDraft, DraftBar } from "../Drafts.jsx";
import { unitsOf, unitsPer, packPrice } from "../packaging.js";
import { DevicePicker, deviceText } from "../Devices.jsx";
import { isRoll, YARD, RollPicker, lengthText, fabricPrice, rollAvailable } from "../Fabric.jsx";
import { ShiftBanner } from "../Shifts.jsx";
import { canChangePrice, isBelowMin } from "../pricing.js";

/* serial / IMEI products (electronics): a line is the exact devices chosen or scanned */
const tracked = (p) => ["serial", "imei", "serial_imei"].includes(p?.tracking);

/* A cart line may be sold in a pack of the product (pharmacy: box, strip…); stock is counted in base units.
 * Fabric sold from rolls: a line per roll, sold by the meter, the yard or the whole roll (never more than the roll has). */
const rollPer = (l) => (l.unit === "yard" ? YARD : l.unit === "roll" ? l.roll?.remaining || 1 : 1);
const r4 = (v) => Math.round(Number(v) * 10000) / 10000;
const perOf = (l) => (isRoll(l.product) ? rollPer(l) : l.unit ? unitsPer(l.product, l.unit) || 1 : 1);
/* the price list's price for the customer's price type (retail / wholesale) — the same rules as the server */
const listPriceOf = (l, tier = "retail") => {
  const p = l.product;
  if (isRoll(p)) return fabricPrice(p, l.roll, l.unit, tier);
  const wholesale = tier === "wholesale" && p.wholesalePrice !== null && p.wholesalePrice !== undefined;
  const base = wholesale ? p.wholesalePrice : p.sellingPrice;
  if (!l.unit) return base;
  return wholesale ? r4(base * (unitsPer(p, l.unit) || 1)) : packPrice(p, l.unit, base);
};
/* a line's price: the one typed by the seller (l.price, when the product's price mode allows it) or the list price */
const hasOwnPrice = (l) => l.price !== undefined && l.price !== null && l.price !== "";
const priceOf = (l, tier) => (hasOwnPrice(l) ? Number(l.price) : listPriceOf(l, tier));
/* cart lines as the API takes them */
const saleItems = (cart) => cart.map((l) => ({ productId: l.product.id, qty: l.qty, ...(l.unit ? { unit: l.unit } : {}), ...(l.deviceIds ? { deviceIds: l.deviceIds } : {}),
  ...(l.rollId ? { rollId: l.rollId } : {}), ...(hasOwnPrice(l) ? { unitPrice: Number(l.price) } : {}) }));
const maxOf = (l) => Math.floor(((isRoll(l.product) ? rollAvailable(l.roll) : l.product.stock) / perOf(l)) * 10000 + 1e-6) / 10000;
const keyOf = (l) => (l.rollId ? `${l.product.id}:${l.rollId}` : String(l.product.id));
const ROLL_UNITS = ["meter", "yard", "roll"];

export default function Pos() {
  const { t } = useLanguage();
  const can = usePerm();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "history" ? "history" : "sell";
  return (
    <div className="page">
      <PageHeader icon="cart" title={t("ui.pos.title")} />
      <Tabs value={tab} onChange={(id) => setParams(id === "history" ? { tab: "history" } : {})} tabs={[
        { id: "sell", label: t("ui.pos.newSale"), icon: "plus" },
        ...(can("sales.view") ? [{ id: "history", label: t("ui.pos.history"), icon: "history" }] : [])
      ]} />
      {tab === "sell" && <ShiftBanner />}
      {tab === "sell" ? <Register /> : <History />}
    </div>
  );
}

/*
 * Register (POS): customer, barcode box, cart lines (− / + / ✕), totals and PAYMENT on the left;
 * search, scan and the product grid on the right.
 * A compact item card appears for a few seconds after each barcode scan.
 * PAYMENT opens the payment screen (split payments, discount, rest on credit).
 */
const SCAN_CARD_MS = 6000;

function Register() {
  const { t } = useLanguage();
  const can = usePerm();
  const unitLabel = (u) => (t(`ui.products.units.${u}`).startsWith("ui.") ? u : t(`ui.products.units.${u}`));
  const m = useMoney();
  const [q, setQ] = useState("");
  /* filters above the products: category, brand, stock, order */
  const [pf, setPf] = useState({ categoryId: "", brandId: "", status: "", sort: "" });
  const pfActive = Object.values(pf).filter(Boolean).length;
  const setFilter = (k) => (e) => { const v = e.target.value; setPf((x) => ({ ...x, [k]: v })); };
  const productFilters = useApi("/api/products/filters");
  const [sortBy, sortDir] = (pf.sort || "name:asc").split(":");
  const products = useApi(`/api/products?${new URLSearchParams({ location: "default", q, categoryId: pf.categoryId, brandId: pf.brandId, status: pf.status, sort: sortBy, dir: sortDir })}`);
  const customers = useApi("/api/customers");
  const [cart, setCart] = useState([]);
  const [addVat, setAddVat] = useState(false);      // optional 5% VAT, shown in the cart total and the payment screen
  const draft = useDraft("pos");
  const [active, setActive] = useState(null);       // highlighted cart line: the product just scanned / picked
  const [pulse, setPulse] = useState(0);            // re-runs the highlight animation on every scan
  const [code, setCode] = useState("");             // barcode / search box in the cart column
  const [customerId, setCustomerId] = useState("");
  const [notice, setNotice] = useState(null);
  const [scanned, setScanned] = useState(null);     // shown briefly after a scan
  const [camera, setCamera] = useState(false);
  const [paying, setPaying] = useState(false);
  // walk-in customer (no customer account): after Confirm order and before Sale completed, their phone / name are asked
  // (optional); saved on the sale and the receipt, listed under Customers → Walk-in customers
  const [walkIn, setWalkIn] = useState({ name: "", phone: "" });
  const [askWalkIn, setAskWalkIn] = useState(false);
  const walkInSub = useSubmit();
  const [done, setDone] = useState(null);
  const codeRef = useRef(null);
  const scanTimer = useRef(null);

  useEffect(() => { codeRef.current?.focus(); return () => clearTimeout(scanTimer.current); }, []);

  const showScanned = (p) => {
    clearTimeout(scanTimer.current);
    setScanned(p);
    scanTimer.current = setTimeout(() => setScanned(null), SCAN_CARD_MS);
  };
  /* n: units to add (1, or the units in a scanned packaging barcode, e.g. a box of 12) */
  const add = (p, n = 1) => {
    if (p.stock <= 0) { setNotice(fill(t("ui.errors.insufficientStock"), { product: p.name, available: qty(p.stock) })); return false; }
    if (tracked(p)) { setPicking(p); return true; }       // choose the exact device(s)
    if (isRoll(p)) { setRollFor(p); return true; }         // choose the roll the fabric is cut from
    const line = cart.find((l) => l.product.id === p.id);
    const inCart = line ? line.qty * perOf(line) : 0;
    setNotice(inCart + n > p.stock ? fill(t("ui.pos.packCapped"), { qty: qty(p.stock), unit: p.unit }) : null);
    setCart((c) => {
      const found = c.find((l) => l.product.id === p.id);
      if (found) return c.map((l) => (l.product.id === p.id ? { ...l, qty: Math.min(l.qty + (l.unit ? 1 : n), maxOf(l)) } : l));
      return [...c, { product: p, qty: Math.min(n, p.stock), unit: null }];
    });
    setActive(String(p.id));
    setPulse((n) => n + 1);
    return true;
  };
  /* fabric: a roll chosen (picker or scanned roll ID) becomes its own line, starting at 1 m */
  const [rollFor, setRollFor] = useState(null);
  const addRoll = (p, roll) => {
    const key = `${p.id}:${roll.id}`;
    setCart((c) => (c.some((l) => keyOf(l) === key) ? c : [...c, { product: p, rollId: roll.id, roll, qty: Math.min(1, rollAvailable(roll)), unit: null }]));
    setActive(key); setPulse((x) => x + 1); setNotice(null);
  };
  const setQty = (key, v) => setCart((c) => c.map((l) => (keyOf(l) === key ? { ...l, qty: Math.max(0, Math.min(Number(v) || 0, maxOf(l))) } : l)).filter((l) => l.qty > 0));
  /* switching a line to another pack starts it at 1 of that pack (if the stock allows it) */
  const setUnit = (key, unit) => setCart((c) => c.map((l) => {
    if (keyOf(l) !== key) return l;
    const next = { ...l, unit: unit === l.product.unit ? null : unit, price: undefined };   // a typed price was for the old unit
    return { ...next, qty: Math.min(1, maxOf(next)) };
  }).filter((l) => l.qty > 0));
  const removeLine = (key) => setCart((c) => c.filter((l) => keyOf(l) !== key));
  /* the seller changes a line's price (products whose price mode allows it for this user — app/pricing.js) */
  const [pricing, setPricing] = useState(null);     // key of the line whose price is being typed
  const setPrice = (key, v) => setCart((c) => c.map((l) => (keyOf(l) === key ? { ...l, price: v } : l)));
  /* the devices of a tracked line (from the picker or a scanned serial / IMEI) */
  const [picking, setPicking] = useState(null);
  const setDevices = (p, devices) => {
    setCart((c) => {
      const rest = c.filter((l) => l.product.id !== p.id);
      if (!devices.length) return rest;
      const line = { product: p, qty: devices.length, unit: null, deviceIds: devices.map((d) => d.id), devices };
      return c.some((l) => l.product.id === p.id) ? c.map((l) => (l.product.id === p.id ? line : l)) : [...rest, line];
    });
    setActive(String(p.id)); setPulse((x) => x + 1); setNotice(null);
  };
  const addDevice = async (device) => {
    if (device.status !== "available") { setNotice(fill(t("ui.devices.notAvailable"), { device: deviceText(device), status: t(`ui.devices.status.${device.status}`) })); return true; }
    const { products: found } = await apiRequest(`/api/products?location=default&id=${device.productId}`);
    const p = found[0];
    if (!p) return false;
    const line = cart.find((l) => l.product.id === p.id);
    if (line?.deviceIds?.includes(device.id)) return true;
    setDevices(p, [...(line?.devices || []), device]);
    showScanned(p);
    return true;
  };

  /* Barcode / SKU lookup (USB scanner, camera, or typed code); falls back to a single name match. */
  const lookup = async (value) => {
    try {
      const { product, pack } = await apiRequest(`/api/products/barcode/${encodeURIComponent(value)}?location=default`);
      add(product, pack?.qty || 1); showScanned(product);
      return true;
    } catch {
      // a fabric roll ID scanned: cut from that roll
      try {
        const { roll } = await apiRequest(`/api/rolls/code/${encodeURIComponent(value)}`);
        if (roll.status !== "available") { setNotice(fill(t("ui.fabric.notSellable"), { roll: roll.code, status: t(`ui.fabric.status.${roll.status}`) })); return true; }
        const { products: found } = await apiRequest(`/api/products?location=default&id=${roll.productId}`);
        if (found[0]) { addRoll(found[0], roll); showScanned(found[0]); return true; }
      } catch { /* not a roll */ }
      // a serial number / IMEI scanned: add that exact device
      try { const { device } = await apiRequest(`/api/devices/lookup/${encodeURIComponent(value)}`); if (device) return addDevice(device); } catch { /* not a device */ }
      try {
        const { products: found } = await apiRequest(`/api/products?location=default&q=${encodeURIComponent(value)}`);
        if (found.length === 1) { add(found[0]); showScanned(found[0]); return true; }
      } catch { /* ignore */ }
      return false;
    }
  };
  const onCodeKey = async (e) => {
    if (e.key !== "Enter" || !code.trim()) return;
    e.preventDefault();
    if (await lookup(code.trim())) setCode(""); else setNotice(`${t("ui.pos.notFound")} (${code.trim()})`);
  };
  const onCameraCode = useCallback(async (value) => {
    setCamera(false);
    if (!(await lookup(value))) setNotice(`${t("ui.pos.notFound")} (${value})`);
    codeRef.current?.focus();
  }, [t]); // eslint-disable-line react-hooks/exhaustive-deps

  const customerList = customers.data?.customers || [];
  const customer = customerList.find((c) => String(c.id) === String(customerId)) || null;
  const tier = customer?.priceTier === "wholesale" ? "wholesale" : "retail";   // walk-in: retail
  const subtotal = useMemo(() => Math.round(cart.reduce((s, l) => s + l.qty * priceOf(l, tier), 0) * 10000) / 10000, [cart, tier]);
  const itemCount = cart.reduce((s, l) => s + l.qty, 0);
  const belowMin = cart.some((l) => isBelowMin(l.product, priceOf(l, tier), perOf(l)));

  const cartVat = vatOf(addVat, subtotal);
  const reset = () => {
    setAddVat(false); setWalkIn({ name: "", phone: "" }); setAskWalkIn(false);
    setCart([]); setActive(null); setCustomerId(""); setDone(null); setPaying(false); setScanned(null); setNotice(null); setCode("");
    products.reload(); codeRef.current?.focus();
  };

  const list = products.data?.products || [];
  return (
    <div className="pos2">
      {/* ---------- left: cart ---------- */}
      <aside className="pos2__left">
        <select className="input pos2__customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)} aria-label={t("ui.common.customer")}>
          <option value="">{t("ui.pos.walkInDefault")}</option>
          {customerList.map((c) => <option key={c.id} value={c.id}>{c.name}{c.priceTier === "wholesale" ? ` · ${t("ui.pricing.tierShort.wholesale")}` : ""}</option>)}
        </select>
        {tier === "wholesale" && <span className="tier-pill"><Icon name="tag" /> {fill(t("ui.pricing.usingTier"), { tier: t("ui.pricing.tierShort.wholesale") })}</span>}

        <div className="pos2__code">
          <Icon name="barcode" />
          <input ref={codeRef} value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={onCodeKey}
            placeholder={t("ui.pos.codePh")} aria-label={t("ui.pos.codePh")} autoComplete="off" />
        </div>

        <ul className="pos2__lines" aria-label={t("ui.pos.cart")}>
          {cart.length === 0 && <li className="pos2__empty"><Icon name="cart" /><span>{t("ui.pos.emptyCart")}</span></li>}
          {cart.map((l) => (
            <li key={active === keyOf(l) ? `${keyOf(l)}-${pulse}` : keyOf(l)} className={"pos2__line" + (active === keyOf(l) ? " is-active" : "")}
              onClick={() => setActive(keyOf(l))} aria-current={active === keyOf(l) ? "true" : undefined}>
              <div className="pos2__line-top">
                <span className="pos2__line-name">{l.product.name}{l.product.rxRequired && <span className="rx-tag" title={t("ui.products.rxRequired")}>Rx</span>}</span>
                <span className="pos2__line-total">{m(l.qty * priceOf(l, tier))}</span>
              </div>
              {l.roll && (() => {
                // fabric: what stays on the roll after this cut, and a warning when another line of this fabric is from a different dye lot
                const cut = l.unit === "roll" ? rollAvailable(l.roll) : Math.round(Number(l.qty || 0) * rollPer(l) * 10000) / 10000;
                const other = cart.find((x) => x.product.id === l.product.id && x.rollId !== l.rollId && x.roll?.dyeLot && l.roll.dyeLot && x.roll.dyeLot !== l.roll.dyeLot);
                return (<>
                  <small className="pos2__roll"><Icon name="roll" /> {l.roll.code}{l.roll.dyeLot ? ` · ${fill(t("ui.fabric.lotN"), { lot: l.roll.dyeLot })}` : ""} · {fill(t("ui.fabric.leftAfter"), { len: lengthText(Math.max(0, Math.round((rollAvailable(l.roll) - cut) * 10000) / 10000)) })}
                    {l.roll.remnant && <> <span className="roll-badge is-remnant">{t("ui.fabric.remnant")}</span></>}</small>
                  {other && <small className="roll-warn"><Icon name="alert" /> {fill(t("ui.fabric.mixedLots"), { a: l.roll.dyeLot, b: other.roll.dyeLot })}</small>}
                  {l.unit !== "roll" && <span className="len-quick" onClick={(e) => e.stopPropagation()}>{[0.5, 1, 2, 3, 5].map((v) => <button key={v} type="button" onClick={() => setQty(keyOf(l), v)}>{v}</button>)}</span>}
                </>);
              })()}
              <div className="pos2__line-bottom">
                {isRoll(l.product) ? (
                  <span className="pos2__unit" onClick={(e) => e.stopPropagation()}>
                    <select value={l.unit || l.product.unit} onChange={(e) => setUnit(keyOf(l), e.target.value)} aria-label={t("ui.pos.sellUnit")}>
                      {ROLL_UNITS.map((u) => <option key={u} value={u}>{u === "roll" ? t("ui.fabric.wholeRoll") : unitLabel(u)}</option>)}
                    </select>
                    <small>{fill(t("ui.pos.atPrice"), { price: m(priceOf(l, tier)) })}</small>
                  </span>
                ) : unitsOf(l.product, "sell").length > 1 ? (
                  <span className="pos2__unit" onClick={(e) => e.stopPropagation()}>
                    <select value={l.unit || l.product.unit} onChange={(e) => setUnit(keyOf(l), e.target.value)} aria-label={t("ui.pos.sellUnit")}>
                      {unitsOf(l.product, "sell").map((u) => <option key={u.name} value={u.name}>{u.name === l.product.unit ? unitLabel(u.name) : `${u.name} (${qty(u.per)})`}</option>)}
                    </select>
                    <small>{fill(t("ui.pos.atPrice"), { price: m(priceOf(l, tier)) })}</small>
                  </span>
                ) : <small>{fill(t("ui.pos.unitsAt"), { qty: qty(l.qty), price: m(priceOf(l, tier)) })}</small>}
                {tracked(l.product) ? (
                  <div className="qty-ctl">
                    <button type="button" className="pos2__devbtn" onClick={(e) => { e.stopPropagation(); setPicking(l.product); }}><Icon name="smartphone" /> {fill(t("ui.devices.count"), { n: l.qty })}</button>
                    <button type="button" className="qty-ctl__x" onClick={() => removeLine(keyOf(l))} aria-label={t("ui.common.remove")}><Icon name="x" /></button>
                  </div>
                ) : <div className="qty-ctl">
                  <button type="button" onClick={() => setQty(keyOf(l), l.qty - 1)} aria-label="−" disabled={l.unit === "roll"}><Icon name="minus" /></button>
                  <input type="number" min="0" step="any" value={l.qty} onChange={(e) => setQty(keyOf(l), e.target.value)} aria-label={t("ui.common.qty")} disabled={l.unit === "roll"} />
                  <button type="button" onClick={() => setQty(keyOf(l), l.qty + 1)} aria-label="+" disabled={l.unit === "roll"}><Icon name="plus" /></button>
                  <button type="button" className="qty-ctl__x" onClick={() => removeLine(keyOf(l))} aria-label={t("ui.common.remove")}><Icon name="x" /></button>
                </div>}
              </div>
              {/* price: changed by the seller when the product's price mode allows it; below the minimum it needs approval */}
              {(canChangePrice(can, l.product) || hasOwnPrice(l) || isBelowMin(l.product, priceOf(l, tier), perOf(l))) && (
                <div className="pos2__price" onClick={(e) => e.stopPropagation()}>
                  {pricing === keyOf(l) && canChangePrice(can, l.product) ? (
                    <input type="number" min="0" step="any" autoFocus value={hasOwnPrice(l) ? l.price : listPriceOf(l, tier)} aria-label={t("ui.pricing.editPrice")}
                      onChange={(e) => setPrice(keyOf(l), e.target.value)} onBlur={() => setPricing(null)} onKeyDown={(e) => e.key === "Enter" && setPricing(null)} />
                  ) : canChangePrice(can, l.product) && (
                    <button type="button" className="link-btn" onClick={() => setPricing(keyOf(l))}><Icon name="tag" /> {t("ui.pricing.editPrice")}</button>
                  )}
                  {hasOwnPrice(l) && Number(l.price) !== listPriceOf(l, tier) && (
                    <small>{fill(t("ui.pricing.changed"), { price: m(listPriceOf(l, tier)) })} <button type="button" className="link-btn" onClick={() => setPrice(keyOf(l), undefined)} aria-label={t("ui.common.cancel")}><Icon name="x" /></button></small>
                  )}
                  {isBelowMin(l.product, priceOf(l, tier), perOf(l)) && <small className="roll-warn"><Icon name="alert" /> {fill(t("ui.pricing.belowMin"), { price: m(r4(l.product.minPrice * perOf(l))) })}</small>}
                </div>
              )}
              {l.devices?.length > 0 && <ul className="pos2__devices">{l.devices.map((d) => <li key={d.id}>{deviceText(d)}</li>)}</ul>}
            </li>
          ))}
        </ul>

        <dl className="pos2__totals">
          <div><dt>{t("ui.common.subtotal")} · {fill(t("ui.pos.itemsCount"), { n: qty(itemCount) })}</dt><dd>{m(subtotal)}</dd></div>
          <div>
            <dt><label className="vat-switch vat-switch--small"><input type="checkbox" checked={addVat} onChange={(e) => setAddVat(e.target.checked)} />{fill(t("ui.pos.addVat"), { rate: VAT_RATE })}</label></dt>
            <dd>{addVat ? m(cartVat) : "—"}</dd>
          </div>
          <div className="is-total"><dt>{t("ui.common.total")}</dt><dd>{m(Math.round((subtotal + cartVat) * 10000) / 10000)}</dd></div>
        </dl>

        <DraftBar draft={draft} compact canSave={cart.length > 0}
          title={`${customer?.name || t("ui.pos.walkInDefault")} · ${fill(t("ui.pos.itemsCount"), { n: qty(itemCount) })} · ${m(subtotal)}`}
          getData={() => ({ customerId, addVat, cart: cart.map((l) => ({ product: l.product, qty: l.qty, unit: l.unit || null, deviceIds: l.deviceIds, devices: l.devices, rollId: l.rollId, roll: l.roll, price: l.price })) })}
          onLoad={(d) => { setCustomerId(d.customerId || ""); setAddVat(Boolean(d.addVat)); setCart(d.cart || []); setActive(null); }} />

        <button type="button" className="pos2__pay" disabled={!cart.length} onClick={() => setPaying(true)} data-shortcut-save>
          <span>{t("ui.pos.payment")}</span><Icon name="arrow-right" />
        </button>
      </aside>

      {/* ---------- right: search, scan, products ---------- */}
      <section className="pos2__right">
        <div className="pos2__filters">
          {(productFilters.data?.categories || []).length > 0 && (
            <select className={"pos2__filter" + (pf.categoryId ? " is-on" : "")} value={pf.categoryId} onChange={setFilter("categoryId")} aria-label={t("ui.common.category")}>
              <option value="">{t("ui.products.allCategories")}</option>
              {productFilters.data.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {(productFilters.data?.brands || []).length > 0 && (
            <select className={"pos2__filter" + (pf.brandId ? " is-on" : "")} value={pf.brandId} onChange={setFilter("brandId")} aria-label={t("ui.products.brand")}>
              <option value="">{t("ui.products.allBrands")}</option>
              {productFilters.data.brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          <select className={"pos2__filter" + (pf.status ? " is-on" : "")} value={pf.status} onChange={setFilter("status")} aria-label={t("ui.stock.stockStatus")}>
            <option value="">{t("ui.pos.filters.allStock")}</option>
            <option value="available">{t("ui.pos.filters.available")}</option>
            <option value="low">{t("ui.stock.status.low")}</option>
            <option value="out">{t("ui.stock.status.out")}</option>
          </select>
          <select className={"pos2__filter" + (pf.sort ? " is-on" : "")} value={pf.sort} onChange={setFilter("sort")} aria-label={t("ui.pos.filters.sort")}>
            <option value="">{t("ui.pos.filters.byName")}</option>
            <option value="price:asc">{t("ui.pos.filters.priceLow")}</option>
            <option value="price:desc">{t("ui.pos.filters.priceHigh")}</option>
            <option value="stock:desc">{t("ui.pos.filters.mostStock")}</option>
            <option value="updated:desc">{t("ui.pos.filters.newest")}</option>
          </select>
          {pfActive > 0 && <button type="button" className="pos2__reset" onClick={() => setPf({ categoryId: "", brandId: "", status: "", sort: "" })}><Icon name="x" /><span>{t("ui.pos.filters.clear")}</span></button>}
        </div>
        <div className="pos2__bar">
          <Link className="pos2__home" to="/app" aria-label={t("app.dashboard")}><Icon name="grid" /></Link>
          <div className="pos2__search">
            <Icon name="search-glass" />
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("ui.pos.filterPh")} aria-label={t("ui.pos.filterPh")} />
          </div>
          <button type="button" className="pos2__scan" onClick={() => { setNotice(null); setCamera(true); }}>
            <Icon name="barcode" /><span>{t("ui.pos.scan")}</span>
          </button>
        </div>
        {notice && <p className="form-status form-status--error" role="alert">{notice}</p>}

        {scanned && (
          <ScannedItem product={scanned} inCart={cart.find((l) => l.product.id === scanned.id)?.qty || 0}
            onAdd={() => { add(scanned); showScanned(scanned); }} onClose={() => { clearTimeout(scanTimer.current); setScanned(null); }} />
        )}

        {products.loading && !products.data ? <Loading /> : (
          <div className="pos2__grid">
            {list.map((p) => (
              <button key={p.id} type="button" className={"pcard" + (p.stock <= 0 ? " is-out" : "")} onClick={() => add(p)}>
                {p.stock <= 0 && <span className="pcard__ribbon">{t("ui.pos.outRibbon")}</span>}
                <span className="pcard__img">{p.imagePath ? <img src={fileUrl(p.imagePath)} alt="" loading="lazy" /> : <Icon name="package" />}</span>
                <strong className="pcard__name">{p.name}</strong>
                <small className="pcard__qty">{fill(t("ui.pos.qtyLabel"), { qty: qty(p.stock) })}</small>
                <span className="pcard__price">{m(tier === "wholesale" && p.wholesalePrice !== null && p.wholesalePrice !== undefined ? p.wholesalePrice : p.sellingPrice)}</span>
              </button>
            ))}
            {list.length === 0 && <EmptyState icon="package" text={t("ui.common.noResults")} />}
          </div>
        )}
      </section>

      {picking && (
        <DevicePicker product={picking} locationId="default" value={cart.find((l) => l.product.id === picking.id)?.deviceIds || []}
          onDone={(ids, devices) => { setDevices(picking, devices); setPicking(null); codeRef.current?.focus(); }} onClose={() => setPicking(null)} />
      )}
      {rollFor && (
        <RollPicker product={rollFor} filter={(r) => !cart.some((l) => l.rollId === r.id)} lots={[...new Set(cart.filter((l) => l.product.id === rollFor.id && l.roll?.dyeLot).map((l) => l.roll.dyeLot))]} onClose={() => setRollFor(null)}
          onDone={(ids, rolls) => { addRoll(rollFor, rolls[0]); setRollFor(null); codeRef.current?.focus(); }} />
      )}
      {camera && <CameraScanner onCode={onCameraCode} onClose={() => { setCamera(false); codeRef.current?.focus(); }} />}

      {paying && (
        <PaymentModal cart={cart} subtotal={subtotal} customer={customer} addVat={addVat} setAddVat={setAddVat} priceBelowMin={belowMin}
          priceLines={cart.map((l) => ({ key: keyOf(l), name: l.product.name, qty: l.qty, price: priceOf(l, tier), own: hasOwnPrice(l) ? l.price : undefined, canChange: canChangePrice(can, l.product) }))}
          onSetPrice={setPrice}
          previewItems={cart.map((l) => ({ productId: l.product.id, qty: r4(l.qty * perOf(l)), lineTotal: r4(l.qty * priceOf(l, tier)) }))}
          onClose={() => setPaying(false)} onDone={(result) => { setPaying(false); setDone(result); if (!customer) setAskWalkIn(true); draft.finish(); }} />
      )}

      {done && !askWalkIn && (
        <Modal title={t("ui.pos.done")} onClose={reset}>
          <div className="sale-done">
            <span className="sale-done__icon"><Icon name="check" /></span>
            <p>{t("ui.pos.receiptNo")}: <strong>{done.receiptNo}</strong></p>
            <p className="sale-done__total">{m(done.total)}</p>
            {done.change > 0 && <p>{t("ui.pos.change")}: <strong>{m(done.change)}</strong></p>}
            {done.extra > 0 && <p>{t("ui.pos.extraKept")}: <strong>{m(done.extra)}</strong></p>}
            <div className="form-actions">
              <Link className="btn btn--outline" to={`/app/sales/${done.id}`}><Icon name="printer" /><span>{t("ui.pos.receipt")}</span></Link>
              <button type="button" className="btn btn--primary" onClick={reset}><Icon name="plus" /><span>{t("ui.pos.newSale")}</span></button>
            </div>
          </div>
        </Modal>
      )}
      {done && askWalkIn && (
        <WalkInStep value={walkIn} onChange={setWalkIn} busy={walkInSub.busy} error={walkInSub.formError}
          onClose={() => setAskWalkIn(false)} onSkip={() => setAskWalkIn(false)}
          onSave={async () => {
            const ok = await walkInSub.run(() => apiRequest(`/api/sales/${done.id}/walk-in`, { method: "PUT", body: { name: walkIn.name.trim(), phone: walkIn.phone.trim() } }));
            if (ok) setAskWalkIn(false);
          }} />
      )}
    </div>
  );
}

/*
 * Payment screen. Left: totals (subtotal, discount, total due, total paid, remaining)
 * and the payment methods to click (cash, mobile money, each bank account).
 * Right: the applied payments (amount editable, removable) and Confirm order.
 * Paying more than the total gives change from cash; paying less leaves the rest
 * on credit for the chosen customer.
 * Restaurant bills reuse it: fee (delivery) is added to the total, and submit(body) pays the food order instead of /api/sales.
 */
export function PaymentModal({ cart, subtotal, fee = 0, feeLabel = "", customer, addVat, setAddVat, onClose, onDone, submit = null, previewItems = null, priceBelowMin = false, priceLines = null, onSetPrice = null }) {
  const { t } = useLanguage();
  const can = usePerm();
  const m = useMoney();
  const errText = useErrorText();
  const methodsApi = useApi("/api/payment-methods");   // the business's own methods (Settings → Payment methods)
  const sub = useSubmit();
  const [discount, setDiscount] = useState("");
  const [discMode, setDiscMode] = useState("percent"); // "percent" | "amount"
  const [payments, setPayments] = useState([]);    // [{ key, paymentMethodId, kind, label, amount, auto }] auto = filled in by Faatix, not typed
  // paid more than the total: give change back (default) or, only when chosen, keep the extra (booked as tips, not sales)
  // extraMode: "change" (default) | "keep" (keep the extra) | "price" (change an item's price so all the money is the sale)
  const [extraMode, setExtraMode] = useState("change");
  const keepExtra = extraMode === "keep";
  const [extraNote, setExtraNote] = useState("");
  const [raised, setRaised] = useState(null);       // { key, prev, from } — the line whose price follows the money received
  // promotions running now (server works them out the same way when the sale is saved) and the discount rules
  const [promo, setPromo] = useState(null);
  const rules = useApi("/api/promotions/rules");
  const [approval, setApproval] = useState(null);  // { token, approver } a manager approved this discount
  const [asking, setAsking] = useState(false);
  // prices below a product's minimum: the seller needs prices.approve, or a manager approves them here
  const [priceApproval, setPriceApproval] = useState(null);
  const [askingPrice, setAskingPrice] = useState(false);
  const needsPriceApproval = priceBelowMin && !can("prices.approve") && !priceApproval;
  useEffect(() => {
    if (!previewItems?.length) return;
    apiRequest("/api/promotions/preview", { method: "POST", body: { items: previewItems } }).then(setPromo).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const r2 = (v) => Math.round(v * 10000) / 10000;   // money to 4 decimals (exact VAT)
  const promoOff = promo?.total || 0;
  const base = r2(subtotal - promoOff);              // what a manual discount is taken from
  const discValue = Math.max(Number(discount) || 0, 0);
  const disc = discMode === "percent" ? r2(base * Math.min(discValue, 100) / 100) : Math.min(discValue, base);
  const vat = vatOf(addVat, r2(base - disc));
  const total = r2(base - disc + vat + fee);
  const promoNames = promo ? [...new Set([...promo.lines.filter((l) => l.promo).map((l) => l.promo.name), promo.order.promo?.name].filter(Boolean))] : [];
  const paid = r2(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const remaining = r2(total - paid);
  const cashPaid = r2(payments.filter((p) => p.kind === "cash").reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const over = remaining < 0 ? -remaining : 0;       // received over the total
  const keeping = keepExtra && over > 0;
  const change = keeping ? 0 : over;
  const changeOk = change === 0 || cashPaid >= change;
  // "Change the price": one line's price follows the money received, so all of it is the sale (no change, no extra).
  // It stays chosen: a new amount gives a new price (the last amount counts); never below the item's own price.
  // Not offered with promotions (the server works those out again) or food bills.
  const totalFor = (sub) => {
    const b0 = r2(sub - promoOff);
    const d0 = discMode === "percent" ? r2(b0 * Math.min(discValue, 100) / 100) : Math.min(discValue, b0);
    return r2(b0 - d0 + vatOf(addVat, r2(b0 - d0)) + fee);
  };
  const pctLeft = discMode === "percent" ? 1 - Math.min(discValue, 100) / 100 : 1;
  const factor = pctLeft * (1 + (addVat ? VAT_RATE : 0) / 100);
  const rl = extraMode === "price" && raised ? priceLines?.find((l) => l.key === raised.key) : null;
  const origSub = rl ? r2(subtotal - (rl.price - raised.from) * rl.qty) : subtotal;   // the bill with the item's own price
  const extraOver = rl ? Math.max(0, r2(paid - totalFor(origSub))) : over;               // received over that bill
  const priceFix = (() => {
    if (!priceLines || !onSetPrice || extraOver <= 0 || promoOff > 0 || factor <= 0) return null;
    const lines = priceLines.filter((l) => l.canChange && l.qty > 0);
    if (!lines.length) return { locked: true };
    const line = rl || lines.find((l) => l.qty === 1) || lines[0];
    const from = rl ? raised.from : line.price;
    return { line, from, to: r2(from + extraOver / factor / line.qty) };
  })();
  // while "Change the price" is chosen, the price follows the last amount entered
  useEffect(() => {
    if (!rl) return;
    const to = extraOver > 0 ? r2(raised.from + extraOver / factor / rl.qty) : raised.from;
    if (Math.abs(to - rl.price) > 0.00005) onSetPrice(raised.key, to === raised.from ? raised.prev : String(to));
  }, [extraOver, factor, rl?.price, extraMode]); // eslint-disable-line react-hooks/exhaustive-deps
  const chooseExtra = (mode) => {
    if (mode === extraMode) return;
    if (mode === "price") {
      if (!priceFix?.line) return;
      setRaised({ key: priceFix.line.key, prev: priceFix.line.own, from: priceFix.line.price });
      onSetPrice(priceFix.line.key, String(priceFix.to));
    } else if (raised) {
      onSetPrice(raised.key, raised.prev);   // back to the item's own price
      setRaised(null);
    }
    setExtraMode(mode);
  };
  // walk-in (no customer) paying less than the total: the part not paid is taken off as a discount (same rule as the
  // server), never below the purchase cost; with a customer it stays on their account
  const paidLess = !customer && paid > 0 && remaining > 0 ? Math.max(0, r2((base - disc) - (paid - fee) / (1 + (addVat ? VAT_RATE : 0) / 100))) : 0;
  const allDisc = r2(disc + paidLess);
  // discount limits count the typed discount and the part not paid together (as the server does)
  const discPct = base > 0 ? (allDisc / base) * 100 : 0;
  const tooHigh = rules.data && discPct > rules.data.maxPct + 0.0001 && !can("settings.edit");
  const needsApproval = rules.data && allDisc > 0 && discPct > rules.data.approvalPct + 0.0001 && !can("discounts.approve") && !approval;
  // never below the cost price: the server says which lines (or the discount / the amount paid) would sell below cost, without showing the cost
  const [costCheck, setCostCheck] = useState({ lines: [], bill: false });
  useEffect(() => {
    if (submit || !cart.length) return undefined;
    const timer = setTimeout(() => {
      apiRequest("/api/sales/price-check", { method: "POST", body: { items: saleItems(cart), customerId: customer?.id || null, discount: allDisc, pos: true } })
        .then(setCostCheck).catch(() => {});   // while typing: only the small warning; the pop-up opens on Confirm
    }, 400);
    return () => clearTimeout(timer);
  }, [allDisc, customer?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const belowCost = costCheck.lines.length > 0 || costCheck.bill;
  const [costAlert, setCostAlert] = useState(false);   // the "can't sell below cost" pop-up
  // the server refused the sale for the same reason (e.g. the price changed meanwhile): the pop-up too
  useEffect(() => { if (Object.values(sub.fieldErrors || {}).some((x) => x === "belowCost" || x === "paidBelowCost")) setCostAlert(true); }, [sub.fieldErrors]);
  // Confirm stays clickable when below cost: pressing it shows the pop-up again
  const canConfirm = cart.length > 0 && changeOk && (remaining <= 0 || customer || (paid > 0 && can("sales.discount"))) && !sub.busy && !tooHigh && !needsApproval && !needsPriceApproval;

  const METHODS = (methodsApi.data?.methods || []).map((pm) => ({ key: `pm-${pm.id}`, paymentMethodId: pm.id, kind: pm.kind, label: pm.label }));

  const addPayment = (mm) => setPayments((list) => {
    const due = r2(total - list.reduce((s, p) => s + (Number(p.amount) || 0), 0));
    const existing = list.find((p) => p.key === mm.key);
    if (existing) return list.map((p) => (p.key === mm.key ? { ...p, amount: String(r2((Number(p.amount) || 0) + Math.max(due, 0))), auto: true } : p));
    return [...list, { ...mm, amount: String(Math.max(due, 0)), auto: true }];
  });
  const setAmount = (key, v) => setPayments((list) => list.map((p) => (p.key === key ? { ...p, amount: v, auto: false } : p)));
  // Discount and VAT are separate from the money received: changing them never creates "extra" money or a price change.
  // An amount Faatix filled in follows the new total (the last filled-in row takes the difference); an amount the cashier
  // typed stays. "Change the price" is undone (the item gets its own price back) and the options start again.
  const adjustKey = `${discount}|${discMode}|${addVat}|${fee}`;
  const lastAdjust = useRef(adjustKey);
  useEffect(() => {
    if (lastAdjust.current === adjustKey) return;
    lastAdjust.current = adjustKey;
    const target = rl ? totalFor(origSub) : total;   // the bill with the item's own price
    if (raised) { onSetPrice(raised.key, raised.prev); setRaised(null); }
    if (extraMode !== "change") setExtraMode("change");
    setPayments((list) => {
      const i = list.map((p) => p.auto).lastIndexOf(true);
      if (i < 0) return list;
      const others = r2(list.reduce((sum, p, j) => (j === i ? sum : sum + (Number(p.amount) || 0)), 0));
      return list.map((p, j) => (j === i ? { ...p, amount: String(Math.max(0, r2(target - others))) } : p));
    });
  }, [adjustKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const remove = (key) => setPayments((list) => list.filter((p) => p.key !== key));

  const confirm = async () => {
    if (belowCost) { setCostAlert(true); return; }
    const body = {
      ...(submit ? {} : { items: saleItems(cart) }),
      customerId: customer?.id || null,
      discount: disc || 0,
      ...(approval ? { approvalToken: approval.token } : {}),
      ...(priceApproval ? { priceApprovalToken: priceApproval.token } : {}),
      vat: addVat,
      payments: payments.filter((p) => Number(p.amount) > 0).map((p) => ({ paymentMethodId: p.paymentMethodId, amount: Number(p.amount) })),
      ...(keeping ? { keepExtra: true, extraNote: extraNote.trim() || null } : {})
    };
    const result = await sub.run(() => (submit ? submit(body) : apiRequest("/api/sales", { method: "POST", body })));
    if (result) onDone(result);
  };

  return (
    <Modal title={t("ui.pos.payTitle")} onClose={() => { if (raised) onSetPrice(raised.key, raised.prev); onClose(); }} wide>
      {asking && <ManagerApproval onClose={() => setAsking(false)} onApproved={(a) => { setApproval(a); setAsking(false); }} />}
      {costAlert && (
        <BelowCostAlert onClose={() => setCostAlert(false)}
          names={(costCheck.lines.length ? costCheck.lines : Object.keys(sub.fieldErrors || {}).filter((k) => sub.fieldErrors[k] === "belowCost" && k.startsWith("items.")).map((k) => Number(k.split(".")[1])))
            .map((i) => cart[i]?.product.name).filter(Boolean)}
          bill={costCheck.bill || sub.fieldErrors?.discount === "belowCost" || sub.fieldErrors?.payments === "paidBelowCost"} paid={paidLess > 0 || sub.fieldErrors?.payments === "paidBelowCost"} />
      )}
      {askingPrice && <ManagerApproval what="price" onClose={() => setAskingPrice(false)} onApproved={(a) => { setPriceApproval(a); setAskingPrice(false); }} />}
      <div className="paybox">
        <div className="paybox__left">
          <dl className="paybox__sum">
            <div><dt>{t("ui.common.subtotal")}</dt><dd>{m(subtotal)}</dd></div>
            {priceBelowMin && (
              <div className="paybox__disc">
                <dt>{t("ui.pricing.belowMinTitle")}</dt>
                <dd>
                  {needsPriceApproval && <button type="button" className="btn btn--outline btn--sm" onClick={() => setAskingPrice(true)}><Icon name="lock" /><span>{t("ui.pricing.askApproval")}</span></button>}
                  {priceApproval && <small className="paybox__approved"><Icon name="check" /> {fill(t("ui.pricing.approvedBy"), { name: priceApproval.approver })}</small>}
                </dd>
              </div>
            )}
            {promoOff > 0 && <div className="paybox__promo"><dt>{t("ui.promo.promotions")}<small>{promoNames.join(", ")}</small></dt><dd>− {m(promoOff)}</dd></div>}
            <div className="paybox__disc">
              <dt>{t("ui.common.discount")}</dt>
              <dd>
                <span className={"disc-box" + (can("sales.discount") ? "" : " is-locked")}>
                  <input type="number" min="0" max={discMode === "percent" ? 100 : undefined} step={discMode === "percent" ? "1" : "0.01"} value={discount}
                    disabled={!can("sales.discount")} onChange={(e) => setDiscount(e.target.value)} aria-label={t("ui.common.discount")} />
                  <button type="button" disabled={!can("sales.discount")} onClick={() => setDiscMode((x) => (x === "percent" ? "amount" : "percent"))}
                    title={t(discMode === "percent" ? "ui.pos.discPercent" : "ui.pos.discAmount")}>
                    {discMode === "percent" ? <Icon name="percent" /> : "$"}
                  </button>
                </span>
                {!can("sales.discount") && <span className="paybox__lock" title={t("ui.pos.discountLocked")}><Icon name="lock" />{t("ui.pos.locked")}</span>}
                <strong className="paybox__disc-amt">{disc > 0 ? `− ${m(disc)}` : m(0)}</strong>
                {tooHigh && <small className="ff__error">{fill(t("ui.errors.discountTooHigh"), { max: rules.data.maxPct })}</small>}
                {needsApproval && <button type="button" className="btn btn--outline btn--sm" onClick={() => setAsking(true)}><Icon name="lock" /><span>{t("ui.promo.askApproval")}</span></button>}
                {approval && <small className="paybox__approved"><Icon name="check" /> {fill(t("ui.promo.approvedBy"), { name: approval.approver })}</small>}
              </dd>
            </div>
            <div className="paybox__vat">
              <dt>
                <label className="vat-switch">
                  <input type="checkbox" checked={addVat} onChange={(e) => setAddVat(e.target.checked)} />
                  {fill(t("ui.pos.addVat"), { rate: VAT_RATE })}
                </label>
              </dt>
              <dd>{addVat ? m(vat) : "—"}{addVat && <small className="paybox__vat-base">{fill(t("ui.pos.vatOf"), { rate: VAT_RATE, amount: m(r2(subtotal - disc)) })}</small>}</dd>
            </div>
            {fee > 0 && <div><dt>{feeLabel}</dt><dd>{m(fee)}</dd></div>}
            <div><dt>{t("ui.pos.totalDue")}</dt><dd>{m(total)}</dd></div>
            <div><dt>{t("ui.pos.totalPaid")}</dt><dd>{m(paid)}</dd></div>
            <div className="paybox__remaining">
              <dt>{keeping ? t("ui.pos.extraKept") : change > 0 ? t("ui.pos.changeDue") : t("ui.pos.remaining")}</dt>
              <dd className={keeping ? "is-ok" : change > 0 ? "is-change" : remaining > 0 ? "is-due" : "is-ok"}>{m(keeping ? over : change > 0 ? change : Math.max(remaining, 0))}</dd>
            </div>
          </dl>

          <p className="paybox__label">{t("ui.pos.addMethod")}</p>
          <div className="paybox__methods">
            {METHODS.map((mm) => (
              <button key={mm.key} type="button" onClick={() => addPayment(mm)}><span>{mm.label}</span></button>
            ))}
            {methodsApi.data && METHODS.length === 0 && <p className="dash-empty">{t("ui.pos.noMethods")}</p>}
          </div>
        </div>

        <div className="paybox__right">
          <h3>{t("ui.pos.applied")}</h3>
          {payments.length === 0 ? <p className="dash-empty">{t("ui.pos.noApplied")}</p> : (
            <ul className="paybox__applied">
              {payments.map((p) => (
                <li key={p.key}>
                  <span className="paybox__applied-name">{p.label}</span>
                  <input className="input input--sm" type="number" min="0" step="any" value={p.amount} onChange={(e) => setAmount(p.key, e.target.value)} aria-label={p.label} />
                  <button type="button" className="icon-btn" onClick={() => remove(p.key)} aria-label={t("ui.common.remove")}><Icon name="x" /></button>
                </li>
              ))}
            </ul>
          )}

          {remaining > 0 && (customer
            ? <p className="paybox__note"><Icon name="info" />{fill(t("ui.pos.restOnCredit"), { name: customer.name })}</p>
            // walk-in: the part not paid becomes a discount (only staff who can give discounts), never below the purchase cost
            : paidLess > 0 && (can("sales.discount")
              ? <p className="paybox__note"><Icon name="info" />{fill(t("ui.pricing.paidLessNote"), { amount: m(remaining) })}</p>
              : <p className="paybox__note is-warn"><Icon name="alert" />{t("ui.errors.paidLessForbidden")}</p>))}
          {extraOver > 0 && (
            <fieldset className="paybox__extra">
              <legend>{fill(t("ui.pos.extraTitle"), { amount: m(extraOver) })}</legend>
              <label className={"paybox__opt" + (extraMode === "change" ? " is-on" : "")}>
                <input type="radio" name="extra" checked={extraMode === "change"} onChange={() => chooseExtra("change")} />
                <span><strong>{t("ui.pos.returnChange")}</strong><small>{fill(t("ui.pos.returnChangeHelp"), { amount: m(extraOver) })}</small></span>
              </label>
              <label className={"paybox__opt" + (keepExtra ? " is-on" : "")}>
                <input type="radio" name="extra" checked={keepExtra} onChange={() => chooseExtra("keep")} />
                <span><strong>{t("ui.pos.keepExtra")}</strong><small>{fill(t("ui.pos.keepExtraHelp"), { amount: m(extraOver) })}</small></span>
              </label>
              {priceFix && (
                <label className={"paybox__opt" + (priceFix.locked ? " is-locked" : extraMode === "price" ? " is-on" : "")}>
                  <input type="radio" name="extra" checked={extraMode === "price"} disabled={priceFix.locked} onChange={() => chooseExtra("price")} />
                  <span><strong>{t("ui.pos.sellFull")}{priceFix.locked && <Icon name="lock" />}</strong>
                    <small>{priceFix.locked ? t("ui.pos.sellFullLocked") : fill(t("ui.pos.sellFullHelp"), { name: priceFix.line.name, price: m(priceFix.to), amount: m(paid) })}</small></span>
                </label>
              )}
              {keepExtra && <input className="input input--sm" value={extraNote} maxLength={160} onChange={(e) => setExtraNote(e.target.value)} placeholder={t("ui.pos.extraNotePh")} aria-label={t("ui.pos.extraNote")} />}
            </fieldset>
          )}
          {!changeOk && <p className="paybox__note is-warn"><Icon name="alert" />{t("ui.errors.changeNeedsCash")}</p>}
          {costCheck.lines.length > 0 && <p className="paybox__note is-warn" role="alert"><Icon name="alert" />{fill(t("ui.pricing.belowCostLines"), { names: costCheck.lines.map((i) => cart[i]?.product.name).filter(Boolean).join(", ") })}</p>}
          {costCheck.bill && <p className="paybox__note is-warn" role="alert"><Icon name="alert" />{t("ui.pricing.belowCostBill")}</p>}
          {sub.formError && sub.formError.code !== "validation" && <p className="form-status form-status--error" role="alert">{errText(sub.formError)}</p>}
          {sub.formError?.code === "validation" && <FormError error={sub.formError} />}

          <button type="button" className="paybox__confirm" disabled={!canConfirm} onClick={confirm} data-shortcut-save>
            <span>{sub.busy ? t("ui.common.saving") : t("ui.pos.confirm")}</span><Icon name="check" />
          </button>
        </div>
      </div>
    </Modal>
  );
}

/*
 * Between Confirm order and Sale completed (no customer account on the sale): the walk-in customer's phone and name, both
 * optional. Saved on the sale and the receipt, and listed under Customers → Walk-in customers. Skip goes on without them.
 */
function WalkInStep({ value, onChange, busy, error, onSkip, onSave, onClose }) {
  const { t } = useLanguage();
  const filled = value.name.trim() || value.phone.trim();
  return (
    <Modal title={t("ui.history.walkInStep")} onClose={onClose}>
      <form className="walkin-step" onSubmit={(e) => { e.preventDefault(); if (filled) onSave(); else onSkip(); }}>
        <div className="form-grid form-grid--2">
          <Field label={`${t("ui.history.walkInPhone")} ${t("ui.common.optional")}`}>
            <input className="input" type="tel" inputMode="tel" autoFocus value={value.phone} maxLength={30} placeholder="+252 …"
              onChange={(e) => onChange((w) => ({ ...w, phone: e.target.value }))} />
          </Field>
          <Field label={`${t("ui.history.walkInName")} ${t("ui.common.optional")}`}>
            <input className="input" value={value.name} maxLength={120} placeholder={t("ui.history.walkInName")}
              onChange={(e) => onChange((w) => ({ ...w, name: e.target.value }))} />
          </Field>
        </div>
        <FormError error={error} />
        <div className="form-actions">
          <button type="button" className="btn btn--outline" onClick={onSkip} disabled={busy}>{t("ui.history.walkInSkip")}</button>
          <button type="submit" className="btn btn--primary" disabled={busy || !filled}><Icon name="check" /><span>{t("ui.history.walkInSave")}</span></button>
        </div>
      </form>
    </Modal>
  );
}

/* Compact card shown for a few seconds after a scan: photo, name, price, stock, codes, in-cart count. */
function ScannedItem({ product: p, inCart, onAdd, onClose }) {
  const { t } = useLanguage();
  const m = useMoney();
  const codes = [p.barcode, p.sku, p.category, p.brand].filter(Boolean).join(" · ");
  return (
    <article className="scan-mini" aria-live="polite">
      <span className="scan-mini__img">{p.imagePath ? <img src={fileUrl(p.imagePath)} alt="" /> : <Icon name="package" />}</span>
      <div className="scan-mini__body">
        <small className="scan-mini__label">{t("ui.pos.scanned")}</small>
        <strong className="scan-mini__name">{p.name}</strong>
        {codes && <small className="scan-mini__codes">{codes}</small>}
      </div>
      <div className="scan-mini__price">
        <strong>{m(p.sellingPrice)}<small> / {p.unit}</small></strong>
        {p.wholesalePrice !== null && <small>{t("ui.products.wholesalePrice")}: {m(p.wholesalePrice)}</small>}
      </div>
      <div className="scan-mini__side">
        <span className={"stock-pill" + (p.stock <= 0 ? " is-out" : p.stock <= p.minStock ? " is-low" : "")}>
          {p.stock <= 0 ? t("ui.pos.outOfStock") : fill(t("ui.pos.inStock"), { qty: qty(p.stock) })}
        </span>
        {inCart > 0 && <span className="scan-mini__incart"><Icon name="check" />{fill(t("ui.pos.inCart"), { qty: qty(inCart) })}</span>}
      </div>
      <button type="button" className="btn btn--outline btn--sm" disabled={p.stock <= inCart} onClick={onAdd}><Icon name="plus" /><span>{t("ui.pos.addAnother")}</span></button>
      <button type="button" className="icon-btn" onClick={onClose} aria-label={t("ui.common.close")}><Icon name="x" /></button>
    </article>
  );
}

function History() {
  const { t, lang } = useLanguage();
  const [range, setRange] = useState({ from: daysAgo(6), to: isoDate(new Date()) });
  const [q, setQ] = useState("");
  const list = useApi(`/api/sales?${new URLSearchParams({ ...range, q })}`);
  const rows = list.data?.sales || [];
  return (
    <>
      <div className="toolbar"><DateRange value={range} onChange={setRange} /><SearchBox value={q} onChange={setQ} placeholder={t("ui.pos.historySearchPh")} /></div>
      {list.loading && !list.data ? <Loading /> : rows.length === 0 ? <EmptyState icon="cart" text={t("ui.common.noResults")} /> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>{t("ui.pos.receiptNo")}</th><th>{t("ui.common.date")}</th><th>{t("ui.common.customer")}</th><th>{t("ui.pos.cashier")}</th><th>{t("ui.common.method")}</th><th className="num">{t("ui.common.total")}</th><th>{t("ui.common.status")}</th></tr></thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <td><Link to={`/app/sales/${s.id}`}>{s.number}</Link></td>
                  <td>{date(s.at, lang, true)}</td>
                  <td>{s.customer || (s.walkIn ? <>{[s.walkIn.name, s.walkIn.phone].filter(Boolean).join(" · ")} <span className="track-tag">{t("ui.history.walkInTag")}</span></> : "—")}</td>
                  <td>{s.cashier}</td>
                  <td>{t(`ui.methods.${s.method}`)}</td>
                  <td className="num"><Money value={s.total} /></td>
                  <td><StatusBadge status={s.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/**
 * Pop-up: nothing can be sold below its cost price. names: the products priced below cost; bill: the discount takes the
 * bill below the cost of its goods. The cost itself is never shown.
 */
export function BelowCostAlert({ names = [], bill = false, paid = false, onClose }) {
  const { t } = useLanguage();
  return (
    <Modal title={t("ui.pricing.belowCostTitle")} onClose={onClose}>
      <div className="cost-alert" role="alertdialog">
        <span className="cost-alert__icon"><Icon name="alert" /></span>
        <p className="cost-alert__rule">{t("ui.pricing.belowCostRule")}</p>
        {names.length > 0 && <p className="cost-alert__what">{fill(t("ui.pricing.belowCostLines"), { names: names.join(", ") })}</p>}
        {bill && <p className="cost-alert__what">{t(paid ? "ui.pricing.paidBelowCost" : "ui.pricing.belowCostBill")}</p>}
        <div className="form-actions"><button type="button" className="btn btn--primary" onClick={onClose} autoFocus>{t("ui.pricing.belowCostFix")}</button></div>
      </div>
    </Modal>
  );
}

/**
 * A manager types their username and password to approve one discount above the approval level,
 * (what = "price") prices below the minimum selling price, or (what = "invoiceEdit") changes to an invoice.
 */
export function ManagerApproval({ what = "discount", onClose, onApproved }) {
  const { t } = useLanguage();
  const [f, setF] = useState({ username: "", password: "" });
  const sub = useSubmit();
  const save = async (e) => { e.preventDefault(); const r = await sub.run(() => apiRequest("/api/promotions/approval", { method: "POST", body: { ...f, what } })); if (r) onApproved(r); };
  // what: discount | price | invoiceEdit — each its own title and explanation
  const ns = { price: "ui.pricing", invoiceEdit: "ui.invEdit" }[what] || "ui.promo";
  return (
    <Modal title={t(what === "invoiceEdit" ? "ui.invEdit.approve" : `${ns}.askApproval`)} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <p className="modal__help">{t(`${ns}.approvalHelp`)}</p>
        <Field label={t("ui.promo.managerUser")} error={sub.fieldErrors.username}><input className="input" autoComplete="off" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></Field>
        <Field label={t("ui.promo.managerPassword")} error={sub.fieldErrors.password}><input className="input" type="password" autoComplete="off" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
        <FormError error={sub.formError} />
        <div className="form-actions"><button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button><button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.promo.approve")}</button></div>
      </form>
    </Modal>
  );
}
