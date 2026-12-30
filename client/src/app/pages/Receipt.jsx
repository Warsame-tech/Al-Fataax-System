import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import Icon from "../../components/Icon.jsx";
import { useLanguage } from "../../i18n/LanguageContext.jsx";
import { apiRequest, fileUrl } from "../../services/api.js";
import { useApi, usePerm, useMoney, useSubmit, Loading, EmptyState, ReasonModal, StatusBadge, Modal, Field, FormError, ActionMenu } from "../ui.jsx";
import { qty, date, fill } from "../format.js";
import { savePdf } from "../pdf.js";
import { PriceDetailLine } from "../Jewelry.jsx";
import { MenuDetailLine } from "../Food.jsx";
import { WalkInForm } from "./Pos.jsx";
import { yd, yardText } from "../Fabric.jsx";

const PAPER_KEY = "faatix.receiptPaper";

/*
 * Printable POS receipt for thermal printers (58 mm or 80 mm paper), black and white.
 * Everything comes from the saved sale (GET /api/sales/:id) and the business settings:
 * header (logo, name, address, phone, email) · sale details · items · totals · payments · footer.
 */
export default function Receipt() {
  const { id } = useParams();
  const { t, lang } = useLanguage();
  const can = usePerm();
  const m = useMoney();
  const r = useApi(`/api/sales/${id}`);
  const [cancelling, setCancelling] = useState(false);
  const [returning, setReturning] = useState(false);
  const [savingPdf, setSavingPdf] = useState(false);
  const [walkIn, setWalkIn] = useState(false);   // adding / changing the walk-in customer
  const fromPos = useLocation().state?.from === "pos";   // opened right after a sale: Back goes to the POS for the next sale
  const sheetRef = useRef(null);
  const [paper, setPaper] = useState(() => { try { return localStorage.getItem(PAPER_KEY) === "58" ? "58" : "80"; } catch { return "80"; } });
  const choosePaper = (v) => { setPaper(v); try { localStorage.setItem(PAPER_KEY, v); } catch { /* optional */ } };

  // printer page size follows the chosen paper width
  useEffect(() => {
    const style = document.createElement("style");
    style.setAttribute("data-receipt-page", "");
    style.textContent = `@media print { @page { size: ${paper}mm auto; margin: 0; } }`;
    document.head.appendChild(style);
    return () => style.remove();
  }, [paper]);

  /* PDF the same width as the receipt paper (58 / 80 mm), as long as the receipt */
  const exportPdf = async () => {
    if (savingPdf) return;
    setSavingPdf(true);
    try { await savePdf(sheetRef.current, `${r.data.sale.number}.pdf`, { paperWidth: Number(paper) }); }
    finally { setSavingPdf(false); }
  };

  if (r.loading && !r.data) return <Loading />;
  if (r.error) return <EmptyState text={t("ui.errors.notFound")} />;
  const { business: b, sale: s, items, payments } = r.data;
  const paid = payments.filter((p) => p.amount > 0);
  const refunds = payments.filter((p) => p.amount < 0);
  const amountPaid = Math.round(paid.reduce((t2, p) => t2 + p.amount, 0) * 10000) / 10000;
  // what the customer handed over: the sale's part + change given back + extra they chose to leave (Keep extra amount)
  const tendered = Math.round((amountPaid + (s.change || 0) + (s.extra || 0)) * 10000) / 10000;
  const allCash = paid.length > 0 && paid.every((p) => p.method === "cash");
  const methodName = (p) => p.label || t(`ui.methods.${p.method}`);
  const discountPct = s.discount > 0 && s.subtotal > 0 ? Math.round((s.discount / s.subtotal) * 1000) / 10 : 0;

  return (
    <div className="invoice-page receipt-page">
      <div className="invoice-toolbar no-print">
        <Link className="auth__back" to={fromPos ? "/app/m/pos" : "/app/m/pos?tab=history"}><Icon name="arrow-left" /><span>{t("ui.common.back")}</span></Link>
        <div className="form-actions">
          <div className="seg" role="group" aria-label={t("ui.receipt.paper")}>
            {["58", "80"].map((w) => <button key={w} type="button" aria-pressed={paper === w} onClick={() => choosePaper(w)}>{w} mm</button>)}
          </div>
          <button type="button" className="btn btn--primary" onClick={() => window.print()}><Icon name="printer" /><span>{t("invoice.printOnly")}</span></button>
          <ActionMenu label={t("ui.common.more")} items={[
            { label: t(savingPdf ? "invoice.savingPdf" : "invoice.savePdf"), icon: "download", onClick: exportPdf, disabled: savingPdf },
            !s.customer && s.status !== "cancelled" && can("sales.create") && { label: t(s.walkIn ? "ui.history.walkInEdit" : "ui.history.walkInAdd"), icon: "user", onClick: () => setWalkIn(true) },
            can("sales.cancel") && s.status === "completed" && items.some((i) => i.rolls?.length && i.baseQty > 0) && { label: t("ui.fabric.returnPart"), icon: "scissors", onClick: () => setReturning(true) },
            can("sales.cancel") && s.status === "completed" && { divider: true },
            can("sales.cancel") && s.status === "completed" && { label: t("ui.pos.cancelSale"), icon: "x", danger: true, onClick: () => setCancelling(true) }
          ]} />
        </div>
      </div>

      <article ref={sheetRef} className={`thermal thermal--${paper}`} aria-label={`${t("ui.pos.receipt")} ${s.number}`}>
        {/* header */}
        <header className="thermal__head">
          {b.logoPath && <img className="thermal__logo" src={fileUrl(b.logoPath)} alt="" />}
          <h1>{b.name}</h1>
          {b.address && <p>{b.address}</p>}
          {b.phone && <p dir="ltr">{t("ui.common.phone")}: {b.phone}</p>}
          {b.email && <p>{t("ui.common.email")}: {b.email}</p>}
          <p className="thermal__no">{t("ui.receipt.receiptNo")}: {s.number}</p>
        </header>

        {/* sale details */}
        <section className="thermal__info">
          <p>{t("ui.common.date")}: {date(s.at, lang, true)}</p>
          <p>{t("ui.receipt.servedBy")}: {s.cashier}</p>
          {s.customer && <p>{t("ui.common.customer")}: {s.customer.name}{s.customer.phone ? ` · ${s.customer.phone}` : ""}</p>}
          {!s.customer && s.walkIn && <p>{t("ui.common.customer")}: {[s.walkIn.name, s.walkIn.phone].filter(Boolean).join(" · ")}</p>}
          {s.status !== "completed" && <p className="thermal__status"><StatusBadge status={s.status} /></p>}
        </section>

        {/* items */}
        <div className="thermal__items" role="table">
          <div className="thermal__row thermal__row--head" role="row">
            <span role="columnheader">{t("ui.receipt.item")}</span>
            <span role="columnheader" className="num">{t("ui.common.qty")}</span>
            <span role="columnheader" className="num">{t("ui.common.price")}</span>
            <span role="columnheader" className="num">{t("ui.common.total")}</span>
          </div>
          {items.map((i, k) => (
            <div key={k} className="thermal__row" role="row">
              <span role="cell" className="thermal__name">{i.name}
                {i.devices?.map((d) => <small key={d.id} className="thermal__device">{d.label}</small>)}
                {i.rolls?.map((r) => <small key={r.code} className="thermal__device">{fill(t("ui.fabric.cutFrom"), { code: r.code, m: qty(yd(r.meters)) })}</small>)}
                <PriceDetailLine detail={i.priceDetail} className="thermal__device" />
                <MenuDetailLine detail={i.priceDetail} className="thermal__device" />
                {i.warranty && i.warranty.status !== "void" && <small className="thermal__device">{fill(t("ui.warranty.receiptLine"), { n: i.warranty.months, date: date(i.warranty.endDate, lang) })}</small>}
              </span>
              <span role="cell" className="num">{qty(i.qty)}{i.unit ? ` ${i.unit}` : ""}</span>
              <span role="cell" className="num">{m(i.unitPrice)}</span>
              <span role="cell" className="num">{m(i.total)}</span>
            </div>
          ))}
        </div>

        {/* amounts: only what the customer was charged and paid (no list price, cost or profit on a customer receipt) */}
        <div className="thermal__sum" role="table">
          <div className="thermal__line thermal__line--head" role="row"><span role="columnheader" /><span role="columnheader">{t("ui.receipt.amount")}</span></div>
          <div className="thermal__line" role="row"><span role="cell">{t("ui.common.subtotal")}</span><span role="cell">{m(s.subtotal)}</span></div>
          {s.discount > 0 && <div className="thermal__line" role="row"><span role="cell">{t("ui.receipt.totalDiscount")}{discountPct ? ` (${discountPct}%)` : ""}</span><span role="cell">−{m(s.discount)}</span></div>}
          {s.vat > 0 && <div className="thermal__line" role="row"><span role="cell">{fill(t("ui.pos.vatLine"), { rate: s.vatRate })}</span><span role="cell">{m(s.vat)}</span></div>}
          {s.fee > 0 && <div className="thermal__line" role="row"><span role="cell">{s.feeLabel === "Delivery" ? t("ui.food.deliveryFee") : s.feeLabel}</span><span role="cell">{m(s.fee)}</span></div>}
          <div className="thermal__line is-total" role="row"><span role="cell">{t("ui.common.total")}</span><span role="cell">{m(s.total)}</span></div>
          {paid.length === 0 && <div className="thermal__line" role="row"><span role="cell">{t("ui.receipt.paymentMethod")}</span><span role="cell">{t("ui.methods.credit")}</span></div>}
          {paid.length === 1 && <div className="thermal__line" role="row"><span role="cell">{t("ui.receipt.paymentMethod")}</span><span role="cell">{methodName(paid[0])}</span></div>}
          {paid.length > 1 && paid.map((p, k) => <div key={k} className="thermal__line" role="row"><span role="cell">{methodName(p)}</span><span role="cell">{m(p.amount)}</span></div>)}
          {paid.length > 0 && <div className="thermal__line" role="row"><span role="cell">{t(allCash ? "ui.receipt.cashReceived" : "ui.receipt.amountReceived")}</span><span role="cell">{m(tendered)}</span></div>}
          {s.extra > 0 && <div className="thermal__line" role="row"><span role="cell">{t("ui.receipt.extraAmount")}</span><span role="cell">{m(s.extra)}</span></div>}
          {paid.length > 0 && (s.change > 0 || paid.some((p) => p.method === "cash")) && <div className="thermal__line" role="row"><span role="cell">{t("ui.receipt.change")}</span><span role="cell">{m(s.change || 0)}</span></div>}
          {s.balance > 0 && s.status === "completed" && <div className="thermal__line is-strong" role="row"><span role="cell">{t("ui.receipt.balanceDue")}</span><span role="cell">{m(s.balance)}</span></div>}
          {refunds.map((p, k) => <div key={`r${k}`} className="thermal__line" role="row"><span role="cell">{t("ui.receipt.refund")} · {methodName(p)}</span><span role="cell">{m(p.amount)}</span></div>)}
        </div>

        {/* footer */}
        <footer className="thermal__foot">
          <p className="thermal__thanks">{t("ui.receipt.thanksShort")}</p>
          {b.invoiceFooter && <p>{b.invoiceFooter}</p>}
          <p className="thermal__ref">{t("ui.receipt.verify")}: {s.number}-{String(s.id).padStart(5, "0")}</p>
          <p className="thermal__powered">{t("invoice.poweredBy")}</p>
        </footer>
      </article>

      {returning && <ReturnLength sale={s} items={items.filter((i) => i.rolls?.length && i.baseQty > 0)} onClose={() => setReturning(false)} onDone={() => { setReturning(false); r.reload(); }} />}
      {walkIn && <WalkInForm sale={{ id, number: s.number, walkIn: s.walkIn }} onClose={() => setWalkIn(false)} onSaved={() => { setWalkIn(false); r.reload(); }} />}
      {cancelling && <ReasonModal title={t("ui.pos.cancelSale")} help={t("ui.pos.cancelHelp")} confirmLabel={t("ui.pos.cancelSale")}
        onConfirm={(reason) => apiRequest(`/api/sales/${s.id}/cancel`, { method: "POST", body: { reason } }).then(() => r.reload())}
        onClose={() => setCancelling(false)} />}
    </div>
  );
}

/* Fabric: part of a cut comes back (e.g. 2 m of 5 m). The receipt shrinks by that share and the money is refunded;
   the length comes back as a piece waiting for inspection (routes/sales.js return-length). */
function ReturnLength({ sale, items, onClose, onDone }) {
  const { t } = useLanguage();
  const m = useMoney();
  const [f, setF] = useState({ itemId: String(items[0]?.id || ""), length: "", lengthUnit: "yard", reason: "" });
  const [done, setDone] = useState(null);
  const sub = useSubmit();
  const item = items.find((i) => String(i.id) === f.itemId);
  const save = async (e) => {
    e.preventDefault();
    const res = await sub.run(() => apiRequest(`/api/sales/${sale.id}/return-length`, { method: "POST", body: { ...f, itemId: Number(f.itemId) } }));
    if (res) setDone(res);
  };
  return (
    <Modal title={t("ui.fabric.returnPart")} onClose={done ? onDone : onClose}>
      {done ? (
        <div className="form-grid">
          <p className="form-status form-status--success">{fill(t("ui.fabric.returnDone"), { m: qty(yd(done.meters)), refund: m(done.cashRefund) })}</p>
          <div className="form-actions"><button type="button" className="btn btn--primary" onClick={onDone}>{t("ui.common.close")}</button></div>
        </div>
      ) : (
        <form onSubmit={save} className="form-grid">
          <p className="modal__help">{t("ui.fabric.returnHelp")}</p>
          <Field label={t("ui.common.item")} error={sub.fieldErrors.itemId}>
            <select className="input" value={f.itemId} onChange={(e) => setF({ ...f, itemId: e.target.value })}>
              {items.map((i) => <option key={i.id} value={i.id}>{i.name} · {yardText(i.baseQty)} ({i.rolls.map((x) => x.code).join(", ")})</option>)}
            </select>
          </Field>
          <Field label={t("ui.fabric.length")} error={sub.fieldErrors.length} hint={item ? fill(t("ui.fabric.upTo"), { m: qty(yd(item.baseQty)) }) : null}>
            <div className="qty-unit">
              <input className="input" type="number" min="0" step="any" value={f.length} onChange={(e) => setF({ ...f, length: e.target.value })} placeholder={t("ui.fabric.length")} />
              <select className="input input--auto" value={f.lengthUnit} onChange={(e) => setF({ ...f, lengthUnit: e.target.value })} aria-label={t("ui.fabric.lengthUnit")}><option value="yard">yd</option><option value="meter">m</option></select>
            </div>
          </Field>
          <Field label={t("ui.common.reason")} error={sub.fieldErrors.reason}><input className="input" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder={t("ui.common.reasonPh")} /></Field>
          <FormError error={sub.formError} />
          <div className="form-actions sheet-actions">
            <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
            <button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.fabric.returnPart")}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
