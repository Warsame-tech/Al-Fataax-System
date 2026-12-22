/*
 * Stored procedures, triggers and views (database security, phase 1). Created by config/migrate.js in every database
 * (the central one and each business's own one) with the ADMIN account, so they run with its rights (SQL SECURITY DEFINER)
 * while the application's account can only EXECUTE them (lib/dbSecurity.js).
 *
 * Rules
 *  - The identity and access tables are written ONLY through these procedures (the app account has SELECT on them):
 *      users, business_user_roles, user_branch_access, roles, businesses, platform_admins, business_payments.
 *  - Every procedure checks that the record exists and belongs to the business it is given (tenant isolation),
 *    validates its input, and refuses with SIGNAL SQLSTATE '45000', MESSAGE_TEXT 'fx:<code>[:<field>]'
 *    (lib/procs.js turns that into the API's usual error answers).
 *  - Procedures never start or commit a transaction: the caller owns it (lib/procs.js spTx, or the route's withTx),
 *    so a procedure can take part in a larger transaction. Checks come before the first write.
 *  - Password hashes must be bcrypt hashes: a plain password can never be stored, even by mistake.
 *  - audit_logs is append-only: the app account may INSERT and SELECT only, and triggers refuse UPDATE / DELETE for
 *    everyone unless an admin maintenance job sets @faatix_audit_maintenance = 1 on its own connection (moving a business).
 */
import crypto from "node:crypto";
import { OWNER_ONLY } from "../lib/permissions.js";
import { ADMIN_ROLES } from "../lib/platform.js";

const err = (code) => `SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fx:${code}'`;
const lit = (s) => `'${String(s).replace(/[^a-z0-9._-]/gi, "")}'`;   // our own constants only
const BCRYPT = "'^[$]2[aby][$][0-9]{2}[$].{53}$'";
const USER_STATUS = "('active','disabled')";
const BUSINESS_STATUS = "('pending','provisioning','active','suspended','expired','archived','deactivated')";
const ADMIN_ROLE_LIST = `(${Object.keys(ADMIN_ROLES).map(lit).join(",")})`;
const OWNER_ONLY_CHECK = OWNER_ONLY.map((p) => `IF JSON_CONTAINS(p_permissions, JSON_QUOTE(${lit(p)})) THEN ${err("forbidden:permissions")}; END IF;`).join("\n    ");

const bizExists = `IF NOT EXISTS (SELECT 1 FROM businesses WHERE id = p_business_id) THEN ${err("notFound")}; END IF;`;
const userOfBiz = `IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND business_id = p_business_id AND deleted_at IS NULL) THEN ${err("notFound")}; END IF;`;
const permsValid = `IF p_permissions IS NULL OR NOT JSON_VALID(p_permissions) OR JSON_TYPE(p_permissions) <> 'ARRAY' THEN ${err("validation:permissions")}; END IF;
    ${OWNER_ONLY_CHECK}`;

/* ---------- procedures in every business database (the central one and each own one) ---------- */
const BUSINESS_PROCS = {
  /* a business user and their role in one step (the caller's transaction keeps the two together) */
  sp_user_create: `(IN p_business_id INT UNSIGNED, IN p_full_name VARCHAR(150), IN p_username VARCHAR(60), IN p_email VARCHAR(190),
      IN p_phone VARCHAR(30), IN p_password_hash VARCHAR(255), IN p_role VARCHAR(20), IN p_role_id INT UNSIGNED)
  BEGIN
    DECLARE v_id INT UNSIGNED;
    ${bizExists}
    IF p_full_name IS NULL OR CHAR_LENGTH(TRIM(p_full_name)) < 2 THEN ${err("validation:fullName")}; END IF;
    IF p_username IS NULL OR p_username NOT REGEXP '^[a-z0-9_.]{3,60}$' THEN ${err("invalidUsername:username")}; END IF;
    IF p_password_hash IS NULL OR p_password_hash NOT REGEXP ${BCRYPT} THEN ${err("invalidHash")}; END IF;
    IF p_role NOT IN ('owner','staff') THEN ${err("validation:role")}; END IF;
    IF p_role = 'staff' AND NOT EXISTS (SELECT 1 FROM roles WHERE id = p_role_id AND business_id = p_business_id) THEN ${err("validation:roleId")}; END IF;
    IF p_role = 'owner' AND EXISTS (SELECT 1 FROM business_user_roles WHERE business_id = p_business_id AND role = 'owner') THEN ${err("ownerExists")}; END IF;
    IF EXISTS (SELECT 1 FROM users WHERE username = p_username) THEN ${err("usernameTaken:username")}; END IF;
    INSERT INTO users (business_id, full_name, username, email, phone, password_hash) VALUES (p_business_id, TRIM(p_full_name), p_username, p_email, p_phone, p_password_hash);
    SET v_id = LAST_INSERT_ID();
    INSERT INTO business_user_roles (business_id, user_id, role, role_id) VALUES (p_business_id, v_id, p_role, IF(p_role = 'owner', NULL, p_role_id));
    SELECT v_id AS id;
  END`,

  sp_user_update_profile: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED, IN p_full_name VARCHAR(150), IN p_email VARCHAR(190), IN p_phone VARCHAR(30))
  BEGIN
    ${userOfBiz}
    IF p_full_name IS NULL OR CHAR_LENGTH(TRIM(p_full_name)) < 2 THEN ${err("validation:fullName")}; END IF;
    UPDATE users SET full_name = TRIM(p_full_name), email = p_email, phone = p_phone WHERE id = p_user_id AND business_id = p_business_id;
  END`,

  /* p_end_sessions = 1: every session started before now stops working (middleware/auth.js) */
  sp_user_set_password: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED, IN p_password_hash VARCHAR(255), IN p_end_sessions TINYINT)
  BEGIN
    ${userOfBiz}
    IF p_password_hash IS NULL OR p_password_hash NOT REGEXP ${BCRYPT} THEN ${err("invalidHash")}; END IF;
    UPDATE users SET password_hash = p_password_hash, sessions_valid_after = IF(p_end_sessions = 1, UTC_TIMESTAMP(), sessions_valid_after)
     WHERE id = p_user_id AND business_id = p_business_id;
  END`,

  /* the owner can never be disabled */
  sp_user_set_status: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED, IN p_status VARCHAR(10))
  BEGIN
    ${userOfBiz}
    IF p_status NOT IN ${USER_STATUS} THEN ${err("validation:status")}; END IF;
    IF p_status <> 'active' AND EXISTS (SELECT 1 FROM business_user_roles WHERE business_id = p_business_id AND user_id = p_user_id AND role = 'owner') THEN ${err("forbidden")}; END IF;
    UPDATE users SET status = p_status WHERE id = p_user_id AND business_id = p_business_id;
  END`,

  sp_user_set_language: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED, IN p_language VARCHAR(2))
  BEGIN
    ${userOfBiz}
    IF p_language NOT IN ('en','so') THEN ${err("validation:language")}; END IF;
    UPDATE users SET language = p_language WHERE id = p_user_id AND business_id = p_business_id;
  END`,

  sp_user_touch_login: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED)
  BEGIN
    UPDATE users SET last_login_at = UTC_TIMESTAMP() WHERE id = p_user_id AND business_id = p_business_id;
  END`,

  /* a staff member's role (never the owner's) */
  sp_user_set_role: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED, IN p_role_id INT UNSIGNED)
  BEGIN
    ${userOfBiz}
    IF EXISTS (SELECT 1 FROM business_user_roles WHERE business_id = p_business_id AND user_id = p_user_id AND role = 'owner') THEN ${err("forbidden")}; END IF;
    IF NOT EXISTS (SELECT 1 FROM roles WHERE id = p_role_id AND business_id = p_business_id) THEN ${err("validation:roleId")}; END IF;
    UPDATE business_user_roles SET role = 'staff', role_id = p_role_id WHERE business_id = p_business_id AND user_id = p_user_id;
  END`,

  /*
   * The branch a staff member works in, and extra branches (comma separated ids). NULL branch = all branches (extras cleared).
   * p_replace_extra = 1: the extra branches are replaced by p_extra. The owner always works in all branches.
   */
  sp_user_set_branches: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED, IN p_branch_id INT UNSIGNED, IN p_extra VARCHAR(2000), IN p_replace_extra TINYINT)
  BEGIN
    DECLARE v_role VARCHAR(20);
    DECLARE v_rest VARCHAR(2000);
    DECLARE v_item INT UNSIGNED;
    SELECT role INTO v_role FROM business_user_roles WHERE business_id = p_business_id AND user_id = p_user_id;
    IF v_role IS NULL THEN ${err("validation:userId")}; END IF;
    IF v_role = 'owner' AND (p_branch_id IS NOT NULL OR (p_replace_extra = 1 AND COALESCE(p_extra, '') <> '')) THEN ${err("ownerAllBranches")}; END IF;
    IF p_branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches WHERE id = p_branch_id AND business_id = p_business_id) THEN ${err("notFound")}; END IF;
    IF p_extra IS NOT NULL AND p_extra NOT REGEXP '^([0-9]+(,[0-9]+)*)?$' THEN ${err("validation:extraBranchIds")}; END IF;
    -- every extra branch must belong to the business (checked before anything changes)
    SET v_rest = COALESCE(p_extra, '');
    WHILE v_rest <> '' DO
      SET v_item = CAST(SUBSTRING_INDEX(v_rest, ',', 1) AS UNSIGNED);
      SET v_rest = IF(LOCATE(',', v_rest) > 0, SUBSTRING(v_rest, LOCATE(',', v_rest) + 1), '');
      IF NOT EXISTS (SELECT 1 FROM branches WHERE id = v_item AND business_id = p_business_id) THEN ${err("notFound")}; END IF;
    END WHILE;
    UPDATE business_user_roles SET branch_id = p_branch_id WHERE business_id = p_business_id AND user_id = p_user_id;
    IF p_replace_extra = 1 OR p_branch_id IS NULL THEN
      DELETE FROM user_branch_access WHERE business_id = p_business_id AND user_id = p_user_id;
      IF p_branch_id IS NOT NULL THEN
        SET v_rest = COALESCE(p_extra, '');
        WHILE v_rest <> '' DO
          SET v_item = CAST(SUBSTRING_INDEX(v_rest, ',', 1) AS UNSIGNED);
          SET v_rest = IF(LOCATE(',', v_rest) > 0, SUBSTRING(v_rest, LOCATE(',', v_rest) + 1), '');
          IF v_item <> p_branch_id THEN INSERT IGNORE INTO user_branch_access (user_id, branch_id, business_id) VALUES (p_user_id, v_item, p_business_id); END IF;
        END WHILE;
      END IF;
    END IF;
  END`,

  /* a role (owner-only permissions can never be put in a role); p_if_new = 1: an existing name is not an error (starting roles) */
  sp_role_create: `(IN p_business_id INT UNSIGNED, IN p_name VARCHAR(60), IN p_description VARCHAR(200), IN p_permissions TEXT, IN p_template_key VARCHAR(20), IN p_if_new TINYINT)
  BEGIN
    ${bizExists}
    IF p_name IS NULL OR CHAR_LENGTH(TRIM(p_name)) < 1 THEN ${err("validation:name")}; END IF;
    ${permsValid}
    IF EXISTS (SELECT 1 FROM roles WHERE business_id = p_business_id AND name = TRIM(p_name)) THEN
      IF p_if_new = 1 THEN SELECT NULL AS id; ELSE ${err("roleNameTaken:name")}; END IF;
    ELSE
      INSERT INTO roles (business_id, name, description, permissions, template_key) VALUES (p_business_id, TRIM(p_name), p_description, p_permissions, p_template_key);
      SELECT LAST_INSERT_ID() AS id;
    END IF;
  END`,

  sp_role_update: `(IN p_business_id INT UNSIGNED, IN p_role_id INT UNSIGNED, IN p_name VARCHAR(60), IN p_description VARCHAR(200), IN p_permissions TEXT)
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM roles WHERE id = p_role_id AND business_id = p_business_id) THEN ${err("notFound")}; END IF;
    IF p_name IS NULL OR CHAR_LENGTH(TRIM(p_name)) < 1 THEN ${err("validation:name")}; END IF;
    ${permsValid}
    IF EXISTS (SELECT 1 FROM roles WHERE business_id = p_business_id AND name = TRIM(p_name) AND id <> p_role_id) THEN ${err("roleNameTaken:name")}; END IF;
    UPDATE roles SET name = TRIM(p_name), description = p_description, permissions = p_permissions WHERE id = p_role_id AND business_id = p_business_id;
  END`,

  /* only when no staff member has the role */
  sp_role_delete: `(IN p_business_id INT UNSIGNED, IN p_role_id INT UNSIGNED)
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM roles WHERE id = p_role_id AND business_id = p_business_id) THEN ${err("notFound")}; END IF;
    IF EXISTS (SELECT 1 FROM business_user_roles WHERE business_id = p_business_id AND role_id = p_role_id) THEN ${err("roleInUse")}; END IF;
    DELETE FROM roles WHERE id = p_role_id AND business_id = p_business_id;
  END`,

  /*
   * a product deleted for good — only one never used in a business record (the app account has no DELETE right on
   * products or stock: this is the only way). Refused (productHasHistory) if any sale, invoice, purchase, return,
   * kitchen order, waste record, gold buy or warranty has it, a menu item's recipe uses it, or it has stock movements
   * other than opening stock and corrections. Those go with it, with its batches, devices, rolls, barcodes and own recipe;
   * its other variants are kept (the first one leads the group). The photo and the audit entry are the app's.
   */
  sp_product_delete: `(IN p_business_id INT UNSIGNED, IN p_product_id BIGINT UNSIGNED)
  BEGIN
    DECLARE v_lead BIGINT UNSIGNED DEFAULT NULL;
    IF NOT EXISTS (SELECT 1 FROM products WHERE id = p_product_id AND business_id = p_business_id FOR UPDATE) THEN ${err("notFound")}; END IF;
    IF EXISTS (SELECT 1 FROM sale_items WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM invoice_items WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM purchase_items WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM return_items WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM food_order_items WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM waste_records WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM gold_buys WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM warranties WHERE business_id = p_business_id AND product_id = p_product_id)
      OR EXISTS (SELECT 1 FROM recipe_lines rl JOIN recipes r ON r.id = rl.recipe_id WHERE r.business_id = p_business_id AND rl.ingredient_id = p_product_id)
      OR EXISTS (SELECT 1 FROM stock_movements WHERE business_id = p_business_id AND product_id = p_product_id AND type NOT IN ('opening','adjustment','count'))
    THEN ${err("productHasHistory")}; END IF;
    DELETE smb FROM stock_movement_batches smb JOIN stock_movements m ON m.id = smb.movement_id WHERE m.business_id = p_business_id AND m.product_id = p_product_id;
    DELETE FROM stock_movements WHERE business_id = p_business_id AND product_id = p_product_id;
    DELETE de FROM device_events de JOIN devices d ON d.id = de.device_id WHERE d.business_id = p_business_id AND d.product_id = p_product_id;
    DELETE FROM devices WHERE business_id = p_business_id AND product_id = p_product_id;
    DELETE re FROM roll_events re JOIN fabric_rolls fr ON fr.id = re.roll_id WHERE fr.business_id = p_business_id AND fr.product_id = p_product_id;
    DELETE FROM fabric_rolls WHERE business_id = p_business_id AND product_id = p_product_id ORDER BY id DESC;
    DELETE FROM product_batches WHERE business_id = p_business_id AND product_id = p_product_id;
    DELETE FROM product_stock WHERE business_id = p_business_id AND product_id = p_product_id;
    DELETE FROM product_barcodes WHERE business_id = p_business_id AND product_id = p_product_id;
    DELETE rl FROM recipe_lines rl JOIN recipes r ON r.id = rl.recipe_id WHERE r.business_id = p_business_id AND r.product_id = p_product_id;
    DELETE FROM recipes WHERE business_id = p_business_id AND product_id = p_product_id;
    SELECT MIN(id) INTO v_lead FROM products WHERE business_id = p_business_id AND variant_of = p_product_id;
    IF v_lead IS NOT NULL THEN
      UPDATE products SET variant_of = NULL WHERE id = v_lead AND business_id = p_business_id;
      UPDATE products SET variant_of = v_lead WHERE business_id = p_business_id AND variant_of = p_product_id;
    END IF;
    DELETE FROM products WHERE id = p_product_id AND business_id = p_business_id;
  END`,

  /* staff that still have an old fixed role name are linked to the starting role of that name */
  sp_roles_link_templates: `(IN p_business_id INT UNSIGNED)
  BEGIN
    UPDATE business_user_roles bur JOIN roles ro ON ro.business_id = bur.business_id AND ro.template_key = bur.role
       SET bur.role_id = ro.id
     WHERE bur.business_id = p_business_id AND bur.role_id IS NULL AND bur.role <> 'owner';
  END`,

  /* a business (super admin registration; self sign-up when it is switched on) */
  sp_business_create: `(IN p_name VARCHAR(150), IN p_slug VARCHAR(40), IN p_owner_name VARCHAR(150), IN p_email VARCHAR(190), IN p_phone VARCHAR(30),
      IN p_type VARCHAR(60), IN p_address VARCHAR(255), IN p_status VARCHAR(20), IN p_max_branches INT UNSIGNED)
  BEGIN
    IF p_name IS NULL OR CHAR_LENGTH(TRIM(p_name)) < 2 THEN ${err("validation:name")}; END IF;
    IF p_owner_name IS NULL OR CHAR_LENGTH(TRIM(p_owner_name)) < 2 THEN ${err("validation:ownerName")}; END IF;
    IF p_phone IS NULL OR CHAR_LENGTH(TRIM(p_phone)) < 3 THEN ${err("validation:phone")}; END IF;
    IF p_type IS NULL OR p_type = '' THEN ${err("validation:type")}; END IF;
    IF p_status NOT IN ('pending','active') THEN ${err("validation:status")}; END IF;
    IF p_slug IS NOT NULL AND p_slug NOT REGEXP '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN ${err("validation:slug")}; END IF;
    IF p_slug IS NOT NULL AND EXISTS (SELECT 1 FROM businesses WHERE slug = p_slug) THEN ${err("slugTaken:slug")}; END IF;
    IF p_max_branches IS NOT NULL AND (p_max_branches < 1 OR p_max_branches > 500) THEN ${err("validation:maxBranches")}; END IF;
    INSERT INTO businesses (name, slug, owner_name, email, phone, business_type, address, status, max_branches, terms_accepted_at)
    VALUES (TRIM(p_name), p_slug, TRIM(p_owner_name), p_email, TRIM(p_phone), p_type, p_address, p_status, p_max_branches, UTC_TIMESTAMP());
    SELECT LAST_INSERT_ID() AS id;
  END`,

  /* the business's own details (business owner, or the super admin) — never its status */
  sp_business_update_profile: `(IN p_business_id INT UNSIGNED, IN p_name VARCHAR(150), IN p_owner_name VARCHAR(150), IN p_email VARCHAR(190), IN p_phone VARCHAR(30),
      IN p_type VARCHAR(60), IN p_address VARCHAR(255))
  BEGIN
    ${bizExists}
    IF p_name IS NULL OR CHAR_LENGTH(TRIM(p_name)) < 1 THEN ${err("validation:name")}; END IF;
    IF p_owner_name IS NULL OR CHAR_LENGTH(TRIM(p_owner_name)) < 1 THEN ${err("validation:ownerName")}; END IF;
    IF p_phone IS NULL OR CHAR_LENGTH(TRIM(p_phone)) < 1 THEN ${err("validation:phone")}; END IF;
    IF p_type IS NULL OR p_type = '' THEN ${err("validation:type")}; END IF;
    UPDATE businesses SET name = TRIM(p_name), owner_name = TRIM(p_owner_name), email = p_email, phone = TRIM(p_phone), business_type = p_type, address = p_address
     WHERE id = p_business_id;
  END`,

  sp_business_set_logo: `(IN p_business_id INT UNSIGNED, IN p_logo_path VARCHAR(255))
  BEGIN
    ${bizExists}
    IF p_logo_path IS NOT NULL AND p_logo_path NOT REGEXP '^/(files|uploads)/[A-Za-z0-9._/-]+$' THEN ${err("validation:logo")}; END IF;
    UPDATE businesses SET logo_path = p_logo_path WHERE id = p_business_id;
  END`,

  sp_business_set_status: `(IN p_business_id INT UNSIGNED, IN p_status VARCHAR(20))
  BEGIN
    ${bizExists}
    IF p_status NOT IN ${BUSINESS_STATUS} THEN ${err("validation:status")}; END IF;
    UPDATE businesses SET status = p_status WHERE id = p_business_id;
  END`,

  sp_business_set_slug: `(IN p_business_id INT UNSIGNED, IN p_slug VARCHAR(40))
  BEGIN
    ${bizExists}
    IF p_slug IS NULL OR p_slug NOT REGEXP '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN ${err("validation:slug")}; END IF;
    IF EXISTS (SELECT 1 FROM businesses WHERE slug = p_slug AND id <> p_business_id) THEN ${err("slugTaken:slug")}; END IF;
    UPDATE businesses SET slug = p_slug WHERE id = p_business_id;
  END`,

  sp_business_set_branch_limit: `(IN p_business_id INT UNSIGNED, IN p_limit INT UNSIGNED)
  BEGIN
    ${bizExists}
    IF p_limit IS NOT NULL AND (p_limit < 1 OR p_limit > 500) THEN ${err("validation:maxBranches")}; END IF;
    UPDATE businesses SET max_branches = p_limit WHERE id = p_business_id;
  END`,

  /* every session of the business started before now stops working */
  sp_business_sign_out_all: `(IN p_business_id INT UNSIGNED)
  BEGIN
    ${bizExists}
    UPDATE businesses SET sessions_valid_after = UTC_TIMESTAMP() WHERE id = p_business_id;
  END`,

  /* keeps a business's own database in step with the central registry (lib/tenancy.js mirrorToTenant) */
  sp_business_sync: `(IN p_business_id INT UNSIGNED, IN p_name VARCHAR(150), IN p_owner_name VARCHAR(150), IN p_email VARCHAR(190), IN p_phone VARCHAR(30),
      IN p_type VARCHAR(60), IN p_address VARCHAR(255), IN p_logo_path VARCHAR(255), IN p_status VARCHAR(20), IN p_slug VARCHAR(40))
  BEGIN
    ${bizExists}
    IF p_status NOT IN ${BUSINESS_STATUS} THEN ${err("validation:status")}; END IF;
    UPDATE businesses SET name = p_name, owner_name = p_owner_name, email = p_email, phone = p_phone, business_type = p_type, address = p_address,
           logo_path = p_logo_path, status = p_status, slug = p_slug
     WHERE id = p_business_id;
  END`,

  /*
   * Deleting a staff account: it can no longer sign in and disappears from every list, but the records it made (sales,
   * stock movements …) keep its name — the row stays, marked deleted, its username freed (deleted_<id>_<name>).
   * The owner is never deleted (delete the business instead).
   */
  sp_user_delete: `(IN p_business_id INT UNSIGNED, IN p_user_id INT UNSIGNED)
  BEGIN
    ${userOfBiz}
    IF EXISTS (SELECT 1 FROM business_user_roles WHERE business_id = p_business_id AND user_id = p_user_id AND role = 'owner') THEN ${err("ownerProtected")}; END IF;
    UPDATE users SET status = 'disabled', deleted_at = UTC_TIMESTAMP(), sessions_valid_after = UTC_TIMESTAMP(), email = NULL,
           username = LEFT(CONCAT('deleted_', id, '_', username), 60)
     WHERE id = p_user_id AND business_id = p_business_id;
    DELETE FROM user_branch_access WHERE business_id = p_business_id AND user_id = p_user_id;
    UPDATE branches SET manager_user_id = NULL WHERE business_id = p_business_id AND manager_user_id = p_user_id;
  END`,

  /*
   * Deleting a branch: only when nothing was ever recorded in it (no sales, invoices, stock, staff …) — otherwise it is
   * switched off instead, so the history stays right. Never the main branch. Its own stock locations go with it.
   */
  sp_branch_delete: `(IN p_business_id INT UNSIGNED, IN p_branch_id INT UNSIGNED)
  BEGIN
    DECLARE v_main TINYINT;
    DECLARE v_done INT DEFAULT 0;
    DECLARE v_table VARCHAR(64);
    DECLARE v_column VARCHAR(64);
    DECLARE refs CURSOR FOR
      SELECT c.TABLE_NAME, c.COLUMN_NAME FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
       WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE' AND c.COLUMN_NAME IN ('branch_id', 'location_id', 'sell_location_id')
         AND c.TABLE_NAME NOT IN ('branches', 'stock_locations', 'user_branch_access', 'business_user_roles');
    DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;
    SELECT is_main INTO v_main FROM branches WHERE id = p_branch_id AND business_id = p_business_id;
    IF v_main IS NULL THEN ${err("notFound")}; END IF;
    IF v_main = 1 THEN ${err("mainBranch")}; END IF;
    IF EXISTS (SELECT 1 FROM business_user_roles WHERE business_id = p_business_id AND branch_id = p_branch_id)
       OR EXISTS (SELECT 1 FROM user_branch_access WHERE business_id = p_business_id AND branch_id = p_branch_id) THEN ${err("branchHasStaff")}; END IF;
    SET @fx_branch = p_branch_id;
    OPEN refs;
    scan: LOOP
      FETCH refs INTO v_table, v_column;
      IF v_done = 1 THEN LEAVE scan; END IF;
      IF v_column = 'branch_id' THEN
        SET @fx_sql = CONCAT('SELECT COUNT(*) INTO @fx_n FROM \`', v_table, '\` WHERE branch_id = ?');
      ELSE
        SET @fx_sql = CONCAT('SELECT COUNT(*) INTO @fx_n FROM \`', v_table, '\` WHERE \`', v_column, '\` IN (SELECT id FROM stock_locations WHERE branch_id = ?)');
      END IF;
      PREPARE fx_stmt FROM @fx_sql;
      EXECUTE fx_stmt USING @fx_branch;
      DEALLOCATE PREPARE fx_stmt;
      IF @fx_n > 0 THEN CLOSE refs; ${err("branchInUse")}; END IF;
    END LOOP;
    CLOSE refs;
    DELETE FROM branches WHERE id = p_branch_id AND business_id = p_business_id;
    DELETE FROM stock_locations WHERE business_id = p_business_id AND branch_id = p_branch_id;
  END`
};

/* ---------- procedures in the central database only ---------- */
const CORE_PROCS = {
  sp_admin_create: `(IN p_username VARCHAR(60), IN p_email VARCHAR(190), IN p_role VARCHAR(20), IN p_password_hash VARCHAR(255))
  BEGIN
    IF p_username IS NULL OR p_username NOT REGEXP '^[a-z0-9._-]{3,60}$' THEN ${err("invalidUsername:username")}; END IF;
    IF p_role NOT IN ${ADMIN_ROLE_LIST} THEN ${err("validation:role")}; END IF;
    IF p_password_hash IS NULL OR p_password_hash NOT REGEXP ${BCRYPT} THEN ${err("invalidHash")}; END IF;
    IF EXISTS (SELECT 1 FROM platform_admins WHERE username = p_username OR (p_email IS NOT NULL AND email = p_email)) THEN ${err("usernameTaken:username")}; END IF;
    INSERT INTO platform_admins (username, email, role, password_hash) VALUES (p_username, p_email, p_role, p_password_hash);
    SELECT LAST_INSERT_ID() AS id;
  END`,

  /* role and status; there is always at least one active Super Admin (owner) */
  sp_admin_update: `(IN p_admin_id INT UNSIGNED, IN p_role VARCHAR(20), IN p_status VARCHAR(10))
  BEGIN
    DECLARE v_role VARCHAR(20);
    DECLARE v_status VARCHAR(10);
    SELECT role, status INTO v_role, v_status FROM platform_admins WHERE id = p_admin_id AND deleted_at IS NULL;
    IF v_role IS NULL THEN ${err("notFound")}; END IF;
    IF p_role NOT IN ${ADMIN_ROLE_LIST} OR p_status NOT IN ${USER_STATUS} THEN ${err("validation:role")}; END IF;
    IF v_role = 'owner' AND v_status = 'active' AND (p_role <> 'owner' OR p_status <> 'active')
       AND (SELECT COUNT(*) FROM platform_admins WHERE role = 'owner' AND status = 'active') <= 1 THEN ${err("lastOwner")}; END IF;
    UPDATE platform_admins SET role = p_role, status = p_status,
           sessions_valid_after = IF(p_status <> 'active' OR p_role <> v_role, UTC_TIMESTAMP(), sessions_valid_after)
     WHERE id = p_admin_id;
  END`,

  /* p_reset_2fa = 1 also turns two-step sign-in off (a lost phone); p_end_sessions = 1 signs the admin out everywhere */
  sp_admin_set_password: `(IN p_admin_id INT UNSIGNED, IN p_password_hash VARCHAR(255), IN p_reset_2fa TINYINT, IN p_end_sessions TINYINT)
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM platform_admins WHERE id = p_admin_id) THEN ${err("notFound")}; END IF;
    IF p_password_hash IS NULL OR p_password_hash NOT REGEXP ${BCRYPT} THEN ${err("invalidHash")}; END IF;
    UPDATE platform_admins SET password_hash = p_password_hash,
           totp_enabled = IF(p_reset_2fa = 1, 0, totp_enabled), totp_secret = IF(p_reset_2fa = 1, NULL, totp_secret),
           sessions_valid_after = IF(p_end_sessions = 1, UTC_TIMESTAMP(), sessions_valid_after)
     WHERE id = p_admin_id;
  END`,

  sp_admin_set_2fa: `(IN p_admin_id INT UNSIGNED, IN p_secret VARCHAR(64), IN p_enabled TINYINT)
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM platform_admins WHERE id = p_admin_id) THEN ${err("notFound")}; END IF;
    IF p_secret IS NOT NULL AND p_secret NOT REGEXP '^[A-Z2-7]{16,64}$' THEN ${err("validation:secret")}; END IF;
    IF p_enabled = 1 AND p_secret IS NULL THEN ${err("validation:secret")}; END IF;
    UPDATE platform_admins SET totp_secret = p_secret, totp_enabled = IF(p_enabled = 1, 1, 0) WHERE id = p_admin_id;
  END`,

  /* deleting a super admin: signed out, cannot sign in, gone from the list; the history keeps the name. Never the last active Super Admin. */
  sp_admin_delete: `(IN p_admin_id INT UNSIGNED)
  BEGIN
    DECLARE v_role VARCHAR(20);
    DECLARE v_status VARCHAR(10);
    SELECT role, status INTO v_role, v_status FROM platform_admins WHERE id = p_admin_id AND deleted_at IS NULL;
    IF v_role IS NULL THEN ${err("notFound")}; END IF;
    IF v_role = 'owner' AND v_status = 'active' AND (SELECT COUNT(*) FROM platform_admins WHERE role = 'owner' AND status = 'active' AND deleted_at IS NULL) <= 1 THEN ${err("lastOwner")}; END IF;
    UPDATE platform_admins SET status = 'disabled', deleted_at = UTC_TIMESTAMP(), sessions_valid_after = UTC_TIMESTAMP(), email = NULL,
           totp_enabled = 0, totp_secret = NULL, username = LEFT(CONCAT('deleted_', id, '_', username), 60)
     WHERE id = p_admin_id;
  END`,

  /* a business type nobody uses any more */
  sp_business_type_delete: `(IN p_code VARCHAR(40))
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM business_types WHERE code = p_code) THEN ${err("notFound")}; END IF;
    IF EXISTS (SELECT 1 FROM businesses WHERE business_type = p_code) THEN ${err("typeInUse")}; END IF;
    DELETE FROM business_types WHERE code = p_code;
  END`,

  sp_admin_touch_login: `(IN p_admin_id INT UNSIGNED)
  BEGIN
    UPDATE platform_admins SET last_login_at = UTC_TIMESTAMP() WHERE id = p_admin_id;
  END`,

  /* what a business paid Faatix for a month (Payments page) */
  sp_payment_create: `(IN p_business_id INT UNSIGNED, IN p_month CHAR(7), IN p_amount DECIMAL(14,4), IN p_method VARCHAR(30), IN p_reference VARCHAR(80),
      IN p_notes VARCHAR(255), IN p_paid_on DATE, IN p_admin_id INT UNSIGNED)
  BEGIN
    ${bizExists}
    IF p_month IS NULL OR p_month NOT REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN ${err("validation:month")}; END IF;
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount > 1000000000 THEN ${err("invalidAmount:amount")}; END IF;
    IF p_method NOT IN ('cash','mobile_money','bank','other') THEN ${err("validation:method")}; END IF;
    IF p_paid_on IS NULL OR p_paid_on > DATE_ADD(UTC_DATE(), INTERVAL 1 DAY) THEN ${err("validation:paidOn")}; END IF;
    IF p_admin_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM platform_admins WHERE id = p_admin_id) THEN ${err("forbidden")}; END IF;
    INSERT INTO business_payments (business_id, period_month, amount, method, reference, notes, paid_on, admin_id)
    VALUES (p_business_id, p_month, p_amount, p_method, p_reference, p_notes, p_paid_on, p_admin_id);
    SELECT LAST_INSERT_ID() AS id;
  END`,

  sp_payment_delete: `(IN p_payment_id BIGINT UNSIGNED)
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM business_payments WHERE id = p_payment_id) THEN ${err("notFound")}; END IF;
    DELETE FROM business_payments WHERE id = p_payment_id;
  END`
};

/* ---------- audit log: append-only ---------- */
const AUDIT_GUARD = `BEGIN
    IF COALESCE(@faatix_audit_maintenance, 0) <> 1 THEN ${err("auditImmutable")}; END IF;
  END`;
const TRIGGERS = {
  trg_audit_logs_no_update: `BEFORE UPDATE ON audit_logs FOR EACH ROW ${AUDIT_GUARD}`,
  trg_audit_logs_no_delete: `BEFORE DELETE ON audit_logs FOR EACH ROW ${AUDIT_GUARD}`
};

/*
 * ---------- views (read models without secrets) ----------
 * They carry business_id; the API always filters them by the business of the signed-in session.
 */
const BUSINESS_VIEWS = {
  // staff accounts with their role and branch — never the password hash
  v_user_accounts: `SELECT u.id, u.business_id, u.full_name, u.username, u.email, u.phone, u.status, u.language, u.last_login_at, u.created_at,
      r.role, r.role_id, r.branch_id, ro.name AS role_name
    FROM users u JOIN business_user_roles r ON r.user_id = u.id AND r.business_id = u.business_id
    LEFT JOIN roles ro ON ro.id = r.role_id AND ro.business_id = u.business_id
    WHERE u.deleted_at IS NULL`,
  // receipts per business and month (dashboards, platform reports)
  v_sales_monthly: `SELECT business_id, DATE_FORMAT(sold_at, '%Y-%m') AS month, COUNT(*) AS sales, SUM(total) AS total FROM sales GROUP BY business_id, DATE_FORMAT(sold_at, '%Y-%m')`,
  // roles with how many staff hold them
  v_role_usage: `SELECT ro.id, ro.business_id, ro.name, ro.description, ro.permissions, ro.template_key, ro.created_at,
      (SELECT COUNT(*) FROM business_user_roles bur WHERE bur.business_id = ro.business_id AND bur.role_id = ro.id) AS staff_count
    FROM roles ro`
};
const CORE_VIEWS = {
  // super admins without password hashes or two-step secrets
  v_platform_admins: `SELECT id, username, email, role, status, totp_enabled, last_login_at, created_at FROM platform_admins WHERE deleted_at IS NULL`,
  // what each business paid, month by month
  v_business_payment_months: `SELECT business_id, period_month, SUM(amount) AS total, COUNT(*) AS payments, MAX(paid_on) AS last_paid FROM business_payments GROUP BY business_id, period_month`,
  // the audit trail with names (super admin → Activity log)
  v_audit_trail: `SELECT a.id, a.business_id, a.user_id, a.platform_admin_id, a.action, a.entity, a.entity_id, a.ip, a.created_at,
      b.name AS business, u.full_name AS user_name, pa.username AS admin_name
    FROM audit_logs a LEFT JOIN businesses b ON b.id = a.business_id LEFT JOIN users u ON u.id = a.user_id LEFT JOIN platform_admins pa ON pa.id = a.platform_admin_id`
};

/** Everything for one database: [{ kind, name, sql }] in creation order, each with a checksum. */
export function routinesFor({ core }) {
  const out = [];
  const procs = { ...BUSINESS_PROCS, ...(core ? CORE_PROCS : {}) };
  for (const [name, body] of Object.entries(procs)) out.push({ kind: "PROCEDURE", name, sql: `CREATE PROCEDURE \`${name}\`${body}` });
  for (const [name, body] of Object.entries(TRIGGERS)) out.push({ kind: "TRIGGER", name, sql: `CREATE TRIGGER \`${name}\` ${body}` });
  const views = { ...BUSINESS_VIEWS, ...(core ? CORE_VIEWS : {}) };
  for (const [name, body] of Object.entries(views)) out.push({ kind: "VIEW", name, sql: `CREATE OR REPLACE SQL SECURITY DEFINER VIEW \`${name}\` AS ${body}` });
  return out.map((r) => ({ ...r, checksum: crypto.createHash("sha256").update(r.sql).digest("hex").slice(0, 40) }));
}

/* the tables only the procedures write (the app account gets SELECT only) */
export const PROC_ONLY_TABLES = ["users", "business_user_roles", "user_branch_access", "roles", "businesses", "platform_admins", "business_payments"];
/* insert and read only */
export const APPEND_ONLY_TABLES = ["audit_logs"];
/*
 * the only tables the application deletes rows from (everything else: no DELETE right for the app account, so sales, invoices,
 * stock, money records … cannot be hard-deleted by the application — they are cancelled / reversed instead).
 * A new feature that deletes from another table must add it here (lib/dbSecurity.js applies the rights at start-up).
 */
export const DELETABLE_TABLES = ["catalog_options", "backups", "work_shifts", "stored_files", "product_barcodes", "payroll_runs", "payroll_lines",
  "invoice_items", "drafts", "cash_transactions", "business_notes", "business_domains", "blocked_ips", "announcements"];
