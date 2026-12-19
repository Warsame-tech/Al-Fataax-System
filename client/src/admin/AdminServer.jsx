import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { useApi, Loading, StatusBadge } from "../app/ui.jsx";
import { date, fill } from "../app/format.js";

/*
 * Super admin → Server: how the machine, MySQL, the databases, backups and the app are doing (GET /api/admin/server).
 * Refreshes every 15 seconds while the page is open and visible. Traffic is counted in memory, so it starts again
 * when the app restarts.
 */
const REFRESH_MS = 15000;
const bytes = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(1)} GB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
};
const pctOf = (used, total) => (total ? Math.round((used / total) * 1000) / 10 : 0);
/* usage level: blue while normal; the warning / critical colours always come with a word */
const level = (pct) => (pct >= 92 ? "critical" : pct >= 80 ? "warning" : "ok");

function useDuration() {
  const { t } = useLanguage();
  return (sec) => {
    const s = Number(sec) || 0;
    if (s < 3600) return fill(t("ui.admin.uptimeLong"), { d: 0, h: 0, m: Math.floor(s / 60) }).replace(/^0\D+0\D+/, "");
    return fill(t("ui.admin.uptimeLong"), { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600), m: Math.floor((s % 3600) / 60) });
  };
}

function Meter({ label, used, total, icon }) {
  const { t } = useLanguage();
  const pct = pctOf(used, total);
  const lv = level(pct);
  return (
    <div className={`srv-meter is-${lv}`}>
      <div className="srv-meter__top">
        <span className="srv-meter__label"><Icon name={icon} /> {label}</span>
        <span className="srv-meter__pct">{lv !== "ok" && <em>{t(lv === "critical" ? "ui.server.veryHigh" : "ui.server.high")}</em>}{pct}%</span>
      </div>
      <div className="srv-meter__track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={label}><span style={{ width: `${Math.min(100, pct)}%` }} /></div>
      {total !== 100 && <small className="srv-meter__sub">{fill(t("ui.server.ofTotal"), { used: bytes(used), total: bytes(total) })}</small>}
    </div>
  );
}

function Tile({ label, value, sub, tone }) {
  return (
    <div className={`srv-tile${tone ? ` is-${tone}` : ""}`}>
      <span className="srv-tile__label">{label}</span>
      <strong className="srv-tile__value">{value}</strong>
      {sub && <small className="srv-tile__sub">{sub}</small>}
    </div>
  );
}

function Facts({ rows }) {
  return <dl className="srv-facts">{rows.filter(Boolean).map(([k, v], i) => <div key={i}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

/* requests per minute: one series (blue bars), a red dot over minutes that had server errors, hover / focus tooltip, table view */
function TrafficChart({ minutes }) {
  const { t, lang } = useLanguage();
  const [hover, setHover] = useState(null);
  const max = Math.max(1, ...minutes.map((m) => m.requests));
  const nice = max <= 5 ? 5 : max <= 10 ? 10 : Math.ceil(max / 10) * 10;
  const time = (iso) => new Date(iso).toLocaleTimeString(lang === "so" ? "so-SO" : "en-GB", { hour: "2-digit", minute: "2-digit" });
  const h = hover !== null ? minutes[hover] : null;
  const busy = minutes.filter((m) => m.requests > 0);
  return (
    <div className="srv-chart">
      <div className="srv-chart__body" onMouseLeave={() => setHover(null)}>
        <div className="srv-chart__y" aria-hidden="true"><span>{nice}</span><span>{nice / 2}</span><span>0</span></div>
        <div className="srv-chart__plot">
          <div className="srv-chart__grid" aria-hidden="true"><span /><span /><span /></div>
          {minutes.map((m, i) => (
            <button key={m.at} type="button" className={"srv-chart__col" + (hover === i ? " is-on" : "")} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)}
              aria-label={`${time(m.at)}: ${fill(t("ui.server.tipRequests"), { n: m.requests })}${m.serverErrors ? `, ${fill(t("ui.server.tipErrors"), { n: m.serverErrors })}` : ""}`}>
              {m.serverErrors > 0 && <i className="srv-chart__err" style={{ bottom: `calc(${(m.requests / nice) * 100}% + 4px)` }} />}
              <span className="srv-chart__bar" style={{ height: m.requests ? `max(2px, ${(m.requests / nice) * 100}%)` : 0 }} />
            </button>
          ))}
          {h && (
            <div className={"srv-chart__tip" + (hover > minutes.length * 0.7 ? " is-left" : "")} style={{ left: `${((hover + 0.5) / minutes.length) * 100}%` }}>
              <strong>{time(h.at)}</strong>
              <span>{fill(t("ui.server.tipRequests"), { n: h.requests })}</span>
              {h.requests > 0 && <span>{fill(t("ui.server.tipAvg"), { ms: h.avgMs })}</span>}
              {h.serverErrors > 0 && <span className="srv-chart__tip-err">{fill(t("ui.server.tipErrors"), { n: h.serverErrors })}</span>}
            </div>
          )}
        </div>
      </div>
      <div className="srv-chart__x" aria-hidden="true"><span>{t("ui.server.minAgo")}</span><span>{t("ui.server.halfway")}</span><span>{t("ui.server.now")}</span></div>
      <div className="srv-chart__foot">
        <small className="muted"><i className="srv-chart__err srv-chart__err--key" /> {t("ui.server.errDot")}</small>
        <details className="srv-chart__table">
          <summary>{t("ui.server.asTable")}</summary>
          {busy.length === 0 ? <p className="muted">{t("ui.server.noTraffic")}</p> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t("ui.server.minute")}</th><th className="num">{t("ui.server.requests")}</th><th className="num">{t("ui.server.avgMs")}</th><th className="num">{t("ui.server.errors")}</th></tr></thead>
              <tbody>{busy.slice().reverse().map((m) => <tr key={m.at}><td>{time(m.at)}</td><td className="num">{m.requests}</td><td className="num">{m.avgMs}</td><td className="num">{m.serverErrors}</td></tr>)}</tbody>
            </table></div>
          )}
        </details>
      </div>
    </div>
  );
}

export default function ServerDashboard({ can }) {
  const { t, lang } = useLanguage();
  const dur = useDuration();
  const s = useApi(can("hosting") ? "/api/admin/server" : null);
  useEffect(() => {
    if (!can("hosting")) return undefined;
    const tick = setInterval(() => { if (!document.hidden) s.reload(); }, REFRESH_MS);
    return () => clearInterval(tick);
  }, [s.reload]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!can("hosting")) return <div className="page"><h1 className="admin-title">{t("ui.server.title")}</h1><p className="page-help">{t("ui.server.noAccess")}</p></div>;
  if (!s.data) return <div className="page"><h1 className="admin-title">{t("ui.server.title")}</h1><Loading /></div>;

  const d = s.data;
  const mem = d.machine.memory, disk = d.machine.disk, my = d.database.mysql || {};
  const memPct = pctOf(mem.total - mem.free, mem.total), diskPct = disk ? pctOf(disk.total - disk.free, disk.total) : 0;
  const tr = d.traffic;
  const backupAgeH = d.backups.lastAt ? (Date.now() - new Date(d.backups.lastAt).getTime()) / 3600000 : null;
  const backupWarn = backupAgeH === null || backupAgeH > 48;
  const overall = !d.database.connected ? "critical"
    : [level(d.machine.cpuPercent || 0), level(memPct), level(diskPct)].includes("critical") || tr.lastHour.serverErrors > 0 || backupWarn ? "warning" : "ok";
  const overallText = t(overall === "critical" ? "ui.server.dbDown" : overall === "warning" ? "ui.server.attention" : "ui.server.allGood");
  const updated = new Date(d.at).toLocaleTimeString(lang === "so" ? "so-SO" : "en-GB");

  return (
    <div className="page srv">
      <header className="srv-head">
        <div>
          <h1 className="admin-title">{t("ui.server.title")}</h1>
          <p className="muted">{t("ui.server.sub")}</p>
        </div>
        <div className="srv-head__right">
          <span className={`srv-status is-${overall}`}><Icon name={overall === "ok" ? "check" : "info"} /> {overallText}</span>
          <small className="muted">{fill(t("ui.server.updated"), { time: updated })}</small>
          <button type="button" className="btn btn--outline btn--sm" onClick={() => s.reload()} disabled={s.loading}><Icon name="history" /><span>{t("ui.server.refresh")}</span></button>
        </div>
      </header>

      <div className="srv-tiles">
        <Tile label={t("ui.server.requestsHour")} value={tr.lastHour.requests.toLocaleString()} />
        <Tile label={t("ui.server.avgResponse")} value={`${tr.lastHour.avgMs} ms`} />
        <Tile label={t("ui.server.errorsHour")} value={tr.lastHour.serverErrors} tone={tr.lastHour.serverErrors ? "bad" : null} sub={tr.lastHour.serverErrors ? t("ui.server.attention") : undefined} />
        <Tile label={t("ui.server.appUp")} value={dur(d.app.uptimeSec)} />
      </div>

      <section className="panel-card srv-card srv-card--wide">
        <h2 className="srv-card__title"><Icon name="activity" /> {t("ui.server.traffic")}</h2>
        <TrafficChart minutes={tr.minutes} />
      </section>

      <div className="srv-grid">
        <section className="panel-card srv-card">
          <h2 className="srv-card__title"><Icon name="server" /> {t("ui.server.machine")}</h2>
          <Meter label={t("ui.server.cpu")} icon="activity" used={d.machine.cpuPercent || 0} total={100} />
          <Meter label={t("ui.server.memory")} icon="layers" used={mem.total - mem.free} total={mem.total} />
          {disk && <Meter label={t("ui.server.disk")} icon="database" used={disk.total - disk.free} total={disk.total} />}
          {mem.swapTotal > 0 && <Meter label={t("ui.server.swap")} icon="swap" used={mem.swapTotal - mem.swapFree} total={mem.swapTotal} />}
          <Facts rows={[
            [t("ui.server.host"), d.machine.hostname],
            [t("ui.server.os"), `${d.machine.os} · ${d.machine.arch}`],
            [t("ui.server.cpuModel"), `${d.machine.cpuModel} · ${fill(t("ui.server.cores"), { n: d.machine.cores })}`],
            d.machine.load.some((x) => x > 0) && [t("ui.server.load"), d.machine.load.join(" · ")],
            [t("ui.server.machineUp"), dur(d.machine.uptimeSec)]
          ]} />
        </section>

        <section className="panel-card srv-card">
          <h2 className="srv-card__title"><Icon name="database" /> {t("ui.server.database")}</h2>
          <p><StatusBadge status={d.database.connected ? "active" : "suspended"} /> <span className="srv-inline">{t(d.database.connected ? "ui.server.connected" : "ui.server.notConnected")}</span></p>
          <Facts rows={[
            my.version && [t("ui.server.version"), my.version],
            [t("ui.server.ping"), `${d.database.pingMs} ms`],
            my.maxConnections && [t("ui.server.connections"), fill(t("ui.server.connOf"), { n: my.connections, max: my.maxConnections })],
            my.version && [t("ui.server.qps"), my.queriesPerSec],
            my.version && [t("ui.server.slow"), my.slowQueries],
            my.uptimeSec && [t("ui.server.dbUp"), dur(my.uptimeSec)]
          ]} />
        </section>

        <section className="panel-card srv-card">
          <h2 className="srv-card__title"><Icon name="layers" /> {t("ui.server.sizes")}</h2>
          <div className="srv-sizes">
            <Tile label={t("ui.server.central")} value={bytes(d.database.central.bytes)} sub={fill(t("ui.server.centralHint"), { n: d.database.central.sharedBusinesses })} />
            <Tile label={t("ui.server.ownDbs")} value={bytes(d.database.own.bytes)} sub={fill(t("ui.server.ownHint"), { n: d.database.own.count })} />
          </div>
          {d.database.own.largest.length === 0 ? <p className="muted">{t("ui.server.noOwn")}</p> : (<>
            <h3 className="srv-card__sub">{t("ui.server.largest")}</h3>
            <ul className="srv-bars">
              {d.database.own.largest.map((x) => (
                <li key={x.businessId} title={x.database}>
                  <span className="srv-bars__name">{x.business}</span>
                  <span className="srv-bars__track"><span style={{ width: `${Math.max(2, (x.bytes / (d.database.own.largest[0].bytes || 1)) * 100)}%` }} /></span>
                  <span className="srv-bars__val">{bytes(x.bytes)}</span>
                </li>
              ))}
            </ul>
          </>)}
        </section>

        <section className="panel-card srv-card">
          <h2 className="srv-card__title"><Icon name="download" /> {t("ui.server.backups")}</h2>
          {backupWarn && <p className="srv-warn"><Icon name="info" /> {t(d.backups.lastAt ? "ui.server.oldBackup" : "ui.server.noBackup")}</p>}
          <Facts rows={[
            [t("ui.server.lastBackup"), d.backups.lastAt ? date(d.backups.lastAt, lang, true) : t("ui.server.never")],
            d.backups.lastFailedAt && [t("ui.server.lastFailed"), date(d.backups.lastFailedAt, lang, true)],
            [t("ui.server.weekBackups"), d.backups.lastWeek],
            [t("ui.server.backupSize"), bytes(d.backups.bytes)]
          ]} />
          {can("backups") && <Link className="btn btn--outline btn--sm" to="/admin/backups">{t("ui.server.openBackups")}</Link>}
        </section>

        <section className="panel-card srv-card">
          <h2 className="srv-card__title"><Icon name="grid" /> {t("ui.server.app")}</h2>
          <Facts rows={[
            [t("ui.server.nodeVersion"), d.app.node],
            [t("ui.server.mode"), d.app.env],
            [t("ui.server.appMemory"), bytes(d.app.memory.rss)],
            [t("ui.server.heap"), `${bytes(d.app.memory.heapUsed)} / ${bytes(d.app.memory.heapTotal)}`],
            [t("ui.server.loopDelay"), `${tr.eventLoopDelayMs} ms`],
            [t("ui.server.sinceStart"), tr.sinceStart.requests.toLocaleString()]
          ]} />
        </section>

        <section className="panel-card srv-card">
          <h2 className="srv-card__title"><Icon name="briefcase" /> {t("ui.server.businesses")}</h2>
          <Facts rows={Object.entries(d.businesses).map(([k, n]) => [<StatusBadge key={k} status={k} />, n])} />
        </section>
      </div>
    </div>
  );
}
