/*
 * Small, idempotent schema upgrades for databases created by an older schema.sql.
 * Runs at server start; each step checks information_schema first, so it is safe
 * on MySQL and MariaDB and does nothing when the table / column already exists.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { pool } from "./db.js";
import { env } from "./env.js";
import { schemaSql } from "./schema.js";
import { linkAllBusinesses } from "../lib/roles.js";
import { DATA_STEPS } from "./dataMigrations.js";
import { ADMIN_ROLES, ADMIN_ROLE_INFO } from "../lib/platform.js";
import { slugify, freeSlug } from "../lib/slugs.js";
import { routinesFor } from "./routines.js";

/* Brand-new database (e.g. a fresh Railway MySQL, or a new business database): create every table from schema.sql. */
async function createSchemaIfEmpty(dbConf = env.db) {
  const [[row]] = await pool.query(
    "SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'businesses'"
  );
  if (row.n) return;
  const conn = await mysql.createConnection({ ...dbConf, multipleStatements: true });
  try {
    await conn.query(schemaSql(dbConf.database));
    console.log(`Database set up: created all tables in "${dbConf.database}"`);
  } finally {
    await conn.end();
  }
}

const TABLES = [
  {
    table: "drafts",
    ddl: `CREATE TABLE IF NOT EXISTS drafts (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      user_id     INT UNSIGNED NOT NULL,
      module      VARCHAR(30)  NOT NULL,
      title       VARCHAR(120) NOT NULL,
      data        MEDIUMTEXT   NOT NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_drafts_user (business_id, user_id, module, updated_at),
      CONSTRAINT fk_drafts_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_drafts_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "app_migrations",
    ddl: `CREATE TABLE IF NOT EXISTS app_migrations (
      name       VARCHAR(60) PRIMARY KEY,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`
  },
  {
    table: "stock_locations",
    ddl: `CREATE TABLE IF NOT EXISTS stock_locations (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      name        VARCHAR(100) NOT NULL,
      kind        VARCHAR(20)  NOT NULL DEFAULT 'shop',
      address     VARCHAR(200) NULL,
      is_default  TINYINT(1) NOT NULL DEFAULT 0,
      is_active   TINYINT(1) NOT NULL DEFAULT 1,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_location_name (business_id, name),
      CONSTRAINT fk_location_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "product_stock",
    ddl: `CREATE TABLE IF NOT EXISTS product_stock (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      product_id  INT UNSIGNED NOT NULL,
      location_id INT UNSIGNED NOT NULL,
      qty         DECIMAL(14,4) NOT NULL DEFAULT 0,
      alert_level DECIMAL(14,4) NULL,
      updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_product_location (product_id, location_id),
      INDEX idx_stock_business (business_id, location_id),
      CONSTRAINT fk_ps_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_ps_product  FOREIGN KEY (product_id)  REFERENCES products(id),
      CONSTRAINT fk_ps_location FOREIGN KEY (location_id) REFERENCES stock_locations(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "stored_files",
    ddl: `CREATE TABLE IF NOT EXISTS stored_files (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      file_key    CHAR(32)     NOT NULL UNIQUE,
      business_id INT UNSIGNED NULL,
      kind        VARCHAR(20)  NOT NULL,
      mime        VARCHAR(40)  NOT NULL,
      size        INT UNSIGNED NOT NULL,
      data        MEDIUMBLOB   NOT NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_files_business (business_id)
    ) ENGINE=InnoDB`
  },
  {
    table: "roles",
    ddl: `CREATE TABLE IF NOT EXISTS roles (
      id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id  INT UNSIGNED NOT NULL,
      name         VARCHAR(60)  NOT NULL,
      description  VARCHAR(200) NULL,
      permissions  TEXT NOT NULL,
      template_key VARCHAR(20)  NULL,
      created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_role_name (business_id, name),
      CONSTRAINT fk_role_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "payment_methods",
    ddl: `CREATE TABLE IF NOT EXISTS payment_methods (
      id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id     INT UNSIGNED NOT NULL,
      name            VARCHAR(80)  NOT NULL,
      number          VARCHAR(60)  NULL,
      kind            ENUM('cash','mobile_money','bank') NOT NULL,
      cash_account_id INT UNSIGNED NULL,
      bank_account_id INT UNSIGNED NULL,
      is_active       TINYINT(1) NOT NULL DEFAULT 1,
      sort_order      INT NOT NULL DEFAULT 0,
      created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_pm_business (business_id, sort_order),
      CONSTRAINT fk_pm_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_pm_cash     FOREIGN KEY (cash_account_id) REFERENCES cash_accounts(id),
      CONSTRAINT fk_pm_bank     FOREIGN KEY (bank_account_id) REFERENCES bank_accounts(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "product_barcodes",
    ddl: `CREATE TABLE IF NOT EXISTS product_barcodes (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      product_id  INT UNSIGNED NOT NULL,
      barcode     VARCHAR(80)  NOT NULL,
      pack_label  VARCHAR(60)  NULL,                 -- e.g. Box, Carton, Gift set
      pack_qty    DECIMAL(14,4) NOT NULL DEFAULT 1,  -- units in this packaging (scanning it sells / adds this many)
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_pb_barcode (business_id, barcode),
      INDEX idx_pb_product (product_id),
      CONSTRAINT fk_pb_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_pb_product  FOREIGN KEY (product_id)  REFERENCES products(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "product_batches",
    ddl: `CREATE TABLE IF NOT EXISTS product_batches (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      product_id  INT UNSIGNED NOT NULL,
      location_id INT UNSIGNED NOT NULL,
      batch_no    VARCHAR(60)  NOT NULL DEFAULT '',  -- '' = stock without a batch number
      expiry_date DATE NULL,
      qty         DECIMAL(14,4) NOT NULL DEFAULT 0,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_batch_lookup (product_id, location_id, batch_no, expiry_date),
      INDEX idx_batch_expiry (business_id, expiry_date),
      CONSTRAINT fk_batch_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_batch_product  FOREIGN KEY (product_id)  REFERENCES products(id),
      CONSTRAINT fk_batch_location FOREIGN KEY (location_id) REFERENCES stock_locations(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "stock_movement_batches",
    ddl: `CREATE TABLE IF NOT EXISTS stock_movement_batches (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      movement_id BIGINT UNSIGNED NOT NULL,
      batch_id    INT UNSIGNED NOT NULL,
      qty         DECIMAL(14,4) NOT NULL,            -- + into the batch, − out of it
      INDEX idx_smb_movement (movement_id),
      INDEX idx_smb_batch (batch_id)
    ) ENGINE=InnoDB`
  },
  {
    table: "devices",
    ddl: `CREATE TABLE IF NOT EXISTS devices (
      id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id   INT UNSIGNED NOT NULL,
      product_id    INT UNSIGNED NOT NULL,                -- the product / variant
      serial_no     VARCHAR(80) NULL,
      imei1         VARCHAR(20) NULL,
      imei2         VARCHAR(20) NULL,                     -- dual-SIM
      location_id   INT UNSIGNED NULL,                    -- where it is (NULL once it left the business)
      status        VARCHAR(20) NOT NULL DEFAULT 'available',  -- available, reserved, sold, returned_supplier, defective, lost, removed
      purchase_id   BIGINT UNSIGNED NULL,
      supplier_id   INT UNSIGNED NULL,
      cost          DECIMAL(14,4) NULL,
      sold_ref_type VARCHAR(10) NULL,                     -- sale | invoice
      sold_ref_id   BIGINT UNSIGNED NULL,
      sold_item_id  BIGINT UNSIGNED NULL,
      customer_id   INT UNSIGNED NULL,
      sold_at       DATETIME NULL,
      created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_dev_product (business_id, product_id, status, location_id),
      INDEX idx_dev_serial (business_id, serial_no),
      INDEX idx_dev_imei1 (business_id, imei1),
      INDEX idx_dev_imei2 (business_id, imei2),
      INDEX idx_dev_sold (business_id, sold_ref_type, sold_ref_id),
      CONSTRAINT fk_dev_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_dev_product  FOREIGN KEY (product_id)  REFERENCES products(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "device_events",
    ddl: `CREATE TABLE IF NOT EXISTS device_events (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      device_id   INT UNSIGNED NOT NULL,
      event       VARCHAR(30) NOT NULL,                   -- received, opening, transferred, sold, returned, returned_supplier, defective, lost, removed, warranty
      ref_type    VARCHAR(20) NULL,
      ref_id      BIGINT UNSIGNED NULL,
      location_id INT UNSIGNED NULL,
      note        VARCHAR(255) NULL,
      user_id     INT UNSIGNED NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_devev_device (device_id, id)
    ) ENGINE=InnoDB`
  },
  {
    table: "warranties",
    ddl: `CREATE TABLE IF NOT EXISTS warranties (
      id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id   INT UNSIGNED NOT NULL,
      product_id    INT UNSIGNED NOT NULL,
      device_id     INT UNSIGNED NULL,
      customer_id   INT UNSIGNED NULL,
      ref_type      VARCHAR(10) NOT NULL,                  -- sale | invoice
      ref_id        BIGINT UNSIGNED NOT NULL,
      qty           DECIMAL(14,4) NOT NULL DEFAULT 1,
      provider      VARCHAR(100) NULL,                     -- shop, manufacturer, supplier…
      months        INT UNSIGNED NOT NULL,
      start_date    DATE NOT NULL,
      end_date      DATE NOT NULL,
      terms         VARCHAR(255) NULL,
      status        VARCHAR(20) NOT NULL DEFAULT 'active', -- active, under_review, claim_submitted, resolved, rejected, void (expired is shown from end_date)
      created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_war_business (business_id, end_date),
      INDEX idx_war_ref (business_id, ref_type, ref_id),
      CONSTRAINT fk_war_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "warranty_events",
    ddl: `CREATE TABLE IF NOT EXISTS warranty_events (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      warranty_id INT UNSIGNED NOT NULL,
      changes     TEXT NULL,                              -- JSON [{ field, from, to }]
      note        VARCHAR(255) NULL,
      user_id     INT UNSIGNED NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_warev (warranty_id, id)
    ) ENGINE=InnoDB`
  },
  {
    table: "catalog_options",
    ddl: `CREATE TABLE IF NOT EXISTS catalog_options (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      kind        VARCHAR(20)  NOT NULL,      -- subcategory, color, size, collection, season, unit
      name        VARCHAR(80)  NOT NULL,
      parent      VARCHAR(120) NULL,          -- subcategory: its category · size: its size system
      code        VARCHAR(20)  NULL,          -- color: #rrggbb swatch
      sort_order  INT NOT NULL DEFAULT 0,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_catalog (business_id, kind, parent, name),
      CONSTRAINT fk_catalog_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "metal_rates",
    ddl: `CREATE TABLE IF NOT EXISTS metal_rates (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      metal       VARCHAR(20)  NOT NULL,           -- gold, silver, …
      purity      VARCHAR(20)  NOT NULL,           -- 22K, 18K, 925…
      rate        DECIMAL(14,4) NOT NULL,          -- price per gram of that purity
      user_id     INT UNSIGNED NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_rates (business_id, metal, purity, id),
      CONSTRAINT fk_rates_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "gold_buys",
    ddl: `CREATE TABLE IF NOT EXISTS gold_buys (
      id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id     INT UNSIGNED NOT NULL,
      ref_no          VARCHAR(30)  NOT NULL,
      customer_id     INT UNSIGNED NULL,
      customer_name   VARCHAR(150) NULL,
      customer_phone  VARCHAR(30)  NULL,
      id_document     VARCHAR(80)  NULL,           -- ID card / passport no., when required
      description     VARCHAR(255) NOT NULL,
      metal           VARCHAR(20)  NOT NULL,
      gross_weight    DECIMAL(14,4) NOT NULL,
      stone_weight    DECIMAL(14,4) NOT NULL DEFAULT 0,
      declared_purity VARCHAR(20)  NULL,
      tested_purity   VARCHAR(20)  NULL,
      inspection      VARCHAR(500) NULL,
      valuation       VARCHAR(10)  NOT NULL DEFAULT 'weight',  -- weight | manual
      rate_used       DECIMAL(14,4) NULL,
      deduction_pct   DECIMAL(6,2) NOT NULL DEFAULT 0,          -- buying margin / melting loss
      suggested_value DECIMAL(14,4) NULL,
      offer_amount    DECIMAL(14,4) NULL,
      agreed_price    DECIMAL(14,4) NULL,
      approved_by     INT UNSIGNED NULL,
      approved_at     DATETIME NULL,
      payment_method  VARCHAR(20)  NULL,
      paid_amount     DECIMAL(14,4) NOT NULL DEFAULT 0,
      status          VARCHAR(20)  NOT NULL DEFAULT 'pending_inspection',
        -- pending_inspection → offered → approved → paid (held) → for_resale | scrap ;  rejected
      product_id      INT UNSIGNED NULL,           -- the stock item made from it (for resale)
      user_id         INT UNSIGNED NULL,
      created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_gold_buy (business_id, ref_no),
      CONSTRAINT fk_gb_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "gold_buy_events",
    ddl: `CREATE TABLE IF NOT EXISTS gold_buy_events (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      gold_buy_id INT UNSIGNED NOT NULL,
      event       VARCHAR(30)  NOT NULL,
      detail      TEXT NULL,                       -- JSON
      user_id     INT UNSIGNED NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_gbe (gold_buy_id, id)
    ) ENGINE=InnoDB`
  },
  {
    table: "fabric_rolls",
    ddl: `CREATE TABLE IF NOT EXISTS fabric_rolls (
      id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id     INT UNSIGNED NOT NULL,
      product_id      INT UNSIGNED NOT NULL,
      roll_code       VARCHAR(40)  NOT NULL,          -- roll ID / barcode
      supplier_id     INT UNSIGNED NULL,
      purchase_id     BIGINT UNSIGNED NULL,
      declared_length DECIMAL(14,4) NULL,             -- meters the supplier declared
      verified_length DECIMAL(14,4) NOT NULL,         -- meters measured on receipt (what came into stock)
      remaining       DECIMAL(14,4) NOT NULL,         -- meters left on the roll
      cost_per_meter  DECIMAL(14,4) NULL,
      location_id     INT UNSIGNED NULL,
      status          VARCHAR(20)  NOT NULL DEFAULT 'available',  -- available, finished, pending_inspection, damaged, returned_supplier, removed
      source          VARCHAR(20)  NOT NULL DEFAULT 'purchase',   -- purchase, stock_in, opening, return (returned cut)
      received_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_roll_code (business_id, roll_code),
      INDEX idx_rolls_product (business_id, product_id, status, location_id),
      CONSTRAINT fk_rolls_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_rolls_product  FOREIGN KEY (product_id)  REFERENCES products(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "roll_events",
    ddl: `CREATE TABLE IF NOT EXISTS roll_events (
      id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      roll_id        INT UNSIGNED NOT NULL,
      event          VARCHAR(30)  NOT NULL,           -- received, sold, returned, inspected, damaged, waste, measured, transferred, returned_supplier
      length_change  DECIMAL(14,4) NOT NULL DEFAULT 0,
      remaining_after DECIMAL(14,4) NOT NULL,
      ref_type       VARCHAR(20)  NULL,
      ref_id         BIGINT UNSIGNED NULL,
      item_id        BIGINT UNSIGNED NULL,            -- sale / invoice line
      location_id    INT UNSIGNED NULL,
      note           VARCHAR(255) NULL,
      user_id        INT UNSIGNED NULL,
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_rollev (roll_id, id),
      INDEX idx_rollev_ref (ref_type, ref_id)
    ) ENGINE=InnoDB`
  },
  {
    table: "tailoring_orders",
    ddl: `CREATE TABLE IF NOT EXISTS tailoring_orders (
      id               INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id      INT UNSIGNED NOT NULL,
      order_no         VARCHAR(30)  NOT NULL,
      customer_id      INT UNSIGNED NULL,
      customer_name    VARCHAR(150) NULL,
      customer_phone   VARCHAR(30)  NULL,
      garment_type     VARCHAR(80)  NOT NULL,
      measurements     TEXT NULL,                   -- JSON { "Chest": "102 cm", … }
      design_notes     VARCHAR(1000) NULL,
      fabric_source    VARCHAR(10)  NOT NULL DEFAULT 'store',  -- store (bought here) | customer (customer's own: never in stock)
      customer_fabric  VARCHAR(255) NULL,           -- description of the customer's material
      linked_sale_id   BIGINT UNSIGNED NULL,        -- fabric sold on a POS receipt (stock already taken there)
      quoted_price     DECIMAL(14,4) NOT NULL DEFAULT 0,
      paid_amount      DECIMAL(14,4) NOT NULL DEFAULT 0,
      labor_cost       DECIMAL(14,4) NOT NULL DEFAULT 0,
      material_cost    DECIMAL(14,4) NOT NULL DEFAULT 0,  -- store-owned materials only
      extra_cost       DECIMAL(14,4) NOT NULL DEFAULT 0,
      promised_date    DATE NULL,
      assigned_worker  VARCHAR(120) NULL,
      stage            VARCHAR(60)  NOT NULL,
      status           VARCHAR(20)  NOT NULL DEFAULT 'open',  -- open, delivered, cancelled
      user_id          INT UNSIGNED NULL,
      created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_tailoring (business_id, order_no),
      CONSTRAINT fk_to_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "tailoring_events",
    ddl: `CREATE TABLE IF NOT EXISTS tailoring_events (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      order_id    INT UNSIGNED NOT NULL,
      event       VARCHAR(30)  NOT NULL,           -- created, stage, payment, updated, delivered, cancelled
      stage       VARCHAR(60)  NULL,
      amount      DECIMAL(14,4) NULL,
      method      VARCHAR(20)  NULL,
      note        VARCHAR(500) NULL,
      user_id     INT UNSIGNED NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_toev (order_id, id)
    ) ENGINE=InnoDB`
  },
  {
    table: "recipes",
    ddl: `CREATE TABLE IF NOT EXISTS recipes (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      product_id  INT UNSIGNED NOT NULL,             -- the menu item / extra / prepared item this recipe makes
      version     INT UNSIGNED NOT NULL,
      yield_qty   DECIMAL(14,4) NOT NULL DEFAULT 1,  -- how many units of the item one recipe makes (batch preparation)
      notes       VARCHAR(255) NULL,
      is_current  TINYINT(1) NOT NULL DEFAULT 1,     -- older versions are kept as history
      user_id     INT UNSIGNED NULL,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_recipes_product (business_id, product_id, is_current),
      CONSTRAINT fk_recipes_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_recipes_product  FOREIGN KEY (product_id)  REFERENCES products(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "recipe_lines",
    ddl: `CREATE TABLE IF NOT EXISTS recipe_lines (
      id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      recipe_id     INT UNSIGNED NOT NULL,
      ingredient_id INT UNSIGNED NOT NULL,           -- an ingredient, packaging, prepared item, or another menu item (combos)
      qty           DECIMAL(14,4) NOT NULL,
      unit          VARCHAR(20) NOT NULL,            -- converted to the ingredient's unit (g ↔ kg, ml ↔ liter)
      optional      TINYINT(1) NOT NULL DEFAULT 0,   -- the customer may ask for it to be left out
      service       VARCHAR(10) NOT NULL DEFAULT 'all', -- all | takeaway (takeaway and delivery only, e.g. a box) | dine_in
      sort          INT NOT NULL DEFAULT 0,
      INDEX idx_recipe_lines (recipe_id),
      CONSTRAINT fk_rl_recipe FOREIGN KEY (recipe_id) REFERENCES recipes(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "food_tables",
    ddl: `CREATE TABLE IF NOT EXISTS food_tables (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      name        VARCHAR(40) NOT NULL,              -- table number / name
      area        VARCHAR(60) NULL,                  -- e.g. Indoor, Terrace, Family section
      capacity    INT UNSIGNED NOT NULL DEFAULT 4,
      status      VARCHAR(12) NOT NULL DEFAULT 'available', -- available, occupied, reserved, cleaning
      is_active   TINYINT(1) NOT NULL DEFAULT 1,
      sort        INT NOT NULL DEFAULT 0,
      UNIQUE KEY uq_food_table (business_id, name),
      CONSTRAINT fk_ft_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "food_orders",
    ddl: `CREATE TABLE IF NOT EXISTS food_orders (
      id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id     INT UNSIGNED NOT NULL,
      order_no        VARCHAR(30) NOT NULL,
      service_type    VARCHAR(12) NOT NULL,          -- dine_in, takeaway, counter, delivery
      table_id        INT UNSIGNED NULL,
      guests          INT UNSIGNED NULL,
      customer_id     INT UNSIGNED NULL,
      customer_name   VARCHAR(150) NULL,
      customer_phone  VARCHAR(30) NULL,
      delivery_address VARCHAR(255) NULL,
      delivery_fee    DECIMAL(14,4) NOT NULL DEFAULT 0,
      driver          VARCHAR(100) NULL,
      notes           VARCHAR(500) NULL,
      status          VARCHAR(20) NOT NULL DEFAULT 'received', -- received, sent, preparing, ready, served, delivered, completed, cancelled
      sale_id         BIGINT UNSIGNED NULL,          -- the POS sale (receipt, payments) once billed
      merged_into     BIGINT UNSIGNED NULL,          -- tables combined: this order's items moved to that order
      cancel_reason   VARCHAR(255) NULL,
      user_id         INT UNSIGNED NULL,
      created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at         DATETIME NULL,
      ready_at        DATETIME NULL,
      closed_at       DATETIME NULL,
      updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_food_order (business_id, order_no),
      INDEX idx_food_orders_status (business_id, status),
      INDEX idx_food_orders_table (business_id, table_id),
      CONSTRAINT fk_fo_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "food_order_items",
    ddl: `CREATE TABLE IF NOT EXISTS food_order_items (
      id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id  INT UNSIGNED NOT NULL,
      order_id     BIGINT UNSIGNED NOT NULL,
      product_id   INT UNSIGNED NOT NULL,
      qty          DECIMAL(14,4) NOT NULL,
      size         VARCHAR(40) NULL,
      size_factor  DECIMAL(14,4) NOT NULL DEFAULT 1,   -- recipe quantities × this (e.g. large = 1.5)
      extras       TEXT NULL,                           -- JSON [{ id, name, price }]
      removed      TEXT NULL,                           -- JSON [{ lineId, name }] optional ingredients left out
      notes        VARCHAR(255) NULL,
      unit_price   DECIMAL(14,4) NOT NULL,              -- size price + extras, per item
      line_total   DECIMAL(14,4) NOT NULL,
      station      VARCHAR(60) NULL,
      status       VARCHAR(12) NOT NULL DEFAULT 'new',  -- new, sent, preparing, ready, served, cancelled
      user_id      INT UNSIGNED NULL,
      created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at      DATETIME NULL,
      started_at   DATETIME NULL,
      ready_at     DATETIME NULL,
      served_at    DATETIME NULL,
      INDEX idx_foi_order (order_id),
      INDEX idx_foi_kitchen (business_id, status, station),
      CONSTRAINT fk_foi_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "cash_sessions",
    ddl: `CREATE TABLE IF NOT EXISTS cash_sessions (
      id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id   INT UNSIGNED NOT NULL,
      user_id       INT UNSIGNED NOT NULL,             -- the cashier
      status        VARCHAR(10) NOT NULL DEFAULT 'open', -- open, closed (awaiting review), approved
      opened_at     DATETIME NOT NULL,
      opening_cash  DECIMAL(14,4) NOT NULL DEFAULT 0,
      opening_note  VARCHAR(255) NULL,
      closed_at     DATETIME NULL,
      closed_by     INT UNSIGNED NULL,
      counted_cash  DECIMAL(14,4) NULL,
      expected_cash DECIMAL(14,4) NULL,                -- opening + cash in − cash out during the shift
      difference    DECIMAL(14,4) NULL,                -- counted − expected (− shortage, + overage)
      explanation   VARCHAR(500) NULL,
      totals        TEXT NULL,                         -- JSON snapshot at closing (cash / mobile / bank in and out, sales)
      approved_by   INT UNSIGNED NULL,
      approved_at   DATETIME NULL,
      review_note   VARCHAR(255) NULL,
      INDEX idx_cash_sessions (business_id, user_id, status),
      CONSTRAINT fk_cs_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "waste_records",
    ddl: `CREATE TABLE IF NOT EXISTS waste_records (
      id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id  INT UNSIGNED NOT NULL,
      product_id   INT UNSIGNED NOT NULL,
      qty          DECIMAL(14,4) NOT NULL,              -- as entered, in unit
      unit         VARCHAR(20) NOT NULL,
      base_qty     DECIMAL(14,4) NOT NULL,              -- in the product's own unit
      est_cost     DECIMAL(14,4) NOT NULL DEFAULT 0,    -- estimated when recorded
      actual_cost  DECIMAL(14,4) NULL,                  -- cost of what left stock when approved
      reason       VARCHAR(20) NOT NULL,                -- burnt, expired, spilled, wrong_order, unsold, damaged_packaging, other
      note         VARCHAR(255) NULL,
      responsible  VARCHAR(120) NULL,                   -- the employee responsible
      waste_date   DATE NOT NULL,
      location_id  INT UNSIGNED NULL,
      status       VARCHAR(10) NOT NULL DEFAULT 'pending', -- pending, approved, rejected
      user_id      INT UNSIGNED NOT NULL,
      approved_by  INT UNSIGNED NULL,
      approved_at  DATETIME NULL,
      reject_reason VARCHAR(200) NULL,
      created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_waste (business_id, waste_date, status),
      CONSTRAINT fk_waste_business FOREIGN KEY (business_id) REFERENCES businesses(id),
      CONSTRAINT fk_waste_product FOREIGN KEY (product_id) REFERENCES products(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "promotions",
    ddl: `CREATE TABLE IF NOT EXISTS promotions (
      id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id  INT UNSIGNED NOT NULL,
      name         VARCHAR(120) NOT NULL,
      kind         VARCHAR(16) NOT NULL,                 -- percent, amount, price, bogo, order_percent, order_amount
      value        DECIMAL(14,4) NOT NULL DEFAULT 0,
      buy_qty      INT UNSIGNED NULL,                    -- bogo: buy N …
      get_qty      INT UNSIGNED NULL,                    -- … get M free
      min_total    DECIMAL(14,4) NOT NULL DEFAULT 0,     -- order promotions: from this order total
      product_ids  TEXT NULL,                            -- JSON [id] eligible products (with categories; none = all)
      category_ids TEXT NULL,                            -- JSON [id]
      days_json    TEXT NULL,                            -- JSON [1..7] Sunday = 1 (none = every day)
      starts_at    DATETIME NULL,
      ends_at      DATETIME NULL,
      is_active    TINYINT(1) NOT NULL DEFAULT 1,
      user_id      INT UNSIGNED NULL,
      created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_promotions (business_id, is_active),
      CONSTRAINT fk_promo_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "reservations",
    ddl: `CREATE TABLE IF NOT EXISTS reservations (
      id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id    INT UNSIGNED NOT NULL,
      table_id       INT UNSIGNED NULL,
      customer_id    INT UNSIGNED NULL,
      customer_name  VARCHAR(150) NULL,
      customer_phone VARCHAR(30) NULL,
      guests         INT UNSIGNED NOT NULL,
      reserved_for   DATETIME NOT NULL,
      duration_min   INT UNSIGNED NOT NULL DEFAULT 90,
      notes          VARCHAR(255) NULL,
      deposit        DECIMAL(14,4) NOT NULL DEFAULT 0,
      deposit_method VARCHAR(20) NULL,
      refunded       DECIMAL(14,4) NOT NULL DEFAULT 0,
      status         VARCHAR(12) NOT NULL DEFAULT 'booked', -- booked, seated, completed, cancelled, no_show
      cancel_reason  VARCHAR(200) NULL,
      seated_at      DATETIME NULL,
      user_id        INT UNSIGNED NULL,
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_reservations (business_id, reserved_for),
      INDEX idx_reservations_table (business_id, table_id, status),
      CONSTRAINT fk_resv_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "employees",
    ddl: `CREATE TABLE IF NOT EXISTS employees (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      user_id     INT UNSIGNED NULL,                  -- their staff login (clocks in themselves)
      full_name   VARCHAR(150) NOT NULL,
      phone       VARCHAR(30) NULL,
      position    VARCHAR(80) NULL,                   -- e.g. Cook, Waiter, Cashier
      pay_type    VARCHAR(10) NOT NULL,               -- monthly, daily, hourly
      pay_rate    DECIMAL(14,4) NOT NULL DEFAULT 0,
      hired_on    DATE NULL,
      notes       VARCHAR(255) NULL,
      is_active   TINYINT(1) NOT NULL DEFAULT 1,
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_employee_user (business_id, user_id),
      CONSTRAINT fk_emp_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "work_shifts",
    ddl: `CREATE TABLE IF NOT EXISTS work_shifts (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      employee_id INT UNSIGNED NOT NULL,
      shift_date  DATE NOT NULL,
      start_time  TIME NOT NULL,
      end_time    TIME NOT NULL,                      -- before start_time = ends the next day
      note        VARCHAR(120) NULL,
      user_id     INT UNSIGNED NULL,
      INDEX idx_work_shifts (business_id, shift_date),
      CONSTRAINT fk_ws_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "attendance",
    ddl: `CREATE TABLE IF NOT EXISTS attendance (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id INT UNSIGNED NOT NULL,
      employee_id INT UNSIGNED NOT NULL,
      clock_in    DATETIME NOT NULL,
      clock_out   DATETIME NULL,
      minutes     INT NULL,
      source      VARCHAR(10) NOT NULL DEFAULT 'self', -- self (clocked in) | manager (entered)
      note        VARCHAR(200) NULL,
      user_id     INT UNSIGNED NULL,                  -- who recorded it
      edited_by   INT UNSIGNED NULL,                  -- a manager who corrected it
      INDEX idx_attendance (business_id, clock_in),
      INDEX idx_attendance_emp (employee_id, clock_out),
      CONSTRAINT fk_att_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "payroll_runs",
    ddl: `CREATE TABLE IF NOT EXISTS payroll_runs (
      id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id  INT UNSIGNED NOT NULL,
      period_start DATE NOT NULL,
      period_end   DATE NOT NULL,
      status       VARCHAR(8) NOT NULL DEFAULT 'draft', -- draft, paid
      total        DECIMAL(14,4) NOT NULL DEFAULT 0,
      paid_at      DATETIME NULL,
      method       VARCHAR(20) NULL,
      expense_id   BIGINT UNSIGNED NULL,               -- the Salaries expense it recorded
      user_id      INT UNSIGNED NULL,
      created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_payroll (business_id, period_end),
      CONSTRAINT fk_pr_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  },
  {
    table: "payroll_lines",
    ddl: `CREATE TABLE IF NOT EXISTS payroll_lines (
      id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      run_id      INT UNSIGNED NOT NULL,
      employee_id INT UNSIGNED NOT NULL,
      pay_type    VARCHAR(10) NOT NULL,
      rate        DECIMAL(14,4) NOT NULL,
      days        DECIMAL(10,2) NOT NULL DEFAULT 0,
      hours       DECIMAL(10,2) NOT NULL DEFAULT 0,
      base        DECIMAL(14,4) NOT NULL,
      additions   DECIMAL(14,4) NOT NULL DEFAULT 0,  -- bonus, overtime…
      deductions  DECIMAL(14,4) NOT NULL DEFAULT 0,  -- advances, shortages…
      net         DECIMAL(14,4) NOT NULL,
      note        VARCHAR(200) NULL,
      INDEX idx_payroll_lines (run_id)
    ) ENGINE=InnoDB`
  },
  {
    table: "branches",
    ddl: `CREATE TABLE IF NOT EXISTS branches (
      id               INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      business_id      INT UNSIGNED NOT NULL,
      name             VARCHAR(100) NOT NULL,
      address          VARCHAR(200) NULL,
      phone            VARCHAR(30) NULL,
      sell_location_id INT UNSIGNED NULL,               -- the stock location this branch sells from
      is_main          TINYINT(1) NOT NULL DEFAULT 0,
      is_active        TINYINT(1) NOT NULL DEFAULT 1,
      created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_branch_name (business_id, name),
      CONSTRAINT fk_branch_business FOREIGN KEY (business_id) REFERENCES businesses(id)
    ) ENGINE=InnoDB`
  }
];

const COLUMNS = [
  { table: "products", column: "image_path", ddl: "ALTER TABLE products ADD COLUMN image_path VARCHAR(255) NULL AFTER barcode" },
  { table: "customer_payments", column: "payment_method_id", ddl: "ALTER TABLE customer_payments ADD COLUMN payment_method_id INT UNSIGNED NULL AFTER method" },
  { table: "business_user_roles", column: "role_id", ddl: "ALTER TABLE business_user_roles ADD COLUMN role_id INT UNSIGNED NULL AFTER role" },
  // product master data
  { table: "sales", column: "vat_rate", ddl: "ALTER TABLE sales ADD COLUMN vat_rate DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER discount" },
  { table: "sales", column: "vat_amount", ddl: "ALTER TABLE sales ADD COLUMN vat_amount DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER vat_rate" },
  { table: "invoices", column: "vat_rate", ddl: "ALTER TABLE invoices ADD COLUMN vat_rate DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER discount" },
  { table: "invoices", column: "vat_amount", ddl: "ALTER TABLE invoices ADD COLUMN vat_amount DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER vat_rate" },
  { table: "invoices", column: "bill_phone", ddl: "ALTER TABLE invoices ADD COLUMN bill_phone VARCHAR(30) NULL AFTER customer_id" },
  { table: "invoices", column: "bill_address", ddl: "ALTER TABLE invoices ADD COLUMN bill_address VARCHAR(255) NULL AFTER bill_phone" },
  { table: "invoices", column: "discount_label", ddl: "ALTER TABLE invoices ADD COLUMN discount_label VARCHAR(80) NULL AFTER discount" },
  { table: "products", column: "size", ddl: "ALTER TABLE products ADD COLUMN size VARCHAR(40) NULL AFTER name" },
  { table: "products", column: "subcategory", ddl: "ALTER TABLE products ADD COLUMN subcategory VARCHAR(120) NULL AFTER brand_id" },
  { table: "products", column: "description", ddl: "ALTER TABLE products ADD COLUMN description TEXT NULL AFTER name" },
  // stock movement ledger: location, balances, reason, references, reversal link, cost at the time
  { table: "stock_movements", column: "location_id", ddl: "ALTER TABLE stock_movements ADD COLUMN location_id INT UNSIGNED NULL AFTER product_id" },
  { table: "stock_movements", column: "balance_before", ddl: "ALTER TABLE stock_movements ADD COLUMN balance_before DECIMAL(14,4) NULL AFTER qty_change" },
  { table: "stock_movements", column: "balance_after", ddl: "ALTER TABLE stock_movements ADD COLUMN balance_after DECIMAL(14,4) NULL AFTER balance_before" },
  { table: "stock_movements", column: "unit", ddl: "ALTER TABLE stock_movements ADD COLUMN unit VARCHAR(20) NULL AFTER balance_after" },
  { table: "stock_movements", column: "unit_cost", ddl: "ALTER TABLE stock_movements ADD COLUMN unit_cost DECIMAL(14,4) NULL AFTER unit" },
  { table: "stock_movements", column: "reason", ddl: "ALTER TABLE stock_movements ADD COLUMN reason VARCHAR(120) NULL AFTER ref_id" },
  { table: "stock_movements", column: "reference", ddl: "ALTER TABLE stock_movements ADD COLUMN reference VARCHAR(80) NULL AFTER reason" },
  { table: "stock_movements", column: "supplier_id", ddl: "ALTER TABLE stock_movements ADD COLUMN supplier_id INT UNSIGNED NULL AFTER reference" },
  { table: "stock_movements", column: "transfer_ref", ddl: "ALTER TABLE stock_movements ADD COLUMN transfer_ref VARCHAR(40) NULL AFTER supplier_id" },
  { table: "stock_movements", column: "reversal_of", ddl: "ALTER TABLE stock_movements ADD COLUMN reversal_of BIGINT UNSIGNED NULL AFTER transfer_ref" },
  // POS: change given back (shown on the receipt)
  { table: "sales", column: "change_amount", ddl: "ALTER TABLE sales ADD COLUMN change_amount DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER amount_paid" }
];

/* Indexes added after the fact (name → DDL); checked against information_schema.STATISTICS. */
// Product variants (cosmetics: shade, fragrance, formula, pack size), variant groups, batch tracking, duplicate codes setting.
COLUMNS.push(
  { table: "products", column: "shade", ddl: "ALTER TABLE products ADD COLUMN shade VARCHAR(60) NULL AFTER size" },
  { table: "products", column: "fragrance", ddl: "ALTER TABLE products ADD COLUMN fragrance VARCHAR(60) NULL AFTER shade" },
  { table: "products", column: "formula", ddl: "ALTER TABLE products ADD COLUMN formula VARCHAR(60) NULL AFTER fragrance" },
  { table: "products", column: "pack_size", ddl: "ALTER TABLE products ADD COLUMN pack_size VARCHAR(40) NULL AFTER formula" },
  { table: "products", column: "variant_of", ddl: "ALTER TABLE products ADD COLUMN variant_of INT UNSIGNED NULL AFTER pack_size" },
  { table: "products", column: "track_batches", ddl: "ALTER TABLE products ADD COLUMN track_batches TINYINT(1) NOT NULL DEFAULT 0 AFTER min_stock" },
  { table: "business_settings", column: "allow_duplicate_codes", ddl: "ALTER TABLE business_settings ADD COLUMN allow_duplicate_codes TINYINT(1) NOT NULL DEFAULT 0 AFTER invoice_footer" }
);

// Pharmacy: medicine details and packaging (carton → box → strip → tablet); sold / bought / received in packs.
COLUMNS.push(
  { table: "products", column: "generic_name", ddl: "ALTER TABLE products ADD COLUMN generic_name VARCHAR(190) NULL AFTER name" },
  { table: "products", column: "dosage_form", ddl: "ALTER TABLE products ADD COLUMN dosage_form VARCHAR(40) NULL AFTER generic_name" },
  { table: "products", column: "manufacturer", ddl: "ALTER TABLE products ADD COLUMN manufacturer VARCHAR(150) NULL AFTER dosage_form" },
  { table: "products", column: "supplier_id", ddl: "ALTER TABLE products ADD COLUMN supplier_id INT UNSIGNED NULL AFTER manufacturer" },
  { table: "products", column: "rx_required", ddl: "ALTER TABLE products ADD COLUMN rx_required TINYINT(1) NOT NULL DEFAULT 0 AFTER supplier_id" },
  { table: "products", column: "storage_instructions", ddl: "ALTER TABLE products ADD COLUMN storage_instructions VARCHAR(255) NULL AFTER rx_required" },
  { table: "products", column: "packaging", ddl: "ALTER TABLE products ADD COLUMN packaging TEXT NULL AFTER unit" },
  { table: "sale_items", column: "sell_unit", ddl: "ALTER TABLE sale_items ADD COLUMN sell_unit VARCHAR(30) NULL AFTER line_total, ADD COLUMN sell_qty DECIMAL(14,4) NULL AFTER sell_unit, ADD COLUMN sell_price DECIMAL(14,4) NULL AFTER sell_qty" },
  { table: "invoice_items", column: "sell_unit", ddl: "ALTER TABLE invoice_items ADD COLUMN sell_unit VARCHAR(30) NULL AFTER line_total, ADD COLUMN sell_qty DECIMAL(14,4) NULL AFTER sell_unit, ADD COLUMN sell_price DECIMAL(14,4) NULL AFTER sell_qty" },
  { table: "purchase_items", column: "buy_unit", ddl: "ALTER TABLE purchase_items ADD COLUMN buy_unit VARCHAR(30) NULL AFTER line_total, ADD COLUMN buy_qty DECIMAL(14,4) NULL AFTER buy_unit, ADD COLUMN buy_cost DECIMAL(14,4) NULL AFTER buy_qty" },
  { table: "purchase_items", column: "batch_no", ddl: "ALTER TABLE purchase_items ADD COLUMN batch_no VARCHAR(60) NULL AFTER buy_cost, ADD COLUMN expiry_date DATE NULL AFTER batch_no" }
);

// Electronics: product type, model, specs, tracking (quantity / serial / IMEI), warranty policy, minimum price;
// purchase orders with draft, partial receipts, backorders, discount and extra costs; supplier returns.
COLUMNS.push(
  { table: "products", column: "product_type", ddl: "ALTER TABLE products ADD COLUMN product_type VARCHAR(60) NULL AFTER generic_name" },
  { table: "products", column: "model_number", ddl: "ALTER TABLE products ADD COLUMN model_number VARCHAR(80) NULL AFTER product_type" },
  { table: "products", column: "country_of_origin", ddl: "ALTER TABLE products ADD COLUMN country_of_origin VARCHAR(60) NULL AFTER model_number" },
  { table: "products", column: "notes", ddl: "ALTER TABLE products ADD COLUMN notes TEXT NULL AFTER description" },
  { table: "products", column: "specs", ddl: "ALTER TABLE products ADD COLUMN specs TEXT NULL AFTER notes" },
  { table: "products", column: "tracking", ddl: "ALTER TABLE products ADD COLUMN tracking VARCHAR(12) NOT NULL DEFAULT 'qty' AFTER track_batches" },
  { table: "products", column: "min_price", ddl: "ALTER TABLE products ADD COLUMN min_price DECIMAL(14,4) NULL AFTER wholesale_price" },
  { table: "products", column: "warranty_months", ddl: "ALTER TABLE products ADD COLUMN warranty_months INT UNSIGNED NULL AFTER tracking, ADD COLUMN warranty_provider VARCHAR(100) NULL AFTER warranty_months, ADD COLUMN warranty_terms VARCHAR(255) NULL AFTER warranty_provider" },
  { table: "business_settings", column: "spec_fields", ddl: "ALTER TABLE business_settings ADD COLUMN spec_fields TEXT NULL AFTER allow_duplicate_codes" },
  { table: "purchases", column: "expected_date", ddl: "ALTER TABLE purchases ADD COLUMN expected_date DATE NULL AFTER purchased_at, ADD COLUMN payment_terms VARCHAR(80) NULL AFTER expected_date, ADD COLUMN discount DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER total, ADD COLUMN extra_costs DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER discount, ADD COLUMN ordered_total DECIMAL(14,4) NULL AFTER extra_costs, ADD COLUMN notes VARCHAR(255) NULL AFTER payment_terms, ADD COLUMN location_id INT UNSIGNED NULL AFTER notes" },
  { table: "purchase_items", column: "received_qty", ddl: "ALTER TABLE purchase_items ADD COLUMN received_qty DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER qty, ADD COLUMN damaged_qty DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER received_qty, ADD COLUMN returned_qty DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER damaged_qty" }
);

// Clothing: collection and season (variant attributes reuse size / shade = colour / formula = fabric type / pack_size = width).
COLUMNS.push(
  { table: "products", column: "collection", ddl: "ALTER TABLE products ADD COLUMN collection VARCHAR(80) NULL AFTER model_number, ADD COLUMN season VARCHAR(40) NULL AFTER collection" }
);

// Jewelry: metal, purity, weights, pricing (fixed / by weight), unique pieces and item status; rate snapshot on sale lines.
COLUMNS.push(
  { table: "products", column: "metal", ddl: "ALTER TABLE products ADD COLUMN metal VARCHAR(20) NULL AFTER season, ADD COLUMN purity VARCHAR(20) NULL AFTER metal, ADD COLUMN gross_weight DECIMAL(14,4) NULL AFTER purity, ADD COLUMN stone_weight DECIMAL(14,4) NULL AFTER gross_weight, ADD COLUMN pricing_mode VARCHAR(10) NOT NULL DEFAULT 'fixed' AFTER stone_weight, ADD COLUMN making_charge DECIMAL(14,4) NULL AFTER pricing_mode, ADD COLUMN making_type VARCHAR(10) NOT NULL DEFAULT 'per_gram' AFTER making_charge, ADD COLUMN extra_charge DECIMAL(14,4) NULL AFTER making_type, ADD COLUMN unique_item TINYINT(1) NOT NULL DEFAULT 0 AFTER extra_charge, ADD COLUMN item_status VARCHAR(20) NOT NULL DEFAULT 'active' AFTER unique_item" },
  { table: "sale_items", column: "price_detail", ddl: "ALTER TABLE sale_items ADD COLUMN price_detail TEXT NULL AFTER sell_price" },
  { table: "invoice_items", column: "price_detail", ddl: "ALTER TABLE invoice_items ADD COLUMN price_detail TEXT NULL AFTER sell_price" },
  { table: "purchase_items", column: "price_detail", ddl: "ALTER TABLE purchase_items ADD COLUMN price_detail TEXT NULL AFTER expiry_date" },
  { table: "business_settings", column: "weight_decimals", ddl: "ALTER TABLE business_settings ADD COLUMN weight_decimals TINYINT UNSIGNED NOT NULL DEFAULT 3 AFTER spec_fields" }
);

// Fabric: tailoring stages per business (JSON list, defaults in routes/tailoring.js).
COLUMNS.push(
  { table: "business_settings", column: "tailoring_stages", ddl: "ALTER TABLE business_settings ADD COLUMN tailoring_stages TEXT NULL AFTER weight_decimals" }
);

// Food businesses: what a product is (menu item, goods, ingredient, packaging, extra, prepared), its kitchen station,
// sizes + extras (JSON), sold-out switch; kitchen stations per business; a fee on a sale (delivery).
COLUMNS.push(
  { table: "products", column: "item_kind", ddl: "ALTER TABLE products ADD COLUMN item_kind VARCHAR(12) NOT NULL DEFAULT 'goods' AFTER tracking, ADD COLUMN station VARCHAR(60) NULL AFTER item_kind, ADD COLUMN menu_options TEXT NULL AFTER station, ADD COLUMN available TINYINT(1) NOT NULL DEFAULT 1 AFTER menu_options" },
  { table: "business_settings", column: "kitchen_stations", ddl: "ALTER TABLE business_settings ADD COLUMN kitchen_stations TEXT NULL AFTER tailoring_stages, ADD COLUMN food_settings TEXT NULL AFTER kitchen_stations" },
  { table: "sales", column: "fee_amount", ddl: "ALTER TABLE sales ADD COLUMN fee_amount DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER vat_amount, ADD COLUMN fee_label VARCHAR(60) NULL AFTER fee_amount" }
);

// Cashier shifts: sales may require an open shift.
COLUMNS.push(
  { table: "business_settings", column: "require_shift", ddl: "ALTER TABLE business_settings ADD COLUMN require_shift TINYINT(1) NOT NULL DEFAULT 0 AFTER food_settings" }
);

// Promotions and discount controls: limits / approval level, who approved a discount, the promotions a sale used.
COLUMNS.push(
  { table: "business_settings", column: "discount_rules", ddl: "ALTER TABLE business_settings ADD COLUMN discount_rules TEXT NULL AFTER require_shift" },
  { table: "sales", column: "discount_approved_by", ddl: "ALTER TABLE sales ADD COLUMN discount_approved_by INT UNSIGNED NULL AFTER discount, ADD COLUMN promo_detail TEXT NULL AFTER discount_approved_by" }
);

// Online ordering and deliveries: where an order came from, the customer's payment choice, tracking code, delivery times; online menu settings.
COLUMNS.push(
  { table: "food_orders", column: "source", ddl: "ALTER TABLE food_orders ADD COLUMN source VARCHAR(12) NOT NULL DEFAULT 'pos' AFTER service_type, ADD COLUMN payment_pref VARCHAR(30) NULL AFTER source, ADD COLUMN tracking_code VARCHAR(16) NULL AFTER payment_pref, ADD COLUMN dispatched_at DATETIME NULL AFTER ready_at, ADD COLUMN delivered_at DATETIME NULL AFTER dispatched_at, ADD COLUMN delivery_note VARCHAR(255) NULL AFTER driver" },
  { table: "business_settings", column: "online_settings", ddl: "ALTER TABLE business_settings ADD COLUMN online_settings TEXT NULL AFTER discount_rules" }
);

// Branches: the branch each record belongs to (business_user_roles.branch_id: staff working in one branch; null = all branches).
COLUMNS.push(
  { table: "stock_locations", column: "branch_id", ddl: "ALTER TABLE stock_locations ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_stock_locations_branch (business_id, branch_id)" },
  { table: "sales", column: "branch_id", ddl: "ALTER TABLE sales ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_sales_branch (business_id, branch_id)" },
  { table: "invoices", column: "branch_id", ddl: "ALTER TABLE invoices ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_invoices_branch (business_id, branch_id)" },
  { table: "purchases", column: "branch_id", ddl: "ALTER TABLE purchases ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_purchases_branch (business_id, branch_id)" },
  { table: "expenses", column: "branch_id", ddl: "ALTER TABLE expenses ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_expenses_branch (business_id, branch_id)" },
  { table: "other_income", column: "branch_id", ddl: "ALTER TABLE other_income ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_other_income_branch (business_id, branch_id)" },
  { table: "cash_sessions", column: "branch_id", ddl: "ALTER TABLE cash_sessions ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_cash_sessions_branch (business_id, branch_id)" },
  { table: "food_orders", column: "branch_id", ddl: "ALTER TABLE food_orders ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_food_orders_branch (business_id, branch_id)" },
  { table: "food_tables", column: "branch_id", ddl: "ALTER TABLE food_tables ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_food_tables_branch (business_id, branch_id)" },
  { table: "reservations", column: "branch_id", ddl: "ALTER TABLE reservations ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_reservations_branch (business_id, branch_id)" },
  { table: "employees", column: "branch_id", ddl: "ALTER TABLE employees ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_employees_branch (business_id, branch_id)" },
  { table: "waste_records", column: "branch_id", ddl: "ALTER TABLE waste_records ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_waste_records_branch (business_id, branch_id)" },
  { table: "business_user_roles", column: "branch_id", ddl: "ALTER TABLE business_user_roles ADD COLUMN branch_id INT UNSIGNED NULL, ADD INDEX idx_business_user_roles_branch (business_id, branch_id)" }
);

// jewelry: cost per gram (cost price = net weight × cost per gram)
COLUMNS.push(
  { table: "products", column: "cost_per_gram", ddl: "ALTER TABLE products ADD COLUMN cost_per_gram DECIMAL(14,4) NULL AFTER extra_charge" }
);

// fabric: dye lot, remnant price, parent roll, reservations; per-yard / whole-roll prices, minimum cut, remnant length, shade code, GSM
COLUMNS.push(
  { table: "fabric_rolls", column: "dye_lot", ddl: "ALTER TABLE fabric_rolls ADD COLUMN dye_lot VARCHAR(40) NULL AFTER cost_per_meter, ADD COLUMN price_override DECIMAL(14,4) NULL AFTER dye_lot, ADD COLUMN parent_roll_id INT UNSIGNED NULL AFTER price_override, ADD COLUMN reserved DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER remaining, ADD COLUMN reserved_ref VARCHAR(80) NULL AFTER reserved" },
  { table: "products", column: "yard_price", ddl: "ALTER TABLE products ADD COLUMN yard_price DECIMAL(14,4) NULL AFTER cost_per_gram, ADD COLUMN wholesale_yard_price DECIMAL(14,4) NULL AFTER yard_price, ADD COLUMN roll_rate DECIMAL(14,4) NULL AFTER wholesale_yard_price, ADD COLUMN min_cut DECIMAL(14,4) NULL AFTER roll_rate, ADD COLUMN remnant_length DECIMAL(14,4) NULL AFTER min_cut, ADD COLUMN shade_code VARCHAR(40) NULL AFTER remnant_length, ADD COLUMN gsm DECIMAL(10,2) NULL AFTER shade_code" }
);

// pricing: who may change a product's selling price (fixed | editable | permission), the customer's price type
// (retail | wholesale), and on each sold line the list price before a change and who approved a price below the minimum
COLUMNS.push(
  { table: "products", column: "price_edit", ddl: "ALTER TABLE products ADD COLUMN price_edit VARCHAR(12) NOT NULL DEFAULT 'permission' AFTER min_price" },
  { table: "customers", column: "price_tier", ddl: "ALTER TABLE customers ADD COLUMN price_tier VARCHAR(10) NOT NULL DEFAULT 'retail' AFTER notes" },
  { table: "sale_items", column: "list_price", ddl: "ALTER TABLE sale_items ADD COLUMN list_price DECIMAL(14,4) NULL AFTER price_detail, ADD COLUMN price_approved_by INT UNSIGNED NULL AFTER list_price" },
  { table: "invoice_items", column: "list_price", ddl: "ALTER TABLE invoice_items ADD COLUMN list_price DECIMAL(14,4) NULL AFTER price_detail, ADD COLUMN price_approved_by INT UNSIGNED NULL AFTER list_price" }
);

// customer transaction history: the price list each sale / invoice used (retail | wholesale transactions; older sales
// were retail, older invoices wholesale) and the walk-in customer's name / phone typed at the POS (to find their sales later)
COLUMNS.push(
  { table: "sales", column: "price_list", ddl: "ALTER TABLE sales ADD COLUMN price_list VARCHAR(10) NOT NULL DEFAULT 'retail' AFTER payment_method" },
  { table: "invoices", column: "price_list", ddl: "ALTER TABLE invoices ADD COLUMN price_list VARCHAR(10) NOT NULL DEFAULT 'wholesale' AFTER status" },
  { table: "sales", column: "walkin_phone", ddl: "ALTER TABLE sales ADD COLUMN walkin_name VARCHAR(120) NULL AFTER customer_id, ADD COLUMN walkin_phone VARCHAR(30) NULL AFTER walkin_name, ADD INDEX idx_sales_walkin_phone (business_id, walkin_phone)" }
);

// invoice editing: every version of an invoice (created, edited, posted, cancelled) with the full before / after,
// the changes, reason, user and approver; the business's rules for which changes need a manager's approval
TABLES.push({
  table: "invoice_revisions",
  ddl: `CREATE TABLE IF NOT EXISTS invoice_revisions (
    id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    business_id INT UNSIGNED NOT NULL,
    invoice_id  BIGINT UNSIGNED NOT NULL,
    rev_no      INT UNSIGNED NOT NULL,
    action      VARCHAR(20) NOT NULL,
    before_data MEDIUMTEXT NULL,
    after_data  MEDIUMTEXT NULL,
    changes     TEXT NULL,
    reason      VARCHAR(255) NULL,
    user_id     INT UNSIGNED NOT NULL,
    approved_by INT UNSIGNED NULL,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_invoice_rev (invoice_id, rev_no),
    INDEX idx_invoice_rev_business (business_id, created_at),
    CONSTRAINT fk_invrev_business FOREIGN KEY (business_id) REFERENCES businesses(id),
    CONSTRAINT fk_invrev_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id)
  ) ENGINE=InnoDB`
});
COLUMNS.push(
  { table: "business_settings", column: "invoice_edit_rules", ddl: "ALTER TABLE business_settings ADD COLUMN invoice_edit_rules TEXT NULL" }
);
// keyboard shortcuts the owner changed (JSON { action: "Alt+S" }; NULL = the app's defaults)
COLUMNS.push(
  { table: "business_settings", column: "shortcuts", ddl: "ALTER TABLE business_settings ADD COLUMN shortcuts TEXT NULL" }
);

// platform administration: notes on businesses, website messages, support tickets,
// announcements, blocked IPs, platform settings (lib/platform.js, routes/admin.js, routes/platform.js)
const T = (table, cols) => ({ table, ddl: `CREATE TABLE IF NOT EXISTS ${table} (${cols}) ENGINE=InnoDB` });
TABLES.push(
  // monthly payments a business made to Faatix, recorded by the super admin (Payments page)
  // which version of each stored procedure / trigger / view is installed (config/routines.js)
  T("schema_routines", `kind VARCHAR(10) NOT NULL, name VARCHAR(64) NOT NULL, checksum CHAR(40) NOT NULL, installed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (kind, name)`),
  T("business_payments", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, period_month CHAR(7) NOT NULL, amount DECIMAL(14,4) NOT NULL,
    method VARCHAR(30) NOT NULL DEFAULT 'cash', reference VARCHAR(80) NULL, notes VARCHAR(255) NULL, paid_on DATE NOT NULL, admin_id INT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX idx_bpay_month (period_month, business_id), INDEX idx_bpay_business (business_id, period_month),
    CONSTRAINT fk_bpay_business FOREIGN KEY (business_id) REFERENCES businesses(id)`),
  T("business_notes", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, admin_id INT UNSIGNED NULL, note TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX idx_bnotes (business_id, created_at), CONSTRAINT fk_bnotes_business FOREIGN KEY (business_id) REFERENCES businesses(id)`),
  T("contact_messages", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, name VARCHAR(120) NOT NULL, email VARCHAR(190) NULL, phone VARCHAR(40) NULL, message TEXT NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'new', reply_note TEXT NULL, handled_by INT UNSIGNED NULL, handled_at DATETIME NULL, ip VARCHAR(64) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX idx_cmsg_status (status, created_at)`),
  T("support_tickets", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, user_id INT UNSIGNED NULL, subject VARCHAR(160) NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'open', priority VARCHAR(10) NOT NULL DEFAULT 'normal', last_reply_by VARCHAR(10) NOT NULL DEFAULT 'business',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_ticket_business (business_id, updated_at), INDEX idx_ticket_status (status, updated_at), CONSTRAINT fk_ticket_business FOREIGN KEY (business_id) REFERENCES businesses(id)`),
  T("support_messages", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, ticket_id INT UNSIGNED NOT NULL, business_id INT UNSIGNED NOT NULL, author VARCHAR(10) NOT NULL,
    user_id INT UNSIGNED NULL, admin_id INT UNSIGNED NULL, body TEXT NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_smsg_ticket (ticket_id, id), CONSTRAINT fk_smsg_ticket FOREIGN KEY (ticket_id) REFERENCES support_tickets(id)`),
  T("announcements", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, title VARCHAR(160) NOT NULL, body TEXT NOT NULL, level VARCHAR(10) NOT NULL DEFAULT 'info',
    audience VARCHAR(10) NOT NULL DEFAULT 'all', business_type VARCHAR(60) NULL, starts_at DATETIME NOT NULL, ends_at DATETIME NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
    admin_id INT UNSIGNED NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX idx_ann_time (is_active, starts_at)`),
  T("blocked_ips", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, ip VARCHAR(64) NOT NULL, reason VARCHAR(255) NULL, admin_id INT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME NULL, UNIQUE KEY uq_blocked_ip (ip)`),
  T("platform_settings", `name VARCHAR(60) NOT NULL PRIMARY KEY, value TEXT NULL, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`)
);
COLUMNS.push(
  // super admin role and two-step sign-in (authenticator app)
  { table: "contact_messages", column: "business_name", ddl: "ALTER TABLE contact_messages ADD COLUMN business_name VARCHAR(160) NULL AFTER name" },
  { table: "platform_admins", column: "role", ddl: "ALTER TABLE platform_admins ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'admin' AFTER email, ADD COLUMN totp_secret VARCHAR(64) NULL AFTER role, ADD COLUMN totp_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER totp_secret" },
  // "sign everyone out": sessions of this business started before it stop working
  { table: "businesses", column: "sessions_valid_after", ddl: "ALTER TABLE businesses ADD COLUMN sessions_valid_after DATETIME NULL" }
);

/*
 * Architecture update: central platform registry (faatix_core = the main database), one database per business,
 * provisioning, domains, branch access. The spec's table names that already existed under another name are
 * offered as read-only views (platform_users, platform_audit_logs, system_settings).
 */
TABLES.push(
  T("schema_versions", `version INT UNSIGNED NOT NULL PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`),
  T("business_types", `code VARCHAR(40) NOT NULL PRIMARY KEY, name VARCHAR(80) NOT NULL, description VARCHAR(255) NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1, sort_order INT NOT NULL DEFAULT 0, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`),
  T("business_domains", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, domain VARCHAR(190) NOT NULL,
    kind VARCHAR(12) NOT NULL DEFAULT 'custom', status VARCHAR(12) NOT NULL DEFAULT 'pending', is_primary TINYINT(1) NOT NULL DEFAULT 0,
    verify_token VARCHAR(64) NULL, checked_at DATETIME NULL, check_note VARCHAR(255) NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_domain (domain), INDEX idx_domain_business (business_id)`),
  T("database_registry", `business_id INT UNSIGNED NOT NULL PRIMARY KEY, mode VARCHAR(10) NOT NULL DEFAULT 'shared',
    db_name VARCHAR(64) NULL, db_host VARCHAR(190) NULL, db_port INT UNSIGNED NULL, db_user VARCHAR(32) NULL, db_password_enc TEXT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'pending', schema_version INT UNSIGNED NULL, last_migrated_at DATETIME NULL, last_backup_at DATETIME NULL,
    last_error VARCHAR(500) NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
  T("provisioning_jobs", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, status VARCHAR(12) NOT NULL DEFAULT 'pending',
    step VARCHAR(30) NULL, steps TEXT NULL, error VARCHAR(500) NULL, attempts INT UNSIGNED NOT NULL DEFAULT 0, payload TEXT NULL, admin_id INT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, started_at DATETIME NULL, finished_at DATETIME NULL, INDEX idx_prov_business (business_id, id)`),
  T("platform_roles", `code VARCHAR(20) NOT NULL PRIMARY KEY, name VARCHAR(60) NOT NULL, description VARCHAR(255) NULL`),
  T("platform_permissions", `role_code VARCHAR(20) NOT NULL, permission VARCHAR(30) NOT NULL, PRIMARY KEY (role_code, permission)`),
  T("business_modules", `business_id INT UNSIGNED NOT NULL, module VARCHAR(40) NOT NULL, enabled TINYINT(1) NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (business_id, module)`),
  T("backups", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, scope VARCHAR(10) NOT NULL, business_id INT UNSIGNED NULL, file_name VARCHAR(190) NOT NULL,
    size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0, tables_count INT UNSIGNED NOT NULL DEFAULT 0, rows_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
    status VARCHAR(10) NOT NULL DEFAULT 'done', error VARCHAR(500) NULL, admin_id INT UNSIGNED NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_backup_scope (scope, business_id, created_at)`),
  // branches: the branches a user may open (besides their own); enforced by middleware/auth.js
  T("user_branch_access", `user_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NOT NULL, business_id INT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, branch_id), INDEX idx_uba_business (business_id, branch_id)`)
);
COLUMNS.push(
  { table: "businesses", column: "slug", ddl: "ALTER TABLE businesses ADD COLUMN slug VARCHAR(40) NULL AFTER name, ADD UNIQUE KEY uq_business_slug (slug)" },
  { table: "businesses", column: "provisioned_at", ddl: "ALTER TABLE businesses ADD COLUMN provisioned_at DATETIME NULL" },
  { table: "businesses", column: "max_branches", ddl: "ALTER TABLE businesses ADD COLUMN max_branches INT UNSIGNED NULL" },
  { table: "support_tickets", column: "user_name", ddl: "ALTER TABLE support_tickets ADD COLUMN user_name VARCHAR(150) NULL AFTER user_id" },
  { table: "support_messages", column: "user_name", ddl: "ALTER TABLE support_messages ADD COLUMN user_name VARCHAR(150) NULL AFTER user_id" },
  { table: "branches", column: "code", ddl: "ALTER TABLE branches ADD COLUMN code VARCHAR(20) NULL AFTER name" },
  { table: "branches", column: "manager_user_id", ddl: "ALTER TABLE branches ADD COLUMN manager_user_id INT UNSIGNED NULL AFTER phone" }
);
/*
 * Accounting (lib/accounting.js): one double-entry engine for every business (Simple and Advanced mode share it).
 *   acc_accounts  chart of accounts (system accounts by system_key; one per money account; categories become accounts)
 *   acc_entries   one posting per source record and revision (sale, invoice, purchase, return, expense, money move…);
 *                 a change posts a reversal and a new revision — posted entries are never edited or deleted
 *   acc_lines     the debit / credit lines of each entry
 *   acc_settings  cash or accrual basis, the first month of the financial year
 */
TABLES.push(
  T("acc_accounts", `id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, code VARCHAR(20) NOT NULL, name VARCHAR(120) NOT NULL,
    type VARCHAR(12) NOT NULL, system_key VARCHAR(80) NULL, money_kind VARCHAR(10) NULL, money_id INT UNSIGNED NULL, is_system TINYINT(1) NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1, description VARCHAR(255) NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_acc_code (business_id, code), UNIQUE KEY uq_acc_system (business_id, system_key), INDEX idx_acc_type (business_id, type)`),
  T("acc_entries", `id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, business_id INT UNSIGNED NOT NULL, source_type VARCHAR(30) NOT NULL, source_id BIGINT UNSIGNED NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1, kind VARCHAR(10) NOT NULL DEFAULT 'post', is_current TINYINT(1) NOT NULL DEFAULT 1, fingerprint CHAR(40) NOT NULL,
    entry_date DATE NOT NULL, branch_id INT UNSIGNED NULL, reference VARCHAR(80) NULL, description VARCHAR(255) NULL, party_type VARCHAR(10) NULL, party_id INT UNSIGNED NULL,
    reverses_id BIGINT UNSIGNED NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_acc_entry (business_id, source_type, source_id, revision, kind), INDEX idx_acc_entry_date (business_id, entry_date), INDEX idx_acc_entry_current (business_id, source_type, is_current)`),
  T("acc_lines", `id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, entry_id BIGINT UNSIGNED NOT NULL, business_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
    debit DECIMAL(14,4) NOT NULL DEFAULT 0, credit DECIMAL(14,4) NOT NULL DEFAULT 0, entry_date DATE NOT NULL, branch_id INT UNSIGNED NULL,
    INDEX idx_acc_line_account (business_id, account_id, entry_date), INDEX idx_acc_line_entry (entry_id), INDEX idx_acc_line_date (business_id, entry_date)`),
  T("acc_settings", `business_id INT UNSIGNED NOT NULL PRIMARY KEY, method VARCHAR(10) NOT NULL DEFAULT 'accrual', fy_start_month TINYINT UNSIGNED NOT NULL DEFAULT 1,
    updated_by INT UNSIGNED NULL, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`)
);

/* the schema version every database is brought to (database_registry.schema_version, schema_versions) */
// sessions end when a password is changed / reset (middleware/auth.js, routes/admin.js)
COLUMNS.push(
  { table: "users", column: "sessions_valid_after", ddl: "ALTER TABLE users ADD COLUMN sessions_valid_after DATETIME NULL" },
  { table: "platform_admins", column: "sessions_valid_after", ddl: "ALTER TABLE platform_admins ADD COLUMN sessions_valid_after DATETIME NULL" },
  // deleted accounts stay (their name on old records) but are hidden and cannot sign in
  { table: "users", column: "deleted_at", ddl: "ALTER TABLE users ADD COLUMN deleted_at DATETIME NULL" },
  { table: "platform_admins", column: "deleted_at", ddl: "ALTER TABLE platform_admins ADD COLUMN deleted_at DATETIME NULL" }
);

// POS "Keep extra amount": money the customer chose to leave over the total (not change, not sales) — kept on the sale
// for the receipt and booked as other income (category "tips") linked to the sale
COLUMNS.push(
  { table: "sales", column: "extra_amount", ddl: "ALTER TABLE sales ADD COLUMN extra_amount DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER change_amount, ADD COLUMN extra_note VARCHAR(160) NULL AFTER extra_amount" },
  { table: "other_income", column: "sale_id", ddl: "ALTER TABLE other_income ADD COLUMN sale_id BIGINT UNSIGNED NULL, ADD INDEX idx_other_income_sale (business_id, sale_id)" }
);

export const SCHEMA_VERSION = 20261222;
const VIEWS = {
  platform_users: "SELECT id, username, email, role, status, totp_enabled AS two_factor, last_login_at, created_at FROM platform_admins",
  platform_audit_logs: "SELECT * FROM audit_logs WHERE platform_admin_id IS NOT NULL",
  system_settings: "SELECT name, value, updated_at FROM platform_settings"
};

const INDEXES = [
  { table: "products", name: "idx_products_category", ddl: "ALTER TABLE products ADD INDEX idx_products_category (business_id, category_id)" },
  { table: "products", name: "idx_products_brand", ddl: "ALTER TABLE products ADD INDEX idx_products_brand (business_id, brand_id)" },
  { table: "stock_movements", name: "idx_moves_location", ddl: "ALTER TABLE stock_movements ADD INDEX idx_moves_location (business_id, location_id, created_at)" },
  { table: "stock_movements", name: "idx_moves_reversal", ddl: "ALTER TABLE stock_movements ADD INDEX idx_moves_reversal (reversal_of)" },
  { table: "products", name: "idx_products_variant", ddl: "ALTER TABLE products ADD INDEX idx_products_variant (business_id, variant_of)" }
];

/*
 * Brings the current database (`pool`: the core one, or a business database inside withTenant) up to date.
 *   opts.db   connection settings for creating the schema in an empty database (default: the core database)
 *   opts.core true for the central database (platform data: views, business types, roles, registry rows)
 */
export async function migrate(opts = {}) {
  const { db: dbConf = env.db, core = true } = opts;
  await createSchemaIfEmpty(dbConf);
  for (const t of TABLES) {
    const [[row]] = await pool.query(
      "SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [t.table]
    );
    if (!row.n) {
      await pool.query(t.ddl);
      console.log(`Database upgraded: created ${t.table}`);
    }
  }
  for (const c of COLUMNS) {
    const [[row]] = await pool.query(
      "SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
      [c.table, c.column]
    );
    if (!row.n) {
      await pool.query(c.ddl);
      console.log(`Database upgraded: added ${c.table}.${c.column}`);
    }
  }
  // Custom roles: business_user_roles.role becomes free text ('owner', old role names or 'staff').
  const [[roleCol]] = await pool.query(
    "SELECT DATA_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'business_user_roles' AND COLUMN_NAME = 'role'"
  );
  if (roleCol?.t === "enum") {
    await pool.query("ALTER TABLE business_user_roles MODIFY role VARCHAR(20) NOT NULL");
    console.log("Database upgraded: business_user_roles.role now allows custom roles");
  }
  // Stock ledger: movement types become free text (transfers, damaged, count corrections, reversals…).
  const [[moveType]] = await pool.query(
    "SELECT DATA_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_movements' AND COLUMN_NAME = 'type'"
  );
  if (moveType?.t === "enum") {
    await pool.query("ALTER TABLE stock_movements MODIFY type VARCHAR(30) NOT NULL");
    console.log("Database upgraded: stock_movements.type now allows all movement types");
  }
  // Money keeps 4 decimals so 5% VAT is exact (5% of 0.15 = 0.0075): widen every DECIMAL(14,2) column.
  const [narrow] = await pool.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, IS_NULLABLE n, COLUMN_DEFAULT d FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND DATA_TYPE = 'decimal' AND NUMERIC_PRECISION = 14 AND NUMERIC_SCALE = 2`
  );
  for (const col of narrow) {
    const def = col.d === null || String(col.d).toUpperCase() === "NULL" ? "" : ` DEFAULT ${Number(String(col.d).replace(/'/g, ""))}`;
    await pool.query(`ALTER TABLE \`${col.t}\` MODIFY \`${col.c}\` DECIMAL(14,4) ${col.n === "YES" ? "NULL" : "NOT NULL"}${def}`);
  }
  if (narrow.length) console.log(`Database upgraded: ${narrow.length} money columns now keep 4 decimals`);
  // Quantities keep 4 decimals too (fabric: 3.5 yd = 3.2004 m exactly): widen every DECIMAL(14,3) column.
  const [qtyCols] = await pool.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, IS_NULLABLE n, COLUMN_DEFAULT d FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND DATA_TYPE = 'decimal' AND NUMERIC_PRECISION = 14 AND NUMERIC_SCALE = 3`
  );
  for (const col of qtyCols) {
    const def = col.d === null || String(col.d).toUpperCase() === "NULL" ? "" : ` DEFAULT ${Number(String(col.d).replace(/'/g, ""))}`;
    await pool.query(`ALTER TABLE \`${col.t}\` MODIFY \`${col.c}\` DECIMAL(14,4) ${col.n === "YES" ? "NULL" : "NOT NULL"}${def}`);
  }
  if (qtyCols.length) console.log(`Database upgraded: ${qtyCols.length} quantity columns now keep 4 decimals`);
  // SKU / barcode: unique per business unless the business allows duplicates (checked in routes/products.js),
  // so the strict database keys become normal indexes.
  for (const [uq, ix, col] of [["uq_product_sku", "idx_products_sku", "sku"], ["uq_product_barcode", "idx_products_barcode", "barcode"]]) {
    const [[u]] = await pool.query(
      "SELECT COUNT(*) n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND INDEX_NAME = ?", [uq]);
    if (u.n) {
      await pool.query(`ALTER TABLE products DROP INDEX ${uq}, ADD INDEX ${ix} (business_id, ${col})`);
      console.log(`Database upgraded: products.${col} duplicates are checked by the app`);
    }
  }
  // Purchase orders: a purchase can be "ordered" (no stock yet) until the goods are received.
  const [[pStatus]] = await pool.query(
    "SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchases' AND COLUMN_NAME = 'status'");
  if (pStatus && !String(pStatus.t).includes("'ordered'")) {
    await pool.query("ALTER TABLE purchases MODIFY status ENUM('draft','ordered','partial','received','cancelled','returned') NOT NULL DEFAULT 'received'");
    await pool.query("ALTER TABLE purchases ADD COLUMN received_at DATETIME NULL AFTER purchased_at").catch(() => {});
    console.log("Database upgraded: purchases can be ordered and received later");
  }
  // Partial receipts: a purchase order can be partly received (backorder outstanding).
  const [[pStatus2]] = await pool.query(
    "SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchases' AND COLUMN_NAME = 'status'");
  if (pStatus2 && !String(pStatus2.t).includes("'partial'")) {
    await pool.query("ALTER TABLE purchases MODIFY status ENUM('draft','ordered','partial','received','cancelled','returned') NOT NULL DEFAULT 'received'");
    console.log("Database upgraded: purchases can be partly received");
  }
  for (const ix of INDEXES) {
    const [[row]] = await pool.query(
      "SELECT COUNT(*) n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?", [ix.table, ix.name]
    );
    if (!row.n) await pool.query(ix.ddl);
  }
  // business statuses of the new architecture (pending → provisioning → active; expired, archived)
  const [[bStatus]] = await pool.query(
    "SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'businesses' AND COLUMN_NAME = 'status'");
  if (bStatus && !String(bStatus.t).includes("'provisioning'")) {
    await pool.query("ALTER TABLE businesses MODIFY status ENUM('pending','provisioning','active','suspended','expired','deactivated','archived') NOT NULL DEFAULT 'active'");
    console.log("Database upgraded: business statuses pending, provisioning, expired, archived");
  }
  await dropRetired();
  await linkAllBusinesses();
  if (core) await coreData();
  // One-time data steps (each runs once, recorded in app_migrations). Platform steps run only in the central database.
  for (const step of DATA_STEPS.filter((x) => core || !x.name.startsWith("platform_"))) {
    const [[done]] = await pool.query("SELECT COUNT(*) n FROM app_migrations WHERE name = ?", [step.name]);
    if (done.n) continue;
    await step.run(pool);
    await pool.query("INSERT INTO app_migrations (name) VALUES (?)", [step.name]);
    console.log(`Database upgraded: ${step.name}`);
  }
  await installRoutines(core);
  await pool.query("INSERT IGNORE INTO schema_versions (version) VALUES (?)", [SCHEMA_VERSION]);
}

/*
 * Plans, subscriptions, subscription payments and trials were removed from Faatix (November 2026).
 * Any of those tables still in this database is saved first — every row, as JSON lines { table, row },
 * to BACKUP_DIR/removed-billing-<database>-<time>.jsonl — and only then dropped. Nothing is dropped if saving fails.
 */
const RETIRED_VIEWS = ["subscription_plans", "platform_payments"];
const RETIRED_TABLES = ["subscription_payments", "subscriptions", "trial_records", "plans"];   // children first
async function dropRetired() {
  for (const v of RETIRED_VIEWS) {
    const [[t]] = await pool.query("SELECT TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [v]);
    if (t?.t === "VIEW") await pool.query("DROP VIEW `" + v + "`");
  }
  const [found] = await pool.query(
    "SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME IN (?)", [RETIRED_TABLES]);
  const present = RETIRED_TABLES.filter((t) => found.some((f) => f.t === t));
  if (!present.length) return;
  const [[{ d }]] = await pool.query("SELECT DATABASE() d");
  const lines = [];
  for (const t of present) {
    const [rows] = await pool.query(`SELECT * FROM \`${t}\``);
    for (const row of rows) lines.push(JSON.stringify({ table: t, row }));
  }
  if (lines.length) {
    const dir = path.resolve(env.backupDir || path.join(path.dirname(fileURLToPath(import.meta.url)), "../../backups"));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `removed-billing-${String(d).replace(/[^a-zA-Z0-9_-]/g, "_")}-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}.jsonl`);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    console.log(`Database upgraded: ${lines.length} rows of ${present.join(", ")} saved to ${file}`);
  }
  for (const t of present) await pool.query(`DROP TABLE \`${t}\``);
  console.log(`Database upgraded: removed ${present.join(", ")}`);
}

/*
 * Stored procedures, triggers and views (config/routines.js): (re)created when their text changed or they are missing.
 * Runs with the admin account, which becomes their DEFINER — the app account only gets EXECUTE / SELECT on them.
 */
const EXISTS_SQL = {
  PROCEDURE: "SELECT 1 x FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_TYPE = 'PROCEDURE' AND ROUTINE_NAME = ?",
  TRIGGER: "SELECT 1 x FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME = ?",
  VIEW: "SELECT 1 x FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?"
};
async function installRoutines(core) {
  let made = 0;
  for (const r of routinesFor({ core })) {
    const [[have]] = await pool.query("SELECT checksum FROM schema_routines WHERE kind = ? AND name = ?", [r.kind, r.name]);
    const [[exists]] = await pool.query(EXISTS_SQL[r.kind], [r.name]);
    if (exists && have?.checksum === r.checksum) continue;
    try {
      if (r.kind === "PROCEDURE") await pool.query(`DROP PROCEDURE IF EXISTS \`${r.name}\``);
      if (r.kind === "TRIGGER") await pool.query(`DROP TRIGGER IF EXISTS \`${r.name}\``);
      await pool.query(r.sql);
      await pool.query("INSERT INTO schema_routines (kind, name, checksum) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE checksum = VALUES(checksum), installed_at = CURRENT_TIMESTAMP",
        [r.kind, r.name, r.checksum]);
      made++;
    } catch (err) {
      console.error(`Database security: ${r.kind.toLowerCase()} ${r.name} could not be created:`, err.sqlMessage || err.code || err.message);
    }
  }
  if (made) console.log(`Database upgraded: ${made} stored procedures / triggers / views installed`);
}

/* Central database only: compatibility views, business types, platform roles, registry rows and slugs of existing businesses. */
async function coreData() {
  for (const [name, sql] of Object.entries(VIEWS)) {
    const [[t]] = await pool.query("SELECT TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [name]);
    if (t && t.t !== "VIEW") continue;   // a real table with that name exists: leave it alone
    await pool.query("CREATE OR REPLACE VIEW `" + name + "` AS " + sql).catch((err) => console.error(`View ${name}:`, err.code || err.message));
  }
  const [[types]] = await pool.query("SELECT COUNT(*) n FROM business_types");
  if (!types.n) {
    let i = 0;
    for (const [code, name] of Object.entries(TYPE_NAMES)) await pool.query("INSERT IGNORE INTO business_types (code, name, sort_order) VALUES (?, ?, ?)", [code, name, i++]);
  }
  for (const [code, r] of Object.entries(ADMIN_ROLE_INFO)) {
    await pool.query("INSERT INTO platform_roles (code, name, description) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), description = VALUES(description)", [code, r.name, r.description]);
    await pool.query("DELETE FROM platform_permissions WHERE role_code = ?", [code]);
    for (const perm of ADMIN_ROLES[code] || []) await pool.query("INSERT IGNORE INTO platform_permissions (role_code, permission) VALUES (?, ?)", [code, perm]);
  }
  // every business that already exists keeps working from the central database ("shared")
  await pool.query(`INSERT IGNORE INTO database_registry (business_id, mode, db_name, status, schema_version, last_migrated_at)
    SELECT id, 'shared', DATABASE(), 'ready', ?, UTC_TIMESTAMP() FROM businesses WHERE status NOT IN ('pending','provisioning')`, [SCHEMA_VERSION]);
  await pool.query("UPDATE database_registry SET schema_version = ?, last_migrated_at = UTC_TIMESTAMP() WHERE mode = 'shared' AND status = 'ready'", [SCHEMA_VERSION]);
  // support messages written before names were stored with them
  await pool.query("UPDATE support_tickets t JOIN users u ON u.id = t.user_id SET t.user_name = u.full_name WHERE t.user_name IS NULL");
  await pool.query("UPDATE support_messages m JOIN users u ON u.id = m.user_id SET m.user_name = u.full_name WHERE m.user_name IS NULL AND m.author = 'business'");
  const [noSlug] = await pool.query("SELECT id, name FROM businesses WHERE slug IS NULL");
  for (const b of noSlug) await pool.query("UPDATE businesses SET slug = ? WHERE id = ?", [await freeSlug(pool, slugify(b.name), b.id), b.id]);
}
const TYPE_NAMES = { supermarket: "Supermarket", cosmetics: "Cosmetics", fashion: "Clothing", pharmacy: "Pharmacy", electronics: "Electronics", jewelry: "Jewelry",
  fabric: "Fabric & tailoring", restaurant: "Restaurant", cafe: "Café", fast_food: "Fast food", bakery: "Bakery", juice_bar: "Juice bar",
  food_truck: "Food truck", takeaway: "Takeaway", food_other: "Other food business" };
