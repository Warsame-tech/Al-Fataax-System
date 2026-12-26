import { useRef, useState } from "react";
import Icon from "../../components/Icon.jsx";
import { useLanguage } from "../../i18n/LanguageContext.jsx";
import { PageHeader, useApi, useMoney, Loading, EmptyState, DateRange, daysAgo, isoDate, downloadCsv, ActionMenu } from "../ui.jsx";
import { qty, date } from "../format.js";
import { savePdf } from "../pdf.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import { BranchTable, BRANCH_COLS } from "../Branches.jsx";

const TYPES = ["sales", "profit", "inventory", "lowStock", "receivables", "payables", "purchases", "expenses", "cashflow", "bestSellers"];
const TYPE_ICON = { branches: "store", sales: "chart-line", profit: "wallet", inventory: "package", lowStock: "alert", receivables: "users", payables: "truck", purchases: "truck", expenses: "wallet", cashflow: "book-open", bestSellers: "chart-line" };
const NO_DATES = new Set(["inventory", "lowStock", "receivables", "payables"]);
const PERCENT = new Set(["margin"]);
const COUNTS = new Set(["documents", "products", "customers", "suppliers", "outOfStock", "lowStock"]);

export default function Reports() {
  const { t, lang } = useLanguage();
  const m = useMoney();
  const [type, setType] = useState("sales");
  const [range, setRange] = useState({ from: daysAgo(29), to: isoDate(new Date()) });
  // Branches: each branch side by side (only with 2+ branches, and not for staff tied to one branch)
  const { branches } = useAuth();
  const types = !branches?.fixed && (branches?.list || []).filter((b) => b.isActive !== false).length > 1 ? [...TYPES, "branches"] : TYPES;
  const isBranches = type === "branches";
  const r = useApi(isBranches ? null : `/api/reports/${type}?${new URLSearchParams(range)}`);
  const br = useApi(isBranches ? `/api/branches/summary?${new URLSearchParams(range)}` : null);
  const d = isBranches ? br.data : r.data;
  const loading = isBranches ? br.loading : r.loading;
  const reportRef = useRef(null);
  const [savingPdf, setSavingPdf] = useState(false);
  const exportPdf = async () => {
    if (savingPdf) return;
    setSavingPdf(true);
    try { await savePdf(reportRef.current, NO_DATES.has(type) ? `${type}.pdf` : `${type}-${range.from}-${range.to}.pdf`); }
    finally { setSavingPdf(false); }
  };

  const cell = (col, kind, row) => {
    const v = row[col];
    if (kind === "money") return m(v);
    if (kind === "qty") return qty(v);
    if (kind === "date") return date(v, lang);
    if (kind === "label") return t(`ui.reports.lines.${v}`);
    if (kind === "category") return t(`ui.money.categories.${v}`);
    if (kind === "status") return t(`ui.reports.stockStatus.${v}`);
    return v ?? "—";
  };
  const exportCsv = () => d && (isBranches ? downloadCsv(`branches-${range.from}-${range.to}.csv`,
    [t("ui.branches.branch"), ...BRANCH_COLS.map((k) => t(`ui.branches.cols.${k}`))],
    [...d.branches.map((b) => [b.name, ...BRANCH_COLS.map((k) => b[k])]), [t("ui.branches.consolidated"), ...BRANCH_COLS.map((k) => d.total[k])]]) : downloadCsv(`${type}-${range.from}-${range.to}.csv`,
    d.columns.map(([c]) => t(`ui.reports.cols.${c}`)),
    d.rows.map((row) => d.columns.map(([c, kind]) => (kind === "label" ? t(`ui.reports.lines.${row[c]}`) : row[c] ?? "")))));

  return (
    <div className="page report-page">
      <PageHeader icon="file-chart" title={t("ui.reports.title")} actions={
        <ActionMenu label={t("ui.groups.printExport")} icon="printer" items={[
          { label: t("invoice.printOnly"), icon: "printer", onClick: () => window.print() },
          { label: t(savingPdf ? "invoice.savingPdf" : "invoice.savePdf"), icon: "download", onClick: exportPdf, disabled: !d || savingPdf },
          { label: t("ui.common.exportCsv"), icon: "download", onClick: exportCsv, disabled: !d }
        ]} />
      } />
      <div className="report-types no-print">
        {types.map((x) => (
          <button key={x} type="button" aria-pressed={type === x} onClick={() => setType(x)}><Icon name={TYPE_ICON[x]} /><span>{t(`ui.reports.types.${x}`)}</span></button>
        ))}
      </div>
      {!NO_DATES.has(type) && <div className="toolbar no-print"><DateRange value={range} onChange={setRange} /></div>}

      <section className="panel-card report" ref={reportRef}>
        <h2 className="report__title">{t(`ui.reports.types.${type}`)}{!NO_DATES.has(type) && <small> · {date(range.from, lang)} – {date(range.to, lang)}</small>}</h2>
        {loading && !d ? <Loading /> : !d ? <EmptyState text={t("ui.errors.failed")} /> : isBranches ? <BranchTable data={d} /> : (
          <>
            <div className="report__summary">
              {Object.entries(d.summary).map(([k, v]) => (
                <div key={k}><small>{t(`ui.reports.summary.${k}`)}</small><strong>{PERCENT.has(k) ? `${Math.round(Number(v || 0) * 10) / 10}%` : COUNTS.has(k) ? v : m(v)}</strong></div>
              ))}
            </div>
            {d.rows.length === 0 ? <EmptyState text={t("ui.common.noResults")} /> : (
              <div className="table-wrap"><table className="table table--compact">
                <thead><tr>{d.columns.map(([c, kind]) => <th key={c} className={["money", "qty", "number"].includes(kind) ? "num" : ""}>{t(`ui.reports.cols.${c}`)}</th>)}</tr></thead>
                <tbody>
                  {d.rows.map((row, i) => (
                    <tr key={i} className={type === "profit" && ["grossProfit", "netProfit", "netSales"].includes(row.label) ? "is-strong" : ""}>
                      {d.columns.map(([c, kind]) => <td key={c} className={(["money", "qty", "number"].includes(kind) ? "num" : "") + (kind === "money" && row[c] < 0 ? " is-neg" : "")}>{cell(c, kind, row)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
            {(type === "profit" || type === "sales") && <p className="report__note"><Icon name="info" />{t("ui.reports.note")}</p>}
          </>
        )}
      </section>
    </div>
  );
}
