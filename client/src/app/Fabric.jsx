import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { apiRequest } from "../services/api.js";
import { PageHeader, Tabs, useApi, usePerm, useSubmit, useMoney, useErrorText, Modal, Field, FormError, EmptyState, Loading, SearchBox, PaymentFields, DateRange, daysAgo, isoDate } from "./ui.jsx";
import { date, fill, qty } from "./format.js";
import { useAuth } from "../auth/AuthContext.jsx";

/*
 * Fabric businesses:
 *   <RollEntry>    rolls coming in (product form, purchase receipt, stock in): number of rolls × yards in each roll
 * Rolls have no number for the shop and nobody chooses one: sales and transfers are lengths in yards, and the server
 * (lib/rolls.js) cuts them from whichever rolls have it.
 *   RollsPage      every roll, what is left on it and its history; waste, damage, re-measuring, inspection of returns
 *   TailoringPage  tailoring orders: measurements, design, fabric (bought here or the customer's own), stages, payments
 * Lengths are typed and shown in yards first (meters can still be chosen); stock is kept in meters; 1 yd = 0.9144 m (the server converts exactly, lib/rolls.js).
 */
export const isRoll = (p) => p?.tracking === "roll";
export const YARD = 0.9144;
const q4 = (v) => Math.round(Number(v) * 10000) / 10000;
export const toMeters = (v, unit) => (unit === "yard" ? q4(Number(v) * YARD) : q4(Number(v)));
export const toYards = (m) => q4(Number(m) / YARD);
/** yards as people read them: 3 decimals (stock is kept in meters, so 50 yd typed in comes back as exactly 50) */
export const yd = (m) => Math.round((Number(m || 0) / YARD) * 1000) / 1000;
/** "49.213 yd" */
export const yardText = (m) => `${qty(yd(m))} yd`;
/** a cost or price per meter → per yard */
export const perYard = (v) => q4(Number(v || 0) * YARD);
/** any product's stock quantity as it is shown: rolls in yards, everything else in its own unit */
export const stockNumber = (p, v) => (isRoll(p) ? yd(v) : Number(v));
export const stockUnit = (p) => (isRoll(p) ? "yd" : p?.unit || "");
export const stockText = (p, v) => `${qty(stockNumber(p, v))} ${stockUnit(p)}`.trim();
/* a typed length this close to what is there (half a millimeter) means all of it — the same rule as the server (snapLength) */
const SAME = 0.00051;
/** what can be sold of a fabric at the selling location (meters): not pieces waiting for inspection or lengths held for orders */
export const freeOf = (p) => Number(p?.sellable ?? p?.stock ?? 0);
/**
 * Carts and invoices saved as drafts before lines were plain yards: a line that named a roll (or was in meters / whole
 * rolls) becomes yards, and lines of the same fabric become one. priceOf(product) = the price per yard for a changed line.
 */
export function plainYards(lines, priceOf = () => undefined) {
  const out = [];
  for (const l of lines) {
    if (!isRoll(l.product) || l.locked) { out.push(l); continue; }
    const { rollId, roll, ...rest } = l;
    const yards = l.unit === "yard" ? Number(l.qty) || 0 : toYards((Number(l.qty) || 0) * (l.unit === "roll" ? roll?.remaining || 0 : 1));
    const same = out.find((x) => x.product.id === l.product.id && !x.locked);
    if (same) same.qty = q4(Number(same.qty) + yards);
    else out.push({ ...rest, unit: "yard", qty: l.qty === "" ? "" : yards, price: l.unit === "yard" ? l.price : priceOf(l.product) });
  }
  return out;
}
/** what can be cut from a roll: its length less what is held for an order */
export const rollAvailable = (r) => q4((r?.remaining || 0) - (r?.reserved || 0));
/**
 * Price of one unit sold (a meter, a yard or the whole roll) — the same rules as the server (routes/sales.js fabricPrice):
 * a roll's own price wins; otherwise the meter / yard / whole-roll prices (wholesale ones on the wholesale price list).
 */
export function fabricPrice(p, roll, unit, priceList = "retail") {
  const wholesale = priceList === "wholesale";
  const override = roll?.priceOverride ?? null;
  const meter = override ?? (wholesale ? p.wholesalePrice ?? p.sellingPrice : p.sellingPrice);
  if (unit === "roll") return q4((override ?? (wholesale ? meter : p.rollRate ?? meter)) * (roll?.remaining || 0));
  if (unit === "yard") return (override === null ? (wholesale ? p.wholesaleYardPrice : p.yardPrice) : null) ?? q4(meter * YARD);
  return meter;
}

/* ===================== Rolls coming in ===================== */
/**
 * value: { unit: "meter" | "yard", groups: [{ n, len }], rolls } — n rolls of the same length; rolls is one entry per roll,
 * as the API takes them. unitFixed: the unit comes from the line (an older purchase order in meters).
 * single (product form): one group only; elsewhere a delivery can have rolls of another length on the next line.
 */
const MAX_ROLLS = 200;
const rollsOf = (groups) => groups.flatMap((g) => {
  if (String(g.n).trim() === "" && String(g.len).trim() === "") return [];
  const n = String(g.n).trim() === "" ? 1 : Math.floor(Number(g.n));
  if (!(n > 0) || !(Number(g.len) > 0)) return [{ declared: "", verified: "" }];   // unfinished: the server asks for it
  return Array.from({ length: Math.min(MAX_ROLLS, n) }, () => ({ declared: g.len, verified: g.len }));
});
/* a value saved before groups (drafts): rolls of the same length together */
const groupsOf = (v) => {
  if (v?.groups?.length) return v.groups;
  const by = new Map();
  for (const r of v?.rolls || []) { const len = String(r.verified || r.declared || ""); by.set(len, (by.get(len) || 0) + 1); }
  return by.size ? [...by].map(([len, n]) => ({ n: String(n), len })) : [{ n: "", len: "" }];
};
export function RollEntry({ value, onChange, unitFixed = null, errors = {}, field = "rolls", single = false }) {
  const { t } = useLanguage();
  const unit = unitFixed || "yard";
  const u = unit === "yard" ? "yd" : "m";
  // a draft typed in meters: its lengths are turned into yards
  const groups = !unitFixed && value?.unit === "meter" ? groupsOf(value).map((g) => ({ ...g, len: g.len === "" ? "" : String(yd(g.len)) })) : groupsOf(value);
  const change = (next) => onChange({ unit, groups: next, rolls: rollsOf(next) });
  const set = (i, k, v) => change(groups.map((g, j) => (j === i ? { ...g, [k]: v } : g)));
  const setCount = (i, v) => set(i, "n", v === "" ? "" : String(Math.min(MAX_ROLLS, Math.max(0, Math.floor(Number(v) || 0)))));
  const rolls = rollsOf(groups);
  const total = q4(rolls.reduce((s, r) => s + (Number(r.verified) || 0), 0));
  const err = errors[field] || Object.entries(errors).find(([k]) => k.startsWith(`${field}.`))?.[1];
  const countLabel = t("ui.fabric.count");
  const lenLabel = t(unit === "yard" ? "ui.fabric.yardsEach" : "ui.fabric.metersEach");
  return (
    <div className="roll-entry">
      {groups.map((g, i) => (
        <div key={i} className="roll-entry__row">
          <label><span>{countLabel}</span>
            <input className={"input" + (err && !(Number(g.n) > 0) ? " has-error" : "")} type="number" min="1" max={MAX_ROLLS} step="1" inputMode="numeric" value={g.n} onChange={(e) => setCount(i, e.target.value)} placeholder="0" aria-label={countLabel} /></label>
          <span className="roll-entry__x" aria-hidden="true">×</span>
          <label><span>{lenLabel}</span>
            <input className={"input" + (err && !(Number(g.len) > 0) ? " has-error" : "")} type="number" min="0" step="any" inputMode="decimal" value={g.len} onChange={(e) => set(i, "len", e.target.value)} placeholder="0" aria-label={lenLabel} /></label>
          {groups.length > 1 && <button type="button" className="icon-btn" onClick={() => change(groups.filter((_, j) => j !== i))} aria-label={t("ui.common.remove")}><Icon name="x" /></button>}
        </div>
      ))}
      <div className="roll-entry__foot">
        {!single && total > 0 && <button type="button" className="link-btn" onClick={() => change([...groups, { n: "", len: "" }])}><Icon name="plus" /> {t("ui.fabric.otherLength")}</button>}
        {total > 0 && <span className="muted">{fill(t("ui.fabric.rollsCount"), { n: rolls.length })} · <strong>{qty(total)} {u}</strong></span>}
      </div>
      {err && <span className="ff__error">{t(`ui.errors.${err}`)}</span>}
    </div>
  );
}
/** RollEntry value → what the API takes */
export const rollsPayload = (v) => (v?.rolls || []).map((r) => { const len = Number(r.verified || r.declared) || 0; return { declared: len || null, verified: len }; });
/** verified meters in a RollEntry value */
export const rollsVerified = (v) => q4((v?.rolls || []).reduce((s, r) => s + toMeters(Number(r.verified || r.declared) || 0, v.unit), 0));
export const rollsDeclared = (v) => q4((v?.rolls || []).reduce((s, r) => s + (Number(r.declared || r.verified) || 0), 0));

/* ===================== Rolls page ===================== */
const STATUSES = ["available", "pending_inspection", "finished", "damaged", "returned_supplier"];

export function RollsPage() {
  const { t } = useLanguage();
  const can = usePerm();
  const tabs = [
    { id: "rolls", icon: "roll", label: t("ui.fabric.tabRolls") },
    can("stock.adjust") && { id: "count", icon: "ruler", label: t("ui.fabric.tabCount") },
    can("reports.view") && { id: "report", icon: "file-chart", label: t("ui.fabric.tabReport") }
  ].filter(Boolean);
  const [tab, setTab] = useState("rolls");
  return (
    <div className="page">
      <PageHeader icon="roll" title={t("app.modules.rolls")} actions={can("stock.add") && <Link className="btn btn--primary" to="/app/m/stock?tab=add"><Icon name="plus" /><span>{t("ui.fabric.receiveRolls")}</span></Link>} />
      <p className="page-help"><Icon name="info" /> {t("ui.fabric.help")}</p>
      {tabs.length > 1 && <Tabs tabs={tabs} value={tab} onChange={setTab} />}
      {tab === "rolls" && <RollList />}
      {tab === "count" && <CountSheet />}
      {tab === "report" && <FabricReport />}
    </div>
  );
}

const VIEWS = ["in_stock", "reserved"];

function RollList() {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [q, setQ] = useState("");
  const [view, setView] = useState("in_stock");
  const [productId, setProductId] = useState("");
  const query = VIEWS.includes(view) && view !== "in_stock" ? { [view]: "1", status: "in_stock" } : { status: view };
  const list = useApi(`/api/rolls?${new URLSearchParams({ q, productId, ...query })}`);
  const [open, setOpen] = useState(null);
  const rows = list.data?.rolls || [];
  const totals = list.data?.products || [];
  return (
    <>
      {totals.length > 0 && (
        <div className="roll-totals">
          {totals.map((x) => (
            <button key={x.productId} type="button" className={"roll-total" + (String(x.productId) === productId ? " is-on" : "")} onClick={() => setProductId(String(x.productId) === productId ? "" : String(x.productId))}>
              <strong>{x.product}</strong>
              <span>{fill(t("ui.fabric.rollsCount"), { n: x.rolls })} · {yardText(x.meters)}</span>
              {x.pending > 0 && <small className="roll-status is-pending_inspection">{fill(t("ui.fabric.pendingM"), { m: qty(yd(x.pending)) })}</small>}
            </button>
          ))}
        </div>
      )}
      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} placeholder={t("ui.fabric.searchPh")} />
        <select className="input input--auto" value={view} onChange={(e) => setView(e.target.value)} aria-label={t("ui.common.status")}>
          {VIEWS.map((v) => <option key={v} value={v}>{t(`ui.fabric.views.${v}`)}</option>)}
          <option value="">{t("ui.common.all")}</option>
          {STATUSES.map((s) => <option key={s} value={s}>{t(`ui.fabric.status.${s}`)}</option>)}
        </select>
      </div>
      {list.loading && !list.data ? <Loading /> : rows.length === 0 ? <EmptyState icon="roll" text={t("ui.fabric.noRolls")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.common.product")}</th><th className="num">{t("ui.fabric.rollLength")}</th><th className="num">{t("ui.fabric.metersSold")}</th><th className="num">{t("ui.fabric.remaining")}</th>
            <th className="num">{t("ui.fabric.costPerMeter")}</th><th>{t("ui.stock.location")}</th><th>{t("ui.common.status")}</th><th>{t("ui.fabric.receivedOn")}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className="is-clickable" onClick={() => setOpen(r.id)}>
              <td><strong>{r.product}</strong>{r.supplier && <small className="cell-sub">{r.supplier}{r.purchaseNo ? ` · ${r.purchaseNo}` : ""}</small>}</td>
              <td className="num">{yardText(r.verified)}</td>
              <td className="num">{r.sold > 0 ? yardText(r.sold) : "—"}</td>
              <td className="num"><strong>{yardText(r.remaining)}</strong>
                {r.reserved > 0 && <small className="cell-sub roll-badge">{fill(t("ui.fabric.heldM"), { m: qty(yd(r.reserved)) })}</small>}</td>
              <td className="num">{r.costPerMeter === null || r.costPerMeter === undefined ? "—" : m(perYard(r.costPerMeter))}</td>
              <td>{r.location || "—"}{r.branch && r.branch !== r.location && <small className="cell-sub">{r.branch}</small>}</td>
              <td><span className={`roll-status is-${r.status}`}>{t(`ui.fabric.status.${r.status}`)}</span></td>
              <td>{date(r.receivedAt, lang)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {open && <RollDetail id={open} onClose={() => setOpen(null)} onChanged={() => list.reload()} />}
    </>
  );
}

/* Stocktaking a location: every roll there, measured length typed in; only differences are saved (count corrections). */
function CountSheet() {
  const { t } = useLanguage();
  const locations = useApi("/api/stock/locations");
  const [locationId, setLocationId] = useState("");
  const [unit, setUnit] = useState("yard");
  const list = useApi(locationId ? `/api/rolls?${new URLSearchParams({ locationId, status: "available" })}` : null);
  const [counts, setCounts] = useState({});
  const [done, setDone] = useState(null);
  const sub = useSubmit();
  const rows = list.data?.rolls || [];
  const diffs = rows.filter((r) => counts[r.id] !== undefined && counts[r.id] !== "" && Math.abs(toMeters(counts[r.id], unit) - r.remaining) > SAME);
  const save = async () => {
    const r = await sub.run(() => apiRequest("/api/rolls/count", { method: "POST", body: { locationId: Number(locationId), lengthUnit: unit, counts: diffs.map((x) => ({ rollId: x.id, length: counts[x.id] })) } }));
    if (r) { setDone(r); setCounts({}); list.reload(); }
  };
  return (
    <section className="form-grid">
      <p className="muted">{t("ui.fabric.countHelp")}</p>
      <div className="toolbar">
        <select className="input input--auto" value={locationId} onChange={(e) => { setLocationId(e.target.value); setCounts({}); setDone(null); }} aria-label={t("ui.stock.location")}>
          <option value="">{t("ui.fabric.chooseLocation")}</option>
          {(locations.data?.locations || []).filter((l) => l.isActive && l.own !== false).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <div className="seg seg--sm">{["yard", "meter"].map((x) => <button key={x} type="button" aria-pressed={unit === x} onClick={() => setUnit(x)}>{t(`ui.fabric.unitsLong.${x}`)}</button>)}</div>
      </div>
      {done && <p className="form-status form-status--success">{fill(t("ui.fabric.countSaved"), { n: done.changed, m: qty(yd(done.difference)) })}</p>}
      {locationId && (list.loading && !list.data ? <Loading /> : rows.length === 0 ? <EmptyState icon="roll" text={t("ui.fabric.noRolls")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.common.product")}</th><th className="num">{t("ui.fabric.onRecord")}</th><th className="num">{t("ui.fabric.measuredLength")} ({unit === "yard" ? "yd" : "m"})</th><th className="num">{t("ui.fabric.difference")}</th></tr></thead>
          <tbody>{rows.map((r) => {
            const v = counts[r.id];
            const raw = v === undefined || v === "" ? null : q4(toMeters(v, unit) - r.remaining);
            const diff = raw !== null && Math.abs(raw) <= SAME ? 0 : raw;
            return (
              <tr key={r.id}>
                <td><strong>{r.product}</strong></td>
                <td className="num">{qty(unit === "yard" ? yd(r.remaining) : r.remaining)}</td>
                <td className="num"><input className="input input--sm input--num" type="number" min="0" step="any" value={v ?? ""} onChange={(e) => setCounts({ ...counts, [r.id]: e.target.value })} aria-label={`${t("ui.fabric.measuredLength")} ${r.product}`} /></td>
                <td className={"num" + (diff < 0 ? " is-neg" : diff > 0 ? " is-pos" : "")}>{diff === null ? "—" : `${diff > 0 ? "+" : ""}${unit === "yard" ? yardText(diff) : `${qty(diff)} m`}`}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
      ))}
      <FormError error={sub.formError} />
      {locationId && rows.length > 0 && <div className="form-actions"><button type="button" className="btn btn--primary" disabled={!diffs.length || sub.busy} onClick={save}>{fill(t("ui.fabric.saveCount"), { n: diffs.length })}</button></div>}
    </section>
  );
}

/* Profit by supplier and by roll (each roll's own cost), and supplier shortages against declared lengths. */
function FabricReport() {
  const { t } = useLanguage();
  const m = useMoney();
  const [range, setRange] = useState({ from: daysAgo(29), to: isoDate(new Date()) });
  const r = useApi(`/api/rolls/report?${new URLSearchParams(range)}`);
  const d = r.data;
  const pct = (x) => (x === null ? "—" : `${x}%`);
  return (
    <section className="form-grid">
      <div className="toolbar"><DateRange value={range} onChange={setRange} /></div>
      {!d ? <Loading /> : (
        <>
          <h3 className="panel-card__title"><Icon name="store" />{t("ui.fabric.bySupplier")}</h3>
          {!d.bySupplier.length ? <p className="muted">{t("ui.fabric.noSales")}</p> : (
            <div className="table-wrap"><table className="table table--compact">
              <thead><tr><th>{t("ui.common.supplier")}</th><th className="num">{t("ui.fabric.metersSold")}</th><th className="num">{t("ui.fabric.revenue")}</th><th className="num">{t("ui.fabric.cost")}</th><th className="num">{t("ui.fabric.profit")}</th><th className="num">{t("ui.fabric.margin")}</th></tr></thead>
              <tbody>{d.bySupplier.map((x) => <tr key={x.supplierId || 0}><td>{x.supplier || t("ui.fabric.noSupplier")}</td><td className="num">{yardText(x.meters)}</td><td className="num">{m(x.revenue)}</td><td className="num">{m(x.cost)}</td><td className="num"><strong>{m(x.profit)}</strong></td><td className="num">{pct(x.margin)}</td></tr>)}</tbody>
            </table></div>
          )}
          <h3 className="panel-card__title"><Icon name="roll" />{t("ui.fabric.byFabric")}</h3>
          {!d.byProduct.length ? <p className="muted">{t("ui.fabric.noSales")}</p> : (
            <div className="table-wrap"><table className="table table--compact">
              <thead><tr><th>{t("ui.common.product")}</th><th className="num">{t("ui.fabric.metersSold")}</th><th className="num">{t("ui.fabric.revenue")}</th><th className="num">{t("ui.fabric.cost")}</th><th className="num">{t("ui.fabric.profit")}</th><th className="num">{t("ui.fabric.margin")}</th></tr></thead>
              <tbody>{d.byProduct.map((x) => <tr key={x.productId}><td><strong>{x.product}</strong></td><td className="num">{yardText(x.meters)}</td><td className="num">{m(x.revenue)}</td><td className="num">{m(x.cost)}</td><td className="num"><strong>{m(x.profit)}</strong></td><td className="num">{pct(x.margin)}</td></tr>)}</tbody>
            </table></div>
          )}
          {/* only rolls received before with a shorter length than the supplier declared */}
          {d.shortages.length > 0 && <h3 className="panel-card__title"><Icon name="alert" />{t("ui.fabric.shortages")}</h3>}
          {d.shortages.length > 0 && (
            <div className="table-wrap"><table className="table table--compact">
              <thead><tr><th>{t("ui.common.supplier")}</th><th className="num">{t("ui.fabric.rollsShort")}</th><th className="num">{t("ui.fabric.declared")}</th><th className="num">{t("ui.fabric.verified")}</th><th className="num">{t("ui.fabric.shortage")}</th><th className="num">{t("ui.fabric.claimValue")}</th></tr></thead>
              <tbody>{d.shortages.map((x) => <tr key={x.supplierId || 0}><td>{x.supplier || t("ui.fabric.noSupplier")}</td><td className="num">{x.rolls}</td><td className="num">{yardText(x.declared)}</td><td className="num">{yardText(x.verified)}</td><td className="num is-neg">{yardText(x.shortage)}<small className="cell-sub">{qty(x.shortage)} m</small></td><td className="num"><strong>{m(x.value)}</strong></td></tr>)}</tbody>
            </table></div>
          )}
        </>
      )}
    </section>
  );
}

const KINDS = ["waste", "damaged", "measured", "found"];

function RollDetail({ id, onClose, onChanged }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const can = usePerm();
  const errText = useErrorText();
  const d = useApi(`/api/rolls/${id}`);
  const r = d.data?.roll;
  const [f, setF] = useState({ kind: "waste", length: "", lengthUnit: "yard", reason: "", notes: "" });
  const [note, setNote] = useState("");
  const sub = useSubmit();
  const [hold, setHold] = useState({ length: "", lengthUnit: "yard", for: "" });
  const after = (ok) => { if (ok) { d.reload(); onChanged(); setF((x) => ({ ...x, length: "", reason: "", notes: "" })); setNote(""); setHold({ length: "", lengthUnit: "yard", for: "" }); } return ok; };
  const reserve = (e) => { e.preventDefault(); sub.run(() => apiRequest(`/api/rolls/${id}/reserve`, { method: "POST", body: hold })).then(after); };
  const release = () => sub.run(() => apiRequest(`/api/rolls/${id}/release`, { method: "POST", body: {} })).then(after);
  const adjust = (e) => { e.preventDefault(); sub.run(() => apiRequest(`/api/rolls/${id}/adjust`, { method: "POST", body: f })).then(after); };
  const inspect = (result) => sub.run(() => apiRequest(`/api/rolls/${id}/inspect`, { method: "POST", body: { result, notes: note } })).then(after);
  const preview = r && f.length !== "" && Number(f.length) >= 0 ? (() => {
    const typed = toMeters(Number(f.length), f.lengthUnit);
    const len = f.kind !== "found" && Math.abs(typed - r.remaining) <= SAME ? r.remaining : typed;
    return f.kind === "measured" ? len : f.kind === "found" ? q4(r.remaining + len) : q4(r.remaining - len);
  })() : null;
  return (
    <Modal title={r ? r.product : t("ui.common.loading")} onClose={onClose} wide>
      {!r ? <Loading /> : (
        <div className="form-grid">
          <dl className="adj-preview">
            <div className="is-total"><dt>{t("ui.fabric.remaining")}</dt><dd>{yardText(r.remaining)}<small className="cell-sub">{qty(r.remaining)} m</small></dd></div>
            <div><dt>{t("ui.fabric.rollLength")}</dt><dd>{yardText(r.verified)}</dd></div>
            <div><dt>{t("ui.fabric.metersSold")}</dt><dd>{r.sold > 0 ? yardText(r.sold) : "—"}</dd></div>
            {r.shortage > 0 && <div><dt>{t("ui.fabric.declared")}</dt><dd>{yardText(r.declared)}<small className="cell-sub is-neg">−{yardText(r.shortage)}</small></dd></div>}
            {r.costPerMeter !== null && r.costPerMeter !== undefined && <div><dt>{t("ui.fabric.costPerMeter")}</dt><dd>{m(perYard(r.costPerMeter))}</dd></div>}
            <div><dt>{t("ui.stock.location")}</dt><dd>{r.location || "—"}{r.branch && r.branch !== r.location && <small className="cell-sub">{r.branch}</small>}</dd></div>
            <div><dt>{t("ui.common.status")}</dt><dd><span className={`roll-status is-${r.status}`}>{t(`ui.fabric.status.${r.status}`)}</span></dd></div>
          </dl>
          {(r.supplier || r.purchaseNo) && <p className="muted">{[r.supplier, r.purchaseNo, date(r.receivedAt, lang)].filter(Boolean).join(" · ")}</p>}
          {r.reserved > 0 && (
            <div className="roll-facts">
              <span className="roll-badge">{fill(t("ui.fabric.reservedFor"), { m: qty(yd(r.reserved)), who: r.reservedFor || "" })}</span>
              {(can("stock.adjust") || can("sales.create")) && <button type="button" className="btn btn--outline btn--sm" disabled={sub.busy} onClick={release}><Icon name="x" /><span>{t("ui.fabric.release")}</span></button>}
            </div>
          )}
          {r.status === "available" && rollAvailable(r) > 0 && (can("stock.adjust") || can("sales.create")) && (
            <form onSubmit={reserve} className="panel-card form-grid form-grid--2">
              <h3 className="panel-card__title ff--full"><Icon name="lock" />{t("ui.fabric.reserveTitle")}</h3>
              <p className="modal__help ff--full">{fill(t("ui.fabric.reserveHelp"), { m: qty(yd(rollAvailable(r))) })}</p>
              <Field label={t("ui.fabric.length")} error={sub.fieldErrors.length}>
                <div className="qty-unit">
                  <input className="input" type="number" min="0" step="any" value={hold.length} onChange={(e) => setHold({ ...hold, length: e.target.value })} placeholder={t("ui.fabric.length")} />
                  <select className="input input--auto" value={hold.lengthUnit} onChange={(e) => setHold({ ...hold, lengthUnit: e.target.value })} aria-label={t("ui.fabric.lengthUnit")}><option value="yard">yd</option><option value="meter">m</option></select>
                </div>
              </Field>
              <Field label={t("ui.fabric.reserveFor")} error={sub.fieldErrors.for}><input className="input" value={hold.for} onChange={(e) => setHold({ ...hold, for: e.target.value })} placeholder={t("ui.fabric.reserveForPh")} maxLength={80} /></Field>
              <div className="form-actions ff--full"><button type="submit" className="btn btn--primary" disabled={sub.busy}><Icon name="lock" /><span>{t("ui.fabric.reserve")}</span></button></div>
            </form>
          )}

          {r.status === "pending_inspection" && can("stock.adjust") && (
            <section className="panel-card form-grid">
              <h3 className="panel-card__title"><Icon name="search-glass" />{t("ui.fabric.inspectTitle")}</h3>
              <p className="modal__help">{t("ui.fabric.inspectHelp")}</p>
              <Field label={`${t("ui.common.notes")} ${t("ui.common.optional")}`}><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("ui.common.notes")} /></Field>
              <div className="form-actions">
                <button type="button" className="btn btn--danger" disabled={sub.busy} onClick={() => inspect("damaged")}>{t("ui.fabric.writeOff")}</button>
                <button type="button" className="btn btn--primary" disabled={sub.busy} onClick={() => inspect("approve")}><Icon name="check" /><span>{t("ui.fabric.approveSale")}</span></button>
              </div>
            </section>
          )}
          {["available", "finished"].includes(r.status) && can("stock.adjust") && (
            <form onSubmit={adjust} className="panel-card form-grid form-grid--2">
              <h3 className="panel-card__title ff--full"><Icon name="scissors" />{t("ui.fabric.adjustTitle")}</h3>
              <div className="ff ff--full">
                <div className="seg">{KINDS.filter((k) => r.status === "available" || ["measured", "found"].includes(k)).map((k) => (
                  <button key={k} type="button" aria-pressed={f.kind === k} onClick={() => setF({ ...f, kind: k })}>{t(`ui.fabric.kinds.${k}`)}</button>
                ))}</div>
                <small className="ff__hint">{t(`ui.fabric.kindHelp.${f.kind}`)}</small>
              </div>
              <Field label={t(f.kind === "measured" ? "ui.fabric.measuredLength" : "ui.fabric.length")} error={sub.fieldErrors.length}>
                <div className="qty-unit">
                  <input className="input" type="number" min="0" step="any" value={f.length} onChange={(e) => setF({ ...f, length: e.target.value })} placeholder={t("ui.fabric.length")} />
                  <select className="input input--auto" value={f.lengthUnit} onChange={(e) => setF({ ...f, lengthUnit: e.target.value })} aria-label={t("ui.fabric.lengthUnit")}>
                    <option value="yard">yd</option><option value="meter">m</option>
                  </select>
                </div>
              </Field>
              <Field label={t("ui.common.reason")} error={sub.fieldErrors.reason}><input className="input" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder={t(`ui.fabric.reasonPh.${f.kind}`)} /></Field>
              <Field label={`${t("ui.common.notes")} ${t("ui.common.optional")}`} full><input className="input" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder={t("ui.common.notes")} /></Field>
              {preview !== null && <p className={"ff--full " + (preview < 0 ? "form-status form-status--error" : "muted")}>{fill(t("ui.fabric.willBe"), { before: qty(yd(r.remaining)), after: qty(yd(preview)) })}</p>}
              <div className="form-actions ff--full"><button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.fabric.saveAdjust")}</button></div>
            </form>
          )}
          {sub.formError && !sub.formError.errors && <p className="form-status form-status--error">{errText(sub.formError)}</p>}

          <h3 className="panel-card__title"><Icon name="history" />{t("ui.fabric.history")}</h3>
          <ul className="timeline">{d.data.events.map((e) => (
            <li key={e.id}>
              <strong>{t(`ui.fabric.events.${e.event}`)}{e.change !== 0 && <span className={e.change < 0 ? "is-neg" : "is-pos"}> {e.change > 0 ? "+" : "−"}{yardText(Math.abs(e.change))}</span>} → {yardText(e.remaining)}</strong>
              <small>{date(e.at, lang, true)}{e.user ? ` · ${e.user}` : ""}{e.refNo ? ` · ${e.refNo}` : ""}{e.location ? ` · ${e.location}` : ""}</small>
              {e.note && <span>{e.note}</span>}
            </li>
          ))}</ul>
        </div>
      )}
    </Modal>
  );
}

/* ===================== Tailoring orders ===================== */
const GARMENTS = ["Dirac", "Garbasaar", "Abaya", "Jilbab", "Kamis / Thobe", "Macawis", "Suit", "Shirt", "Trousers", "Dress", "Skirt", "School uniform", "Alteration"];
const MEASURES = ["Chest / Bust", "Waist", "Hips", "Shoulder", "Sleeve length", "Length", "Neck", "Inseam"];

export function TailoringPage() {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const can = usePerm();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("open");
  const [stage, setStage] = useState("");
  const list = useApi(`/api/tailoring?${new URLSearchParams({ q, status, stage })}`);
  const [editing, setEditing] = useState(null);       // {} new, order to edit
  const [open, setOpen] = useState(null);
  const [stagesOpen, setStagesOpen] = useState(false);
  const rows = list.data?.orders || [];
  const stages = list.data?.stages || [];
  return (
    <div className="page">
      <PageHeader icon="scissors" title={t("app.modules.tailoring")} actions={<>
        {can("settings.edit") && <button type="button" className="btn btn--outline" onClick={() => setStagesOpen(true)}><Icon name="settings" /><span>{t("ui.tailoring.stages")}</span></button>}
        {can("sales.create") && <button type="button" className="btn btn--primary" onClick={() => setEditing({})}><Icon name="plus" /><span>{t("ui.tailoring.newOrder")}</span></button>}
      </>} />
      <p className="page-help"><Icon name="info" /> {t("ui.tailoring.help")}</p>
      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} placeholder={t("ui.tailoring.searchPh")} />
        <select className="input input--auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("ui.common.status")}>
          {["open", "delivered", "cancelled"].map((s) => <option key={s} value={s}>{t(`ui.tailoring.status.${s}`)}</option>)}
          <option value="">{t("ui.common.all")}</option>
        </select>
        <select className="input input--auto" value={stage} onChange={(e) => setStage(e.target.value)} aria-label={t("ui.tailoring.stage")}>
          <option value="">{t("ui.tailoring.allStages")}</option>
          {stages.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      {list.loading && !list.data ? <Loading /> : rows.length === 0 ? <EmptyState icon="scissors" text={t("ui.tailoring.none")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.tailoring.number")}</th><th>{t("ui.common.customer")}</th><th>{t("ui.tailoring.garment")}</th><th>{t("ui.tailoring.stage")}</th><th>{t("ui.tailoring.promised")}</th>
            <th>{t("ui.tailoring.worker")}</th><th className="num">{t("ui.tailoring.quoted")}</th><th className="num">{t("ui.common.balance")}</th></tr></thead>
          <tbody>{rows.map((o) => (
            <tr key={o.id} className="is-clickable" onClick={() => setOpen(o.id)}>
              <td><strong>{o.number}</strong><small className="cell-sub">{date(o.createdAt, lang)}</small></td>
              <td>{o.customer || "—"}{o.phone && <small className="cell-sub">{o.phone}</small>}</td>
              <td>{o.garmentType}<small className="cell-sub">{t(`ui.tailoring.sources.${o.fabricSource}`)}</small></td>
              <td>{o.status === "open" ? <span className="stage-tag">{o.stage}</span> : <span className={`roll-status is-${o.status}`}>{t(`ui.tailoring.status.${o.status}`)}</span>}</td>
              <td className={o.late ? "is-neg" : ""}>{o.promisedDate ? date(o.promisedDate, lang) : "—"}{o.late && <small className="cell-sub">{t("ui.tailoring.late")}</small>}</td>
              <td>{o.assignedWorker || "—"}</td>
              <td className="num">{m(o.quotedPrice)}</td>
              <td className="num">{o.balance > 0 ? <strong>{m(o.balance)}</strong> : m(0)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {editing && <TailoringForm order={editing} onClose={() => setEditing(null)} onSaved={(r) => { setEditing(null); list.reload(); if (r?.id) setOpen(r.id); }} />}
      {open && !editing && <TailoringDetail id={open} onClose={() => { setOpen(null); list.reload(); }} onEdit={(o) => setEditing(o)} />}
      {stagesOpen && <StagesModal onClose={() => setStagesOpen(false)} onSaved={() => { setStagesOpen(false); list.reload(); }} />}
    </div>
  );
}

function TailoringForm({ order, onClose, onSaved }) {
  const { t } = useLanguage();
  const isNew = !order.id;
  const customers = useApi("/api/customers");
  const [f, setF] = useState(() => ({
    customerId: order.customerId ? String(order.customerId) : "", customerName: order.customerId ? "" : order.customer || "", customerPhone: order.customerId ? "" : order.phone || "",
    garmentType: order.garmentType || "", designNotes: order.designNotes || "", fabricSource: order.fabricSource || "store", customerFabric: order.customerFabric || "",
    linkedReceipt: order.linkedReceipt || "", quotedPrice: order.quotedPrice ?? "", deposit: "", method: "cash", bankAccountId: "",
    laborCost: order.laborCost || "", materialCost: order.materialCost || "", extraCost: order.extraCost || "",
    promisedDate: order.promisedDate ? String(order.promisedDate).slice(0, 10) : "", assignedWorker: order.assignedWorker || ""
  }));
  const [measures, setMeasures] = useState(() => {
    const saved = Object.entries(order.measurements || {}).map(([name, value]) => ({ name, value }));
    return saved.length ? saved : MEASURES.slice(0, 6).map((name) => ({ name, value: "" }));
  });
  const sub = useSubmit();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const setM = (i, k, v) => setMeasures((list) => list.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  const save = async (e) => {
    e.preventDefault();
    const body = { ...f, measurements: Object.fromEntries(measures.filter((x) => x.name.trim() && String(x.value).trim()).map((x) => [x.name.trim(), String(x.value).trim()])) };
    if (!isNew) { delete body.deposit; delete body.method; }
    const r = await sub.run(() => apiRequest(isNew ? "/api/tailoring" : `/api/tailoring/${order.id}`, { method: isNew ? "POST" : "PUT", body }));
    if (r) onSaved(isNew ? r : { id: order.id });
  };
  const err = sub.fieldErrors;
  return (
    <Modal title={isNew ? t("ui.tailoring.newOrder") : fill(t("ui.tailoring.editOrder"), { n: order.number })} onClose={onClose} wide>
      <form onSubmit={save} className="form-grid form-grid--2 sheet-form">
        <Field label={`${t("ui.common.customer")} ${t("ui.common.optional")}`}>
          <select className="input" value={f.customerId} onChange={set("customerId")}>
            <option value="">{t("ui.jewelry.walkIn")}</option>
            {(customers.data?.customers || []).map((c) => <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ""}</option>)}
          </select>
        </Field>
        {!f.customerId && <Field label={t("ui.jewelry.customerName")} error={err.customerName}><input className="input" value={f.customerName} onChange={set("customerName")} placeholder={t("ui.jewelry.customerName")} /></Field>}
        {!f.customerId && <Field label={`${t("ui.common.phone")} ${t("ui.common.optional")}`}><input className="input" type="tel" value={f.customerPhone} onChange={set("customerPhone")} placeholder={t("ui.common.phone")} /></Field>}
        <Field label={t("ui.tailoring.garment")} error={err.garmentType}>
          <input className="input" list="garment-types" value={f.garmentType} onChange={set("garmentType")} placeholder={t("ui.tailoring.garment")} />
          <datalist id="garment-types">{GARMENTS.map((g) => <option key={g} value={g} />)}</datalist>
        </Field>

        <div className="ff ff--full measures">
          <span className="ff__label"><Icon name="ruler" /> {t("ui.tailoring.measurements")}</span>
          <div className="measures__grid">
            {measures.map((x, i) => (
              <div key={i} className="measures__row">
                <input className="input input--sm" list="measure-names" value={x.name} onChange={(e) => setM(i, "name", e.target.value)} placeholder={t("ui.tailoring.measurementName")} aria-label={t("ui.tailoring.measurementName")} />
                <input className="input input--sm" value={x.value} onChange={(e) => setM(i, "value", e.target.value)} placeholder={t("ui.tailoring.measurementPh")} aria-label={x.name || t("ui.tailoring.measurementName")} />
                <button type="button" className="icon-btn" onClick={() => setMeasures((list) => list.filter((_, j) => j !== i))} aria-label={t("ui.common.remove")}><Icon name="x" /></button>
              </div>
            ))}
          </div>
          <datalist id="measure-names">{MEASURES.map((x) => <option key={x} value={x} />)}</datalist>
          <div><button type="button" className="btn btn--outline btn--sm" onClick={() => setMeasures((list) => [...list, { name: "", value: "" }])}><Icon name="plus" /><span>{t("ui.tailoring.addMeasurement")}</span></button></div>
        </div>
        <Field label={`${t("ui.tailoring.design")} ${t("ui.common.optional")}`} full><textarea className="input" rows={2} value={f.designNotes} onChange={set("designNotes")} placeholder={t("ui.tailoring.designPh")} /></Field>

        <Field label={t("ui.tailoring.fabricSource")} full>
          <div className="seg">{["store", "customer"].map((s) => <button key={s} type="button" aria-pressed={f.fabricSource === s} onClick={() => setF({ ...f, fabricSource: s })}>{t(`ui.tailoring.sources.${s}`)}</button>)}</div>
        </Field>
        {f.fabricSource === "customer"
          ? <Field label={t("ui.tailoring.customerFabric")} error={err.customerFabric} hint={t("ui.tailoring.customerFabricHint")} full><input className="input" value={f.customerFabric} onChange={set("customerFabric")} placeholder={t("ui.tailoring.customerFabricPh")} /></Field>
          : <Field label={`${t("ui.tailoring.linkedReceipt")} ${t("ui.common.optional")}`} error={err.linkedReceipt} hint={t("ui.tailoring.linkedReceiptHint")} full><input className="input" value={f.linkedReceipt} onChange={set("linkedReceipt")} placeholder={t("ui.tailoring.linkedReceiptPh")} /></Field>}

        <Field label={t("ui.tailoring.quoted")} error={err.quotedPrice}><input className="input" type="number" min="0" step="any" value={f.quotedPrice} onChange={set("quotedPrice")} placeholder={t("ui.tailoring.quoted")} /></Field>
        <Field label={`${t("ui.tailoring.promised")} ${t("ui.common.optional")}`}><input className="input" type="date" value={f.promisedDate} onChange={set("promisedDate")} /></Field>
        {isNew && <Field label={`${t("ui.tailoring.deposit")} ${t("ui.common.optional")}`} error={err.deposit}><input className="input" type="number" min="0" step="any" value={f.deposit} onChange={set("deposit")} placeholder={t("ui.tailoring.deposit")} /></Field>}
        {isNew && Number(f.deposit) > 0 && <div className="ff ff--full"><PaymentFields method={f.method} onMethod={(v) => setF({ ...f, method: v })} bankId={f.bankAccountId} onBank={(v) => setF({ ...f, bankAccountId: v })} errors={err} /></div>}
        <Field label={`${t("ui.tailoring.worker")} ${t("ui.common.optional")}`}><input className="input" value={f.assignedWorker} onChange={set("assignedWorker")} placeholder={t("ui.tailoring.worker")} /></Field>
        <p className="form-sub ff--full"><Icon name="wallet" /> {t("ui.tailoring.costs")}</p>
        <Field label={`${t("ui.tailoring.labor")} ${t("ui.common.optional")}`} error={err.laborCost}><input className="input" type="number" min="0" step="any" value={f.laborCost} onChange={set("laborCost")} placeholder={t("ui.tailoring.labor")} /></Field>
        <Field label={`${t("ui.tailoring.material")} ${t("ui.common.optional")}`} error={err.materialCost} hint={t("ui.tailoring.materialHint")}><input className="input" type="number" min="0" step="any" value={f.materialCost} onChange={set("materialCost")} placeholder={t("ui.tailoring.material")} /></Field>
        <Field label={`${t("ui.tailoring.extra")} ${t("ui.common.optional")}`} error={err.extraCost}><input className="input" type="number" min="0" step="any" value={f.extraCost} onChange={set("extraCost")} placeholder={t("ui.tailoring.extra")} /></Field>
        <FormError error={sub.formError} />
        <div className="form-actions ff--full sheet-actions">
          <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
          <button type="submit" className="btn btn--primary" disabled={sub.busy}>{t(sub.busy ? "ui.common.saving" : "ui.common.save")}</button>
        </div>
      </form>
    </Modal>
  );
}

function TailoringDetail({ id, onClose, onEdit }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const can = usePerm();
  const errText = useErrorText();
  const { business } = useAuth();
  const d = useApi(`/api/tailoring/${id}`);
  const o = d.data?.order;
  const [note, setNote] = useState("");
  const [pay, setPay] = useState({ amount: "", method: "cash", bankAccountId: "" });
  const [cancelling, setCancelling] = useState(false);
  const sub = useSubmit();
  useEffect(() => { if (o) setPay((x) => ({ ...x, amount: o.balance > 0 ? String(o.balance) : "" })); }, [o?.balance]); // eslint-disable-line react-hooks/exhaustive-deps
  const post = (path, body) => sub.run(() => apiRequest(`/api/tailoring/${id}/${path}`, { method: "POST", body })).then((ok) => { if (ok) { d.reload(); setNote(""); } return ok; });
  const stages = d.data?.stages || [];
  const at = o ? stages.indexOf(o.stage) : -1;
  const nextStage = at >= 0 && at < stages.length - 2 ? stages[at + 1] : null;
  return (
    <Modal title={o ? `${o.number} · ${o.garmentType}` : t("ui.common.loading")} onClose={onClose} wide footer={o && (
      <div className="statement-foot">
        <span className={o.status === "open" ? "stage-tag" : `roll-status is-${o.status}`}>{o.status === "open" ? o.stage : t(`ui.tailoring.status.${o.status}`)}</span>
        <div className="form-actions">
          {o.status === "open" && can("sales.cancel") && <button type="button" className="btn btn--danger" onClick={() => setCancelling(true)}>{t("ui.tailoring.cancel")}</button>}
          {o.status === "open" && can("sales.create") && <button type="button" className="btn btn--outline" onClick={() => onEdit(o)}><Icon name="pencil" /><span>{t("ui.common.edit")}</span></button>}
          <button type="button" className="btn btn--outline" onClick={() => window.print()}><Icon name="printer" /><span>{t("invoice.printOnly")}</span></button>
        </div>
      </div>
    )}>
      {!o ? <Loading /> : (
        <div className="form-grid gb-detail">
          <div className="gb-receipt">
            <h3>{business?.name} · {t("ui.tailoring.ticket")} · {o.number}</h3>
            <dl className="adj-preview">
              <div><dt>{t("ui.common.customer")}</dt><dd>{o.customer || "—"}{o.phone ? ` · ${o.phone}` : ""}</dd></div>
              <div><dt>{t("ui.common.date")}</dt><dd>{date(o.createdAt, lang)}</dd></div>
              <div><dt>{t("ui.tailoring.promised")}</dt><dd className={o.late ? "is-neg" : ""}>{o.promisedDate ? date(o.promisedDate, lang) : "—"}</dd></div>
              <div><dt>{t("ui.tailoring.worker")}</dt><dd>{o.assignedWorker || "—"}</dd></div>
              <div><dt>{t("ui.tailoring.quoted")}</dt><dd>{m(o.quotedPrice)}</dd></div>
              <div><dt>{t("ui.common.paid")}</dt><dd>{m(o.paid)}</dd></div>
              <div className="is-total"><dt>{t("ui.common.balance")}</dt><dd className={o.balance > 0 ? "is-neg" : "is-pos"}>{m(o.balance)}</dd></div>
            </dl>
            {Object.keys(o.measurements).length > 0 && (
              <div className="measures-sheet"><strong>{t("ui.tailoring.measurements")}</strong>
                <ul>{Object.entries(o.measurements).map(([k, v]) => <li key={k}><span>{k}</span><b>{v}</b></li>)}</ul></div>
            )}
            {o.designNotes && <p><strong>{t("ui.tailoring.design")}:</strong> {o.designNotes}</p>}
            <p><strong>{t("ui.tailoring.fabricSource")}:</strong> {o.fabricSource === "customer"
              ? <>{t("ui.tailoring.sources.customer")} — {o.customerFabric} <small className="muted">({t("ui.tailoring.notInStock")})</small></>
              : <>{t("ui.tailoring.sources.store")}{o.linkedReceipt ? ` · ${fill(t("ui.tailoring.onReceipt"), { n: o.linkedReceipt })}` : ""}</>}</p>
            {d.data.fabric.length > 0 && <ul className="tail-fabric">{d.data.fabric.map((x, i) => <li key={i}>{x.name} · {qty(x.qty)} {x.unit} · {m(x.total)}</li>)}</ul>}
            {can("dashboard.finance") && o.costs > 0 && <p className="muted no-print">{fill(t("ui.tailoring.costLine"), { labor: m(o.laborCost), material: m(o.materialCost), extra: m(o.extraCost), profit: m(o.profit) })}</p>}
          </div>

          {o.status === "open" && can("sales.create") && (
            <section className="panel-card form-grid no-print">
              <h3 className="panel-card__title"><Icon name="layers" />{t("ui.tailoring.progress")}</h3>
              <ol className="stage-steps">{stages.map((s, i) => <li key={s} className={i < at ? "is-done" : i === at ? "is-now" : ""}>{s}</li>)}</ol>
              <Field label={`${t("ui.tailoring.stageNote")} ${t("ui.common.optional")}`}><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("ui.tailoring.stageNotePh")} /></Field>
              <div className="form-actions">
                <select className="input input--auto" value="" onChange={(e) => e.target.value && post("stage", { stage: e.target.value, note })} aria-label={t("ui.tailoring.stage")}>
                  <option value="">{t("ui.tailoring.moveTo")}</option>
                  {stages.slice(0, -1).filter((s) => s !== o.stage).map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
                {nextStage && <button type="button" className="btn btn--outline" disabled={sub.busy} onClick={() => post("stage", { stage: nextStage, note })}><span>{fill(t("ui.tailoring.next"), { stage: nextStage })}</span><Icon name="arrow-right" /></button>}
                <button type="button" className="btn btn--primary" disabled={sub.busy || o.balance > 0} title={o.balance > 0 ? t("ui.tailoring.payFirst") : undefined} onClick={() => post("deliver", { note })}><Icon name="check" /><span>{t("ui.tailoring.deliver")}</span></button>
              </div>
              {o.balance > 0 && <small className="ff__hint">{t("ui.tailoring.payFirst")}</small>}
            </section>
          )}
          {o.status !== "cancelled" && o.balance > 0 && can("payments.receive") && (
            <section className="panel-card form-grid form-grid--2 no-print">
              <h3 className="panel-card__title ff--full"><Icon name="wallet" />{t("ui.tailoring.pay")}</h3>
              <Field label={t("ui.common.amount")} error={sub.fieldErrors.amount}><input className="input" type="number" min="0" step="any" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></Field>
              <div className="ff ff--full"><PaymentFields method={pay.method} onMethod={(v) => setPay({ ...pay, method: v })} bankId={pay.bankAccountId} onBank={(v) => setPay({ ...pay, bankAccountId: v })} errors={sub.fieldErrors} /></div>
              <div className="form-actions ff--full"><button type="button" className="btn btn--primary" disabled={sub.busy} onClick={() => post("payments", pay)}>{t("ui.tailoring.receive")}</button></div>
            </section>
          )}
          {sub.formError && <p className="form-status form-status--error no-print">{errText(sub.formError.errors ? "validation" : sub.formError)}</p>}

          <h3 className="panel-card__title no-print"><Icon name="history" />{t("ui.tailoring.history")}</h3>
          <ul className="timeline no-print">{d.data.events.map((e) => (
            <li key={e.id}>
              <strong>{t(`ui.tailoring.events.${e.event}`)}{e.stage ? ` · ${e.stage}` : ""}{e.amount !== null ? ` · ${m(e.amount)}${e.method ? ` (${t(`ui.methods.${e.method}`)})` : ""}` : ""}</strong>
              <small>{date(e.at, lang, true)}{e.user ? ` · ${e.user}` : ""}</small>
              {e.note && e.event !== "payment" && <span>{e.note}</span>}
            </li>
          ))}</ul>
        </div>
      )}
      {cancelling && o && <CancelOrder order={o} onClose={() => setCancelling(false)} onDone={() => { setCancelling(false); d.reload(); }} />}
    </Modal>
  );
}

function CancelOrder({ order, onClose, onDone }) {
  const { t } = useLanguage();
  const m = useMoney();
  const [f, setF] = useState({ reason: "", refund: "", method: "cash", bankAccountId: "" });
  const sub = useSubmit();
  const save = async (e) => {
    e.preventDefault();
    if (await sub.run(() => apiRequest(`/api/tailoring/${order.id}/cancel`, { method: "POST", body: f }))) onDone();
  };
  return (
    <Modal title={t("ui.tailoring.cancel")} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <p className="modal__help">{t("ui.tailoring.cancelHelp")}</p>
        <Field label={t("ui.common.reason")} error={sub.fieldErrors.reason}><textarea className="input" rows="2" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder={t("ui.common.reasonPh")} /></Field>
        {order.paid > 0 && <Field label={`${t("ui.tailoring.refund")} ${t("ui.common.optional")}`} error={sub.fieldErrors.refund} hint={fill(t("ui.tailoring.paidSoFar"), { amount: m(order.paid) })}>
          <input className="input" type="number" min="0" step="any" value={f.refund} onChange={(e) => setF({ ...f, refund: e.target.value })} /></Field>}
        {Number(f.refund) > 0 && <PaymentFields method={f.method} onMethod={(v) => setF({ ...f, method: v })} bankId={f.bankAccountId} onBank={(v) => setF({ ...f, bankAccountId: v })} errors={sub.fieldErrors} />}
        <FormError error={sub.formError} />
        <div className="form-actions">
          <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.close")}</button>
          <button type="submit" className="btn btn--danger" disabled={sub.busy}>{t("ui.tailoring.cancel")}</button>
        </div>
      </form>
    </Modal>
  );
}

/* Owner: the work stages of a tailoring order (the last one is delivery). */
function StagesModal({ onClose, onSaved }) {
  const { t } = useLanguage();
  const d = useApi("/api/tailoring/stages");
  const [list, setList] = useState(null);
  useEffect(() => { if (d.data && !list) setList(d.data.stages); }, [d.data, list]);
  const sub = useSubmit();
  const move = (i, by) => setList((l) => { const x = [...l]; [x[i], x[i + by]] = [x[i + by], x[i]]; return x; });
  const save = async () => { if (await sub.run(() => apiRequest("/api/tailoring/stages", { method: "PUT", body: { stages: list.map((s) => s.trim()).filter(Boolean) } }))) onSaved(); };
  return (
    <Modal title={t("ui.tailoring.stages")} onClose={onClose}>
      {!list ? <Loading /> : (
        <div className="form-grid">
          <p className="modal__help">{t("ui.tailoring.stagesHelp")}</p>
          <ol className="stage-edit">{list.map((s, i) => (
            <li key={i}>
              <input className="input input--sm" value={s} onChange={(e) => setList((l) => l.map((x, j) => (j === i ? e.target.value : x)))} aria-label={t("ui.tailoring.stage")} maxLength={60} />
              <button type="button" className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Up"><Icon name="chevron-up" /></button>
              <button type="button" className="icon-btn" disabled={i === list.length - 1} onClick={() => move(i, 1)} aria-label="Down"><Icon name="chevron-down" /></button>
              <button type="button" className="icon-btn" disabled={list.length <= 2} onClick={() => setList((l) => l.filter((_, j) => j !== i))} aria-label={t("ui.common.remove")}><Icon name="x" /></button>
            </li>
          ))}</ol>
          <div className="form-actions">
            <button type="button" className="btn btn--outline btn--sm" onClick={() => setList((l) => [...l.slice(0, -1), "", l[l.length - 1]])}><Icon name="plus" /><span>{t("ui.tailoring.addStage")}</span></button>
            <button type="button" className="link-btn" onClick={() => setList(d.data.defaults)}>{t("ui.tailoring.resetStages")}</button>
          </div>
          {sub.fieldErrors.stages && <p className="form-status form-status--error">{t(`ui.errors.${sub.fieldErrors.stages}`)}</p>}
          <div className="form-actions sheet-actions">
            <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
            <button type="button" className="btn btn--primary" disabled={sub.busy} onClick={save}>{t("ui.common.save")}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}


