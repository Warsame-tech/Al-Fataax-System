import { Router } from "express";
import { pool } from "../config/db.js";
import { branchSql } from "../lib/branches.js";
import { requireAuth } from "../middleware/auth.js";
import { can } from "../lib/permissions.js";
import { locationSql } from "../lib/branches.js";
import { toYards } from "../lib/rolls.js";

const router = Router();
router.use(requireAuth);

/*
 * GET /api/dashboard?period=today|week|month|year|custom&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Every figure comes from the database and is filtered by the signed-in
 * business. Definitions (kept deliberately explicit):
 *   salesTotal    = POS sales (completed) + invoices (not draft/cancelled) issued in the period
 *   received      = customer payments received in the period (real money in)
 *   grossProfit   = net sales − cost of goods sold (unit_cost captured at time of sale)
 *   netProfit     = grossProfit − expenses + other income (period)   ← estimate
 *   cash / bank   = all-time money in − money out per account type (from cash_transactions)
 *   purchases     = goods received from suppliers in the period (the same as the business summary report)
 *   receivables   = invoice + credit-sale amounts still owed by customers (all-time, open)
 *   payables      = purchase amounts still owed to suppliers (all-time, open)
 * Cash received is never presented as profit; credit sales are never counted as collected.
 */
function periodRange(q) {
  const now = new Date();
  const d = (x) => x.toISOString().slice(0, 10);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let from = today;
  switch (q.period) {
    case "week": {
      const dow = (today.getUTCDay() + 6) % 7; // Monday = start of week
      from = new Date(today); from.setUTCDate(today.getUTCDate() - dow); break;
    }
    case "month": from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)); break;
    case "year": from = new Date(Date.UTC(today.getUTCFullYear(), 0, 1)); break;
    case "custom": {
      const ok = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
      if (ok(q.from) && ok(q.to) && q.from <= q.to) return { period: "custom", from: q.from, to: q.to };
      return null;
    }
    default: break; // today
  }
  return { period: ["week", "month", "year"].includes(q.period) ? q.period : "today", from: d(from), to: d(today) };
}

const num = (v) => Number(v || 0);

/*
 * Fabric: the rolls in stock now, in total and per branch, and the rolls with the least left (yards). One branch when the
 * request looks at one branch; staff tied to branches only get theirs.
 */
async function rollFigures(req) {
  const bid = req.business.id;
  const where = `r.business_id = ? AND r.status IN ('available', 'pending_inspection') AND r.remaining > 0${locationSql(req, req.branch?.filterId ?? null)}`;
  const [per] = await pool.query(
    `SELECT COALESCE(l.branch_id, ?) branch_id, COUNT(*) n, SUM(r.remaining) meters FROM fabric_rolls r LEFT JOIN stock_locations l ON l.id = r.location_id
      WHERE ${where} GROUP BY COALESCE(l.branch_id, ?)`, [req.branch?.mainId || 0, bid, req.branch?.mainId || 0]);
  const [rows] = await pool.query(
    `SELECT r.id, r.roll_code, r.verified_length, r.remaining, CONCAT_WS(' ', p.name, NULLIF(p.shade, ''), NULLIF(p.formula, ''), NULLIF(p.pack_size, '')) product, l.name location, COALESCE(l.branch_id, ?) branch_id
       FROM fabric_rolls r JOIN products p ON p.id = r.product_id LEFT JOIN stock_locations l ON l.id = r.location_id
      WHERE ${where} ORDER BY r.remaining, r.id LIMIT 8`, [req.branch?.mainId || 0, bid]);
  const at = req.branch?.filterId ? Number(req.branch.filterId) : null;
  const branches = (req.branch?.list || []).filter((b) => !at || b.id === at).map((b) => {
    const x = per.find((p) => Number(p.branch_id) === b.id);
    return { id: b.id, name: b.name, rolls: num(x?.n), yards: toYards(num(x?.meters)) };
  });
  return {
    count: per.reduce((s, x) => s + num(x.n), 0), yards: toYards(per.reduce((s, x) => s + num(x.meters), 0)), branches,
    least: rows.map((r) => ({ id: r.id, code: r.roll_code, product: r.product, location: branches.length > 1 ? branches.find((b) => b.id === Number(r.branch_id))?.name || r.location : r.location, yards: toYards(num(r.remaining)), of: toYards(num(r.verified_length)) }))
  };
}
const r2 = (n) => Math.round(n * 10000) / 10000;

router.get("/", async (req, res, next) => {
  try {
    const range = periodRange(req.query);
    if (!range) return res.status(400).json({ code: "invalidRange" });
    const bid = req.business.id;
    const B = branchSql(req);   // one branch, or all of them
    const start = `${range.from} 00:00:00`;
    const end = `${range.to} 23:59:59`;

    const one = async (sql, params) => (await pool.query(sql, params))[0][0] || {};
    const many = async (sql, params) => (await pool.query(sql, params))[0];

    const [posSales, invSales, received, posCogs, invCogs, expenses, income, money, recv, pay, lowStock, recent, best, counts, purchased, rolls] = await Promise.all([
      one(`SELECT COALESCE(SUM(total - vat_amount),0) v, COUNT(*) n, COALESCE(SUM(discount),0) disc FROM sales
            WHERE business_id = ?${B()} AND status <> 'cancelled' AND sold_at BETWEEN ? AND ?`, [bid, start, end]),
      one(`SELECT COALESCE(SUM(total - vat_amount),0) v, COUNT(*) n, COALESCE(SUM(discount),0) disc FROM invoices
            WHERE business_id = ?${B()} AND status NOT IN ('draft','cancelled') AND issue_date BETWEEN ? AND ?`, [bid, range.from, range.to]),
      one(`SELECT COALESCE(SUM(amount),0) v FROM customer_payments
            WHERE business_id = ? AND paid_at BETWEEN ? AND ?`, [bid, start, end]),
      one(`SELECT COALESCE(SUM(si.line_total),0) rev, COALESCE(SUM(si.qty * si.unit_cost),0) cogs
             FROM sale_items si JOIN sales s ON s.id = si.sale_id AND s.business_id = si.business_id
            WHERE si.business_id = ?${B("s")} AND s.status <> 'cancelled' AND s.sold_at BETWEEN ? AND ?`, [bid, start, end]),
      one(`SELECT COALESCE(SUM(ii.line_total),0) rev, COALESCE(SUM(ii.qty * ii.unit_cost),0) cogs
             FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id AND i.business_id = ii.business_id
            WHERE ii.business_id = ?${B("i")} AND i.status NOT IN ('draft','cancelled') AND i.issue_date BETWEEN ? AND ?`, [bid, range.from, range.to]),
      one(`SELECT COALESCE(SUM(amount),0) v FROM expenses WHERE business_id = ?${B()} AND expense_date BETWEEN ? AND ?`, [bid, range.from, range.to]),
      one(`SELECT COALESCE(SUM(amount),0) v FROM other_income WHERE business_id = ?${B()} AND income_date BETWEEN ? AND ?`, [bid, range.from, range.to]),
      one(`SELECT
             COALESCE(SUM(CASE WHEN cash_account_id IS NOT NULL THEN IF(direction='in', amount, -amount) END),0) cash,
             COALESCE(SUM(CASE WHEN bank_account_id IS NOT NULL THEN IF(direction='in', amount, -amount) END),0) bank
             FROM cash_transactions WHERE business_id = ?`, [bid]),
      one(`SELECT
             (SELECT COALESCE(SUM(total - amount_paid),0) FROM invoices
               WHERE business_id = ? AND status IN ('unpaid','partially_paid','overdue')) +
             (SELECT COALESCE(SUM(total - amount_paid),0) FROM sales
               WHERE business_id = ? AND status = 'completed' AND total > amount_paid) v`, [bid, bid]),
      one(`SELECT COALESCE(SUM(total - amount_paid),0) v FROM purchases
            WHERE business_id = ? AND status IN ('received', 'partial') AND total > amount_paid`, [bid]),
      many(`SELECT id, CONCAT_WS(' ', name, NULLIF(size, '')) name, stock_qty, min_stock, unit, tracking FROM products
             WHERE business_id = ? AND is_active = 1 AND stock_qty <= min_stock
             ORDER BY (stock_qty <= 0) DESC, stock_qty ASC LIMIT 8`, [bid]),
      many(`(SELECT 'sale' kind, receipt_no ref, total amount, sold_at at FROM sales WHERE business_id = ?${B()})
            UNION ALL (SELECT 'invoice', invoice_no, total, CAST(issue_date AS DATETIME) FROM invoices WHERE business_id = ?${B()} AND status <> 'draft')
            UNION ALL (SELECT 'purchase', purchase_no, total, purchased_at FROM purchases WHERE business_id = ?${B()})
            UNION ALL (SELECT 'expense', category, amount, CAST(expense_date AS DATETIME) FROM expenses WHERE business_id = ?${B()})
            UNION ALL (SELECT 'payment', COALESCE(reference, ''), amount, paid_at FROM customer_payments WHERE business_id = ?)
            ORDER BY at DESC LIMIT 8`, [bid, bid, bid, bid, bid]),
      many(`SELECT p.id, CONCAT_WS(' ', p.name, NULLIF(p.size, ''), NULLIF(p.shade, ''), NULLIF(p.fragrance, ''), NULLIF(p.formula, ''), NULLIF(p.pack_size, '')) name, p.tracking, SUM(x.qty) qty, SUM(x.line_total) revenue FROM (
              SELECT si.product_id, si.qty, si.line_total FROM sale_items si
                JOIN sales s ON s.id = si.sale_id AND s.business_id = si.business_id
               WHERE si.business_id = ?${B("s")} AND s.status <> 'cancelled' AND s.sold_at BETWEEN ? AND ?
              UNION ALL
              SELECT ii.product_id, ii.qty, ii.line_total FROM invoice_items ii
                JOIN invoices i ON i.id = ii.invoice_id AND i.business_id = ii.business_id
               WHERE ii.business_id = ?${B("i")} AND i.status NOT IN ('draft','cancelled') AND i.issue_date BETWEEN ? AND ?
            ) x JOIN products p ON p.id = x.product_id AND p.business_id = ?
            GROUP BY p.id ORDER BY qty DESC LIMIT 5`, [bid, start, end, bid, range.from, range.to, bid]),
      one(`SELECT (SELECT COUNT(*) FROM products WHERE business_id = ?) products,
                  (SELECT COUNT(*) FROM customers WHERE business_id = ?) customers`, [bid, bid]),
      one(`SELECT COALESCE(SUM(total),0) v, COUNT(*) n FROM purchases WHERE business_id = ?${B()} AND status IN ('received', 'partial', 'returned')
              AND COALESCE(received_at, purchased_at) BETWEEN ? AND ?`, [bid, start, end]),
      req.business.profile.fabric && ["stock.view", "products.view"].some((p) => can(req.user, p)) ? rollFigures(req) : null
    ]);

    const netSales = num(posCogs.rev) + num(invCogs.rev) - num(posSales.disc) - num(invSales.disc);
    const cogs = num(posCogs.cogs) + num(invCogs.cogs);
    const grossProfit = netSales - cogs;

    const finance = can(req.user, "dashboard.finance");
    res.json({
      range,
      finance,
      currency: req.business.currency,
      kpis: !finance ? null : {
        salesTotal: r2(num(posSales.v) + num(invSales.v)),
        salesCount: num(posSales.n) + num(invSales.n),
        received: r2(num(received.v)),
        grossProfit: r2(grossProfit),
        netProfit: r2(grossProfit - num(expenses.v) + num(income.v)),
        purchases: r2(num(purchased.v)),
        purchasesCount: num(purchased.n),
        expenses: r2(num(expenses.v)),
        cash: r2(num(money.cash)),
        bank: r2(num(money.bank)),
        receivables: r2(num(recv.v)),
        payables: r2(num(pay.v))
      },
      lowStock: lowStock.map((p) => ({ id: p.id, name: p.name, qty: num(p.stock_qty), min: num(p.min_stock), unit: p.unit, tracking: p.tracking || "qty" })),
      recent: !finance ? [] : recent.map((r) => ({ kind: r.kind, ref: r.ref, amount: num(r.amount), at: r.at })),
      bestSellers: best.map((b) => ({ id: b.id, name: b.name, tracking: b.tracking || "qty", qty: num(b.qty), revenue: num(b.revenue) })),
      rolls,
      counts: { products: num(counts.products), customers: num(counts.customers) }
    });
  } catch (err) {
    next(err);
  }
});

export default router;
