/*
 * Financial statements — all computed from the posted books (acc_accounts, acc_entries, acc_lines; lib/accounting.js keeps
 * them in step with every module). One place for the numbers: the accounting screens (routes/accounting.js) and the PDF /
 * Excel exports (routes/pdfReports.js) both call these, so a screen and its export can never disagree.
 *
 *   generalLedger      every account: opening, debit, credit, closing for a period
 *   accountStatement   one account: opening, each posted line with its running balance, closing (filters, pages)
 *   trialBalance       opening debit / credit, the period's movements, closing debit / credit, totals and the difference
 *   profitAndLoss      operating revenue, cost of goods sold, gross profit, operating expenses, other income / expenses, net
 *   balanceSheet       current / non-current assets, current / long-term liabilities, equity (with the profit to date)
 *   cashFlow           opening cash, operating / investing / financing activities, transfers, closing cash
 *   financialPosition  the key figures of the balance sheet (working capital, current ratio …)
 * Only posted entries are in the books: drafts (draft invoices, purchase orders not received) never reach them.
 * Every query is filtered by the business (and, where given, the branch). Amounts are rounded to the cent for display.
 */
import { pool } from "../config/db.js";
import { normalBalance } from "./accounting.js";

const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
const num = (v) => Number(v || 0);
const codeNum = (c) => parseFloat(String(c || "0")) || 0;

/* ---------- where each account belongs on the statements ---------- */
const CURRENT_ASSET_KEYS = new Set(["transit", "receivable", "otherReceivable", "inventory"]);
const CURRENT_LIABILITY_KEYS = new Set(["payable", "expensesPayable", "tax", "advances", "suspense"]);
const OPERATING_REVENUE_KEYS = new Set(["sales", "service"]);
const OTHER_EXPENSE_KEYS = new Set(["stockLoss", "waste"]);
export function sectionOf(a) {
  if (a.type === "asset") return a.money || CURRENT_ASSET_KEYS.has(a.key) || codeNum(a.code) < 1500 ? "currentAssets" : "nonCurrentAssets";
  if (a.type === "liability") return CURRENT_LIABILITY_KEYS.has(a.key) || codeNum(a.code) < 2500 ? "currentLiabilities" : "longTermLiabilities";
  if (a.type === "equity") return "equity";
  if (a.type === "revenue") return OPERATING_REVENUE_KEYS.has(a.key) ? "operatingRevenue" : "otherIncome";
  if (a.type === "cogs") return "cogs";
  return OTHER_EXPENSE_KEYS.has(a.key) ? "otherExpenses" : "operatingExpenses";
}

/**
 * Every account with its movements: before `from` (opening) and from `from` to `to` (period). branch: one branch only.
 * Without `from`, everything up to `to` is the period (balances "as at").
 */
export async function accountMovements(bid, { from = null, to, branch = null }) {
  const params = [from || "0000-01-01", from || "0000-01-01", from || "0000-01-01", to, from || "0000-01-01", to, to];
  const [rows] = await pool.query(
    `SELECT a.id, a.code, a.name, a.type, a.system_key, a.money_kind, a.is_active,
            COALESCE(SUM(CASE WHEN l.entry_date < ? THEN l.debit END), 0) od, COALESCE(SUM(CASE WHEN l.entry_date < ? THEN l.credit END), 0) oc,
            COALESCE(SUM(CASE WHEN l.entry_date >= ? AND l.entry_date <= ? THEN l.debit END), 0) d,
            COALESCE(SUM(CASE WHEN l.entry_date >= ? AND l.entry_date <= ? THEN l.credit END), 0) c
       FROM acc_accounts a LEFT JOIN acc_lines l ON l.account_id = a.id AND l.business_id = a.business_id AND l.entry_date <= ?${branch ? " AND l.branch_id = ?" : ""}
      WHERE a.business_id = ? GROUP BY a.id ORDER BY a.code`, branch ? [...params, branch, bid] : [...params, bid]);
  return rows.map((r) => {
    const a = { id: r.id, code: r.code, name: r.name, type: r.type, key: r.system_key, money: r.money_kind, active: Boolean(r.is_active),
      openingDebit: num(r.od), openingCredit: num(r.oc), debit: num(r.d), credit: num(r.c) };
    a.section = sectionOf(a);
    a.opening = normalBalance(a.type, a.openingDebit, a.openingCredit);
    a.closing = normalBalance(a.type, a.openingDebit + a.debit, a.openingCredit + a.credit);
    a.movement = a.closing - a.opening;
    return a;
  });
}
const used = (a) => Math.abs(a.openingDebit) > 0.004 || Math.abs(a.openingCredit) > 0.004 || Math.abs(a.debit) > 0.004 || Math.abs(a.credit) > 0.004;
const shape = (a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, section: a.section, opening: r2(a.opening), debit: r2(a.debit), credit: r2(a.credit), closing: r2(a.closing), balance: r2(a.closing) });

/* ---------- general ledger: every account ---------- */
export async function generalLedger(bid, { from, to, branch = null, all = false }) {
  const rows = (await accountMovements(bid, { from, to, branch })).filter((a) => all || used(a));
  const accounts = rows.map(shape);
  return { from, to, accounts, totals: { debit: r2(rows.reduce((s, a) => s + a.debit, 0)), credit: r2(rows.reduce((s, a) => s + a.credit, 0)) } };
}

/* ---------- one account's statement ---------- */
export const SOURCE_TYPES = ["sale", "invoice", "purchase", "return", "expense", "other_income", "waste", "stock", "money"];
export async function accountStatement(bid, accountId, { from, to, branch = null, source = null, q = null, page = 1, pageSize = 50 }) {
  const [[acc]] = await pool.query("SELECT id, code, name, type FROM acc_accounts WHERE id = ? AND business_id = ?", [accountId || 0, bid]);
  if (!acc) return null;
  const b = branch ? " AND l.branch_id = ?" : "";
  const [[op]] = await pool.query(`SELECT COALESCE(SUM(debit), 0) d, COALESCE(SUM(credit), 0) c FROM acc_lines l WHERE l.account_id = ? AND l.business_id = ? AND l.entry_date < ?${b}`,
    branch ? [acc.id, bid, from, branch] : [acc.id, bid, from]);
  const [lines] = await pool.query(
    `SELECT l.id, l.debit, l.credit, l.entry_date, e.id entry_id, e.reference, e.description, e.source_type, e.kind
       FROM acc_lines l JOIN acc_entries e ON e.id = l.entry_id
      WHERE l.account_id = ? AND l.business_id = ? AND l.entry_date BETWEEN ? AND ?${b} ORDER BY l.entry_date, l.id`,
    branch ? [acc.id, bid, from, to, branch] : [acc.id, bid, from, to]);
  // the running balance always counts every line; the filters only choose which lines are shown
  let running = normalBalance(acc.type, num(op.d), num(op.c));
  const opening = running;
  const all = lines.map((l) => {
    running += normalBalance(acc.type, num(l.debit), num(l.credit));
    return { date: String(l.entry_date).slice(0, 10), entryId: l.entry_id, ref: l.reference, description: l.description, source: l.source_type, kind: l.kind,
      debit: r2(l.debit), credit: r2(l.credit), balance: r2(running) };
  });
  const term = String(q || "").trim().toLowerCase();
  const shown = all.filter((l) => (!source || l.source === source) && (!term || `${l.ref || ""} ${l.description || ""}`.toLowerCase().includes(term)));
  const size = Math.min(Math.max(Number(pageSize) || 50, 10), 500);
  const pages = Math.max(1, Math.ceil(shown.length / size));
  const p = Math.min(Math.max(Number(page) || 1, 1), pages);
  return {
    account: { id: acc.id, code: acc.code, name: acc.name, type: acc.type }, from, to, opening: r2(opening), closing: r2(running),
    totals: { debit: r2(shown.reduce((s, l) => s + l.debit, 0)), credit: r2(shown.reduce((s, l) => s + l.credit, 0)) },
    filtered: Boolean(source || term), count: shown.length, page: p, pages, pageSize: size, lines: shown.slice((p - 1) * size, p * size), allLines: shown
  };
}

/* ---------- trial balance ---------- */
export async function trialBalance(bid, { from, to, branch = null }) {
  const rows = (await accountMovements(bid, { from, to, branch })).filter(used);
  const split = (d, c) => { const net = r2(d - c); return net >= 0 ? [net, 0] : [0, -net]; };
  const accounts = rows.map((a) => {
    const [od, oc] = split(a.openingDebit, a.openingCredit);
    const [cd, cc] = split(a.openingDebit + a.debit, a.openingCredit + a.credit);
    return { id: a.id, code: a.code, name: a.name, type: a.type, openingDebit: od, openingCredit: oc, debit: r2(a.debit), credit: r2(a.credit), closingDebit: cd, closingCredit: cc };
  });
  const t = (k) => r2(accounts.reduce((s, a) => s + a[k], 0));
  const totals = { openingDebit: t("openingDebit"), openingCredit: t("openingCredit"), debit: t("debit"), credit: t("credit"), closingDebit: t("closingDebit"), closingCredit: t("closingCredit") };
  const difference = r2(totals.closingDebit - totals.closingCredit);
  return { from, to, accounts, totals, difference, balanced: Math.abs(difference) < 0.01 && Math.abs(totals.debit - totals.credit) < 0.01 };
}

/* ---------- profit and loss ---------- */
export async function profitAndLoss(bid, { from, to, branch = null }) {
  const rows = await accountMovements(bid, { from, to, branch });
  const part = (section) => rows.filter((a) => a.section === section && Math.abs(a.movement) > 0.004).map((a) => ({ id: a.id, code: a.code, name: a.name, balance: r2(a.movement) }));
  const sum = (list) => r2(list.reduce((s, a) => s + a.balance, 0));
  const revenue = part("operatingRevenue"), cogs = part("cogs"), operatingExpenses = part("operatingExpenses"), otherIncome = part("otherIncome"), otherExpenses = part("otherExpenses");
  const t = { revenue: sum(revenue), cogs: sum(cogs), operatingExpenses: sum(operatingExpenses), otherIncome: sum(otherIncome), otherExpenses: sum(otherExpenses) };
  t.gross = r2(t.revenue - t.cogs);
  t.operatingProfit = r2(t.gross - t.operatingExpenses);
  t.net = r2(t.operatingProfit + t.otherIncome - t.otherExpenses);
  // the older totals the dashboard / exports already use
  t.expenses = r2(t.operatingExpenses + t.otherExpenses);
  return { from, to, revenue, cogs, operatingExpenses, otherIncome, otherExpenses, totals: t };
}

/* ---------- balance sheet ---------- */
export async function balanceSheet(bid, { to }) {
  const rows = await accountMovements(bid, { to });
  const part = (section) => rows.filter((a) => a.section === section && Math.abs(a.closing) > 0.004).map((a) => ({ id: a.id, code: a.code, name: a.name, balance: r2(a.closing) }));
  const sum = (list) => r2(list.reduce((s, a) => s + a.balance, 0));
  const profit = r2(rows.filter((a) => ["revenue"].includes(a.type)).reduce((s, a) => s + a.closing, 0) - rows.filter((a) => ["cogs", "expense"].includes(a.type)).reduce((s, a) => s + a.closing, 0));
  const currentAssets = part("currentAssets"), nonCurrentAssets = part("nonCurrentAssets"), currentLiabilities = part("currentLiabilities"),
    longTermLiabilities = part("longTermLiabilities"), equity = part("equity");
  const t = { currentAssets: sum(currentAssets), nonCurrentAssets: sum(nonCurrentAssets), currentLiabilities: sum(currentLiabilities), longTermLiabilities: sum(longTermLiabilities),
    ownerEquity: sum(equity), profitToDate: profit };
  t.assets = r2(t.currentAssets + t.nonCurrentAssets);
  t.liabilities = r2(t.currentLiabilities + t.longTermLiabilities);
  t.equity = r2(t.ownerEquity + profit);
  t.liabilitiesAndEquity = r2(t.liabilities + t.equity);
  t.difference = r2(t.assets - t.liabilitiesAndEquity);
  t.balanced = Math.abs(t.difference) < 0.01;
  return { asAt: to, currentAssets, nonCurrentAssets, currentLiabilities, longTermLiabilities, equity, profitToDate: profit, totals: t };
}

/* ---------- cash flow statement (direct method, from the money accounts) ---------- */
const FINANCING_KEYS = new Set(["owner", "opening"]);
export async function cashFlow(bid, { from, to }) {
  const [[open]] = await pool.query(
    `SELECT COALESCE(SUM(l.debit - l.credit), 0) b FROM acc_lines l JOIN acc_accounts a ON a.id = l.account_id WHERE l.business_id = ? AND a.money_kind IS NOT NULL AND l.entry_date < ?`, [bid, from]);
  const [[close]] = await pool.query(
    `SELECT COALESCE(SUM(l.debit - l.credit), 0) b FROM acc_lines l JOIN acc_accounts a ON a.id = l.account_id WHERE l.business_id = ? AND a.money_kind IS NOT NULL AND l.entry_date <= ?`, [bid, to]);
  // each money line and the account on the other side of its entry (what the money settled)
  const [rows] = await pool.query(
    `SELECT ca.id cid, ca.code ccode, ca.name cname, ca.type ctype, ca.system_key ckey, ca.money_kind cmoney,
            SUM(CASE WHEN l.debit > l.credit THEN l.debit - l.credit ELSE 0 END) inflow, SUM(CASE WHEN l.credit > l.debit THEN l.credit - l.debit ELSE 0 END) outflow
       FROM acc_lines l JOIN acc_accounts a ON a.id = l.account_id AND a.money_kind IS NOT NULL
       JOIN acc_lines cl ON cl.entry_id = l.entry_id AND cl.id <> l.id JOIN acc_accounts ca ON ca.id = cl.account_id
      WHERE l.business_id = ? AND l.entry_date BETWEEN ? AND ? GROUP BY ca.id ORDER BY ca.code`, [bid, from, to]);
  const groups = { operating: [], investing: [], financing: [], transfers: [] };
  for (const r of rows) {
    const acc = { type: r.ctype, key: r.ckey, code: r.ccode, money: r.cmoney };
    const g = r.ckey === "transit" || r.cmoney ? "transfers" : FINANCING_KEYS.has(r.ckey) || r.ctype === "equity" ? "financing"
      : (r.ctype === "asset" && sectionOf(acc) === "nonCurrentAssets") || (r.ctype === "liability" && sectionOf(acc) === "longTermLiabilities") ? (r.ctype === "asset" ? "investing" : "financing")
        : "operating";
    groups[g].push({ id: r.cid, code: r.ccode, name: r.cname, inflow: r2(r.inflow), outflow: r2(r.outflow), net: r2(num(r.inflow) - num(r.outflow)) });
  }
  const net = (list) => r2(list.reduce((s, x) => s + x.net, 0));
  const totals = { opening: r2(open.b), operating: net(groups.operating), investing: net(groups.investing), financing: net(groups.financing), transfers: net(groups.transfers), closing: r2(close.b) };
  totals.netChange = r2(totals.operating + totals.investing + totals.financing + totals.transfers);
  totals.reconciled = Math.abs(totals.opening + totals.netChange - totals.closing) < 0.01;
  return { from, to, ...groups, totals };
}

/* ---------- financial position summary ---------- */
export async function financialPosition(bid, { to }) {
  const bs = await balanceSheet(bid, { to });
  const rows = await accountMovements(bid, { to });
  const pick = (fn) => r2(rows.filter(fn).reduce((s, a) => s + a.closing, 0));
  const t = bs.totals;
  const figures = {
    cash: pick((a) => Boolean(a.money)), receivables: pick((a) => a.key === "receivable" || a.key === "otherReceivable"), inventory: pick((a) => a.key === "inventory"),
    currentAssets: t.currentAssets, totalAssets: t.assets, payables: pick((a) => a.key === "payable" || a.key === "expensesPayable"), taxes: pick((a) => a.key === "tax"),
    currentLiabilities: t.currentLiabilities, totalLiabilities: t.liabilities, equity: t.equity, profitToDate: t.profitToDate,
    workingCapital: r2(t.currentAssets - t.currentLiabilities), currentRatio: t.currentLiabilities > 0.004 ? Math.round((t.currentAssets / t.currentLiabilities) * 100) / 100 : null,
    debtToEquity: Math.abs(t.equity) > 0.004 ? Math.round((t.liabilities / t.equity) * 100) / 100 : null
  };
  return { asAt: to, figures, balanced: t.balanced };
}
