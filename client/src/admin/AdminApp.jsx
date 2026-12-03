import { useEffect, useState } from "react";
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { apiRequest, fileUrl } from "../services/api.js";
import { useApi, useSubmit, Field, FormError, Loading, EmptyState, StatusBadge, SearchBox, ReasonModal, Modal, ActionMenu, useErrorText } from "../app/ui.jsx";
import { date, fill } from "../app/format.js";
import usePageTitle from "../hooks/usePageTitle.js";
import logo from "../assets/faatix-logo.png";
import AdminDashboard from "./AdminDashboard.jsx";
import { Tickets, Messages } from "./AdminSupport.jsx";
import { Announcements, Reports, Security, AdminsPage, SettingsPage, ExportPage, AccountPage, ShownOnce, SetPasswordModal } from "./AdminPlatform.jsx";
import Payments from "./AdminPayments.jsx";
import { useBusinessTypes } from "./useBusinessTypes.js";
import { RegisterBusiness, ProvisioningRoute, Hosting, Databases, Backups, BranchOverview, BranchLimit, BusinessModules, LogoPicker } from "./AdminTenancy.jsx";

/*
 * Super Admin (platform owner) area — separate sign-in and session from businesses.
 * The sidebar (MENU) is one list without sub-menus; an item shows only to roles with its permission (`perm`, lib/platform.js ADMIN_ROLES).
 * Pages live in AdminDashboard / AdminTenancy / AdminPayments / AdminPlatform; businesses, business types, users and activity are here.
 * Pages without a menu item (support, announcements, reports, backups, health) still open from their links.
 */
const MENU = [
  { to: "/admin", label: "dashboard", icon: "grid" },
  { group: "business", icon: "briefcase", items: [
    { to: "/admin/businesses", label: "businesses", icon: "briefcase" },
    { to: "/admin/businesses/create", label: "register", icon: "plus", perm: "provision" },
    { to: "/admin/business-types", label: "types", icon: "tag" },
    { to: "/admin/branches", label: "branches", icon: "branch" },
    { to: "/admin/payments", label: "payments", icon: "credit-card", perm: "billing" }] },
  { group: "infra", icon: "server", items: [
    { to: "/admin/hosting", label: "hosting", icon: "globe" },
    { to: "/admin/databases", label: "databases", icon: "database", perm: "databases" }] },
  { group: "people", icon: "users", items: [
    { to: "/admin/users", label: "users", icon: "users" },
    { to: "/admin/admins", label: "admins", icon: "shield-check" },
    { to: "/admin/audit", label: "activity", icon: "activity" },
    { to: "/admin/security", label: "security", icon: "lock", perm: "security" }] },
  { group: "system", icon: "settings", items: [
    { to: "/admin/settings", label: "settings", icon: "settings", perm: "settings" },
    { to: "/admin/export", label: "export", icon: "download", perm: "export" }] }
];

export default function AdminApp() {
  const [state, setState] = useState("loading");
  const check = () => apiRequest("/api/admin/me").then(() => setState("in")).catch(() => setState("out"));
  useEffect(() => { check(); }, []);
  if (state === "loading") return <div className="app-loading"><span className="app-spinner" /></div>;
  return (
    <Routes>
      <Route path="signin" element={state === "in" ? <Navigate to="/admin" replace /> : <AdminSignIn onDone={() => setState("in")} />} />
      <Route path="*" element={state === "in" ? <AdminShell onSignOut={() => setState("out")} /> : <Navigate to="/admin/signin" replace />} />
    </Routes>
  );
}

/* Sign-in: username and password, then (when two-step sign-in is on) the 6-digit code from the authenticator app */
function AdminSignIn({ onDone }) {
  const { t } = useLanguage();
  usePageTitle("meta.signin");
  const [f, setF] = useState({ username: "", password: "", code: "" });
  const [step, setStep] = useState("password");
  const [error, setError] = useState(null);
  const sub = useSubmit();
  const submit = async (e) => {
    e.preventDefault(); setError(null);
    const ok = await sub.run(() => apiRequest("/api/admin/sign-in", { method: "POST", body: step === "code" ? f : { username: f.username, password: f.password } }));
    if (ok) return onDone();
  };
  useEffect(() => {
    const code = sub.formError?.code || sub.formError?.data?.code;
    if (!code) return;
    if (code === "twoFactorRequired") { setStep("code"); setError(null); return; }
    setError(code === "tooManyAttempts" ? "signin.tooManyAttempts" : code === "twoFactorWrong" ? "ui.errors.twoFactorWrong" : "ui.admin.invalid");
  }, [sub.formError]);
  return (
    <div className="admin-login">
      <form className="admin-login__card" onSubmit={submit}>
        <img src={logo} alt="Faatix" />
        <span className="admin-badge"><Icon name="shield-check" />{t("ui.admin.title")}</span>
        <h1>{t(step === "code" ? "ui.platform.codeTitle" : "ui.admin.signInTitle")}</h1>
        {step === "password" ? (<>
          <Field label={t("ui.admin.username")}><input className="input" autoComplete="username" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></Field>
          <Field label={t("ui.admin.password")}><input className="input" type="password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
        </>) : (<>
          <p className="muted">{t("ui.platform.codeHelp")}</p>
          <Field label={t("ui.platform.code")}><input className="input input--big admin-login__code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.replace(/\D/g, "") })} placeholder="123456" /></Field>
        </>)}
        {error && <p className="form-status form-status--error" role="alert">{t(error)}</p>}
        <button type="submit" className="btn btn--navy btn--lg btn--block" disabled={sub.busy || (step === "code" && f.code.length !== 6)}>{t("ui.admin.signIn")}</button>
        {step === "code" && <button type="button" className="link-btn" onClick={() => { setStep("password"); setF({ ...f, code: "" }); }}>{t("ui.common.back")}</button>}
      </form>
    </div>
  );
}

function AdminShell({ onSignOut }) {
  const { t } = useLanguage();
  const navigate = useNavigate();
  const me = useApi("/api/admin/me");
  const [menuOpen, setMenuOpen] = useState(false);   // phones: the sidebar slides in
  const { pathname, search } = useLocation();
  useEffect(() => { setMenuOpen(false); window.scrollTo(0, 0); }, [pathname, search]);
  const signOut = async () => { await apiRequest("/api/admin/sign-out", { method: "POST" }).catch(() => {}); onSignOut(); navigate("/admin/signin"); };
  if (!me.data) return <div className="app-loading"><span className="app-spinner" /></div>;
  const admin = me.data.admin;
  const can = (perm) => admin.permissions.includes(perm) || (perm === "notes" && admin.permissions.includes("businesses"));
  return (
    <div className="app-shell admin-shell">
      <header className="app-bar app-bar--admin">
        <div className="app-bar__inner">
          <button type="button" className="admin-burger" onClick={() => setMenuOpen((v) => !v)} aria-expanded={menuOpen} aria-controls="admin-side" aria-label={t("ui.admin.menu.menu")}><Icon name={menuOpen ? "x" : "grid"} /></button>
          <Link to="/admin" className="app-bar__brand"><img src={logo} alt="Faatix" /></Link>
          <div className="app-bar__actions">
            <Link to="/admin/account" className="admin-who" title={t("ui.admin.menu.account")}><Icon name="user" /><span>{admin.username}<small>{t(`ui.platform.roles.${admin.role}`)}</small></span></Link>
            <button type="button" className="app-signout" onClick={signOut}><Icon name="log-out" /><span>{t("ui.admin.signOut")}</span></button>
          </div>
        </div>
      </header>
      <div className={"admin-layout" + (menuOpen ? " is-menu-open" : "")}>
        <AdminSidebar can={can} />
        {menuOpen && <button type="button" className="admin-scrim" aria-label={t("ui.common.close")} onClick={() => setMenuOpen(false)} />}
        <main className="app-main admin-main">
          <Routes>
            <Route index element={<AdminDashboard can={can} />} />
            <Route path="health" element={<Health />} />
            <Route path="businesses" element={<Businesses />} />
            <Route path="businesses/create" element={can("provision") ? <RegisterBusiness /> : <Navigate to="/admin/businesses" replace />} />
            <Route path="businesses/:id/setup" element={<ProvisioningRoute can={can} />} />
            <Route path="businesses/:id" element={<BusinessDetail can={can} />} />
            <Route path="hosting" element={<Hosting can={can} />} />
            <Route path="databases" element={can("databases") ? <Databases /> : <Navigate to="/admin" replace />} />
            <Route path="backups" element={can("backups") ? <Backups /> : <Navigate to="/admin" replace />} />
            <Route path="branches" element={<BranchOverview can={can} />} />
            <Route path="business-types" element={<BusinessTypes can={can} />} />
            <Route path="payments" element={can("billing") ? <Payments can={can} /> : <Navigate to="/admin" replace />} />
            <Route path="users" element={<Users />} />
            <Route path="admins" element={<AdminsPage can={can} />} />
            <Route path="tickets" element={<Tickets can={can} />} />
            <Route path="messages" element={<Messages can={can} />} />
            <Route path="announcements" element={<Announcements can={can} />} />
            <Route path="reports" element={can("reports") ? <Reports /> : <Navigate to="/admin" replace />} />
            <Route path="security" element={can("security") ? <Security can={can} /> : <Navigate to="/admin" replace />} />
            <Route path="audit" element={<PlatformAudit />} />
            <Route path="settings" element={can("settings") ? <SettingsPage can={can} /> : <Navigate to="/admin" replace />} />
            <Route path="export" element={can("export") ? <ExportPage /> : <Navigate to="/admin" replace />} />
            <Route path="account" element={<AccountPage me={admin} onChanged={() => me.reload()} />} />
            <Route path="*" element={<Navigate to="/admin" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

/* The sidebar: one link per page; the link of the page you are on is marked (a business's page counts as Businesses) */
function AdminSidebar({ can }) {
  const { t } = useLanguage();
  const { pathname } = useLocation();
  const path = pathname.replace(/\/$/, "") || "/admin";
  const isCurrent = (to) => to === "/admin" ? path === "/admin"
    : to === "/admin/businesses" ? path === to || (/^\/admin\/businesses\/\d+/.test(path))
    : path === to || path.startsWith(`${to}/`);
  const menu = MENU.map((m) => (m.group ? { ...m, items: m.items.filter((i) => !i.perm || can(i.perm)) } : m))
    .filter((m) => (m.group ? m.items.length : !m.perm || can(m.perm)));
  const here = menu.find((m) => m.group && m.items.some((i) => isCurrent(i.to)))?.group;
  const [open, setOpen] = useState(() => new Set(MENU.filter((m) => m.group).map((m) => m.group)));   // every group open at first
  useEffect(() => { if (here) setOpen((o) => new Set([...o, here])); }, [here]);
  const toggle = (g) => setOpen((o) => { const n = new Set(o); if (n.has(g)) n.delete(g); else n.add(g); return n; });
  const link = (i, sub = false) => (
    <Link to={i.to} className={(sub ? "admin-side__sub" : "admin-side__item") + (isCurrent(i.to) ? " is-current" : "")} aria-current={isCurrent(i.to) ? "page" : undefined}>
      <Icon name={i.icon} /><span>{t(`ui.admin.side.${i.label}`)}</span>
    </Link>
  );
  return (
    <nav className="admin-side" id="admin-side" aria-label={t("ui.admin.menu.menu")}>
      <ul className="admin-side__list">
        {menu.map((m) => (m.group ? (
          <li key={m.group} className={"admin-side__group" + (here === m.group ? " is-here" : "")}>
            <button type="button" className="admin-side__item admin-side__toggle" aria-expanded={open.has(m.group)} onClick={() => toggle(m.group)}>
              <Icon name={m.icon} /><span>{t(`ui.admin.side.groups.${m.group}`)}</span><Icon name="chevron-down" className="admin-side__chev" />
            </button>
            {open.has(m.group) && <ul className="admin-side__subs">{m.items.map((i) => <li key={i.to}>{link(i, true)}</li>)}</ul>}
          </li>
        ) : <li key={m.to}>{link(m)}</li>))}
      </ul>
    </nav>
  );
}

function HealthCard({ health, long = false }) {
  const { t } = useLanguage();
  const s = health.uptimeSec;
  return (
    <section className="panel-card">
      <h2 className="panel-card__title"><Icon name="activity" /> {t("ui.admin.health")}</h2>
      <dl className="sub-card__facts">
        <div><dt>{t("ui.admin.database")}</dt><dd><StatusBadge status={health.database === "connected" ? "active" : "suspended"} /></dd></div>
        <div><dt>{t("ui.admin.size")}</dt><dd>{health.sizeMb} MB</dd></div>
        <div><dt>{t("ui.admin.uptime")}</dt><dd>{long ? fill(t("ui.admin.uptimeLong"), { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600), m: Math.floor((s % 3600) / 60) }) : `${Math.round(s / 60)} min`}</dd></div>
        <div><dt>{long ? t("ui.admin.nodeVersion") : "Node.js"}</dt><dd>{health.node}</dd></div>
      </dl>
    </section>
  );
}

function Health() {
  const { t } = useLanguage();
  const o = useApi("/api/admin/overview");
  return (
    <div className="page">
      <h1 className="admin-title">{t("ui.admin.menu.health")}</h1>
      {!o.data ? <Loading /> : <HealthCard health={o.data.health} long />}
    </div>
  );
}

/* Businesses: the status list (and ?type= from Business types) filters the list */
const STATUSES = ["pending", "provisioning", "active", "suspended", "expired", "archived", "deactivated"];
function Businesses() {
  const { t, lang } = useLanguage();
  const [deleting, setDeleting] = useState(null);
  const types = useBusinessTypes();
  const me = useApi("/api/admin/me");
  const canRegister = me.data?.admin?.permissions?.includes("provision");
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState("");
  const status = params.get("status") || "";
  const since = params.get("since") || "";
  const type = params.get("type") || "";
  const list = useApi(`/api/admin/businesses?${new URLSearchParams({ q, status, since, type })}`);
  const rows = list.data?.businesses || [];
  const title = status ? (status === "provisioning" ? t("ui.admin.menu.settingUp") : t(`ui.status.${status}`)) : since ? t("ui.admin.menu.newest") : type ? `${t("ui.admin.businesses")} · ${types.name(type)}` : t("ui.admin.menu.all");
  return (
    <div className="page">
      <h1 className="admin-title">{title}</h1>
      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} />
        <select className="input input--auto" value={status} onChange={(e) => setParams(e.target.value ? { status: e.target.value } : {})}>
          <option value="">{t("ui.common.all")}</option>
          {STATUSES.map((s) => <option key={s} value={s}>{t(`ui.status.${s}`)}</option>)}
        </select>
        {canRegister && <Link className="btn btn--primary" to="/admin/businesses/create"><Icon name="plus" /><span>{t("ui.admin.menu.register")}</span></Link>}
      </div>
      {list.loading && !list.data ? <Loading /> : rows.length === 0 ? <EmptyState text={t("ui.common.noResults")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.admin.businessUser")}</th><th>{t("ui.admin.owner")}</th><th>{t("ui.common.phone")}</th><th>{t("ui.admin.registered")}</th><th className="num">{t("ui.admin.users")}</th><th className="num">{t("ui.admin.transactions")}</th><th>{t("ui.common.status")}</th><th /></tr></thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td><Link to={`/admin/businesses/${b.id}`} className="biz-cell">{b.logoPath ? <img className="biz-cell__logo" src={fileUrl(b.logoPath)} alt="" /> : <span className="biz-cell__logo biz-cell__initial">{b.name.slice(0, 1).toUpperCase()}</span>}<span className="biz-cell__text"><strong>{b.name}</strong><small className="cell-sub">{b.slug}{b.database === "dedicated" ? ` · ${t("ui.tenancy.detail.dedicated")}` : ""}</small></span></Link></td>
                <td>{b.owner}</td><td>{b.phone}</td><td>{date(b.createdAt, lang)}</td>
                {b.unreachable ? <td colSpan={2} className="slug-bad" title={t("ui.admin.dbUnreachableHelp")}><Icon name="alert" /> {t("ui.admin.dbUnreachable")}</td> : <><td className="num">{b.users}</td><td className="num">{b.transactions}</td></>}
                <td><StatusBadge status={b.status} /></td>
                <td><ActionMenu title={b.name} items={[
                  { label: t("ui.admin.view"), icon: "eye", to: `/admin/businesses/${b.id}` },
                  me.data?.admin?.permissions?.includes("businesses") && { label: t("ui.del.action"), icon: "trash", danger: true, onClick: () => setDeleting(b) }
                ]} /></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {deleting && <DeleteBusiness business={deleting} onClose={() => setDeleting(null)} onDone={() => { setDeleting(null); list.reload(); }} />}
    </div>
  );
}

/*
 * One business: status, details (edit), owner password reset, sign everyone out, notes, tickets,
 * users, usage and recent activity. Buttons show only to roles that may use them.
 */
function BusinessDetail({ can }) {
  const { id } = useParams();
  const { t, lang } = useLanguage();
  const navigate = useNavigate();
  const types = useBusinessTypes();
  const d = useApi(`/api/admin/businesses/${id}`);
  const [modal, setModal] = useState(null);   // suspended | deactivated | expired | archived | edit | ownerPassword | branches
  const [shown, setShown] = useState(null);
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState(null);
  if (d.loading && !d.data) return <Loading />;
  if (!d.data) return <EmptyState text={t("ui.errors.notFound")} />;
  const { business: b, users, usage, activity, notes, tickets, owner, database, provisioning } = d.data;
  const settingUp = ["pending", "provisioning"].includes(b.status);
  const signin = b.url || (b.link ? `${window.location.origin}${b.link}` : null);
  const close = () => { setModal(null); d.reload(); };
  const setStatus = (status, reason) => apiRequest(`/api/admin/businesses/${b.id}`, { method: "PATCH", body: { status, reason } }).then(() => d.reload());
  const resetOwner = () => { setMsg(null); setModal("ownerPassword"); };
  const signOutAll = async () => { if (!window.confirm(fill(t("ui.platform.signOutConfirm"), { name: b.name }))) return; await apiRequest(`/api/admin/businesses/${b.id}/sign-out-all`, { method: "POST" }); setMsg(t("ui.platform.signedOut")); d.reload(); };
  const addNote = async (e) => { e.preventDefault(); if (!note.trim()) return; await apiRequest(`/api/admin/businesses/${b.id}/notes`, { method: "POST", body: { note } }); setNote(""); d.reload(); };
  const delNote = async (n) => { await apiRequest(`/api/admin/businesses/${b.id}/notes/${n.id}`, { method: "DELETE" }); d.reload(); };
  return (
    <div className="page">
      <Link className="auth__back" to="/admin/businesses"><Icon name="arrow-left" /><span>{t("ui.common.back")}</span></Link>
      <section className="panel-card admin-biz">
        <div className="admin-biz__head">
          {b.logoPath ? <img src={fileUrl(b.logoPath)} alt="" /> : <span className="admin-biz__initial">{b.name.slice(0, 1)}</span>}
          <div><h1>{b.name}</h1><p className="muted">{b.owner} · {b.phone}{b.email ? ` · ${b.email}` : ""}</p><p className="muted">{types.name(b.type)} · {t("ui.admin.registered")} {date(b.createdAt, lang)}{b.address ? ` · ${b.address}` : ""}</p></div>
          <StatusBadge status={b.status} />
        </div>
        <div className="form-actions admin-biz__actions">
          {settingUp && <Link className="btn btn--primary" to={`/admin/businesses/${b.id}/setup`}><Icon name="activity" /><span>{t("ui.tenancy.detail.viewSetup")}</span></Link>}
          {can("businesses") && !settingUp && b.status !== "active" && <button type="button" className="btn btn--primary" onClick={() => setStatus("active", "")}>{t("ui.admin.activate")}</button>}
          {can("businesses") && <button type="button" className="btn btn--outline" onClick={() => setModal("edit")}><Icon name="pencil" /><span>{t("ui.platform.editDetails")}</span></button>}
          {/* the owner's account and the sessions */}
          <ActionMenu label={t("ui.groups.access")} icon="user-key" items={[
            can("businesses") && owner && { label: t("ui.platform.resetOwner"), icon: "lock", onClick: resetOwner },
            can("security") && { label: t("ui.platform.signOutAll"), icon: "log-out", onClick: signOutAll }
          ]} />
          {/* the business's status: suspend, expire, archive, deactivate */}
          {can("businesses") && !settingUp && <ActionMenu label={t("ui.groups.status")} icon="shield-check" items={[
            b.status === "active" && { label: t("ui.admin.suspend"), icon: "lock", danger: true, onClick: () => setModal("suspended") },
            !["expired", "archived", "deactivated"].includes(b.status) && { label: t("ui.tenancy.detail.expire"), icon: "clock", onClick: () => setModal("expired") },
            b.status !== "archived" && { label: t("ui.tenancy.detail.archive"), icon: "archive", onClick: () => setModal("archived") },
            b.status !== "deactivated" && { label: t("ui.admin.deactivate"), icon: "x", danger: true, onClick: () => setModal("deactivated") },
            { divider: true },
            { label: t("ui.del.action"), icon: "trash", danger: true, onClick: () => setModal("delete") }
          ]} />}
        </div>
        {msg && <p className="form-status form-status--success">{msg}</p>}
        {provisioning?.status === "failed" && <p className="form-status form-status--error"><Icon name="alert" /> {fill(t("ui.tenancy.detail.setupFailed"), { step: t(`ui.tenancy.prov.steps.${provisioning.step}`) })} <Link to={`/admin/businesses/${b.id}/setup`}>{t("ui.tenancy.detail.viewSetup")}</Link></p>}
        <dl className="sub-card__facts biz-infra">
          {signin && <div><dt>{t("ui.tenancy.detail.signin")}</dt><dd><a href={signin} target="_blank" rel="noreferrer">{signin}</a></dd></div>}
          {database && <div><dt>{t("ui.tenancy.detail.database")}</dt><dd>{database.mode === "dedicated" ? <>{t("ui.tenancy.detail.dedicated")} · <code>{database.name}</code></> : t("ui.tenancy.detail.shared")}{database.schemaVersion ? ` · v${database.schemaVersion}` : ""}</dd></div>}
          <div><dt>{t("ui.tenancy.branches.limit")}</dt><dd>{b.maxBranches ?? "—"} {can("businesses") && <button type="button" className="link-btn" onClick={() => setModal("branches")}>{t("ui.tenancy.branches.setLimit")}</button>}</dd></div>
        </dl>
        <p className="page-help"><Icon name="lock" /> {t("ui.admin.privacy")}</p>
      </section>
      <section className="panel-card">
        <h2 className="panel-card__title"><Icon name="file-chart" /> {t("ui.platform.notes")}</h2>
        {can("notes") && <form onSubmit={addNote} className="note-form"><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("ui.platform.notePh")} /><button type="submit" className="btn btn--primary btn--sm" disabled={!note.trim()}>{t("ui.common.add")}</button></form>}
        {notes.length === 0 ? <p className="muted">{t("ui.platform.noNotes")}</p> : (
          <ul className="note-list">{notes.map((n) => <li key={n.id}><p>{n.note}</p><small className="muted">{n.admin || "—"} · {date(n.at, lang, true)}{can("notes") && <button type="button" className="link-btn" onClick={() => delNote(n)}> {t("ui.common.delete")}</button>}</small></li>)}</ul>
        )}
      </section>
      <div className="split-view">
        <section className="panel-card">
          <h2 className="panel-card__title">{t("ui.admin.usage")}</h2>
          <dl className="sub-card__facts">{Object.entries(usage).map(([k, v]) => <div key={k}><dt>{t(`ui.platform.usage.${k}`).startsWith("ui.") ? k : t(`ui.platform.usage.${k}`)}</dt><dd>{v}</dd></div>)}</dl>
        </section>
        <section className="panel-card">
          <h2 className="panel-card__title">{t("ui.admin.users")}</h2>
          <ul className="pay-list">{users.map((u) => <li key={u.id}><strong>{u.fullName}</strong> · {u.username} · {u.roleName || t(`app.roles.${u.role}`)} · <StatusBadge status={u.status} /></li>)}</ul>
        </section>
      </div>
      {!settingUp && <BusinessModules businessId={b.id} can={can} />}
      {tickets.length > 0 && (
        <section className="panel-card">
          <h2 className="panel-card__title"><Icon name="message" /> {t("ui.platform.tickets")}</h2>
          <ul className="pay-list">{tickets.map((x) => <li key={x.id}><Link to="/admin/tickets">{x.subject}</Link> · {t(`ui.support.statuses.${x.status}`)} · {date(x.updatedAt, lang, true)}</li>)}</ul>
        </section>
      )}
      <section className="panel-card">
        <h2 className="panel-card__title">{t("ui.admin.activity")}</h2>
        <ul className="pay-list">{activity.map((a, i) => <li key={i}>{date(a.at, lang, true)} · {a.user || "—"} · <code className="action-code">{a.action}</code></li>)}</ul>
      </section>
      {modal === "ownerPassword" && <SetPasswordModal who={owner?.username || b.name} rule="business" note={fill(t("ui.platform.resetOwnerNote"), { name: b.name })}
        save={(password) => apiRequest(`/api/admin/businesses/${b.id}/reset-owner-password`, { method: "POST", body: { password } })}
        onClose={() => setModal(null)} onDone={() => { setModal(null); setMsg(fill(t("ui.platform.passwordSavedFor"), { name: owner?.username || b.name })); }} />}
      {modal === "branches" && <BranchLimit business={{ id: b.id, name: b.name, limitFrom: b.maxBranches ? "business" : null, limit: b.maxBranches }} onClose={() => setModal(null)} onDone={close} />}
      {["suspended", "deactivated", "expired", "archived"].includes(modal) && <ReasonModal title={modal === "expired" ? t("ui.tenancy.detail.expire") : modal === "archived" ? t("ui.tenancy.detail.archive") : t(`ui.admin.${modal === "suspended" ? "suspend" : "deactivate"}`)} help={t("ui.admin.reasonRequired")} confirmLabel={t("ui.common.confirm")}
        onConfirm={(reason) => setStatus(modal, reason)} onClose={() => setModal(null)} />}
      {modal === "edit" && <EditBusiness business={b} onClose={() => setModal(null)} onDone={close} />}
      {modal === "delete" && <DeleteBusiness business={b} onClose={() => setModal(null)} onDone={() => navigate("/admin/businesses")} />}
      {shown && <ShownOnce title={shown.title} username={shown.username} password={shown.password} onClose={() => setShown(null)} />}
    </div>
  );
}

/*
 * Deleting a business for good: the exact name must be typed and a reason given. The server makes a backup first;
 * if the backup cannot be made (e.g. its database is broken) the window says so and offers "delete without a backup".
 */
function DeleteBusiness({ business: b, onClose, onDone }) {
  const { t } = useLanguage();
  const [f, setF] = useState({ confirmName: "", reason: "", withoutBackup: false });
  const [needNoBackup, setNeedNoBackup] = useState(null);   // the backup error, once it failed
  const [done, setDone] = useState(null);
  const sub = useSubmit();
  const save = async (e) => {
    e.preventDefault();
    const r = await sub.run(() => apiRequest(`/api/admin/businesses/${b.id}`, { method: "DELETE", body: f }));
    if (r) setDone(r);
  };
  const code = sub.formError?.code || sub.formError?.data?.code;
  useEffect(() => { if (code === "backupFailed") setNeedNoBackup(sub.formError?.detail || sub.formError?.data?.detail || "—"); }, [code, sub.formError]);
  if (done) return (
    <Modal title={t("ui.del.doneTitle")} onClose={onDone}>
      <p>{fill(t("ui.del.done"), { name: b.name })}</p>
      <p className="muted">{done.backup ? fill(t("ui.del.backupKept"), { file: done.backup }) : t("ui.del.noBackup")}</p>
      {done.warnings?.length > 0 && <p className="form-status form-status--error">{done.warnings.join(" · ")}</p>}
      <div className="form-actions"><button type="button" className="btn btn--primary" onClick={onDone}>{t("ui.common.close")}</button></div>
    </Modal>
  );
  return (
    <Modal title={fill(t("ui.del.title"), { name: b.name })} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <p className="form-status form-status--error"><Icon name="alert" /> {t("ui.del.warning")}</p>
        <Field label={t("ui.del.reason")} error={sub.fieldErrors.reason}><input className="input" value={f.reason} maxLength={300} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <Field label={fill(t("ui.del.typeName"), { name: b.name })} error={sub.fieldErrors.confirmName}>
          <input className="input" value={f.confirmName} autoComplete="off" onChange={(e) => setF({ ...f, confirmName: e.target.value })} placeholder={b.name} />
        </Field>
        {needNoBackup && (
          <div className="ff">
            <p className="form-status form-status--error">{fill(t("ui.del.backupFailed"), { error: needNoBackup })}</p>
            <label className="check-row"><input type="checkbox" checked={f.withoutBackup} onChange={(e) => setF({ ...f, withoutBackup: e.target.checked })} /> {t("ui.del.withoutBackup")}</label>
          </div>
        )}
        {code !== "backupFailed" && <FormError error={sub.formError} />}
        <div className="form-actions">
          <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
          <button type="submit" className="btn btn--danger" disabled={sub.busy || f.confirmName.trim() !== b.name.trim() || !f.reason.trim() || (needNoBackup && !f.withoutBackup)}>
            <Icon name="trash" /><span>{sub.busy ? t("ui.del.deleting") : t("ui.del.button")}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}

function EditBusiness({ business: b, onClose, onDone }) {
  const { t } = useLanguage();
  const types = useBusinessTypes();
  const options = types.list.filter((x) => x.active || x.type === b.type);
  const [f, setF] = useState({ name: b.name, ownerName: b.owner, phone: b.phone || "", email: b.email || "", address: b.address || "", type: b.type });
  const [logo, setLogo] = useState({ file: null, removed: false });
  const sub = useSubmit();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async (e) => {
    e.preventDefault();
    const ok = await sub.run(async () => {
      await apiRequest(`/api/admin/businesses/${b.id}`, { method: "PUT", body: f });
      if (logo.file) { const fd = new FormData(); fd.append("logo", logo.file); await apiRequest(`/api/admin/businesses/${b.id}/logo`, { method: "POST", body: fd }); }
      else if (logo.removed && b.logoPath) await apiRequest(`/api/admin/businesses/${b.id}/logo`, { method: "DELETE" });
    });
    if (ok) onDone();
  };
  return (
    <Modal title={t("ui.platform.editDetails")} onClose={onClose} wide>
      <form onSubmit={save} className="form-grid form-grid--2">
        <Field label={t("ui.common.name")} error={sub.fieldErrors.name}><input className="input" value={f.name} onChange={set("name")} /></Field>
        <Field label={t("ui.admin.owner")} error={sub.fieldErrors.ownerName}><input className="input" value={f.ownerName} onChange={set("ownerName")} /></Field>
        <Field label={t("ui.common.phone")} error={sub.fieldErrors.phone}><input className="input" value={f.phone} onChange={set("phone")} /></Field>
        <Field label={t("ui.admin.email")} error={sub.fieldErrors.email}><input className="input" type="email" value={f.email} onChange={set("email")} /></Field>
        <Field label={t("ui.common.address")}><input className="input" value={f.address} onChange={set("address")} /></Field>
        <Field label={t("ui.admin.type")}><select className="input" value={f.type} onChange={set("type")}>{!types.ready && <option value={b.type}>{b.type}</option>}{options.map((x) => <option key={x.type} value={x.type}>{types.name(x.type)}</option>)}</select></Field>
        <div className="ff--full"><LogoPicker file={logo.file} current={logo.removed ? null : b.logoPath ? fileUrl(b.logoPath) : null} error={sub.fieldErrors.logo}
          onChange={(file) => setLogo({ file, removed: false })} onRemove={() => setLogo({ file: null, removed: true })} /></div>
        <p className="muted ff--full">{t("ui.platform.typeChangeNote")}</p>
        <FormError error={sub.formError} />
        <div className="form-actions ff--full"><button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button><button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.common.save")}</button></div>
      </form>
    </Modal>
  );
}

/*
 * Business types: the kinds of business Faatix registers. Add a new type (it uses the general screens of the
 * business app), rename an added type, switch any type off (it is no longer offered when registering; businesses
 * of that type keep working). Built-in types have their own screens and keep their names.
 */
function BusinessTypes({ can }) {
  const { t, lang } = useLanguage();
  const types = useBusinessTypes();
  const [name, setName] = useState("");
  const [editing, setEditing] = useState(null);
  const sub = useSubmit();
  const add = async (e) => {
    e.preventDefault();
    if (await sub.run(() => apiRequest("/api/admin/business-types", { method: "POST", body: { name } }))) { setName(""); types.reload(); }
  };
  const toggle = async (x) => { await apiRequest(`/api/admin/business-types/${x.type}`, { method: "PATCH", body: { isActive: !x.active } }); types.reload(); };
  const removeType = async (x) => {
    if (!window.confirm(fill(t("ui.del2.typeConfirm"), { name: types.name(x.type) }))) return;
    try { await apiRequest(`/api/admin/business-types/${x.type}`, { method: "DELETE" }); types.reload(); }
    catch (err) { window.alert(t(`ui.errors.${err?.code || "failed"}`)); }
  };
  return (
    <div className="page">
      <h1 className="admin-title">{t("ui.admin.menu.types")}</h1>
      {can("businesses") && (
        <form className="panel-card type-add" onSubmit={add}>
          <h2 className="panel-card__title"><Icon name="plus" /> {t("ui.types.add")}</h2>
          <div className="type-add__row">
            <Field label={t("ui.types.name")} error={sub.fieldErrors.name}><input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t("ui.types.namePh")} /></Field>
            <button type="submit" className="btn btn--primary" disabled={sub.busy || name.trim().length < 2}><Icon name="plus" /><span>{t("ui.common.add")}</span></button>
          </div>
          <p className="muted">{t("ui.types.help")}</p>
          <FormError error={sub.formError} />
        </form>
      )}
      {!types.ready ? <Loading /> : types.list.length === 0 ? <EmptyState text={t("ui.common.noResults")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.admin.type")}</th><th>{t("ui.types.screens")}</th><th className="num">{t("ui.admin.count")}</th><th className="num">{t("ui.admin.menu.active")}</th><th>{t("ui.admin.latest")}</th><th>{t("ui.types.offered")}</th><th /></tr></thead>
          <tbody>{types.list.map((x) => (
            <tr key={x.type} className={x.active ? "" : "is-off"}>
              <td><strong>{types.name(x.type)}</strong><small className="cell-sub"><code>{x.type}</code></small></td>
              <td>{x.builtIn ? t("ui.types.ownScreens") : t("ui.types.generalScreens")}</td>
              <td className="num">{x.count}</td><td className="num">{x.activeBusinesses}</td><td>{x.latest ? date(x.latest, lang) : "—"}</td>
              <td>{x.unlisted ? "—" : <span className={`badge-status badge-status--${x.active ? "paid" : "cancelled"}`}>{t(x.active ? "ui.types.on" : "ui.types.off")}</span>}</td>
              <td>
                <ActionMenu title={types.name(x.type)} items={[
                  x.count > 0 && { label: t("ui.admin.view"), icon: "eye", to: `/admin/businesses?type=${encodeURIComponent(x.type)}` },
                  can("businesses") && !x.unlisted && !x.builtIn && { label: t("ui.types.rename"), icon: "pencil", onClick: () => setEditing(x) },
                  can("businesses") && !x.unlisted && { label: t(x.active ? "ui.types.switchOff" : "ui.types.switchOn"), icon: x.active ? "eye-off" : "eye", onClick: () => toggle(x) },
                  can("businesses") && !x.unlisted && x.count === 0 && { label: t("ui.common.delete"), icon: "trash", danger: true, onClick: () => removeType(x) }
                ]} />
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {editing && <RenameType type={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); types.reload(); }} />}
    </div>
  );
}

function RenameType({ type, onClose, onDone }) {
  const { t } = useLanguage();
  const [name, setName] = useState(type.name);
  const sub = useSubmit();
  const save = async (e) => { e.preventDefault(); if (await sub.run(() => apiRequest(`/api/admin/business-types/${type.type}`, { method: "PATCH", body: { name } }))) onDone(); };
  return (
    <Modal title={t("ui.types.rename")} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <Field label={t("ui.types.name")} error={sub.fieldErrors.name}><input className="input" value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} /></Field>
        <FormError error={sub.formError} />
        <div className="form-actions"><button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button><button type="submit" className="btn btn--primary" disabled={sub.busy || name.trim().length < 2}>{t("ui.common.save")}</button></div>
      </form>
    </Modal>
  );
}

/* Every business user on the platform (search by name, username, phone or business) */
function Users() {
  const { t, lang } = useLanguage();
  const [params] = useSearchParams();
  const status = params.get("status") || "";
  const [q, setQ] = useState("");
  const d = useApi(`/api/admin/users?${new URLSearchParams({ q, status })}`);
  const rows = d.data?.users || [];
  const me = useApi("/api/admin/me");
  const canManage = me.data?.admin?.permissions?.includes("businesses");
  const [msg, setMsg] = useState(null);
  const errText = useErrorText();
  const act = async (u, method, body, okKey) => {
    if (method === "DELETE" && !window.confirm(fill(t("ui.del2.userConfirm"), { name: u.name, business: u.business }))) return;
    setMsg(null);
    try { await apiRequest(`/api/admin/users/${u.businessId}/${u.id}`, { method, body }); setMsg({ ok: true, text: fill(t(okKey), { name: u.name }) }); d.reload(); }
    catch (err) { setMsg({ ok: false, text: errText(err) }); }
  };
  return (
    <div className="page">
      <h1 className="admin-title">{t(`ui.admin.menu.${status === "disabled" ? "disabledUsers" : "allUsers"}`)}</h1>
      <div className="toolbar"><SearchBox value={q} onChange={setQ} /></div>
      {msg && <p className={`form-status form-status--${msg.ok ? "success" : "error"}`}>{msg.text}</p>}
      {!d.data ? <Loading /> : rows.length === 0 ? <EmptyState text={t("ui.common.noResults")} /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.common.name")}</th><th>{t("ui.admin.username")}</th><th>{t("ui.admin.businessUser")}</th><th>{t("ui.admin.role")}</th><th>{t("ui.admin.lastLogin")}</th><th>{t("ui.common.status")}</th><th /></tr></thead>
          <tbody>{rows.map((u) => (
            <tr key={`${u.businessId}-${u.id}`}>
              <td><strong>{u.name}</strong>{u.phone && <small className="cell-sub">{u.phone}</small>}</td><td>{u.username}</td>
              <td><Link to={`/admin/businesses/${u.businessId}`}>{u.business}</Link></td>
              <td>{u.role === "owner" ? t("app.roles.owner") : u.role}</td>
              <td>{u.lastLoginAt ? date(u.lastLoginAt, lang, true) : t("ui.admin.never")}</td>
              <td><StatusBadge status={u.status} /></td>
              <td>{canManage && u.role !== "owner" && <ActionMenu title={u.name} items={[
                u.status === "active" ? { label: t("ui.platform.disable"), icon: "lock", onClick: () => act(u, "PATCH", { status: "disabled" }, "ui.del2.userDisabled") }
                  : { label: t("ui.platform.enable"), icon: "check", onClick: () => act(u, "PATCH", { status: "active" }, "ui.del2.userEnabled") },
                { label: t("ui.common.delete"), icon: "trash", danger: true, onClick: () => act(u, "DELETE", undefined, "ui.del2.userDeleted") }
              ]} />}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

function PlatformAudit() {
  const { t, lang } = useLanguage();
  const [params] = useSearchParams();
  const kind = params.get("kind") || "";
  const list = useApi(`/api/admin/audit?kind=${kind}`);
  return (
    <div className="page">
      <h1 className="admin-title">{t(`ui.admin.menu.${kind === "admin" ? "adminActions" : kind === "logins" ? "logins" : "allActivity"}`)}</h1>
      {!list.data ? <Loading /> : list.data.logs.length === 0 ? <EmptyState icon="activity" text={t("ui.common.noResults")} /> : (
        <div className="table-wrap"><table className="table table--compact">
          <thead><tr><th>{t("ui.audit.when")}</th><th>{t("ui.admin.businessUser")}</th><th>{t("ui.common.user")}</th><th>{t("ui.audit.action")}</th><th>IP</th></tr></thead>
          <tbody>{list.data.logs.map((l, i) => <tr key={i}><td>{date(l.at, lang, true)}</td><td>{l.business || "—"}</td><td>{l.user || "—"}</td><td><code className="action-code">{l.action}</code></td><td>{l.ip || "—"}</td></tr>)}</tbody>
        </table></div>
      )}
    </div>
  );
}
