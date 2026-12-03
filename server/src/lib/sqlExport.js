/*
 * "Download all databases (.sql)" (Super admin → Backups): one normal MySQL dump of the central database and of every
 * business's own database, streamed straight to the browser (nothing is kept on the server — no volume needed).
 * For each database: CREATE DATABASE IF NOT EXISTS + USE, then for each table DROP TABLE IF EXISTS, its CREATE TABLE and
 * all its rows as INSERTs (in batches). Import it with phpMyAdmin, MySQL Workbench, DBeaver or `mysql < file.sql`.
 * Views, stored procedures and triggers are not in the file: the Faatix server re-creates them when it starts on the
 * restored databases. Runs with the ADMIN account (the only one that can read every business database).
 */
import mysql from "mysql2/promise";
import { once } from "node:events";
import { adminPool } from "../config/db.js";
import { env } from "../config/env.js";

const q = (name) => "`" + String(name).replace(/`/g, "``") + "`";
const MAX_STATEMENT = 256 * 1024;   // bytes of rows per INSERT (one larger row — a big photo — still goes alone in its own INSERT)
// a value as SQL text (JSON columns arrive as objects: written as their JSON text)
const val = (v) => {
  if (v === null || v === undefined) return "NULL";
  if (Buffer.isBuffer(v)) return v.length ? `X'${v.toString("hex")}'` : "''";
  if (typeof v === "object" && !(v instanceof Date)) return mysql.escape(JSON.stringify(v));
  return mysql.escape(v);
};

/*
 * CREATE TABLE text that both MySQL 8/9 (Railway) and MariaDB (XAMPP / phpMyAdmin) accept:
 *   utf8mb4_0900_* collations (MySQL 8 only)  → utf8mb4_unicode_ci
 *   utf8mb3 (MySQL 8.0.30+ name)              → utf8
 *   /*!80xxx … *\/ version comments            → removed (MariaDB 10+ would run them and fail)
 */
export function portableCreate(sql) {
  return String(sql)
    .replace(/utf8mb4_0900_[a-z0-9_]+/gi, "utf8mb4_unicode_ci")
    .replace(/\butf8mb3_/gi, "utf8_")
    .replace(/\butf8mb3\b/gi, "utf8")
    .replace(/\/\*!8\d{4}[^*]*\*\/\s?/g, "");
}

/** The databases in the file: the central one, then each ready own database (that really exists). */
export async function databasesToExport() {
  const [rows] = await adminPool.query(
    `SELECT r.db_name, b.name FROM database_registry r JOIN businesses b ON b.id = r.business_id
      WHERE r.mode = 'dedicated' AND r.status IN ('ready', 'migrating') AND r.db_name IS NOT NULL ORDER BY b.name`);
  const [have] = await adminPool.query("SELECT SCHEMA_NAME s FROM information_schema.SCHEMATA");
  const exists = new Set(have.map((x) => x.s));
  return [{ db: env.db.database, label: "central database" }, ...rows.filter((r) => exists.has(r.db_name)).map((r) => ({ db: r.db_name, label: r.name }))];
}

/** Writes the dump to `out` (a response or file stream), honouring back-pressure. */
export async function writeSqlDump(out) {
  const write = async (s) => { if (!out.write(s)) await once(out, "drain"); };
  const dbs = await databasesToExport();
  const conn = await adminPool.getConnection();
  try {
    await write(`-- Faatix — all databases, ${new Date().toISOString()}\n-- ${dbs.map((d) => `${d.db} (${d.label})`).join(", ")}\n`
      + "-- Views, stored procedures and triggers are re-created by the Faatix server when it starts.\n\n"
      + "SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\nSET UNIQUE_CHECKS = 0;\nSET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';\n\n");
    for (const d of dbs) {
      await write(`-- ============================================================\n-- ${d.db} — ${d.label}\n-- ============================================================\n`
        + `CREATE DATABASE IF NOT EXISTS ${q(d.db)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\nUSE ${q(d.db)};\n\n`);
      const [tables] = await conn.query("SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME", [d.db]);
      for (const { t } of tables) {
        const [[create]] = await conn.query(`SHOW CREATE TABLE ${q(d.db)}.${q(t)}`);
        await write(`DROP TABLE IF EXISTS ${q(t)};\n${portableCreate(create["Create Table"])};\n`);
        for (let offset = 0; ; offset += 500) {
          const [rows] = await conn.query(`SELECT * FROM ${q(d.db)}.${q(t)} LIMIT 500 OFFSET ${offset}`);
          if (!rows.length) break;
          // INSERTs of at most ~256 KB each (XAMPP / MariaDB accept only 1 MB per statement by default — "server has gone away")
          const head = `INSERT INTO ${q(t)} (${Object.keys(rows[0]).map(q).join(", ")}) VALUES\n`;
          let batch = [];
          let size = 0;
          for (const r of rows) {
            const one = `(${Object.values(r).map(val).join(", ")})`;
            if (batch.length && size + one.length > MAX_STATEMENT) { await write(`${head}${batch.join(",\n")};\n`); batch = []; size = 0; }
            batch.push(one);
            size += one.length + 2;
          }
          if (batch.length) await write(`${head}${batch.join(",\n")};\n`);
          if (rows.length < 500) break;
        }
        await write("\n");
      }
    }
    await write("SET FOREIGN_KEY_CHECKS = 1;\nSET UNIQUE_CHECKS = 1;\n-- end\n");
  } finally {
    conn.release();
  }
  return dbs.length;
}
