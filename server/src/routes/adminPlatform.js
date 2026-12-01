import { pool, checkDatabase } from "../config/db.js";
import { ah, id, text, optText, num, round2, badRequest } from "../lib/http.js";
import { requireAdminPerm, adminAudit, platformSettings, savePlatformSettings, forgetBlockedIps } from "../lib/platform.js";

/*
 * Super admin: running the platform (registered on the authenticated /api/admin router by routes/admin.js).
 *   GET  /dashboard                     everything the overview shows (totals, what needs attention, charts, lists)
 *   Support   /messages (GET ?status=, PATCH /:id), /tickets (GET ?status=, GET /:id, POST /:id/reply, PATCH /:id)
 *   /announcements (GET, POST, PUT /:id, DELETE /:id)
 *   /reports (GET ?months=)          sign-ups and sales per month, activity, business types
 *   /security (GET), /blocked-ips (POST, DELETE /:id)
 *   /settings (GET, PUT)             contact details, business types open for sign-up, backups
 *   /export (GET)                    every table as one JSON file (owners only)
 * Every change goes into the platform activity log (audit_logs with the admin's id).
 */
const months = (n) => {   // the last n months as "YYYY-MM", oldest first
  const out = [];
  const d = new Date();
  for (let i = n - 1; i >= 0; i--) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)); out.push(x.toISOString().slice(0, 7)); }
  return out;
};
const series = (keys, rows, field = "n") => keys.map((k) => ({ month: k, value: num(rows.find((r) => r.m === k)?.[field] || 0) }));

export function platformRoutes(router) {
  /* ===================== dashboard ===================== */
  router.get("/dashboard", ah(async (req, res) => {
    const db = await checkDatabase();
    const keys = months(12);
    const [[c]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM businesses) businesses, (SELECT COUNT(*) FROM businesses WHERE status = 'active') active,
              (SELECT COUNT(*) FROM businesses WHERE status = 'suspended') suspended, (SELECT COUNT(*) FROM businesses WHERE status = 'deactivated') deactivated,
              (SELECT COUNT(*) FROM users) users, (SELECT COUNT(*) FROM businesses WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)) new30,
              (SELECT COUNT(*) FROM support_tickets WHERE status <> 'closed') openTickets,
              (SELECT COUNT(*) FROM support_tickets WHERE status <> 'closed' AND last_reply_by = 'business') waitingTickets,
              (SELECT COUNT(*) FROM contact_messages WHERE status = 'new') newMessages,
              (SELECT COUNT(*) FROM audit_logs WHERE action IN ('auth.login_failed', 'admin.login_failed') AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)) failedLogins,
              (SELECT COUNT(*) FROM sales) sales, (SELECT COUNT(*) FROM invoices) invoices,
              (SELECT COALESCE(SUM(amount), 0) FROM business_payments WHERE period_month = DATE_FORMAT(UTC_DATE(), '%Y-%m')) paidMonth,
              (SELECT COUNT(DISTINCT business_id) FROM business_payments WHERE period_month = DATE_FORMAT(UTC_DATE(), '%Y-%m')) paidBusinesses,
              (SELECT COUNT(*) FROM businesses b WHERE b.status = 'active'
                 AND NOT EXISTS (SELECT 1 FROM business_payments p WHERE p.business_id = b.id AND p.period_month = DATE_FORMAT(UTC_DATE(), '%Y-%m'))) notPaid`);
    const [signups] = await pool.query("SELECT DATE_FORMAT(created_at, '%Y-%m') m, COUNT(*) n FROM businesses WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 12 MONTH) GROUP BY m");
    const [salesM] = await pool.query("SELECT DATE_FORMAT(sold_at, '%Y-%m') m, COUNT(*) n FROM sales WHERE sold_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 12 MONTH) GROUP BY m");
    const [types] = await pool.query("SELECT business_type type, COUNT(*) n FROM businesses GROUP BY business_type ORDER BY n DESC");
    const [recent] = await pool.query("SELECT id, name, business_type, status, created_at, logo_path FROM businesses ORDER BY created_at DESC, id DESC LIMIT 6");
    const [[size]] = await pool.query("SELECT ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) mb FROM information_schema.tables WHERE table_schema = DATABASE()");
    res.json({
      admin: { username: req.admin.username, role: req.admin.role },
      counts: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, num(v)])),
      signups: series(keys, signups), sales: series(keys, salesM),
      types: types.map((t) => ({ type: t.type, count: num(t.n) })),
      recent: recent.map((b) => ({ id: b.id, name: b.name, type: b.business_type, status: b.status, createdAt: b.created_at, logoPath: b.logo_path })),
      health: { database: db.ok ? "connected" : "down", sizeMb: num(size.mb), uptimeSec: Math.round(process.uptime()), node: process.version }
    });
  }));

  /* GET /badges — small counts the sidebar shows next to its menus (things waiting for the super admin) */
  router.get("/badges", ah(async (req, res) => {
    const [[c]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM support_tickets WHERE status <> 'closed' AND last_reply_by = 'business') tickets,
              (SELECT COUNT(*) FROM contact_messages WHERE status = 'new') messages`);
    res.json(Object.fromEntries(Object.entries(c).map(([k, v]) => [k, num(v)])));
  }));

  /* ===================== payments: what each business paid Faatix, month by month =====================
   *   GET    /payments?month=YYYY-MM      every business with what it paid for that month, and the payments themselves
   *   POST   /payments                    { businessId, month, amount, method, paidOn, reference, notes }
   *   DELETE /payments/:id                a payment recorded by mistake */
  const METHODS = ["cash", "mobile_money", "bank", "other"];
  const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
  router.get("/payments", requireAdminPerm("billing"), ah(async (req, res) => {
    const month = MONTH.test(req.query.month || "") ? req.query.month : new Date().toISOString().slice(0, 7);
    const [biz] = await pool.query(
      `SELECT b.id, b.name, b.owner_name, b.phone, b.status, b.logo_path, COALESCE(SUM(p.amount), 0) paid, COUNT(p.id) n, MAX(p.paid_on) last_paid
         FROM businesses b LEFT JOIN business_payments p ON p.business_id = b.id AND p.period_month = ?
        WHERE b.status NOT IN ('pending', 'provisioning') OR p.id IS NOT NULL
        GROUP BY b.id ORDER BY (COUNT(p.id) > 0), b.name`, [month]);
    const [rows] = await pool.query(
      `SELECT p.*, b.name business, pa.username admin FROM business_payments p JOIN businesses b ON b.id = p.business_id
         LEFT JOIN platform_admins pa ON pa.id = p.admin_id WHERE p.period_month = ? ORDER BY p.paid_on DESC, p.id DESC`, [month]);
    const [months] = await pool.query(
      "SELECT period_month m, SUM(amount) total, COUNT(DISTINCT business_id) n FROM business_payments GROUP BY period_month ORDER BY period_month DESC LIMIT 12");
    res.json({
      month,
      businesses: biz.map((b) => ({ id: b.id, name: b.name, owner: b.owner_name, phone: b.phone, status: b.status, logoPath: b.logo_path, paid: round2(num(b.paid)), payments: num(b.n), lastPaid: b.last_paid })),
      payments: rows.map((p) => ({ id: p.id, businessId: p.business_id, business: p.business, amount: num(p.amount), method: p.method, reference: p.reference, notes: p.notes,
        paidOn: p.paid_on, admin: p.admin, createdAt: p.created_at })),
      total: round2(rows.reduce((a, p) => a + num(p.amount), 0)),
      months: months.map((x) => ({ month: x.m, total: round2(num(x.total)), businesses: num(x.n) }))
    });
  }));
  router.post("/payments", requireAdminPerm("billing"), ah(async (req, res) => {
    const b = req.body || {};
    const d = { businessId: id(b.businessId), month: String(b.month || ""), amount: Number(b.amount), method: METHODS.includes(b.method) ? b.method : null,
      paidOn: String(b.paidOn || "").slice(0, 10), reference: optText(b.reference, 80), notes: optText(b.notes, 255) };
    const e = {};
    if (!d.businessId) e.businessId = "required";
    if (!MONTH.test(d.month)) e.month = "required";
    if (!Number.isFinite(d.amount) || d.amount <= 0 || d.amount > 1e9) e.amount = "invalidAmount";
    if (!d.method) e.method = "required";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.paidOn) || Number.isNaN(Date.parse(d.paidOn))) e.paidOn = "required";
    if (d.businessId && !e.businessId) {
      const [[x]] = await pool.query("SELECT id FROM businesses WHERE id = ?", [d.businessId]);
      if (!x) e.businessId = "required";
    }
    if (Object.keys(e).length) throw badRequest(e);
    const [r] = await pool.query("INSERT INTO business_payments (business_id, period_month, amount, method, reference, notes, paid_on, admin_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [d.businessId, d.month, round2(d.amount), d.method, d.reference, d.notes, d.paidOn, req.admin.id]);
    await adminAudit(pool, { adminId: req.admin.id, businessId: d.businessId, action: "admin.payment_recorded", meta: { month: d.month, amount: round2(d.amount), method: d.method }, ip: req.ip });
    res.status(201).json({ id: r.insertId });
  }));
  router.delete("/payments/:id", requireAdminPerm("billing"), ah(async (req, res) => {
    const [[p]] = await pool.query("SELECT * FROM business_payments WHERE id = ?", [id(req.params.id) || 0]);
    if (!p) return res.status(404).json({ code: "notFound" });
    await pool.query("DELETE FROM business_payments WHERE id = ?", [p.id]);
    await adminAudit(pool, { adminId: req.admin.id, businessId: p.business_id, action: "admin.payment_deleted", meta: { month: p.period_month, amount: num(p.amount) }, ip: req.ip });
    res.json({ code: "saved" });
  }));

  /* ===================== support: website messages ===================== */
  router.get("/messages", ah(async (req, res) => {
    const st = ["new", "read", "closed"].includes(req.query.status) ? req.query.status : null;
    const [rows] = await pool.query(`SELECT m.*, pa.username handled_by_name FROM contact_messages m LEFT JOIN platform_admins pa ON pa.id = m.handled_by
      ${st ? "WHERE m.status = ?" : ""} ORDER BY m.created_at DESC LIMIT 500`, st ? [st] : []);
    res.json({ messages: rows.map((m) => ({ id: m.id, name: m.name, business: m.business_name || "", email: m.email, phone: m.phone, message: m.message, status: m.status, replyNote: m.reply_note || "",
      handledBy: m.handled_by_name, handledAt: m.handled_at, createdAt: m.created_at })) });
  }));
  router.patch("/messages/:id", requireAdminPerm("support"), ah(async (req, res) => {
    const status = ["new", "read", "closed"].includes(req.body?.status) ? req.body.status : null;
    if (!status) throw badRequest({ status: "required" });
    const [r] = await pool.query("UPDATE contact_messages SET status = ?, reply_note = COALESCE(?, reply_note), handled_by = ?, handled_at = UTC_TIMESTAMP() WHERE id = ?",
      [status, optText(req.body?.replyNote, 2000), req.admin.id, id(req.params.id) || 0]);
    if (!r.affectedRows) return res.status(404).json({ code: "notFound" });
    res.json({ code: "saved" });
  }));

  /* ===================== support: tickets from businesses ===================== */
  router.get("/tickets", ah(async (req, res) => {
    const st = ["open", "answered", "closed"].includes(req.query.status) ? req.query.status : req.query.status === "waiting" ? "waiting" : null;
    const where = st === "waiting" ? "t.status <> 'closed' AND t.last_reply_by = 'business'" : st ? "t.status = ?" : "1=1";
    const [rows] = await pool.query(
      `SELECT t.*, b.name business, COALESCE(t.user_name, u.full_name) user_name, (SELECT COUNT(*) FROM support_messages m WHERE m.ticket_id = t.id) replies,
              (SELECT m.body FROM support_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) last_body
         FROM support_tickets t JOIN businesses b ON b.id = t.business_id LEFT JOIN users u ON u.id = t.user_id
        WHERE ${where} ORDER BY FIELD(t.priority, 'high', 'normal', 'low'), t.updated_at DESC LIMIT 500`, st && st !== "waiting" ? [st] : []);
    res.json({ tickets: rows.map((t) => ({ id: t.id, businessId: t.business_id, business: t.business, user: t.user_name, subject: t.subject, status: t.status, priority: t.priority,
      lastReplyBy: t.last_reply_by, replies: num(t.replies), lastBody: String(t.last_body || "").slice(0, 160), createdAt: t.created_at, updatedAt: t.updated_at })) });
  }));
  router.get("/tickets/:id", ah(async (req, res) => {
    const [[t]] = await pool.query("SELECT t.*, b.name business, COALESCE(t.user_name, u.full_name) user_name FROM support_tickets t JOIN businesses b ON b.id = t.business_id LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ?", [id(req.params.id) || 0]);
    if (!t) return res.status(404).json({ code: "notFound" });
    const [msgs] = await pool.query(
      `SELECT m.*, COALESCE(m.user_name, u.full_name) user_name, pa.username admin_name FROM support_messages m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN platform_admins pa ON pa.id = m.admin_id
        WHERE m.ticket_id = ? ORDER BY m.id`, [t.id]);
    res.json({ ticket: { id: t.id, businessId: t.business_id, business: t.business, user: t.user_name, subject: t.subject, status: t.status, priority: t.priority, createdAt: t.created_at },
      messages: msgs.map((m) => ({ id: m.id, author: m.author, name: m.author === "admin" ? `Faatix · ${m.admin_name || ""}` : m.user_name, body: m.body, at: m.created_at })) });
  }));
  router.post("/tickets/:id/reply", requireAdminPerm("support"), ah(async (req, res) => {
    const body = text(req.body?.body, 5000);
    if (!body) throw badRequest({ body: "required" });
    const [[t]] = await pool.query("SELECT id, business_id FROM support_tickets WHERE id = ?", [id(req.params.id) || 0]);
    if (!t) return res.status(404).json({ code: "notFound" });
    await pool.query("INSERT INTO support_messages (ticket_id, business_id, author, admin_id, body) VALUES (?, ?, 'admin', ?, ?)", [t.id, t.business_id, req.admin.id, body]);
    await pool.query("UPDATE support_tickets SET status = ?, last_reply_by = 'admin', updated_at = UTC_TIMESTAMP() WHERE id = ?", [req.body?.close ? "closed" : "answered", t.id]);
    res.status(201).json({ code: "saved" });
  }));
  router.patch("/tickets/:id", requireAdminPerm("support"), ah(async (req, res) => {
    const status = ["open", "answered", "closed"].includes(req.body?.status) ? req.body.status : undefined;
    const priority = ["low", "normal", "high"].includes(req.body?.priority) ? req.body.priority : undefined;
    if (!status && !priority) throw badRequest({ status: "required" });
    await pool.query("UPDATE support_tickets SET status = COALESCE(?, status), priority = COALESCE(?, priority), updated_at = UTC_TIMESTAMP() WHERE id = ?", [status || null, priority || null, id(req.params.id) || 0]);
    res.json({ code: "saved" });
  }));

  /* ===================== announcements to businesses ===================== */
  const readAnn = (b) => {
    const d = { title: text(b.title, 160), body: text(b.body, 4000), level: ["info", "warning", "success"].includes(b.level) ? b.level : "info",
      audience: b.audience === "type" ? "type" : "all", businessType: b.audience === "type" ? text(b.businessType, 60) : null,
      startsAt: /^\d{4}-\d{2}-\d{2}/.test(b.startsAt || "") ? String(b.startsAt).replace("T", " ").slice(0, 16) : null,
      endsAt: /^\d{4}-\d{2}-\d{2}/.test(b.endsAt || "") ? String(b.endsAt).replace("T", " ").slice(0, 16) : null, isActive: b.isActive !== false };
    const e = {};
    if (!d.title) e.title = "required";
    if (!d.body) e.body = "required";
    if (d.audience === "type" && !d.businessType) e.businessType = "required";
    if (d.startsAt && d.endsAt && d.endsAt <= d.startsAt) e.endsAt = "beforeIssue";
    if (Object.keys(e).length) throw badRequest(e);
    return d;
  };
  router.get("/announcements", ah(async (req, res) => {
    const [rows] = await pool.query("SELECT a.*, pa.username admin FROM announcements a LEFT JOIN platform_admins pa ON pa.id = a.admin_id ORDER BY a.created_at DESC LIMIT 200");
    res.json({ announcements: rows.map((a) => ({ id: a.id, title: a.title, body: a.body, level: a.level, audience: a.audience, businessType: a.business_type, startsAt: a.starts_at, endsAt: a.ends_at,
      isActive: Boolean(a.is_active), admin: a.admin, createdAt: a.created_at,
      live: Boolean(a.is_active) && a.starts_at <= new Date().toISOString().replace("T", " ").slice(0, 19) && (!a.ends_at || a.ends_at > new Date().toISOString().replace("T", " ").slice(0, 19)) })) });
  }));
  router.post("/announcements", requireAdminPerm("announcements"), ah(async (req, res) => {
    const d = readAnn(req.body || {});
    const [r] = await pool.query("INSERT INTO announcements (title, body, level, audience, business_type, starts_at, ends_at, is_active, admin_id) VALUES (?, ?, ?, ?, ?, COALESCE(?, UTC_TIMESTAMP()), ?, ?, ?)",
      [d.title, d.body, d.level, d.audience, d.businessType, d.startsAt, d.endsAt, d.isActive ? 1 : 0, req.admin.id]);
    await adminAudit(pool, { adminId: req.admin.id, action: "admin.announcement", entity: "announcement", entityId: r.insertId, meta: { title: d.title, audience: d.audience }, ip: req.ip });
    res.status(201).json({ id: r.insertId });
  }));
  router.put("/announcements/:id", requireAdminPerm("announcements"), ah(async (req, res) => {
    const d = readAnn(req.body || {});
    await pool.query("UPDATE announcements SET title = ?, body = ?, level = ?, audience = ?, business_type = ?, starts_at = COALESCE(?, starts_at), ends_at = ?, is_active = ? WHERE id = ?",
      [d.title, d.body, d.level, d.audience, d.businessType, d.startsAt, d.endsAt, d.isActive ? 1 : 0, id(req.params.id) || 0]);
    res.json({ code: "saved" });
  }));
  router.delete("/announcements/:id", requireAdminPerm("announcements"), ah(async (req, res) => {
    await pool.query("DELETE FROM announcements WHERE id = ?", [id(req.params.id) || 0]);
    res.json({ code: "saved" });
  }));

  /* ===================== platform reports ===================== */
  router.get("/reports", requireAdminPerm("reports"), ah(async (req, res) => {
    const n = [3, 6, 12, 24].includes(Number(req.query.months)) ? Number(req.query.months) : 12;
    const keys = months(n);
    const [signups] = await pool.query("SELECT DATE_FORMAT(created_at, '%Y-%m') m, COUNT(*) n FROM businesses WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MONTH) GROUP BY m", [n]);
    const [sales] = await pool.query("SELECT DATE_FORMAT(sold_at, '%Y-%m') m, COUNT(*) n FROM sales WHERE sold_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MONTH) GROUP BY m", [n]);
    const [[act]] = await pool.query(
      `SELECT SUM(EXISTS (SELECT 1 FROM audit_logs a WHERE a.business_id = b.id AND a.user_id IS NOT NULL AND a.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY))) active,
              COUNT(*) total FROM businesses b WHERE b.status = 'active'`);
    const [types] = await pool.query(
      `SELECT b.business_type type, COUNT(*) n, SUM(b.status = 'active') active FROM businesses b GROUP BY b.business_type ORDER BY n DESC`);
    res.json({
      months: n, signups: series(keys, signups), sales: series(keys, sales),
      activity: { active: num(act.active), inactive: Math.max(0, num(act.total) - num(act.active)) },
      types: types.map((x) => ({ type: x.type, count: num(x.n), active: num(x.active) }))
    });
  }));

  /* ===================== security ===================== */
  router.get("/security", requireAdminPerm("security"), ah(async (req, res) => {
    const [byIp] = await pool.query(
      `SELECT ip, COUNT(*) n, MAX(created_at) last, SUM(action = 'admin.login_failed') admin_tries FROM audit_logs
        WHERE action IN ('auth.login_failed', 'admin.login_failed') AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY) GROUP BY ip ORDER BY n DESC LIMIT 50`);
    const [recent] = await pool.query(
      `SELECT a.action, a.ip, a.created_at, a.meta, b.name business, u.username FROM audit_logs a LEFT JOIN businesses b ON b.id = a.business_id LEFT JOIN users u ON u.id = a.user_id
        WHERE a.action IN ('auth.login_failed', 'admin.login_failed') ORDER BY a.id DESC LIMIT 50`);
    const [ips] = await pool.query("SELECT bi.*, pa.username admin FROM blocked_ips bi LEFT JOIN platform_admins pa ON pa.id = bi.admin_id ORDER BY bi.created_at DESC");
    const blockedSet = new Set(ips.filter((x) => !x.expires_at || x.expires_at > new Date().toISOString().replace("T", " ").slice(0, 19)).map((x) => x.ip));
    res.json({
      failedByIp: byIp.map((x) => ({ ip: x.ip, count: num(x.n), last: x.last, adminTries: num(x.admin_tries), blocked: blockedSet.has(x.ip) })),
      recentFailed: recent.map((x) => { let meta = {}; try { meta = JSON.parse(x.meta || "{}") || {}; } catch { /* none */ }
        return { admin: x.action === "admin.login_failed", ip: x.ip, at: x.created_at, business: x.business, username: x.username || meta.username || null }; }),
      blocked: ips.map((x) => ({ id: x.id, ip: x.ip, reason: x.reason || "", admin: x.admin, createdAt: x.created_at, expiresAt: x.expires_at, active: blockedSet.has(x.ip) })),
      yourIp: req.ip
    });
  }));
  router.post("/blocked-ips", requireAdminPerm("security"), ah(async (req, res) => {
    const ip = text(req.body?.ip, 64);
    const days = req.body?.days === "" || req.body?.days === undefined || req.body?.days === null ? null : Number(req.body.days);
    if (!/^[0-9a-fA-F:.]{3,64}$/.test(ip)) throw badRequest({ ip: "invalidIp" });
    if (ip === req.ip) throw badRequest({ ip: "ownIp" });   // don't lock yourself out of the business app
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) throw badRequest({ days: "invalidAmount" });
    await pool.query(`INSERT INTO blocked_ips (ip, reason, admin_id, expires_at) VALUES (?, ?, ?, ${days ? "DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY)" : "NULL"})
      ON DUPLICATE KEY UPDATE reason = VALUES(reason), admin_id = VALUES(admin_id), created_at = UTC_TIMESTAMP(), expires_at = VALUES(expires_at)`,
    days ? [ip, optText(req.body?.reason, 255), req.admin.id, days] : [ip, optText(req.body?.reason, 255), req.admin.id]);
    forgetBlockedIps();
    await adminAudit(pool, { adminId: req.admin.id, action: "security.ip_blocked", meta: { ip, days }, ip: req.ip });
    res.status(201).json({ code: "saved" });
  }));
  router.delete("/blocked-ips/:id", requireAdminPerm("security"), ah(async (req, res) => {
    const [[x]] = await pool.query("SELECT ip FROM blocked_ips WHERE id = ?", [id(req.params.id) || 0]);
    await pool.query("DELETE FROM blocked_ips WHERE id = ?", [id(req.params.id) || 0]);
    forgetBlockedIps();
    if (x) await adminAudit(pool, { adminId: req.admin.id, action: "security.ip_unblocked", meta: { ip: x.ip }, ip: req.ip });
    res.json({ code: "saved" });
  }));

  /* ===================== system settings ===================== */
  router.get("/settings", requireAdminPerm("settings"), ah(async (req, res) => res.json({ settings: await platformSettings() })));
  router.put("/settings", requireAdminPerm("settings"), ah(async (req, res) => {
    const b = req.body || {};
    const list = (v, max) => (Array.isArray(v) ? v : String(v || "").split(/[\n,]/)).map((x) => String(x).trim().slice(0, max)).filter(Boolean).slice(0, 6);
    const values = {
      contact: { phones: list(b.contact?.phones, 40), emails: list(b.contact?.emails, 190), whatsapp: optText(b.contact?.whatsapp, 40) || "", address: optText(b.contact?.address, 255) || "" },
      disabledTypes: (Array.isArray(b.disabledTypes) ? b.disabledTypes : []).map((x) => String(x).slice(0, 60)).slice(0, 30),
      dailyBackups: b.dailyBackups === true,
      keepBackups: Math.min(90, Math.max(1, Number.parseInt(b.keepBackups, 10) || 14))
    };
    await savePlatformSettings(pool, values);
    await adminAudit(pool, { adminId: req.admin.id, action: "admin.settings", meta: values, ip: req.ip });
    res.json({ settings: await platformSettings() });
  }));

  /* ===================== export: every table as one JSON file (owners) ===================== */
  router.get("/export", requireAdminPerm("export"), ah(async (req, res) => {
    const [tables] = await pool.query("SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
    await adminAudit(pool, { adminId: req.admin.id, action: "admin.export", meta: { tables: tables.length }, ip: req.ip });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="faatix-export-${stamp}.json"`);
    res.write(`{"exportedAt":"${new Date().toISOString()}","tables":{`);
    for (const [i, { t }] of tables.entries()) {
      const [rows] = await pool.query(`SELECT * FROM \`${t}\``);
      res.write(`${i ? "," : ""}${JSON.stringify(t)}:${JSON.stringify(rows)}`);
    }
    res.end("}}");
  }));
}
