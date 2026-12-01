import { useState } from "react";
import { Link } from "react-router-dom";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { apiRequest, fileUrl } from "../services/api.js";
import { useApi, useSubmit, Field, FormError, Loading, EmptyState, Modal, ActionMenu } from "../app/ui.jsx";
import { date, fill, money } from "../app/format.js";

/*
 * Payments (GET/POST/DELETE /api/admin/payments): what each business paid Faatix, month by month.
 * Pick a month: every business with what it paid for it (not paid first), the payments of that month, and the
 * last 12 months' totals. "Record a payment" from the row or the top button. Amounts are in US dollars.
 */
const METHODS = ["cash", "mobile_money", "bank", "other"];
const thisMonth = () => new Date().toISOString().slice(0, 7);
const today = () => new Date().toISOString().slice(0, 10);

export default function Payments({ can }) {
  const { t, lang } = useLanguage();
  const [month, setMonth] = useState(thisMonth());
  const [filter, setFilter] = useState("all");   // all | unpaid | paid
  const [q, setQ] = useState("");
  const [recording, setRecording] = useState(null);   // {} or { businessId }
  const d = useApi(`/api/admin/payments?month=${month}`);
  const m = (v) => money(v, "USD", lang);
  const monthName = (ym) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString(lang === "so" ? "so-SO" : "en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const del = async (p) => {
    if (!window.confirm(fill(t("ui.pay.deleteConfirm"), { amount: m(p.amount), name: p.business }))) return;
    await apiRequest(`/api/admin/payments/${p.id}`, { method: "DELETE" });
    d.reload();
  };
  const data = d.data;
  const all = data?.businesses || [];
  const paidCount = all.filter((b) => b.paid > 0).length;
  const rows = all.filter((b) => (filter === "paid" ? b.paid > 0 : filter === "unpaid" ? b.paid <= 0 : true))
    .filter((b) => !q || `${b.name} ${b.owner} ${b.phone}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="page">
      <div className="admin-head">
        <h1 className="admin-title">{t("ui.pay.title")}</h1>
        {can("billing") && <button type="button" className="btn btn--primary" onClick={() => setRecording({})}><Icon name="plus" /><span>{t("ui.pay.record")}</span></button>}
      </div>
      <div className="toolbar">
        <Field label={t("ui.pay.month")}><input className="input input--auto" type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} /></Field>
        <div className="seg">{["all", "unpaid", "paid"].map((f) => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>{t(`ui.pay.filter.${f}`)}</button>)}</div>
        <input className="input" placeholder={t("ui.common.search")} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {!data ? <Loading /> : (<>
        <div className="adash-kpis adash-kpis--slim">
          <div className="adash-kpi" style={{ "--c": "var(--orange)" }}><span className="adash-kpi__label">{fill(t("ui.pay.received"), { month: monthName(data.month) })}</span><strong className="adash-kpi__value">{m(data.total)}</strong>
            <small className="adash-kpi__sub">{fill(t("ui.pay.paymentsN"), { n: data.payments.length })}</small></div>
          <div className="adash-kpi" style={{ "--c": "#1f9d61" }}><span className="adash-kpi__label">{t("ui.pay.paidBiz")}</span><strong className="adash-kpi__value">{paidCount}</strong>
            <small className="adash-kpi__sub">{fill(t("ui.pay.ofN"), { n: all.length })}</small></div>
          <div className="adash-kpi" style={{ "--c": "#dc2626" }}><span className="adash-kpi__label">{t("ui.pay.notPaid")}</span><strong className="adash-kpi__value">{all.length - paidCount}</strong></div>
        </div>

        <section className="panel-card">
          <h2 className="panel-card__title"><Icon name="briefcase" /> {fill(t("ui.pay.businessesIn"), { month: monthName(data.month) })}</h2>
          {rows.length === 0 ? <EmptyState icon="briefcase" text={t("ui.common.noResults")} /> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t("ui.admin.businessUser")}</th><th>{t("ui.admin.owner")}</th><th>{t("ui.common.phone")}</th><th className="num">{t("ui.pay.paid")}</th><th>{t("ui.pay.lastPaid")}</th><th>{t("ui.common.status")}</th><th /></tr></thead>
              <tbody>{rows.map((b) => (
                <tr key={b.id}>
                  <td><Link to={`/admin/businesses/${b.id}`} className="biz-cell">{b.logoPath ? <img className="biz-cell__logo" src={fileUrl(b.logoPath)} alt="" /> : <span className="biz-cell__logo biz-cell__initial">{b.name.slice(0, 1).toUpperCase()}</span>}<span className="biz-cell__text"><strong>{b.name}</strong></span></Link></td>
                  <td>{b.owner}</td><td>{b.phone}</td>
                  <td className="num"><b>{b.paid > 0 ? m(b.paid) : "—"}</b></td>
                  <td>{b.lastPaid ? date(b.lastPaid, lang) : "—"}</td>
                  <td><span className={`badge-status badge-status--${b.paid > 0 ? "paid" : "overdue"}`}>{t(b.paid > 0 ? "ui.pay.statusPaid" : "ui.pay.statusUnpaid")}</span></td>
                  <td>{can("billing") && <button type="button" className={"btn btn--sm " + (b.paid > 0 ? "btn--outline" : "btn--primary")} onClick={() => setRecording({ businessId: b.id })}>{t("ui.pay.record")}</button>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </section>

        <div className="split-view">
          <section className="panel-card">
            <h2 className="panel-card__title"><Icon name="wallet" /> {fill(t("ui.pay.paymentsIn"), { month: monthName(data.month) })}</h2>
            {data.payments.length === 0 ? <p className="muted">{t("ui.pay.none")}</p> : (
              <div className="table-wrap"><table className="table table--compact">
                <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.admin.businessUser")}</th><th>{t("ui.pay.method")}</th><th className="num">{t("ui.pay.amount")}</th><th /></tr></thead>
                <tbody>{data.payments.map((p) => (
                  <tr key={p.id}>
                    <td>{date(p.paidOn, lang)}<small className="cell-sub">{p.admin || ""}</small></td>
                    <td>{p.business}{(p.reference || p.notes) && <small className="cell-sub">{[p.reference, p.notes].filter(Boolean).join(" · ")}</small>}</td>
                    <td>{t(`ui.pay.methods.${p.method}`)}</td>
                    <td className="num"><b>{m(p.amount)}</b></td>
                    <td>{can("billing") && <ActionMenu title={p.business} items={[{ label: t("ui.common.delete"), icon: "trash", danger: true, onClick: () => del(p) }]} />}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </section>
          <section className="panel-card">
            <h2 className="panel-card__title"><Icon name="chart-line" /> {t("ui.pay.byMonth")}</h2>
            {data.months.length === 0 ? <p className="muted">{t("ui.pay.none")}</p> : (
              <table className="table table--compact"><tbody>{data.months.map((x) => (
                <tr key={x.month} className={x.month === data.month ? "is-selected" : ""}>
                  <td><button type="button" className="link-btn" onClick={() => setMonth(x.month)}>{monthName(x.month)}</button></td>
                  <td>{fill(t("ui.pay.bizN"), { n: x.businesses })}</td>
                  <td className="num"><b>{m(x.total)}</b></td>
                </tr>
              ))}</tbody></table>
            )}
          </section>
        </div>
      </>)}
      {recording && data && <RecordPayment businesses={all} businessId={recording.businessId} month={month} onClose={() => setRecording(null)} onDone={() => { setRecording(null); d.reload(); }} />}
    </div>
  );
}

function RecordPayment({ businesses, businessId, month, onClose, onDone }) {
  const { t } = useLanguage();
  const [f, setF] = useState({ businessId: businessId ? String(businessId) : "", month, amount: "", method: "cash", paidOn: today(), reference: "", notes: "" });
  const sub = useSubmit();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async (e) => {
    e.preventDefault();
    if (await sub.run(() => apiRequest("/api/admin/payments", { method: "POST", body: { ...f, businessId: Number(f.businessId), amount: Number(f.amount) } }))) onDone();
  };
  const fe = sub.fieldErrors;
  return (
    <Modal title={t("ui.pay.record")} onClose={onClose}>
      <form onSubmit={save} className="form-grid form-grid--2">
        <Field label={t("ui.admin.businessUser")} error={fe.businessId} full>
          <select className="input" value={f.businessId} onChange={set("businessId")} autoFocus={!businessId}>
            <option value="">—</option>
            {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </Field>
        <Field label={t("ui.pay.forMonth")} error={fe.month}><input className="input" type="month" value={f.month} onChange={set("month")} /></Field>
        <Field label={`${t("ui.pay.amount")} (USD)`} error={fe.amount}><input className="input" type="number" min="0" step="any" value={f.amount} onChange={set("amount")} autoFocus={Boolean(businessId)} /></Field>
        <Field label={t("ui.pay.method")} error={fe.method}><select className="input" value={f.method} onChange={set("method")}>{METHODS.map((x) => <option key={x} value={x}>{t(`ui.pay.methods.${x}`)}</option>)}</select></Field>
        <Field label={t("ui.pay.paidOn")} error={fe.paidOn}><input className="input" type="date" value={f.paidOn} max={today()} onChange={set("paidOn")} /></Field>
        <Field label={`${t("ui.pay.reference")} ${t("ui.common.optional")}`}><input className="input" value={f.reference} maxLength={80} onChange={set("reference")} /></Field>
        <Field label={`${t("ui.pay.notes")} ${t("ui.common.optional")}`}><input className="input" value={f.notes} maxLength={255} onChange={set("notes")} /></Field>
        <FormError error={sub.formError} />
        <div className="form-actions ff--full">
          <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
          <button type="submit" className="btn btn--primary" disabled={sub.busy || !f.businessId || !f.amount}>{t("ui.common.save")}</button>
        </div>
      </form>
    </Modal>
  );
}
