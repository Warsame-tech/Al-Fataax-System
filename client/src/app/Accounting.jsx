import { createContext, useContext, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { useAuth } from "../auth/AuthContext.jsx";
import { apiRequest } from "../services/api.js";
import { PageHeader, useApi, usePerm, useMoney, useSubmit, Modal, Field, FormError, Loading, EmptyState, DateRange, downloadCsv, isoDate, useErrorText } from "./ui.jsx";
import { date, fill } from "./format.js";
import { useReportExport } from "./PdfReports.jsx";

/*
 * Accounting (server: routes/accounting.js, lib/accounting.js keeps the books, lib/statements.js computes the statements).
 * Three sections: General ledger · Trial balance · Financial reports. Settings (and, in Advanced mode, the chart of accounts)
 * are buttons in the page header. Income, expenses, cash & bank and debts have their own pages elsewhere in the app.
 * Everything comes from the posted double-entry books: sales, invoices, purchases, returns, expenses (payroll included),
 * other income, stock adjustments, waste and every money movement are posted automatically — nothing is typed twice,
 * nothing posted is ever edited (corrections are reversals). Exports (PDF / Excel) use the same numbers (routes/pdfReports.js).
 */
const SECTIONS = [{ id: "ledger", icon: "book" }, { id: "trial", icon: "layers" }, { id: "reports", icon: "file-chart" }];
const TYPES = ["asset", "liability", "equity", "revenue", "cogs", "expense"];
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
      <Icon name="calendar" />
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

/* the frame every section uses: title + period on the left, exports on the right, then the filters, then the content */
function View({ title, sub, exports, filters, children }) {
  return (
    <section className="panel-card acc-view">
      <header className="acc-view__head">
        <div className="acc-view__title"><h2>{title}</h2>{sub && <p>{sub}</p>}</div>
        {exports}
      </header>
      {filters && <div className="acc-view__filters no-print">{filters}</div>}
      {children}
    </section>
  );
}
/* a row of summary figures above a table */
const Stats = ({ items }) => (
  <div className="acc-stats">{items.map((x) => <div key={x.label} className={x.tone ? `is-${x.tone}` : ""}><small>{x.label}</small><b>{x.value}</b></div>)}</div>
);

export default function Accounting() {
  const { t } = useLanguage();
  const { accountingMode } = useAuth();
  const [params, setParams] = useSearchParams();
  const meta = useApi("/api/accounting/meta");
  const mode = meta.data?.mode || accountingMode || "simple";
  const views = ["ledger", "trial", "reports", "settings", ...(mode === "advanced" ? ["books"] : [])];
  const view = views.includes(params.get("tab")) ? params.get("tab") : "ledger";
  const go = (id) => setParams(id === "ledger" ? {} : { tab: id }, { replace: true });
  const headBtn = (id, icon) => (
    <button type="button" className={`btn btn--outline btn--sm acc-headbtn${view === id ? " is-on" : ""}`} onClick={() => go(view === id ? "ledger" : id)} aria-pressed={view === id}>
      <Icon name={icon} /><span>{t(`ui.acc.tabs.${id}`)}</span>
    </button>
  );
  return (
    <MetaContext.Provider value={meta.data}>
      <div className="page acc-page">
        <PageHeader icon="landmark" title={t("app.modules.accounting")} actions={<div className="acc-headactions">
          {mode === "advanced" && headBtn("books", "grid")}
          {headBtn("settings", "settings")}
        </div>} />
        <nav className="acc-nav" aria-label={t("app.modules.accounting")}>
          {SECTIONS.map((s) => (
            <button key={s.id} type="button" className={`acc-nav__item${view === s.id ? " is-on" : ""}`} aria-current={view === s.id ? "page" : undefined} onClick={() => go(s.id)}>
              <span className="acc-nav__icon"><Icon name={s.icon} /></span>
              <span className="acc-nav__text"><strong>{t(`ui.acc.tabs.${s.id}`)}</strong><small>{t(`ui.acc.nav.${s.id}`)}</small></span>
            </button>
          ))}
        </nav>
        {view === "ledger" && <GeneralLedger />}
        {view === "trial" && <TrialBalance />}
        {view === "reports" && <Reports />}
        {view === "settings" && <Settings meta={meta} />}
        {view === "books" && <Books />}
      </div>
    </MetaContext.Provider>
  );
}

/* ---------- general ledger: every account (by type), then one account's statement ---------- */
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
  const all = gl.data?.accounts || [];
  const accounts = all.filter((a) => !term || `${a.code} ${a.name}`.toLowerCase().includes(term));
  const s = st.data;
  const period = `${date(range.from, lang)} – ${date(range.to, lang)}`;
  const accountSelect = (
    <select className="input input--auto" value={account} onChange={(e) => (e.target.value ? open(e.target.value) : setAccount(""))} aria-label={t("ui.acc.account")}>
      <option value="">{t("ui.acc.allAccounts")}</option>
      {all.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
    </select>
  );

  if (account) {
    return (
      <View title={s?.account ? <>{s.account.name} <code className="action-code">{s.account.code}</code></> : t("ui.acc.accountStatement")}
        sub={<><button type="button" className="link-btn" onClick={() => setAccount("")}><Icon name="arrow-left" /> {t("ui.acc.backToAll")}</button> · {t("ui.acc.accountStatement")} · {period}</>}
        exports={<ExportButtons reportKey="general_ledger" params={{ ...range, account, source, q }} />}
        filters={<>
          <PeriodPicker value={range} onChange={(r) => { setRange(r); setPage(1); }} />
          {accountSelect}
          <select className="input input--auto" value={source} onChange={(e) => { setSource(e.target.value); setPage(1); }} aria-label={t("ui.acc.type")}>
            <option value="">{t("ui.acc.allSources")}</option>{SOURCES.map((x) => <option key={x} value={x}>{t(`ui.acc.sources.${x}`)}</option>)}
          </select>
          <div className="acc-search"><Icon name="search-glass" /><input className="input" placeholder={t("ui.acc.refSearch")} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
        </>}>
        {!s ? <Loading /> : !s.account ? <EmptyState icon="book" text={t("ui.acc.chooseAccount")} /> : (<>
          <Stats items={[{ label: t("ui.acc.openingCol"), value: m(s.opening) }, { label: t("ui.acc.debit"), value: m(s.totals.debit) },
            { label: t("ui.acc.credit"), value: m(s.totals.credit) }, { label: t("ui.acc.closingCol"), value: m(s.closing), tone: "main" }]} />
          <div className="table-wrap acc-table"><table className="table table--compact">
            <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.acc.reference")}</th><th>{t("ui.acc.description")}</th><th>{t("ui.acc.type")}</th><th className="num">{t("ui.acc.debit")}</th><th className="num">{t("ui.acc.credit")}</th><th className="num">{t("ui.acc.balance")}</th></tr></thead>
            <tbody>
              {s.page === 1 && !s.filtered && <tr className="acc-edge"><td colSpan={6}>{t("ui.acc.opening")}</td><td className="num">{m(s.opening)}</td></tr>}
              {s.lines.length === 0 && <tr><td colSpan={7} className="muted acc-empty">{t("ui.acc.noData")}</td></tr>}
              {s.lines.map((l, i) => (
                <tr key={`${l.entryId}-${i}`} className="is-clickable" onClick={() => setEntry(l.entryId)}>
                  <td className="nowrap">{date(l.date, lang)}</td><td><code className="action-code">{l.ref || "—"}</code></td>
                  <td>{l.description}{l.kind === "reversal" && <small className="cell-sub is-warn">{t("ui.acc.reversal")}</small>}</td>
                  <td className="muted">{kindLabel(t, l)}</td>
                  <td className="num">{l.debit ? m(l.debit) : ""}</td><td className="num">{l.credit ? m(l.credit) : ""}</td><td className="num"><b>{m(l.balance)}</b></td>
                </tr>
              ))}
              {s.page === s.pages && !s.filtered && <tr className="acc-edge"><td colSpan={6}>{t("ui.acc.closing")}</td><td className="num">{m(s.closing)}</td></tr>}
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
      </View>
    );
  }

  return (
    <View title={t("ui.acc.tabs.ledger")} sub={period} exports={<ExportButtons reportKey="gl_summary" params={range} />}
      filters={<>
        <PeriodPicker value={range} onChange={setRange} />
        {accountSelect}
        <div className="acc-search"><Icon name="search-glass" /><input className="input" placeholder={t("ui.acc.searchAccounts")} value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      </>}>
      {!gl.data ? <Loading /> : all.length === 0 ? <EmptyState icon="book" text={t("ui.acc.noData")} /> : (<>
        <Stats items={[{ label: t("ui.acc.accountsCount"), value: all.length }, { label: t("ui.acc.totalDebit"), value: m(gl.data.totals.debit) },
          { label: t("ui.acc.totalCredit"), value: m(gl.data.totals.credit) }]} />
        <div className="table-wrap acc-table"><table className="table table--compact acc-gl">
          <thead><tr><th>{t("ui.acc.code")}</th><th>{t("ui.acc.account")}</th><th className="num">{t("ui.acc.openingCol")}</th><th className="num">{t("ui.acc.debit")}</th><th className="num">{t("ui.acc.credit")}</th><th className="num">{t("ui.acc.closingCol")}</th><th aria-hidden="true" /></tr></thead>
          {TYPES.map((ty) => {
            const rows = accounts.filter((a) => a.type === ty);
            if (!rows.length) return null;
            return (
              <tbody key={ty}>
                <tr className="acc-group"><td colSpan={7}>{t(`ui.acc.types.${ty}`)}</td></tr>
                {rows.map((a) => (
                  <tr key={a.id} className="is-clickable" onClick={() => open(a.id)}>
                    <td><code className="action-code">{a.code}</code></td><td>{a.name}</td>
                    <td className="num muted">{m(a.opening)}</td><td className="num">{a.debit ? m(a.debit) : "—"}</td><td className="num">{a.credit ? m(a.credit) : "—"}</td>
                    <td className="num"><b>{m(a.closing)}</b></td><td className="acc-go"><Icon name="chevron-right" /></td>
                  </tr>
                ))}
              </tbody>
            );
          })}
          {!term && <tfoot className="table-summary"><tr><td colSpan={3}>{t("ui.acc.total")}</td><td className="num"><b>{m(gl.data.totals.debit)}</b></td><td className="num"><b>{m(gl.data.totals.credit)}</b></td><td colSpan={2} /></tr></tfoot>}
        </table></div>
        <p className="muted acc-note"><Icon name="info" /> {t("ui.acc.glHelp")}</p>
      </>)}
    </View>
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
    <View title={t("ui.acc.tabs.trial")} sub={`${date(range.from, lang)} – ${date(range.to, lang)}`}
      exports={<ExportButtons reportKey="trial_balance" params={range} />} filters={<PeriodPicker value={range} onChange={setRange} />}>
      {!data ? <Loading /> : data.accounts.length === 0 ? <EmptyState icon="layers" text={t("ui.acc.noData")} /> : (<>
        <Stats items={[{ label: t("ui.acc.totalDebit"), value: m(data.totals.closingDebit) }, { label: t("ui.acc.totalCredit"), value: m(data.totals.closingCredit) },
          { label: t("ui.acc.status"), tone: data.balanced ? "ok" : "bad",
            value: <><Icon name={data.balanced ? "check" : "alert"} /> {data.balanced ? t("ui.acc.balanced") : fill(t("ui.acc.differenceNote"), { amount: m(data.difference) })}</> }]} />
        <div className="table-wrap acc-table"><table className="table table--compact acc-tb">
          <thead>
            <tr><th rowSpan={2}>{t("ui.acc.code")}</th><th rowSpan={2}>{t("ui.acc.account")}</th><th colSpan={2} className="acc-tb__group">{t("ui.acc.openingCol")}</th><th colSpan={2} className="acc-tb__group">{t("ui.acc.movements")}</th><th colSpan={2} className="acc-tb__group is-closing">{t("ui.acc.closingCol")}</th></tr>
            <tr>{[0, 1, 2].flatMap((i) => [<th key={`d${i}`} className="num">{t("ui.acc.debit")}</th>, <th key={`c${i}`} className="num">{t("ui.acc.credit")}</th>])}</tr>
          </thead>
          {TYPES.map((ty) => {
            const rows = data.accounts.filter((a) => a.type === ty);
            if (!rows.length) return null;
            return (
              <tbody key={ty}>
                <tr className="acc-group"><td colSpan={8}>{t(`ui.acc.types.${ty}`)}</td></tr>
                {rows.map((a) => (
                  <tr key={a.id}><td><code className="action-code">{a.code}</code></td><td>{a.name}</td>
                    <td className="num muted">{v(a.openingDebit)}</td><td className="num muted">{v(a.openingCredit)}</td><td className="num">{v(a.debit)}</td><td className="num">{v(a.credit)}</td>
                    <td className="num is-closing"><b>{v(a.closingDebit)}</b></td><td className="num is-closing"><b>{v(a.closingCredit)}</b></td></tr>
                ))}
              </tbody>
            );
          })}
          <tfoot className="table-summary"><tr><td colSpan={2}>{t("ui.acc.total")}</td>
            {["openingDebit", "openingCredit", "debit", "credit", "closingDebit", "closingCredit"].map((k) => <td key={k} className="num"><b>{m(data.totals[k])}</b></td>)}</tr>
          </tfoot>
        </table></div>
        <p className="muted acc-note"><Icon name="lock" /> {t("ui.acc.trialHelp")}</p>
      </>)}
    </View>
  );
}

/* ---------- financial reports ---------- */
const STATEMENTS = ["pnl", "balance", "cashflow", "position"];
const OTHER_REPORTS = ["income", "expenses", "cash", "receivables", "payables", "transactions"];
const REPORT_ICON = { pnl: "chart-line", balance: "landmark", cashflow: "swap", position: "activity", income: "arrow-down-left", expenses: "arrow-up-right", cash: "book-open",
  receivables: "users", payables: "truck", transactions: "history" };
const AS_AT = new Set(["balance", "position"]);
const REPORT_KEY = { pnl: "income_statement", balance: "balance_sheet", cashflow: "cash_flow", position: "financial_position", income: "income_summary", expenses: "expense_summary",
  receivables: "receivables_payables", payables: "receivables_payables" };
function Reports() {
  const { t } = useLanguage();
  const [type, setType] = useState("pnl");
  const [range, setRange] = useState(presetRange("month"));
  const link = (r) => (
    <li key={r}><button type="button" className={"acc-rlink" + (type === r ? " is-on" : "")} aria-current={type === r ? "true" : undefined} onClick={() => setType(r)}>
      <Icon name={REPORT_ICON[r]} /><span>{t(`ui.acc.reports.${r}`)}</span>
    </button></li>
  );
  return (
    <div className="acc-reports">
      <nav className="acc-reports__nav panel-card" aria-label={t("ui.acc.tabs.reports")}>
        <h3>{t("ui.acc.statementsGroup")}</h3>
        <ul>{STATEMENTS.map(link)}</ul>
        <h3>{t("ui.acc.otherReports")}</h3>
        <ul>{OTHER_REPORTS.map(link)}</ul>
      </nav>
      {/* a fresh view per report: one report's data is never drawn as another's while loading */}
      <ReportView key={type} type={type} range={range} setRange={setRange} />
    </div>
  );
}

function ReportView({ type, range, setRange }) {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [q, setQ] = useState("");
  const [entry, setEntry] = useState(null);
  const asAt = AS_AT.has(type);
  const debts = type === "receivables" || type === "payables";
  const path = debts ? `/api/accounting/${type}`
    : `/api/accounting/reports/${type}?${new URLSearchParams({ ...range, ...(type === "transactions" && q ? { q } : {}) })}`;
  const d = useApi(path);
  const csv = useMemo(() => toCsv(type, d.data), [type, d.data]);
  // the cash-basis profit and loss has no PDF of its own (the books' statement is accrual): print / Excel of this screen
  const key = type === "pnl" && d.data?.method === "cash" ? null : REPORT_KEY[type];
  const sub = asAt ? fill(t("ui.acc.asAtDate"), { date: date(range.to, lang) }) : debts ? fill(t("ui.acc.asAtDate"), { date: date(isoDate(new Date()), lang) }) : `${date(range.from, lang)} – ${date(range.to, lang)}`;
  const filters = asAt ? <label className="acc-asat"><span>{t("ui.acc.asAt")}</span><input className="input" type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
    : debts ? null : <>
      <PeriodPicker value={range} onChange={setRange} />
      {type === "transactions" && <div className="acc-search"><Icon name="search-glass" /><input className="input" placeholder={t("ui.common.searchPh")} value={q} onChange={(e) => setQ(e.target.value)} /></div>}
    </>;
  return (
    <View title={t(`ui.acc.reports.${type}`)} sub={sub} filters={filters}
      exports={<ExportButtons reportKey={key} params={asAt ? { to: range.to } : range} csv={csv} csvName={`${type}-${range.from}-${range.to}.csv`} />}>
      {!d.data ? <Loading /> : <ReportBody type={type} data={d.data} m={m} t={t} lang={lang} onOpen={setEntry} />}
      {entry && <EntryModal id={entry} onClose={() => setEntry(null)} />}
    </View>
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
