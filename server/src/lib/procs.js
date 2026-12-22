/*
 * Calling the stored procedures (config/routines.js).
 *   sp(db, "sp_user_set_language", [bid, userId, "so"])     → the first row the procedure returned (or null)
 *   spTx("sp_user_create", [...])                           → the same inside its own transaction (multi-table procedures)
 * db is a pool or a transaction's connection (pass the connection to take part in that transaction).
 * Procedure names are fixed strings in our code; values always go as parameters (never into the SQL text).
 * A refusal from a procedure (SIGNAL 'fx:<code>[:<field>]') becomes the API's usual error (HttpError).
 */
import { pool } from "../config/db.js";
import { HttpError } from "./http.js";

const CONFLICTS = new Set(["ownerAllBranches", "roleInUse", "lastOwner", "ownerExists", "auditImmutable", "ownerProtected", "mainBranch", "branchHasStaff", "branchInUse", "typeInUse", "productHasHistory"]);

/** A database refusal → the API's answer; anything else is returned unchanged. */
export function procError(e) {
  const msg = e?.sqlMessage || "";
  if (e?.errno !== 1644 || !msg.startsWith("fx:")) return e;
  const [, code, field] = msg.split(":");
  if (code === "notFound") return new HttpError(404, "notFound");
  if (code === "forbidden") return new HttpError(403, "forbidden");
  if (field) return new HttpError(400, "validation", { [field]: code === "validation" ? "required" : code });
  if (CONFLICTS.has(code)) return new HttpError(409, code);
  return new HttpError(400, code);
}

export async function sp(db, name, args = []) {
  if (!/^sp_[a-z0-9_]+$/.test(name)) throw new Error(`Not a procedure name: ${name}`);
  try {
    const [res] = await (db || pool).query(`CALL \`${name}\`(${args.map(() => "?").join(", ")})`, args.map((v) => (v === undefined ? null : v)));
    const rows = Array.isArray(res) && Array.isArray(res[0]) ? res[0] : [];
    return rows[0] || null;
  } catch (e) {
    throw procError(e);
  }
}

export async function spTx(name, args = [], db = pool) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const row = await sp(conn, name, args);
    await conn.commit();
    return row;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
