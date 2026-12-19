import { monitorEventLoopDelay } from "node:perf_hooks";

/*
 * Live traffic counters for the super admin's Server dashboard — kept in memory only (they restart with the app).
 * One bucket per minute for the last 60 minutes: API requests, 4xx answers, 5xx answers, total time (ms) and the slowest one.
 * Nothing about who made a request is kept: only counts and times.
 */
const MINUTES = 60;
const buckets = new Map();   // minute number → { requests, clientErrors, serverErrors, ms, slowest }
const totals = { requests: 0, serverErrors: 0, since: new Date().toISOString() };
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

const minuteOf = (t) => Math.floor(t / 60000);
function bucket(min) {
  let b = buckets.get(min);
  if (!b) {
    b = { requests: 0, clientErrors: 0, serverErrors: 0, ms: 0, slowest: 0 };
    buckets.set(min, b);
    for (const k of buckets.keys()) if (k <= min - MINUTES) buckets.delete(k);
  }
  return b;
}

/* express middleware: counts /api requests when the answer has been sent */
export function trackRequests(req, res, next) {
  if (!req.path.startsWith("/api/")) return next();
  const t0 = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const b = bucket(minuteOf(Date.now()));
    b.requests++; b.ms += ms; if (ms > b.slowest) b.slowest = ms;
    if (res.statusCode >= 500) { b.serverErrors++; totals.serverErrors++; } else if (res.statusCode >= 400) b.clientErrors++;
    totals.requests++;
  });
  next();
}

/* the last 60 minutes, oldest first (empty minutes included), plus totals since the app started */
export function trafficReport() {
  const now = minuteOf(Date.now());
  const minutes = [];
  for (let m = now - MINUTES + 1; m <= now; m++) {
    const b = buckets.get(m) || { requests: 0, clientErrors: 0, serverErrors: 0, ms: 0, slowest: 0 };
    minutes.push({ at: new Date(m * 60000).toISOString(), requests: b.requests, clientErrors: b.clientErrors, serverErrors: b.serverErrors,
      avgMs: b.requests ? Math.round(b.ms / b.requests) : 0, slowestMs: Math.round(b.slowest) });
  }
  const hour = minutes.reduce((a, x) => ({ requests: a.requests + x.requests, serverErrors: a.serverErrors + x.serverErrors, clientErrors: a.clientErrors + x.clientErrors,
    ms: a.ms + x.avgMs * x.requests }), { requests: 0, serverErrors: 0, clientErrors: 0, ms: 0 });
  return {
    minutes,
    lastHour: { requests: hour.requests, serverErrors: hour.serverErrors, clientErrors: hour.clientErrors, avgMs: hour.requests ? Math.round(hour.ms / hour.requests) : 0 },
    sinceStart: { ...totals },
    eventLoopDelayMs: Math.round(loop.mean / 1e6 * 10) / 10
  };
}
