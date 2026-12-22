import { useCallback, useEffect, useState } from "react";
import Icon from "../../components/Icon.jsx";
import { useLanguage } from "../../i18n/LanguageContext.jsx";
import { useAuth } from "../../auth/AuthContext.jsx";
import { apiRequest } from "../../services/api.js";
import { PageHeader } from "../ui.jsx";
import { fill, money, qty, date } from "../format.js";

const PERIODS = ["today", "week", "month", "year", "custom"];
const KIND_ICON = { sale: "cart", invoice: "receipt", purchase: "truck", expense: "wallet", payment: "arrow-down-left" };
const MONEY_IN = new Set(["sale", "invoice", "payment"]);

/*
 * Business overview module: key figures for a period (today / week / month / year /
 * custom), recent activity, low stock and best sellers. All figures come from
 * GET /api/dashboard for this business only; empty data shows empty states.
 * Roles without finance access see only stock and best sellers (the API hides the rest).
 */
/* embedded: shown on the dashboard under the quick actions (no page title, no page wrapper) */
export default function Overview({ embedded = false }) {
  const { t, lang } = useLanguage();
  const { business } = useAuth();
  const [period, setPeriod] = useState("today");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const [state, setState] = useState({ status: "loading", data: null });

  const load = useCallback(async (p = period, c = custom) => {
    if (p === "custom" && (!c.from || !c.to)) return;
    setState((s) => ({ status: "loading", data: s.data }));
    const qs = new URLSearchParams({ period: p, ...(p === "custom" ? c : {}) });
    try {
      setState({ status: "ready", data: await apiRequest(`/api/dashboard?${qs}`) });
    } catch {
      setState((s) => ({ status: "error", data: s.data }));
    }
  }, [period, custom]);

  useEffect(() => { if (period !== "custom") load(period); }, [period]); // eslint-disable-line react-hooks/exhaustive-deps

  const d = state.data;
  const cur = d?.currency || business?.currency || "USD";
  // the overview reads in whole cents ($46.88, not $46.8825); exact amounts stay in the reports
  const m = (v) => money(Math.round(Number(v || 0) * 100) / 100, cur, lang);
  const k = d?.kpis;

  // two plain groups: what happened in the period, and where the money stands now
  const FIGURES = k ? [
    { id: "sales", value: k.salesTotal, hint: fill(t("app.kpi.salesHint"), { n: k.salesCount }) },
    { id: "received", value: k.received, hint: t("app.kpi.receivedHint") },
    { id: "gross", value: k.grossProfit, hint: t("app.kpi.grossHint"), signed: true },
    { id: "net", value: k.netProfit, hint: t("app.kpi.netHint"), signed: true }
  ] : null;
  const BALANCES = k ? [
    { id: "cash", value: k.cash, hint: t("app.kpi.balanceHint") },
    { id: "bank", value: k.bank, hint: t("app.kpi.balanceHint") },
    { id: "receivables", value: k.receivables, hint: t("app.kpi.openHint") },
    { id: "payables", value: k.payables, hint: t("app.kpi.openHint") }
  ] : null;
  const periodName = period === "custom" && custom.from && custom.to ? `${date(custom.from, lang)} – ${date(custom.to, lang)}` : t(`app.period.${period}`);
  const group = (title, sub, items) => (
    <section className={"ov-group" + (state.status === "loading" ? " is-loading" : "")} aria-busy={state.status === "loading"}>
      <h2 className="ov-group__title">{title}{sub && <span>{sub}</span>}</h2>
      <div className="ov-stats">
        {(items || Array.from({ length: 4 }, (_, i) => ({ id: `s${i}` }))).map((c) => (
          <div key={c.id} className="ov-stat">
            {items ? (
              <>
                <h3>{t(`app.kpi.${c.id}`)}</h3>
                <p className={"ov-stat__value" + (c.signed && c.value < 0 ? " is-negative" : "")}>{m(c.value)}</p>
                <p className="ov-stat__hint">{c.hint}</p>
              </>
            ) : <div className="ov-stat__skeleton" />}
          </div>
        ))}
      </div>
    </section>
  );

  return (
    <div className={embedded ? "dash-overview" : "page"}>
      {!embedded && <PageHeader icon="chart-line" title={t("app.modules.overview")} />}
      {embedded && <h2 className="dash-title">{t("app.modules.overview")}</h2>}

      <div className="dash-period dash-period--light" role="group" aria-label={t("app.period.label")}>
        <div className="dash-period__tabs">
          {PERIODS.map((p) => (
            <button key={p} type="button" aria-pressed={period === p} onClick={() => setPeriod(p)}>{t(`app.period.${p}`)}</button>
          ))}
        </div>
        {period === "custom" && (
          <form className="dash-period__custom" onSubmit={(e) => { e.preventDefault(); load("custom", custom); }}>
            <label>{t("app.period.from")}<input type="date" value={custom.from} max={custom.to || undefined} required onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} /></label>
            <label>{t("app.period.to")}<input type="date" value={custom.to} min={custom.from || undefined} required onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} /></label>
            <button type="submit" className="btn btn--primary">{t("app.period.apply")}</button>
          </form>
        )}
      </div>

      {state.status === "error" && (
        <div className="dash-error" role="alert">
          <Icon name="alert" /><span>{t("app.loadFailed")}</span>
          <button type="button" className="btn btn--navy" onClick={() => load()}>{t("app.retry")}</button>
        </div>
      )}

      {(!d || d.finance) && group(t("app.sections.figures"), periodName, FIGURES)}
      {(!d || d.finance) && group(t("app.sections.balances"), null, BALANCES)}

      <section className="ov-panels">
        {(!d || d.finance) && (
          <article className="ov-card ov-card--wide">
            <h2 className="ov-card__title"><Icon name="clock" />{t("app.sections.recent")}</h2>
            {d && d.recent.length === 0 ? <p className="ov-empty">{t("app.empty.recent")}</p> : (
              <ul className="ov-list">
                {(d?.recent || []).map((r, i) => (
                  <li key={i} className="ov-row">
                    <span className="ov-row__icon"><Icon name={KIND_ICON[r.kind] || "receipt"} /></span>
                    <div className="ov-row__main">
                      <strong>{t(`app.kinds.${r.kind}`)}{r.ref ? ` · ${r.ref}` : ""}</strong>
                      <small>{date(r.at, lang, true)}</small>
                    </div>
                    {/* the sign says the direction: + money in, − money out */}
                    <span className={"ov-row__amount" + (MONEY_IN.has(r.kind) ? "" : " is-out")}>{MONEY_IN.has(r.kind) ? "+" : "−"}{m(r.amount)}</span>
                  </li>
                ))}
              </ul>
            )}
          </article>
        )}

        <article className="ov-card">
          <h2 className="ov-card__title"><Icon name="alert" />{t("app.sections.lowStock")}{d?.lowStock?.length > 0 && <span className="ov-count">{d.lowStock.length}</span>}</h2>
          {d && d.lowStock.length === 0 ? <p className="ov-empty">{t("app.empty.lowStock")}</p> : (
            <ul className="ov-list">
              {(d?.lowStock || []).map((p) => (
                <li key={p.id} className="ov-row">
                  <div className="ov-row__main">
                    <strong>{p.name}</strong>
                    <small>{fill(t("app.stock.min"), { min: qty(p.min) })}</small>
                  </div>
                  <span className={"ov-row__qty" + (p.qty <= 0 ? " is-out" : "")}>
                    {p.qty <= 0 ? t("app.stock.out") : fill(t("app.stock.left"), { qty: qty(p.qty), unit: p.unit })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="ov-card">
          <h2 className="ov-card__title"><Icon name="chart-line" />{t("app.sections.best")}</h2>
          {d && d.bestSellers.length === 0 ? <p className="ov-empty">{t("app.empty.best")}</p> : (
            <ol className="ov-list">
              {(d?.bestSellers || []).map((b, i) => (
                <li key={b.id} className="ov-row">
                  <span className="ov-row__rank">{i + 1}</span>
                  <div className="ov-row__main">
                    <strong>{b.name}</strong>
                    <small>{fill(t("app.sold"), { qty: qty(b.qty) })}</small>
                  </div>
                  <span className="ov-row__amount">{m(b.revenue)}</span>
                </li>
              ))}
            </ol>
          )}
        </article>
      </section>
    </div>
  );
}
