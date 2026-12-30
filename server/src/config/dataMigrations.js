/*
 * One-time data upgrades. Each step runs once per database and is recorded in app_migrations.
 */
import { defaultLocationId } from "../lib/stock.js";
import { profileFor } from "../lib/businessProfiles.js";
import { startBatchTracking } from "../lib/batches.js";
import { CASH_METHOD_NAME, addDefaultWallets } from "../lib/paymentDefaults.js";
import { DEFAULT_ROLES, FABRIC_ROLES, normalizePermissions } from "../lib/permissions.js";

const STOCK_PERMS_ADD_EDIT = ["stock.view", "stock.add"];
const STOCK_PERMS_MANAGER = ["stock.view", "stock.add", "stock.adjust", "stock.transfer", "stock.locations"];

export const DATA_STEPS = [
  {
    // Every business gets a default location holding all of its current stock.
    name: "stock_locations_v1",
    async run(db) {
      const [businesses] = await db.query("SELECT id FROM businesses");
      for (const b of businesses) {
        const loc = await defaultLocationId(db, b.id);
        await db.query(
          `INSERT IGNORE INTO product_stock (business_id, product_id, location_id, qty)
           SELECT p.business_id, p.id, ?, p.stock_qty FROM products p WHERE p.business_id = ?`, [loc, b.id]
        );
        await db.query("UPDATE stock_movements SET location_id = ? WHERE business_id = ? AND location_id IS NULL", [loc, b.id]);
      }
    }
  },
  {
    // New Stock permissions for existing roles, so nobody loses what they could do before:
    // product editors could set opening stock → view + add stock;
    // roles that could adjust stock (managers) → every stock permission.
    name: "stock_permissions_v1",
    async run(db) {
      const [roles] = await db.query("SELECT id, permissions FROM roles");
      for (const r of roles) {
        let perms;
        try { perms = JSON.parse(r.permissions || "[]"); } catch { perms = []; }
        const set = new Set(perms);
        if (set.has("products.edit")) STOCK_PERMS_ADD_EDIT.forEach((p) => set.add(p));
        if (set.has("stock.adjust")) STOCK_PERMS_MANAGER.forEach((p) => set.add(p));
        if (set.size !== perms.length) await db.query("UPDATE roles SET permissions = ? WHERE id = ?", [JSON.stringify([...set]), r.id]);
      }
    }
  },
  {
    // Business types whose products always track batches (cosmetics): switch it on for existing products;
    // the stock already there becomes "no batch" stock.
    name: "profile_batches_v1",
    async run(db) {
      const [products] = await db.query("SELECT p.id, p.business_id, b.business_type FROM products p JOIN businesses b ON b.id = p.business_id WHERE p.track_batches = 0");
      for (const p of products.filter((x) => profileFor(x.business_type).batches)) {
        await db.query("UPDATE products SET track_batches = 1 WHERE id = ?", [p.id]);
        await startBatchTracking(db, p.business_id, p.id);
      }
    }
  },
  {
    // "Retail" is no longer a business category: those businesses become Supermarket.
    name: "retail_to_supermarket_v1",
    async run(db) {
      await db.query("UPDATE businesses SET business_type = 'supermarket' WHERE business_type = 'retail'");
    }
  },
  {
    // Purchases received before partial receipts existed: every line was received in full.
    name: "purchase_received_qty_v1",
    async run(db) {
      await db.query(`UPDATE purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
                         SET pi.received_qty = pi.qty WHERE p.status IN ('received', 'cancelled', 'returned') AND pi.received_qty = 0`);
      await db.query("UPDATE purchases SET ordered_total = total WHERE ordered_total IS NULL");
    }
  },
  {
    // Accounting: roles that could see reports may see the accounting pages too (managing it stays with the owner)
    name: "accounting_permissions_v1",
    async run(db) {
      const [roles] = await db.query("SELECT id, permissions FROM roles");
      for (const r of roles) {
        let perms;
        try { perms = JSON.parse(r.permissions || "[]"); } catch { perms = []; }
        if (perms.includes("reports.view") && !perms.includes("accounting.view")) {
          await db.query("UPDATE roles SET permissions = ? WHERE id = ?", [JSON.stringify([...perms, "accounting.view"]), r.id]);
        }
      }
    }
  },
  {
    // New pricing permissions for existing roles, so nobody loses what they could do before:
    // "give discounts and change prices" → change prices; approving discounts → approving prices below the minimum;
    // product editors could see and change costs; roles that saw costs elsewhere (purchases, reports, stock) still see them.
    name: "pricing_permissions_v1",
    async run(db) {
      const [roles] = await db.query("SELECT id, permissions FROM roles");
      for (const r of roles) {
        let perms;
        try { perms = JSON.parse(r.permissions || "[]"); } catch { perms = []; }
        const set = new Set(perms);
        if (set.has("sales.discount")) set.add("prices.edit");
        if (set.has("discounts.approve")) set.add("prices.approve");
        if (set.has("products.edit")) { set.add("costs.view"); set.add("costs.edit"); }
        if (["purchases.view", "reports.view", "stock.view"].some((p) => set.has(p))) set.add("costs.view");
        if (set.size !== perms.length) await db.query("UPDATE roles SET permissions = ? WHERE id = ?", [JSON.stringify([...set]), r.id]);
      }
    }
  },
  {
    // Invoice editing: roles that could cancel invoices (managers) may now correct unpaid invoices and approve edits;
    // correcting paid invoices (refunds) stays with the owner until given to a role.
    name: "invoice_edit_permissions_v1",
    async run(db) {
      const [roles] = await db.query("SELECT id, permissions FROM roles");
      for (const r of roles) {
        let perms;
        try { perms = JSON.parse(r.permissions || "[]"); } catch { perms = []; }
        const set = new Set(perms);
        if (set.has("invoices.cancel")) { set.add("invoices.edit"); set.add("invoices.approveEdit"); }
        if (set.size !== perms.length) await db.query("UPDATE roles SET permissions = ? WHERE id = ?", [JSON.stringify([...set]), r.id]);
      }
    }
  },
  {
    // Super admin roles: the super admins that already exist become owners (they could do everything before).
    name: "platform_admin_roles_v1",
    async run(db) {
      await db.query("UPDATE platform_admins SET role = 'owner'");
    }
  },

  {
    // Payment methods: the general "Cash" becomes "Cash (Somali shilling)" (same account and history), the general
    // "Mobile money" is switched off (kept: old sales and receipts point to it), and EVC Plus, E-Dahab and Merchant account
    // are added. Businesses that have not set up payment methods yet get the new defaults on first use.
    name: "somali_payment_methods_v1",
    async run(db) {
      const [businesses] = await db.query("SELECT DISTINCT business_id id FROM payment_methods");
      for (const b of businesses) {
        await db.query("UPDATE payment_methods SET name = ? WHERE business_id = ? AND kind = 'cash' AND name = 'Cash' AND (number IS NULL OR number = '')", [CASH_METHOD_NAME, b.id]);
        await db.query("UPDATE payment_methods SET is_active = 0 WHERE business_id = ? AND kind = 'mobile_money' AND name = 'Mobile money' AND (number IS NULL OR number = '')", [b.id]);
        await addDefaultWallets(db, b.id);
      }
    }
  },
  {
    // Fabric businesses: Branch Manager, Salesperson, Inventory Officer and Accountant. A usual starting role nobody uses
    // and nobody changed becomes the fabric one; a role in use or changed is left alone and the fabric role is added next to it.
    name: "fabric_roles_v1",
    async run(db) {
      const [businesses] = await db.query("SELECT id, business_type FROM businesses");
      for (const b of businesses.filter((x) => profileFor(x.business_type).fabric)) {
        const [roles] = await db.query("SELECT r.*, (SELECT COUNT(*) FROM business_user_roles u WHERE u.role_id = r.id) used FROM roles r WHERE r.business_id = ?", [b.id]);
        if (!roles.length) continue;   // made on first use, already with the fabric roles
        for (const f of FABRIC_ROLES) {
          if (roles.some((r) => r.name.toLowerCase() === f.name.toLowerCase())) continue;
          const std = DEFAULT_ROLES.find((d) => d.key === f.key);
          let perms = [];
          const old = roles.find((r) => r.template_key === f.key && r.name === std?.name);
          try { perms = normalizePermissions(JSON.parse(old?.permissions || "[]")); } catch { /* left alone */ }
          if (old && !Number(old.used) && perms.join() === std.permissions.join()) {
            await db.query("UPDATE roles SET name = ?, description = ?, permissions = ? WHERE id = ?", [f.name, f.description, JSON.stringify(f.permissions), old.id]);
          } else {
            await db.query("INSERT INTO roles (business_id, name, description, permissions, template_key) VALUES (?, ?, ?, ?, ?)", [b.id, f.name, f.description, JSON.stringify(f.permissions), old ? null : f.key]);
          }
        }
      }
    }
  },

];
