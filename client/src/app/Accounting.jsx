import { createContext, useContext, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { useAuth } from "../auth/AuthContext.jsx";
import { apiRequest } from "../services/api.js";
import { PageHeader, Tabs, useApi, usePerm, useMoney, useSubmit, Modal, Field, FormError, Loading, EmptyState, DateRange, PaymentFields, downloadCsv, isoDate, useErrorText } from "./ui.jsx";
import { date, fill } from "./format.js";
import { Expenses, Cashbook } from "./pages/MoneyPages.jsx";
import { useReportExport } from "./PdfReports.jsx";

/*
 * Accounting (server: routes/accounting.js, lib/accounting.js keeps the books, lib/statements.js computes the statements).
 *   Dashboard · General ledger · Trial balance · Financial reports · Income · Expenses · Cash & bank · Customer debts ·
 *   Supplier debts · (Advanced: Chart of accounts) · Settings
 * The ledger, trial balance and statements come from the posted double-entry books: sales, invoices, purchases, returns,
 * expenses (payroll included), other income, stock adjustments, waste and every money movement are posted automatically —
 * nothing is typed twice, nothing posted is ever edited (corrections are reversals). Exports (PDF / Excel) use the same
 * numbers (routes/pdfReports.js). The mode (Simple / Advanced) is set by Faatix; Advanced adds the chart of accounts.
 */
const TABS = ["dashboard", "ledger", "trial", "reports", "income", "expenses", "cash", "customers", "suppliers"];
const ADVANCED = ["books"];
const TAB_ICON = { dashboard: "chart-line", ledger: "book", trial: "layers", reports: "file-chart", income: "arrow-down-left", expenses: "arrow-up-right", cash: "book-open",
  customers: "users", suppliers: "truck", settings: "settings", books: "grid" };
const MetaContext = createContext(null);

/* ---------- date presets (the financial year starts in the month chosen in Settings) ---------- */
function presetRange(p, fyStart = 1) {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const d = (yy, mm, dd) => isoDate(new Date(Date.UTC(yy, mm, dd)));
  const today = d(y, m, now.getDate());
  if (p === "today") return { from: today, to: today };
  if (p === "week") { const wd = (now.getDay() + 6) % 7; return { from: d(y, m, now.getDate() - wd), to: today }; }
  if (p === "lastMonth") return { from: d(y, m - 1, 1), to: d(y, m, 0) };
  if (p === "quarter") { const q = Math.floor(m / 3) * 3; return { from: d(y, q, 1), to: today }; }
  if (p === "year") return { from: d(y, 0, 1), to: today };
  if (p === "fy" || p === "lastFy") {
    const startYear = m + 1 >= fyStart ? y : y - 1;   // the financial year we are in started in this year or the last
    const sy = p === "fy" ? startYear : startYear - 1;
    return p === "fy" ? { from: d(sy, fyStart - 1, 1), to: today } : { from: d(sy, fyStart - 1, 1), to: d(sy + 1, fyStart - 1, 0) };
  }
  if (p === "all") return { from: "2000-01-01", to: today };
  return { from: d(y, m, 1), to: today };   // month
}
function PeriodPicker({ value, onChange }) {
  const { t } = useLanguage();
  const meta = useContext(MetaContext);
  const [preset, setPreset] = useState("month");
  return (
    <div className="acc-period">
      <select className="input input--auto" value={preset} aria-label={t("ui.acc.period")}
        onChange={(e) => { setPreset(e.target.value); if (e.target.value !== "custom") onChange(presetRange(e.target.value, meta?.fyStartMonth || 1)); }}>
        {["today", "week", "month", "lastMonth", "quarter", "year", "fy", "lastFy", "all", "custom"].map((p) => <option key={p} value={p}>{t(`ui.acc.periods.${p}`)}</option>)}
      </select>
      {preset === "custom" && <DateRange value={value} onChange={onChange} />}
    </div>
  );
}

/* PDF / Excel / print of a report: through the report catalogue (same template and numbers), or the screen's own table */
function ExportButtons({ reportKey, params, csv, csvName }) {
  const { t } = useLanguage();
  const exportReport = useReportExport();
  const errText = useErrorText();
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const run = async (format) => {
    setBusy(format); setError(null);
    try {
      if (reportKey) await exportReport(reportKey, params, format);
      else if (format === "excel" && csv) downloadCsv(csvName, csv.head, csv.rows);
      else window.print();
    } catch (err) { setError(errText(err)); }
    setBusy(null);
  };
  return (
    <span className="acc-export no-print">
      <button type="button" className="btn btn--outline btn--sm" disabled={Boolean(busy)} onClick={() => run("pdf")}><Icon name="download" /><span>{busy === "pdf" ? t("ui.acc.exporting") : t("ui.acc.pdf")}</span></button>
      {(reportKey || csv) && <button type="button" className="btn btn--outline btn--sm" disabled={Boolean(busy)} onClick={() => run("excel")}><Icon name="file-chart" /><span>{busy === "excel" ? t("ui.acc.exporting") : t("ui.acc.excel")}</span></button>}
      <button type="button" className="icon-btn" title={t("ui.acc.print")} aria-label={t("ui.acc.print")} disabled={Boolean(busy)} onClick={() => run(reportKey ? "print" : "pdf")}><Icon name="printer" /></button>
      {error && <small className="ff__error">{error}</small>}
    </span>
  );
}

export default function Accounting() {
  const { t } = useLanguage();
  const { accountingMode } = useAuth();
  const [params, setParams] = useSearchParams();
  const meta = useApi("/api/accounting/meta");
  const mode = meta.data?.mode || accountingMode || "simple";
  const tabs = [...TABS, ...(mode === "advanced" ? ADVANCED : []), "settings"];
  const tab = tabs.includes(params.get("tab")) ? params.get("tab") : "dashboard";
  const go = (id) => setParams(id === "dashboard" ? {} : { tab: id }, { replace: true });
  return (
    <MetaContext.Provider value={meta.data}>
      <div className="page acc-page">
        <PageHeader icon="landmark" title={t("app.modules.accounting")} actions={<span className={`acc-mode is-${mode}`}>{t(`ui.acc.modes.${mode}`)}</span>} />
        <Tabs value={tab} onChange={go} tabs={tabs.map((id) => ({ id, label: t(`ui.acc.tabs.${id}`), icon: TAB_ICON[id] }))} />
        {tab === "dashboard" && <Dashboard go={go} />}
        {tab === "ledger" && <GeneralLedger />}
        {tab === "trial" && <TrialBalance />}
        {tab === "reports" && <Reports />}
        {tab === "income" && <Expenses embedded kind="income" />}
        {tab === "expenses" && <Expenses embedded kind="expenses" />}
        {tab === "cash" && <Cashbook embedded />}
        {tab === "customers" && <Debts kind="customer" />}
        {tab === "suppliers" && <Debts kind="supplier" />}
        {tab === "settings" && <Settings meta={meta} />}
        {tab === "books" && <Books />}
      </div>
    </MetaContext.Provider>
  );
}

/* ---------- dashboard ---------- */
function Change({ now, before }) {
  const { t } = useLanguage();
  if (before === undefined || before === null) return null;
  if (!before) return <small className="acc-card__change">{t("ui.acc.noPrevious")}</small>;
  const pct = Math.round(((now - before) / Math.abs(before)) * 100);
  return <small className={`acc-card__change ${pct >= 0 ? "is-up" : "is-down"}`}>{pct >= 0 ? "▲" : "▼"} {Math.abs(pct)}% {t("ui.acc.vsPrevious")}</small>;
}
function Dashboard({ go }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [range, setRange] = useState(presetRange("month"));
  const d = useApi(`/api/accounting/dashboard?${new URLSearchParams(range)}`);
  const [entry, setEntry] = useState(null);
  if (!d.data) return <><PeriodPicker value={range} onChange={setRange} /><Loading /></>;
  const c = d.data.cards;
  const cards = [
    ["income", "arrow-down-left", c.income, "reports"], ["expenses", "arrow-up-right", c.expenses, "expenses"], ["profit", "chart-line", c.profit, "reports"],
    ["cash", "book-open", c.cash, "cash"], ["customers", "users", c.customers, "customers"], ["suppliers", "truck", c.suppliers, "suppliers"]
  ];
  return (
    <>
      <div className="toolbar"><PeriodPicker value={range} onChange={setRange} />{d.data.method === "cash" && <span className="acc-basis">{t("ui.acc.cashBasis")}</span>}</div>
      <div className="acc-cards">
        {cards.map(([key, icon, v, tab]) => (
          <button key={key} type="button" className={`acc-card acc-card--${key}`} onClick={() => go(tab)}>
            <span className="acc-card__head"><Icon name={icon} /><span>{t(`ui.acc.cards.${key}`)}</span></span>
            <strong className={key === "profit" && v.now < 0 ? "is-neg" : ""}>{m(v.now)}</strong>
            {"before" in v ? <Change now={v.now} before={v.before} /> : v.overdue > 0 ? <small className="acc-card__change is-down">{fill(t("ui.acc.overdueAmount"), { amount: m(v.overdue) })}</small> : <small className="acc-card__change">&nbsp;</small>}
          </button>
        ))}
      </div>
      <div className="split-view">
        <section className="panel-card">
          <h2 className="panel-card__title">{t("ui.acc.chartTitle")}</h2>
          <IncomeChart data={d.data.chart} />
        </section>
        <section className="panel-card">
          <h2 className="panel-card__title">{t("ui.acc.tabs.cash")}</h2>
          <ul className="acc-accounts">
            {d.data.accounts.map((a) => <li key={a.id}><Icon name={a.kind === "bank" ? "landmark" : "wallet"} /><span>{a.name}</span><b className={a.balance < 0 ? "is-neg" : ""}>{m(a.balance)}</b></li>)}
            <li className="acc-accounts__total"><span>{t("ui.acc.total")}</span><b>{m(c.cash.now)}</b></li>
          </ul>
          <h2 className="panel-card__title acc-gap">{t("ui.acc.outstanding")}</h2>
          <dl className="sub-card__facts">
            <div><dt>{t("ui.acc.cards.customers")}</dt><dd>{m(c.customers.now)}{c.customers.overdue > 0 && <small className="cell-sub is-neg">{fill(t("ui.acc.overdueAmount"), { amount: m(c.customers.overdue) })}</small>}</dd></div>
            <div><dt>{t("ui.acc.cards.suppliers")}</dt><dd>{m(c.suppliers.now)}{c.suppliers.overdue > 0 && <small className="cell-sub is-warn">{fill(t("ui.acc.olderThan30"), { amount: m(c.suppliers.overdue) })}</small>}</dd></div>
          </dl>
        </section>
      </div>
      <section className="panel-card">
        <h2 className="panel-card__title">{t("ui.acc.recent")}</h2>
        <TxTable rows={d.data.recent} onOpen={setEntry} lang={lang} />
      </section>
      {entry && <EntryModal id={entry} onClose={() => setEntry(null)} />}
    </>
  );
}

/* income and expenses per day / month (bars side by side) */
function IncomeChart({ data }) {
  const { t } = useLanguage();
  const m = useMoney();
  if (!data.length) return <EmptyState icon="chart-line" text={t("ui.acc.noData")} />;
  const max = Math.max(1, ...data.flatMap((x) => [x.income, x.expenses]));
  const W = 640, H = 220, pad = 26, step = (W - pad * 2) / data.length, bw = Math.max(2, Math.min(18, step / 2 - 2));
  const y = (v) => H - pad - (Math.max(0, v) / max) * (H - pad * 2);
  return (
    <div className="acc-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t("ui.acc.chartTitle")}>
        <line x1={pad} x2={W - pad} y1={H - pad} y2={H - pad} className="acc-chart__axis" />
        {data.map((x, i) => {
          const cx = pad + step * i + step / 2;
          return (
            <g key={x.key}>
              <rect x={cx - bw - 1} y={y(x.income)} width={bw} height={H - pad - y(x.income)} rx="2" className="acc-chart__in"><title>{`${x.key} · ${t("ui.acc.cards.income")}: ${m(x.income)}`}</title></rect>
              <rect x={cx + 1} y={y(x.expenses)} width={bw} height={H - pad - y(x.expenses)} rx="2" className="acc-chart__out"><title>{`${x.key} · ${t("ui.acc.cards.expenses")}: ${m(x.expenses)}`}</title></rect>
              {(data.length <= 12 || i % Math.ceil(data.length / 10) === 0) && <text x={cx} y={H - 8} textAnchor="middle" className="acc-chart__label">{x.key.length > 7 ? x.key.slice(8) : x.key.slice(2)}</text>}
            </g>
          );
        })}
      </svg>
      <p className="acc-legend"><span className="is-in" />{t("ui.acc.cards.income")} <span className="is-out" />{t("ui.acc.cards.expenses")}</p>
    </div>
  );
}

/* what an entry is: its source, or for a money movement the kind of movement (expense, customer payment, transfer…) */
const kindLabel = (t, e) => { const src = e.type || e.source; const k = src === "money" ? String(e.ref || "").replace(/-\d+$/, "") : src; const l = t(`ui.acc.sources.${k}`); return l.startsWith("ui.") ? t(`ui.acc.sources.${src}`) : l; };
function TxTable({ rows, onOpen, lang }) {
  const { t } = useLanguage();
  const m = useMoney();
  if (!rows.length) return <EmptyState icon="book-open" text={t("ui.acc.noData")} />;
  return (
    <div className="table-wrap"><table className="table table--compact">
      <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.acc.reference")}</th><th>{t("ui.acc.description")}</th><th>{t("ui.acc.type")}</th><th className="num">{t("ui.acc.amount")}</th></tr></thead>
      <tbody>{rows.map((e) => (
        <tr key={e.id} className="is-clickable" onClick={() => onOpen(e.id)}>
          <td>{date(e.date, lang)}</td><td><code className="action-code">{e.ref || "—"}</code></td>
          <td>{e.description}{e.kind === "reversal" && <small className="cell-sub is-warn">{t("ui.acc.reversal")}</small>}</td>
          <td>{kindLabel(t, e)}</td><td className="num">{m(e.amount)}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function EntryModal({ id, onClose }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const d = useApi(`/api/accounting/entries/${id}`);
  const e = d.data?.entry;
  return (
    <Modal title={e ? `${e.ref || "—"} · ${date(e.date, lang)}` : "…"} onClose={onClose} wide>
      {!d.data ? <Loading /> : (
        <>
          <p className="muted">{e.description} · {t(`ui.acc.sources.${e.source}`)}{e.kind === "reversal" ? ` · ${t("ui.acc.reversal")}` : ""}{e.revision > 1 ? ` · ${fill(t("ui.acc.revision"), { n: e.revision })}` : ""}</p>
          <table className="table table--compact">
            <thead><tr><th>{t("ui.acc.account")}</th><th className="num">{t("ui.acc.debit")}</th><th className="num">{t("ui.acc.credit")}</th></tr></thead>
            <tbody>{d.data.lines.map((l, i) => <tr key={i}><td><code className="action-code">{l.code}</code> {l.account}</td><td className="num">{l.debit ? m(l.debit) : ""}</td><td className="num">{l.credit ? m(l.credit) : ""}</td></tr>)}</tbody>
          </table>
          <p className="muted acc-note"><Icon name="lock" /> {t("ui.acc.postedNote")}</p>
        </>
      )}
    </Modal>
  );
}

/* ---------- customer / supplier debts ---------- */
function Debts({ kind }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const can = usePerm();
  const isC = kind === "customer";
  const d = useApi(`/api/accounting/${isC ? "receivables" : "payables"}`);
  const [open, setOpen] = useState(null);
  const [paying, setPaying] = useState(null);
  if (!d.data) return <Loading />;
  const docsOf = (pid) => d.data.documents.filter((x) => x.partyId === pid);
  const canPay = can(isC ? "payments.receive" : "purchases.pay");
  return (
    <>
      <div className="acc-cards acc-cards--3">
        <div className="acc-card is-static"><span className="acc-card__head"><Icon name={isC ? "users" : "truck"} /><span>{t(`ui.acc.cards.${isC ? "customers" : "suppliers"}`)}</span></span><strong>{m(d.data.total)}</strong>
          {Math.abs(d.data.books - d.data.total) > 0.01 && <small className="acc-card__change">{fill(t("ui.acc.booksNote"), { amount: m(d.data.books) })}</small>}</div>
        {isC && <div className="acc-card is-static"><span className="acc-card__head"><Icon name="alert" /><span>{t("ui.acc.overdue")}</span></span><strong className={d.data.overdue > 0 ? "is-neg" : ""}>{m(d.data.overdue)}</strong></div>}
        <div className="acc-card is-static acc-aging"><span className="acc-card__head"><Icon name="clock" /><span>{t("ui.acc.aging")}</span></span>
          <ul>{d.data.aging.map((a) => <li key={a.bucket}><span>{t(`ui.acc.buckets.${a.bucket}`)}</span><b>{m(a.amount)}</b></li>)}</ul></div>
      </div>
      {d.data.parties.length === 0 ? <EmptyState icon="check" text={t(isC ? "ui.acc.noCustomerDebts" : "ui.acc.noSupplierDebts")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t(isC ? "ui.common.customer" : "ui.common.supplier")}</th><th className="num">{t("ui.acc.documents")}</th><th className="num">{t("ui.acc.original")}</th><th className="num">{t("ui.acc.paid")}</th><th className="num">{t("ui.acc.remaining")}</th><th>{t("ui.acc.oldest")}</th><th /></tr></thead>
          <tbody>{d.data.parties.map((p) => (
            <FragmentRows key={p.id} open={open === p.id}
              row={(
                <tr>
                  <td><button type="button" className="link-btn acc-party" onClick={() => setOpen(open === p.id ? null : p.id)} aria-expanded={open === p.id}>
                    <Icon name={open === p.id ? "chevron-down" : "chevron-right"} /> <strong>{p.name}</strong></button>
                    {p.overdue > 0 && <small className="cell-sub is-neg">{fill(t("ui.acc.overdueAmount"), { amount: m(p.overdue) })}</small>}</td>
                  <td className="num">{p.documents}</td><td className="num">{m(p.total)}</td><td className="num">{m(p.paid)}</td><td className="num"><b>{m(p.balance)}</b></td>
                  <td>{date(p.oldest, lang)}</td>
                  <td className="row-actions">{canPay && <button type="button" className="btn btn--primary btn--sm" onClick={() => setPaying(p)}>{t(isC ? "ui.acc.receivePayment" : "ui.acc.makePayment")}</button>}</td>
                </tr>
              )}
              detail={(
                <tr className="acc-docs"><td colSpan={7}>
                  <table className="table table--compact">
                    <thead><tr><th>{t("ui.acc.reference")}</th><th>{t("ui.common.date")}</th>{isC && <th>{t("ui.acc.due")}</th>}<th className="num">{t("ui.acc.original")}</th><th className="num">{t("ui.acc.paid")}</th><th className="num">{t("ui.acc.remaining")}</th><th>{t("ui.common.status")}</th></tr></thead>
                    <tbody>{docsOf(p.id).map((x) => (
                      <tr key={`${x.kind}${x.id}`}>
                        <td>{x.kind === "invoice" ? <Link to={`/app/invoices/${x.id}`}>{x.ref}</Link> : x.kind === "sale" ? <Link to={`/app/sales/${x.id}`}>{x.ref}</Link> : x.ref}</td>
                        <td>{date(x.date, lang)}</td>{isC && <td>{date(x.due, lang)}</td>}<td className="num">{m(x.total)}</td><td className="num">{m(x.paid)}</td><td className="num">{m(x.balance)}</td>
                        <td><span className={`badge-status badge-status--${x.status}`}>{t(`ui.status.${x.status}`)}</span>{x.daysLate > 0 && isC && <small className="cell-sub is-neg">{fill(t("ui.acc.daysLate"), { n: x.daysLate })}</small>}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </td></tr>
              )} />
          ))}</tbody>
        </table></div>
      )}
      <p className="muted acc-note"><Icon name="info" /> {t(isC ? "ui.acc.allocationNoteCustomer" : "ui.acc.allocationNoteSupplier")}</p>
      {paying && <PayModal kind={kind} party={paying} onClose={() => setPaying(null)} onDone={() => { setPaying(null); d.reload(); }} />}
    </>
  );
}
const FragmentRows = ({ row, detail, open }) => <>{row}{open && detail}</>;

function PayModal({ kind, party, onClose, onDone }) {
  const { t } = useLanguage();
  const m = useMoney();
  const isC = kind === "customer";
  const [f, setF] = useState({ amount: String(party.balance), method: "cash", bankAccountId: "", reference: "" });
  const sub = useSubmit();
  const save = async (e) => {
    e.preventDefault();
    const body = { amount: Number(f.amount), method: f.method, bankAccountId: f.bankAccountId || null, reference: f.reference || null };
    if (await sub.run(() => apiRequest(`/api/${isC ? "customers" : "suppliers"}/${party.id}/payments`, { method: "POST", body }))) onDone();
  };
  return (
    <Modal title={`${t(isC ? "ui.acc.receivePayment" : "ui.acc.makePayment")} · ${party.name}`} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <p className="muted">{fill(t("ui.acc.owes"), { amount: m(party.balance) })}</p>
        <Field label={t("ui.acc.amount")} error={sub.fieldErrors.amount}><input className="input input--big" type="number" min="0.01" step="0.01" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} autoFocus /></Field>
        <PaymentFields method={f.method} onMethod={(v) => setF({ ...f, method: v })} bankId={f.bankAccountId} onBank={(v) => setF({ ...f, bankAccountId: v })} errors={sub.fieldErrors} />
        <Field label={`${t("ui.acc.reference")} ${t("ui.common.optional")}`}><input className="input" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} /></Field>
        <p className="muted">{t(isC ? "ui.acc.allocationNoteCustomer" : "ui.acc.allocationNoteSupplier")}</p>
        <FormError error={sub.formError?.errors ? null : sub.formError} />
        <div className="form-actions"><button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
          <button type="submit" className="btn btn--primary" disabled={sub.busy || !(Number(f.amount) > 0)}><Icon name="check" /><span>{t("ui.common.save")}</span></button></div>
      </form>
    </Modal>
  );
}

/* ---------- general ledger: every account, then one account's statement ---------- */
const SOURCES = ["sale", "invoice", "purchase", "return", "expense", "other_income", "waste", "stock", "money"];
function GeneralLedger() {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [range, setRange] = useState(presetRange("month"));
  const [account, setAccount] = useState("");
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [entry, setEntry] = useState(null);
  const gl = useApi(`/api/accounting/reports/gl?${new URLSearchParams(range)}`);
  const st = useApi(account ? `/api/accounting/reports/ledger?${new URLSearchParams({ ...range, account, page, ...(source ? { source } : {}), ...(q ? { q } : {}) })}` : null);
  const open = (id) => { setAccount(String(id)); setPage(1); setSource(""); setQ(""); };
  const term = search.trim().toLowerCase();
  const accounts = (gl.data?.accounts || []).filter((a) => !term || `${a.code} ${a.name}`.toLowerCase().includes(term));
  const s = st.data;
  return (
    <section className="panel-card acc-report">
      <div className="acc-report__head">
        <h2>{account && s?.account ? <><button type="button" className="link-btn" onClick={() => setAccount("")}><Icon name="arrow-left" /> {t("ui.acc.backToAll")}</button> · {t("ui.acc.accountStatement")}</> : t("ui.acc.tabs.ledger")}</h2>
        <div className="acc-report__tools no-print">
          <PeriodPicker value={range} onChange={(r) => { setRange(r); setPage(1); }} />
          <select className="input input--auto" value={account} onChange={(e) => (e.target.value ? open(e.target.value) : setAccount(""))} aria-label={t("ui.acc.account")}>
            <option value="">{t("ui.acc.allAccounts")}</option>
            {(gl.data?.accounts || []).map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
          </select>
          {account ? (<>
            <select className="input input--auto" value={source} onChange={(e) => { setSource(e.target.value); setPage(1); }} aria-label={t("ui.acc.type")}>
              <option value="">{t("ui.acc.allSources")}</option>{SOURCES.map((x) => <option key={x} value={x}>{t(`ui.acc.sources.${x}`)}</option>)}
            </select>
            <input className="input input--auto" placeholder={t("ui.acc.refSearch")} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
            <ExportButtons reportKey="general_ledger" params={{ ...range, account, source, q }} />
          </>) : (<>
            <input className="input input--auto" placeholder={t("ui.acc.searchAccounts")} value={search} onChange={(e) => setSearch(e.target.value)} />
            <ExportButtons reportKey="gl_summary" params={range} />
          </>)}
        </div>
      </div>
      <p className="muted acc-report__period">{date(range.from, lang)} – {date(range.to, lang)}{account && s?.account ? ` · ${s.account.code} ${s.account.name}` : ""}</p>
      {!account ? (
        !gl.data ? <Loading /> : accounts.length === 0 ? <EmptyState icon="book" text={t("ui.acc.noData")} /> : (<>
          <p className="muted acc-note"><Icon name="info" /> {t("ui.acc.glHelp")}</p>
          <div className="table-wrap"><table className="table table--compact acc-gl">
            <thead><tr><th>{t("ui.acc.code")}</th><th>{t("ui.acc.account")}</th><th>{t("ui.acc.type")}</th><th className="num">{t("ui.acc.openingCol")}</th><th className="num">{t("ui.acc.debit")}</th><th className="num">{t("ui.acc.credit")}</th><th className="num">{t("ui.acc.closingCol")}</th></tr></thead>
            <tbody>{accounts.map((a) => (
              <tr key={a.id} className="is-clickable" onClick={() => open(a.id)}>
                <td><code className="action-code">{a.code}</code></td><td>{a.name}</td><td>{t(`ui.acc.types.${a.type}`)}</td>
                <td className="num">{m(a.opening)}</td><td className="num">{a.debit ? m(a.debit) : ""}</td><td className="num">{a.credit ? m(a.credit) : ""}</td><td className="num"><b>{m(a.closing)}</b></td>
              </tr>
            ))}</tbody>
            {!term && <tfoot className="table-summary"><tr><td colSpan={4}>{t("ui.acc.total")}</td><td className="num"><b>{m(gl.data.totals.debit)}</b></td><td className="num"><b>{m(gl.data.totals.credit)}</b></td><td /></tr></tfoot>}
          </table></div>
        </>)
      ) : !s ? <Loading /> : !s.account ? <EmptyState icon="book" text={t("ui.acc.chooseAccount")} /> : (<>
        <div className="acc-aging-row">
          <div><small>{t("ui.acc.openingCol")}</small><b>{m(s.opening)}</b></div>
          <div><small>{t("ui.acc.debit")}</small><b>{m(s.totals.debit)}</b></div>
          <div><small>{t("ui.acc.credit")}</small><b>{m(s.totals.credit)}</b></div>
          <div><small>{t("ui.acc.closingCol")}</small><b>{m(s.closing)}</b></div>
        </div>
        <div className="table-wrap"><table className="table table--compact">
          <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.acc.reference")}</th><th>{t("ui.acc.description")}</th><th>{t("ui.acc.type")}</th><th className="num">{t("ui.acc.debit")}</th><th className="num">{t("ui.acc.credit")}</th><th className="num">{t("ui.acc.balance")}</th></tr></thead>
          <tbody>
            {s.page === 1 && !s.filtered && <tr className="acc-subtotal"><td colSpan={6}>{t("ui.acc.opening")}</td><td className="num">{m(s.opening)}</td></tr>}
            {s.lines.length === 0 && <tr><td colSpan={7} className="muted">{t("ui.acc.noData")}</td></tr>}
            {s.lines.map((l, i) => (
              <tr key={`${l.entryId}-${i}`} className="is-clickable" onClick={() => setEntry(l.entryId)}>
                <td>{date(l.date, lang)}</td><td><code className="action-code">{l.ref || "—"}</code></td>
                <td>{l.description}{l.kind === "reversal" && <small className="cell-sub is-warn">{t("ui.acc.reversal")}</small>}</td>
                <td>{kindLabel(t, l)}</td>
                <td className="num">{l.debit ? m(l.debit) : ""}</td><td className="num">{l.credit ? m(l.credit) : ""}</td><td className="num">{m(l.balance)}</td>
              </tr>
            ))}
            {s.page === s.pages && !s.filtered && <tr className="acc-total"><td colSpan={6}>{t("ui.acc.closing")}</td><td className="num">{m(s.closing)}</td></tr>}
          </tbody>
        </table></div>
        {s.pages > 1 && (
          <div className="acc-pager no-print">
            <button type="button" className="btn btn--outline btn--sm" disabled={s.page <= 1} onClick={() => setPage(s.page - 1)}><Icon name="chevron-left" /><span>{t("ui.acc.prev")}</span></button>
            <span className="muted">{fill(t("ui.acc.pageOf"), { p: s.page, n: s.pages })} · {fill(t("ui.acc.linesCount"), { n: s.count })}</span>
            <button type="button" className="btn btn--outline btn--sm" disabled={s.page >= s.pages} onClick={() => setPage(s.page + 1)}><span>{t("ui.acc.next")}</span><Icon name="chevron-right" /></button>
          </div>
        )}
      </>)}
      {entry && <EntryModal id={entry} onClose={() => setEntry(null)} />}
    </section>
  );
}

/* ---------- trial balance: opening, the period's movements, closing — debits and credits ---------- */
function TrialBalance() {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [range, setRange] = useState(presetRange("month"));
  const d = useApi(`/api/accounting/reports/trial?${new URLSearchParams(range)}`);
  const v = (x) => (x ? m(x) : "");
  const data = d.data;
  return (
    <section className="panel-card acc-report">
      <div className="acc-report__head">
        <h2>{t("ui.acc.tabs.trial")}</h2>
        <div className="acc-report__tools no-print">
          <PeriodPicker value={range} onChange={setRange} />
          <ExportButtons reportKey="trial_balance" params={range} />
        </div>
      </div>
      <p className="muted acc-report__period">{date(range.from, lang)} – {date(range.to, lang)}</p>
      {!data ? <Loading /> : data.accounts.length === 0 ? <EmptyState icon="layers" text={t("ui.acc.noData")} /> : (<>
        <p className={`form-status ${data.balanced ? "form-status--success" : "form-status--error"}`}>
          <Icon name={data.balanced ? "check" : "alert"} /> {data.balanced ? t("ui.acc.balanced") : t("ui.acc.notBalanced")}
          {!data.balanced && <> · {fill(t("ui.acc.differenceNote"), { amount: m(data.difference) })}</>}
        </p>
        <div className="table-wrap"><table className="table table--compact acc-tb">
          <thead>
            <tr><th rowSpan={2}>{t("ui.acc.code")}</th><th rowSpan={2}>{t("ui.acc.account")}</th><th colSpan={2} className="num acc-tb__group">{t("ui.acc.openingCol")}</th><th colSpan={2} className="num acc-tb__group">{t("ui.acc.movements")}</th><th colSpan={2} className="num acc-tb__group">{t("ui.acc.closingCol")}</th></tr>
            <tr>{[0, 1, 2].flatMap((i) => [<th key={`d${i}`} className="num">{t("ui.acc.debit")}</th>, <th key={`c${i}`} className="num">{t("ui.acc.credit")}</th>])}</tr>
          </thead>
          <tbody>{data.accounts.map((a) => (
            <tr key={a.id}><td><code className="action-code">{a.code}</code></td><td>{a.name}</td>
              <td className="num">{v(a.openingDebit)}</td><td className="num">{v(a.openingCredit)}</td><td className="num">{v(a.debit)}</td><td className="num">{v(a.credit)}</td>
              <td className="num"><b>{v(a.closingDebit)}</b></td><td className="num"><b>{v(a.closingCredit)}</b></td></tr>
          ))}</tbody>
          <tfoot className="table-summary"><tr><td colSpan={2}>{t("ui.acc.total")}</td>
            {["openingDebit", "openingCredit", "debit", "credit", "closingDebit", "closingCredit"].map((k) => <td key={k} className="num"><b>{m(data.totals[k])}</b></td>)}</tr>
            {!data.balanced && <tr><td colSpan={2}>{t("ui.acc.difference")}</td><td colSpan={4} /><td colSpan={2} className="num is-neg"><b>{m(data.difference)}</b></td></tr>}
          </tfoot>
        </table></div>
        <p className="muted acc-note"><Icon name="lock" /> {t("ui.acc.trialHelp")}</p>
      </>)}
    </section>
  );
}

/* ---------- financial reports ---------- */
const REPORTS = ["pnl", "balance", "cashflow", "position", "income", "expenses", "cash", "receivables", "payables", "transactions"];
const AS_AT = new Set(["balance", "position"]);
const REPORT_KEY = { pnl: "income_statement", balance: "balance_sheet", cashflow: "cash_flow", position: "financial_position", income: "income_summary", expenses: "expense_summary",
  receivables: "receivables_payables", payables: "receivables_payables" };
function Reports() {
  const { t } = useLanguage();
  const [type, setType] = useState("pnl");
  const [range, setRange] = useState(presetRange("month"));
  return (
    <div className="acc-reports">
      <nav className="acc-reports__nav" aria-label={t("ui.acc.tabs.reports")}>
        <ul className="group-links">
          {REPORTS.map((r) => (
            <li key={r}><button type="button" className={"group-link acc-report-link" + (type === r ? " is-current" : "")} aria-current={type === r ? "true" : undefined} onClick={() => setType(r)}>
              <span className="group-link__text"><strong>{t(`ui.acc.reports.${r}`)}</strong></span><Icon name="chevron-right" className="group-link__go" />
            </button></li>
          ))}
        </ul>
      </nav>
      <section className="panel-card acc-report">
        {/* a fresh view per report: one report's data is never drawn as another's while loading */}
        <ReportView key={type} type={type} range={range} setRange={setRange} />
      </section>
    </div>
  );
}

function ReportView({ type, range, setRange }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [q, setQ] = useState("");
  const [entry, setEntry] = useState(null);
  const asAt = AS_AT.has(type);
  const path = type === "receivables" || type === "payables" ? `/api/accounting/${type}`
    : `/api/accounting/reports/${type}?${new URLSearchParams({ ...range, ...(type === "transactions" && q ? { q } : {}) })}`;
  const d = useApi(path);
  const csv = useMemo(() => toCsv(type, d.data), [type, d.data]);
  // the cash-basis profit and loss has no PDF of its own (the books' statement is accrual): print / Excel of this screen
  const key = type === "pnl" && d.data?.method === "cash" ? null : REPORT_KEY[type];
  return (
    <>
      <div className="acc-report__head">
        <h2>{t(`ui.acc.reports.${type}`)}</h2>
        <div className="acc-report__tools no-print">
          {asAt ? <label className="acc-asat"><span>{t("ui.acc.asAt")}</span><input className="input" type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
            : type !== "receivables" && type !== "payables" && <PeriodPicker value={range} onChange={setRange} />}
          {type === "transactions" && <input className="input input--auto" placeholder={t("ui.common.searchPh")} value={q} onChange={(e) => setQ(e.target.value)} />}
          <ExportButtons reportKey={key} params={asAt ? { to: range.to } : range} csv={csv} csvName={`${type}-${range.from}-${range.to}.csv`} />
        </div>
      </div>
      <p className="muted acc-report__period">{asAt ? fill(t("ui.acc.asAtDate"), { date: date(range.to, lang) }) : type === "receivables" || type === "payables" ? fill(t("ui.acc.asAtDate"), { date: date(isoDate(new Date()), lang) }) : `${date(range.from, lang)} – ${date(range.to, lang)}`}</p>
      {!d.data ? <Loading /> : <ReportBody type={type} data={d.data} m={m} t={t} lang={lang} onOpen={setEntry} />}
      {entry && <EntryModal id={entry} onClose={() => setEntry(null)} />}
    </>
  );
}

const Rows = ({ rows, m, total, t, label }) => (
  <>
    {rows.length === 0 && <tr><td className="acc-indent muted">{t("ui.acc.noneYet")}</td><td /></tr>}
    {rows.map((r) => <tr key={r.id || r.name}><td className="acc-indent">{r.code && <code className="action-code">{r.code}</code>} {r.name}</td><td className="num">{m(r.balance)}</td></tr>)}
    {total !== undefined && <tr className="acc-subtotal"><td>{label || t("ui.acc.total")}</td><td className="num">{m(total)}</td></tr>}
  </>
);
const Section = ({ title }) => <tr className="acc-section"><td colSpan={2}>{title}</td></tr>;
const Total = ({ label, value, m, neg }) => <tr className="acc-total"><td>{label}</td><td className={`num ${neg && value < 0 ? "is-neg" : ""}`}>{m(value)}</td></tr>;
const Ok = ({ ok, t, yes, no }) => (ok ? <span className="badge-status badge-status--paid">{t(yes)}</span> : <span className="badge-status badge-status--overdue">{t(no)}</span>);

function ReportBody({ type, data, m, t, lang, onOpen }) {
  if (type === "pnl") {
    if (data.method === "cash") {
      return (
        <table className="table acc-statement"><tbody>
          <Section title={t("ui.acc.cashBasis")} />
          {data.lines.map((l) => <tr key={`${l.kind}${l.direction}`}><td className="acc-indent">{t(`ui.acc.sources.${l.kind}`)} · {t(`ui.acc.dir.${l.direction}`)}</td><td className="num">{m(l.amount)}</td></tr>)}
          <tr className="acc-subtotal"><td>{t("ui.acc.cards.income")}</td><td className="num">{m(data.income)}</td></tr>
          <tr className="acc-subtotal"><td>{t("ui.acc.cards.expenses")}</td><td className="num">{m(data.expenses)}</td></tr>
          <Total label={t("ui.acc.netProfit")} value={data.profit} m={m} neg />
        </tbody></table>
      );
    }
    const s = data.totals;
    return (
      <table className="table acc-statement"><tbody>
        <Section title={t("ui.acc.operatingRevenue")} />
        <Rows rows={data.revenue} m={m} t={t} total={s.revenue} label={t("ui.acc.totalOperatingRevenue")} />
        <Section title={t("ui.acc.cogs")} />
        <Rows rows={data.cogs} m={m} t={t} total={s.cogs} label={t("ui.acc.totalCogs")} />
        <Total label={t("ui.acc.grossProfit")} value={s.gross} m={m} neg />
        <Section title={t("ui.acc.operatingExpenses")} />
        <Rows rows={data.operatingExpenses} m={m} t={t} total={s.operatingExpenses} label={t("ui.acc.totalOperatingExpenses")} />
        <Total label={t("ui.acc.operatingProfit")} value={s.operatingProfit} m={m} neg />
        <Section title={t("ui.acc.otherIncome")} />
        <Rows rows={data.otherIncome} m={m} t={t} total={s.otherIncome} label={t("ui.acc.totalOtherIncome")} />
        <Section title={t("ui.acc.otherExpenses")} />
        <Rows rows={data.otherExpenses} m={m} t={t} total={s.otherExpenses} label={t("ui.acc.totalOtherExpenses")} />
        <Total label={t("ui.acc.netProfit")} value={s.net} m={m} neg />
      </tbody></table>
    );
  }
  if (type === "balance") {
    const s = data.totals;
    return (
      <table className="table acc-statement"><tbody>
        <Section title={t("ui.acc.currentAssets")} />
        <Rows rows={data.currentAssets} m={m} t={t} total={s.currentAssets} label={t("ui.acc.totalCurrentAssets")} />
        <Section title={t("ui.acc.nonCurrentAssets")} />
        <Rows rows={data.nonCurrentAssets} m={m} t={t} total={s.nonCurrentAssets} label={t("ui.acc.totalNonCurrentAssets")} />
        <Total label={t("ui.acc.totalAssets")} value={s.assets} m={m} />
        <Section title={t("ui.acc.currentLiabilities")} />
        <Rows rows={data.currentLiabilities} m={m} t={t} total={s.currentLiabilities} label={t("ui.acc.totalCurrentLiabilities")} />
        <Section title={t("ui.acc.longTermLiabilities")} />
        <Rows rows={data.longTermLiabilities} m={m} t={t} total={s.longTermLiabilities} label={t("ui.acc.totalLongTermLiabilities")} />
        <tr className="acc-subtotal"><td>{t("ui.acc.totalLiabilities")}</td><td className="num">{m(s.liabilities)}</td></tr>
        <Section title={t("ui.acc.ownersEquity")} />
        <Rows rows={[...data.equity, { id: "p", name: t("ui.acc.profitToDate"), balance: data.profitToDate }]} m={m} t={t} total={s.equity} label={t("ui.acc.totalEquity")} />
        <tr className="acc-total"><td>{t("ui.acc.liabilitiesAndEquity")} <Ok ok={s.balanced} t={t} yes="ui.acc.balanced" no="ui.acc.notBalanced" /></td><td className="num">{m(s.liabilitiesAndEquity)}</td></tr>
      </tbody></table>
    );
  }
  if (type === "cashflow") {
    const s = data.totals;
    const block = (key, list, total, label) => (<>
      <Section title={t(`ui.acc.${key}`)} />
      {list.length === 0 && <tr><td className="acc-indent muted">{t("ui.acc.noneYet")}</td><td /></tr>}
      {list.map((x) => <tr key={`${key}${x.id}`}><td className="acc-indent">{x.name}<small className="cell-sub">{t("ui.acc.inflow")} {m(x.inflow)} · {t("ui.acc.outflow")} {m(x.outflow)}</small></td><td className={`num ${x.net < 0 ? "is-neg" : ""}`}>{m(x.net)}</td></tr>)}
      <tr className="acc-subtotal"><td>{t(label)}</td><td className="num">{m(total)}</td></tr>
    </>);
    return (
      <table className="table acc-statement"><tbody>
        <tr className="acc-subtotal"><td>{t("ui.acc.openingCash")}</td><td className="num">{m(s.opening)}</td></tr>
        {block("operating", data.operating, s.operating, "ui.acc.netOperating")}
        {block("investing", data.investing, s.investing, "ui.acc.netInvesting")}
        {block("financing", data.financing, s.financing, "ui.acc.netFinancing")}
        {data.transfers.length > 0 && block("transfers", data.transfers, s.transfers, "ui.acc.netTransfers")}
        <tr className="acc-subtotal"><td>{t("ui.acc.netChange")}</td><td className="num">{m(s.netChange)}</td></tr>
        <tr className="acc-total"><td>{t("ui.acc.closingCash")} <Ok ok={s.reconciled} t={t} yes="ui.acc.reconciled" no="ui.acc.notReconciled" /></td><td className="num">{m(s.closing)}</td></tr>
      </tbody></table>
    );
  }
  if (type === "position") {
    const f = data.figures;
    const keys = ["cash", "receivables", "inventory", "currentAssets", "totalAssets", "payables", "taxes", "currentLiabilities", "totalLiabilities", "equity", "profitToDate", "workingCapital"];
    return (<>
      <p className="muted acc-note"><Icon name="info" /> {t("ui.acc.positionHelp")}</p>
      <div className="acc-position">
        {keys.map((k) => <div key={k} className={["totalAssets", "totalLiabilities", "equity", "workingCapital"].includes(k) ? "is-main" : ""}><small>{t(`ui.acc.figures.${k}`)}</small><b className={f[k] < 0 ? "is-neg" : ""}>{m(f[k])}</b></div>)}
        <div><small>{t("ui.acc.figures.currentRatio")}</small><b>{f.currentRatio ?? "—"}</b></div>
        <div><small>{t("ui.acc.figures.debtToEquity")}</small><b>{f.debtToEquity ?? "—"}</b></div>
      </div>
    </>);
  }
  if (type === "income" || type === "expenses") {
    return (
      <>
        <table className="table acc-statement"><tbody><Rows rows={data.accounts} m={m} t={t} total={data.total} /></tbody></table>
        {data.items.length > 0 && <>
          <h3 className="acc-h3">{t(type === "income" ? "ui.acc.otherIncomeList" : "ui.acc.expenseList")}</h3>
          <div className="table-wrap"><table className="table table--compact">
            <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.common.category")}</th><th>{t("ui.acc.description")}</th><th className="num">{t("ui.acc.amount")}</th></tr></thead>
            <tbody>{data.items.map((x) => <tr key={x.id}><td>{date(x.date, lang)}</td><td>{t(`ui.money.${type === "income" ? "incomeCategories" : "categories"}.${x.category}`)}</td><td>{x.description || "—"}</td><td className="num">{m(x.amount)}</td></tr>)}</tbody>
          </table></div>
        </>}
      </>
    );
  }
  if (type === "cash") {
    const sum = (k) => data.accounts.reduce((s, a) => s + a[k], 0);
    return (
      <div className="table-wrap"><table className="table">
        <thead><tr><th>{t("ui.acc.account")}</th><th className="num">{t("ui.acc.opening")}</th><th className="num">{t("ui.acc.moneyIn")}</th><th className="num">{t("ui.acc.moneyOut")}</th><th className="num">{t("ui.acc.closing")}</th></tr></thead>
        <tbody>{data.accounts.map((a) => <tr key={a.id}><td>{a.name}</td><td className="num">{m(a.opening)}</td><td className="num">{m(a.in)}</td><td className="num">{m(a.out)}</td><td className="num"><b>{m(a.closing)}</b></td></tr>)}</tbody>
        <tfoot className="table-summary"><tr><td>{t("ui.acc.total")}</td><td className="num">{m(sum("opening"))}</td><td className="num">{m(sum("in"))}</td><td className="num">{m(sum("out"))}</td><td className="num"><b>{m(sum("closing"))}</b></td></tr></tfoot>
      </table></div>
    );
  }
  if (type === "receivables" || type === "payables") {
    return (
      <>
        <div className="acc-aging-row">{data.aging.map((a) => <div key={a.bucket}><small>{t(`ui.acc.buckets.${a.bucket}`)}</small><b>{m(a.amount)}</b></div>)}</div>
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t(type === "receivables" ? "ui.common.customer" : "ui.common.supplier")}</th><th className="num">{t("ui.acc.original")}</th><th className="num">{t("ui.acc.paid")}</th><th className="num">{t("ui.acc.remaining")}</th><th className="num">{t("ui.acc.overdue")}</th></tr></thead>
          <tbody>{data.parties.map((p) => <tr key={p.id}><td>{p.name}</td><td className="num">{m(p.total)}</td><td className="num">{m(p.paid)}</td><td className="num"><b>{m(p.balance)}</b></td><td className="num">{p.overdue ? m(p.overdue) : "—"}</td></tr>)}</tbody>
          <tfoot className="table-summary"><tr><td>{t("ui.acc.total")}</td><td /><td /><td className="num"><b>{m(data.total)}</b></td><td className="num">{m(data.overdue)}</td></tr></tfoot>
        </table></div>
      </>
    );
  }
  if (type === "transactions") return <TxTable rows={data.entries} onOpen={onOpen} lang={lang} />;
  return null;
}

/* Excel of a screen without its own catalogue report (cash basis profit, cash & bank, transactions) */
function toCsv(type, d) {
  if (!d) return null;
  if (type === "pnl" && d.method === "cash") return { head: ["kind", "direction", "amount"], rows: [...d.lines.map((l) => [l.kind, l.direction, l.amount]), ["", "profit", d.profit]] };
  if (type === "cash") return { head: ["account", "opening", "in", "out", "closing"], rows: d.accounts.map((a) => [a.name, a.opening, a.in, a.out, a.closing]) };
  if (type === "transactions") return { head: ["date", "reference", "description", "type", "amount"], rows: d.entries.map((e) => [e.date, e.ref, e.description, e.source, e.amount]) };
  return null;
}

/* ---------- books (Advanced): chart of accounts ---------- */
function Books() {
  const { t } = useLanguage();
  const m = useMoney();
  const can = usePerm();
  const d = useApi("/api/accounting/chart");
  const [editing, setEditing] = useState(null);
  if (!d.data) return <Loading />;
  const types = ["asset", "liability", "equity", "revenue", "cogs", "expense"];
  return (
    <>
      <p className="muted acc-note"><Icon name="info" /> {t("ui.acc.chartHelp")}</p>
      <div className="group-sections">
        {types.map((ty) => {
          const rows = d.data.accounts.filter((a) => a.type === ty);
          if (!rows.length) return null;
          return (
            <section key={ty} className="group-section">
              <h2 className="group-section__title">{t(`ui.acc.types.${ty}`)}</h2>
              <ul className="acc-chart-list">{rows.map((a) => (
                <li key={a.id}><code className="action-code">{a.code}</code><span>{a.name}</span><b>{m(a.balance)}</b>
                  {can("accounting.manage") && <button type="button" className="icon-btn" title={t("ui.acc.rename")} aria-label={t("ui.acc.rename")} onClick={() => setEditing(a)}><Icon name="pencil" /></button>}</li>
              ))}</ul>
            </section>
          );
        })}
      </div>
      {editing && <RenameAccount account={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); d.reload(); }} />}
    </>
  );
}
function RenameAccount({ account, onClose, onDone }) {
  const { t } = useLanguage();
  const [name, setName] = useState(account.name);
  const sub = useSubmit();
  const save = async (e) => { e.preventDefault(); if (await sub.run(() => apiRequest(`/api/accounting/chart/${account.id}`, { method: "PATCH", body: { name } }))) onDone(); };
  return (
    <Modal title={`${account.code} · ${t("ui.acc.rename")}`} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <Field label={t("ui.common.name")} error={sub.fieldErrors.name}><input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus /></Field>
        <p className="muted">{t("ui.acc.renameNote")}</p>
        <FormError error={sub.formError?.errors ? null : sub.formError} />
        <div className="form-actions"><button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button><button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.common.save")}</button></div>
      </form>
    </Modal>
  );
}

/* ---------- settings ---------- */
function Settings({ meta }) {
  const { t } = useLanguage();
  const s = useApi("/api/accounting/settings");
  const [f, setF] = useState(null);
  const [saved, setSaved] = useState(false);
  const sub = useSubmit();
  const canManage = meta.data?.canManage;
  if (!s.data) return <Loading />;
  const v = f || s.data;
  const save = async (e) => { e.preventDefault(); setSaved(false); if (await sub.run(() => apiRequest("/api/accounting/settings", { method: "PUT", body: v }))) { setSaved(true); s.reload(); } };
  const months = Array.from({ length: 12 }, (_, i) => new Date(2026, i, 1).toLocaleString(undefined, { month: "long" }));
  return (
    <form onSubmit={save} className="acc-settings">
      <section className="panel-card">
        <h2 className="panel-card__title">{t("ui.acc.method")}</h2>
        {["accrual", "cash"].map((mth) => (
          <label key={mth} className={"db-choice__opt" + (v.method === mth ? " is-on" : "")}>
            <input type="radio" name="method" value={mth} checked={v.method === mth} disabled={!canManage} onChange={() => setF({ ...v, method: mth })} />
            <span><strong>{t(`ui.acc.methods.${mth}`)}</strong><small>{t(`ui.acc.methodHelp.${mth}`)}</small></span>
          </label>
        ))}
      </section>
      <section className="panel-card">
        <h2 className="panel-card__title">{t("ui.acc.financialYear")}</h2>
        <Field label={t("ui.acc.fyStart")}><select className="input" value={v.fyStartMonth} disabled={!canManage} onChange={(e) => setF({ ...v, fyStartMonth: Number(e.target.value) })}>{months.map((mn, i) => <option key={i} value={i + 1}>{mn}</option>)}</select></Field>
        <dl className="sub-card__facts">
          <div><dt>{t("ui.acc.modeLabel")}</dt><dd>{t(`ui.acc.modes.${meta.data?.mode || "simple"}`)} <small className="muted">· {t("ui.acc.modeByFaatix")}</small></dd></div>
          <div><dt>{t("ui.acc.currency")}</dt><dd>{meta.data?.currency}</dd></div>
        </dl>
      </section>
      <FormError error={sub.formError} />
      {canManage ? <div className="form-actions"><button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.common.save")}</button>{saved && <span className="slug-ok"><Icon name="check" /> {t("ui.common.saved")}</span>}</div>
        : <p className="muted">{t("ui.acc.ownerOnly")}</p>}
    </form>
  );
}
