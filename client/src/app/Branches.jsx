import { useState } from "react";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { useAuth } from "../auth/AuthContext.jsx";
import { apiRequest } from "../services/api.js";
import { useApi, useMoney, FormError, Loading } from "./ui.jsx";

/*
 * Branches (routes/branches.js). Faatix (the super admin) adds and changes a business's branches; all branches share the
 * business's one database. In the business app:
 *   BranchStaff    Staff page → Branches tab: which branch each staff member works in (staff tied to a branch see only it)
 *   BranchTable    Reports → Branches: sales, profit and expenses per branch, with the consolidated total
 *   BranchSwitch   the header picker: which branch the screens show
 */
/** Reports → Branches: one row per branch and the consolidated total (data = GET /api/branches/summary) */
export function BranchTable({ data }) {
  const { t } = useLanguage();
  const m = useMoney();
  const cell = (k, v) => (k === "sales" ? v : m(v));
  return (
    <div className="table-wrap"><table className="table table--compact">
      <thead><tr><th>{t("ui.branches.branch")}</th>{BRANCH_COLS.map((k) => <th key={k} className="num">{t(`ui.branches.cols.${k}`)}</th>)}</tr></thead>
      <tbody>
        {data.branches.map((b) => (
          <tr key={b.id}>
            <td><strong>{b.name}</strong>{b.isMain && <small className="cell-sub">{t("ui.branches.main")}</small>}</td>
            {BRANCH_COLS.map((k) => <td key={k} className={"num" + (k === "netProfit" && b[k] < 0 ? " is-neg" : "")}>{cell(k, b[k])}</td>)}
          </tr>
        ))}
      </tbody>
      <tfoot><tr><th>{t("ui.branches.consolidated")}</th>{BRANCH_COLS.map((k) => <th key={k} className="num">{cell(k, data.total[k])}</th>)}</tr></tfoot>
    </table></div>
  );
}
export const BRANCH_COLS = ["sales", "revenue", "cogs", "grossProfit", "expenses", "otherIncome", "netProfit"];

export function BranchStaff() {
  const { t } = useLanguage();
  const staff = useApi("/api/branches/staff");
  const list = useApi("/api/branches");
  const [err, setErr] = useState(null);
  const [saved, setSaved] = useState(null);
  const branches = (list.data?.branches || []).filter((b) => b.isActive);
  const assign = async (u, branchId, extraBranchIds = u.extraBranchIds || []) => {
    setErr(null); setSaved(null);
    try { await apiRequest(`/api/branches/staff/${u.id}`, { method: "PUT", body: { branchId: branchId || null, extraBranchIds } }); setSaved(u.id); staff.reload(); }
    catch (e) { setErr(e); }
  };
  const toggleExtra = (u, b) => assign(u, u.branchId, (u.extraBranchIds || []).includes(b) ? u.extraBranchIds.filter((x) => x !== b) : [...(u.extraBranchIds || []), b]);
  return (
    <>
      <p className="muted">{t("ui.branches.staffHelp")} {branches.length > 1 && t("ui.branches.alsoInHelp")}</p>
      <FormError error={err} />
      {!staff.data || !list.data ? <Loading /> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{t("ui.common.name")}</th><th>{t("ui.common.role")}</th><th>{t("ui.branches.worksIn")}</th>{branches.length > 1 && <th>{t("ui.branches.alsoIn")}</th>}</tr></thead>
          <tbody>{staff.data.staff.map((u) => (
            <tr key={u.id}>
              <td><strong>{u.name}</strong><small className="cell-sub">{u.username}</small></td>
              <td>{u.role === "owner" ? t("app.roles.owner") : u.role}</td>
              <td>
                {u.role === "owner" ? <span className="muted">{t("ui.branches.allBranches")}</span> : (
                  <select className="input input--auto" value={u.branchId || ""} onChange={(e) => assign(u, e.target.value)} aria-label={t("ui.branches.worksIn")}>
                    <option value="">{t("ui.branches.allBranches")}</option>
                    {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                )}
                {saved === u.id && <small className="cell-sub">{t("ui.common.saved")}</small>}
              </td>
              {branches.length > 1 && (
                <td>
                  {u.role === "owner" || !u.branchId ? <span className="muted">—</span> : (
                    <div className="branch-chips">
                      {branches.filter((b) => b.id !== u.branchId).map((b) => (
                        <label key={b.id} className={"branch-chip" + ((u.extraBranchIds || []).includes(b.id) ? " is-on" : "")}>
                          <input type="checkbox" checked={(u.extraBranchIds || []).includes(b.id)} onChange={() => toggleExtra(u, b.id)} />{b.name}
                        </label>
                      ))}
                    </div>
                  )}
                </td>
              )}
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

/** Header picker: which branch the screens show (all branches = consolidated). Hidden for staff tied to a branch. */
export function BranchSwitch() {
  const { t } = useLanguage();
  const { branches } = useAuth();
  if (!branches || branches.fixed || branches.list.filter((b) => b.isActive !== false).length < 2) return null;
  const change = (e) => {
    try { if (e.target.value) localStorage.setItem("faatix.branch", e.target.value); else localStorage.removeItem("faatix.branch"); } catch { /* storage blocked */ }
    window.location.reload();   // every screen reloads its data for the chosen branch
  };
  return (
    <label className="branch-switch" title={t("ui.branches.switch")}>
      <Icon name="store" />
      <select value={branches.current || ""} onChange={change} aria-label={t("ui.branches.switch")}>
        <option value="">{t("ui.branches.allBranches")}</option>
        {branches.list.filter((b) => b.isActive !== false).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </label>
  );
}
