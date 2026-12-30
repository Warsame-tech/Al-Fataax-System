import { Router } from "express";
import multer from "multer";
import { pool } from "../config/db.js";
import { requireAuth, audit } from "../middleware/auth.js";
import { can, requirePerm } from "../lib/permissions.js";
import { ah, badRequest, text, withTx, HttpError } from "../lib/http.js";
import { saveImage, imageType, MAX_IMAGE_BYTES } from "../lib/files.js";
import { readXlsx, readCsv } from "../lib/xlsx.js";
import {
  importFields, suggestMapping, rowToBody, buildTemplate, readLabels, saveSession, getSession, dropSession, fetchImage, photoKey, shareLink
} from "../lib/productImport.js";
import { prepareProduct, insertProduct } from "./products.js";

/*
 * Products → Import & export → Import products. Every product is created with the same rules as the Add product form.
 *   GET  /api/product-import/template?lang=&labels=   the Excel template for this business type (all form fields + Photo)
 *   GET  /api/product-import/fields                    the fields a column can be matched to
 *   POST /api/product-import/read     multipart file    reads the file (our template or another system's export) →
 *                                                       { token, headers, sample, rows, mapping (guessed), pictures }
 *   POST /api/product-import/photos   multipart photos  photos matched by name: to the Photo column, or to the product name
 *   POST /api/product-import/check    { token, mapping }  every row tried, nothing saved          } run in the background:
 *   POST /api/product-import/run      { token, mapping }  rows without errors are saved           } GET /status?token= polls
 * A row with an error is skipped (with its reason); the others are saved. Opening stock needs stock.add.
 */
const router = Router();
router.use(requireAuth);

const MAX_ROWS = 3000;
const MAX_PHOTO_BYTES = 150 * 1024 * 1024;    // photos kept for one import (memory)
const fileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 1 } });
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * MAX_IMAGE_BYTES, files: 40 } });   // over 2 MB: skipped one by one (with the reason)

const ctxOf = (req) => ({ business: req.business, user: req.user, ip: req.ip, locationId: req.branch?.locationId });
const fieldsOf = (req) => importFields(req.business.profile);
const session = (req, token) => {
  const s = getSession(token, req.business.id, req.user.id);
  if (!s) throw badRequest({ file: "importExpired" }, "importExpired");
  return s;
};

router.get("/fields", requirePerm("products.edit"), ah(async (req, res) => {
  res.json({ fields: fieldsOf(req).map(({ key, en, so, required, number, list }) => ({ key, en, so, required: !!required, number: !!number, list: list || null })),
    canOpen: can(req.user, "stock.add") });
}));

router.get("/template", requirePerm("products.edit"), ah(async (req, res) => {
  const lang = req.query.lang === "so" ? "so" : "en";
  const [cats] = await pool.query("SELECT name FROM categories WHERE business_id = ? ORDER BY name LIMIT 500", [req.business.id]);
  const categories = [...new Set([...cats.map((c) => c.name), ...Object.keys(req.business.profile.categories || {})])].slice(0, 500);
  const buf = buildTemplate(req.business.profile, { lang, categories, labels: readLabels(req.query.labels, fieldsOf(req)) });
  res.set({
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="${lang === "so" ? "alaabta-template" : "products-template"}.xlsx"`
  });
  res.send(buf);
}));

/* the file → rows. Header row = the first row with at least 2 filled cells (other systems sometimes put a title above). */
function parseFile(file) {
  const name = String(file.originalname || "").toLowerCase();
  const isZip = file.buffer.subarray(0, 2).toString("latin1") === "PK";
  let rows, images = new Map();
  if (isZip) {
    try { ({ rows, images } = readXlsx(file.buffer)); } catch (e) { throw badRequest({ file: e.message === "tooBig" ? "fileTooBig" : "fileUnreadable" }); }
  } else if (/\.(csv|txt|tsv)$/.test(name) || !/\.(xlsx?|ods)$/.test(name)) {
    rows = readCsv(file.buffer.toString("utf8"));
  } else throw badRequest({ file: "fileType" });   // old .xls / .ods: save as .xlsx or .csv
  const headerAt = rows.findIndex((r) => (r || []).filter((c) => String(c ?? "").trim()).length >= 2);
  if (headerAt < 0) throw badRequest({ file: "fileEmpty" });
  const headers = rows[headerAt].map((h) => String(h ?? "").trim().slice(0, 80));
  const data = [];
  for (let i = headerAt + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (!r.some((c) => String(c ?? "").trim()) && ![...images.keys()].some((k) => k.startsWith(`${i}:`))) continue;   // empty row
    data.push({ line: i + 1, cells: headers.map((_, c) => String(r[c] ?? "").trim()), at: i });
  }
  if (!data.length) throw badRequest({ file: "fileEmpty" });
  if (data.length > MAX_ROWS) throw new HttpError(400, "validation", { file: "tooManyRows" }, { max: MAX_ROWS });
  // pictures by data row (in the Photo column, or anywhere in the row when no column is matched to Photo)
  const pictures = new Map();
  for (const [k, buf] of images) {
    const [r, c] = k.split(":").map(Number);
    const row = data.find((d) => d.at === r);
    if (!row) continue;
    if (!pictures.has(row.line)) pictures.set(row.line, new Map());
    pictures.get(row.line).set(c, buf);
  }
  return { headers, rows: data.map(({ line, cells }) => ({ line, cells })), pictures };
}

router.post("/read", requirePerm("products.edit"), fileUpload.single("file"), ah(async (req, res) => {
  if (!req.file) throw badRequest({ file: "required" });
  const { headers, rows, pictures } = parseFile(req.file);
  const fields = fieldsOf(req);
  const labels = readLabels(req.body?.labels, fields);
  const token = saveSession({ businessId: req.business.id, userId: req.user.id, fileName: text(req.file.originalname, 120), headers, rows, pictures,
    photos: new Map(), photoBytes: 0, job: null });
  res.json({
    token, fileName: text(req.file.originalname, 120), headers, rowCount: rows.length,
    sample: rows.slice(0, 5).map((r) => r.cells.map((c) => c.slice(0, 80))),
    mapping: suggestMapping(headers, fields, labels), pictures: [...pictures.values()].reduce((n, m) => n + m.size, 0)
  });
}));

/* photos chosen with the file: matched to the Photo column by file name (with or without the extension) */
router.post("/photos", requirePerm("products.edit"), photoUpload.array("photos", 40), ah(async (req, res) => {
  const s = session(req, req.body?.token);
  const skipped = [];
  for (const f of req.files || []) {
    const name = String(f.originalname || "").replace(/^.*[\\/]/, "").trim();
    const key = photoKey(name);
    if (!key) { skipped.push({ name, reason: "notImage" }); continue; }
    if (f.size > MAX_IMAGE_BYTES) { skipped.push({ name, reason: "tooBig" }); continue; }
    if (!imageType(f.buffer)) { skipped.push({ name, reason: "notImage" }); continue; }
    const before = s.photos.get(key);
    if (s.photoBytes - (before?.buf.length || 0) + f.size > MAX_PHOTO_BYTES) { skipped.push({ name, reason: "tooMany" }); continue; }
    s.photos.set(key, { name, buf: f.buffer });
    s.photoBytes += f.size - (before?.buf.length || 0);
  }
  res.json({ photos: s.photos.size, skipped });
}));

/* mapping from the app: { "<column index>": "<field key>" | "" } — a field used once, columns that exist */
function readMapping(raw, headers, fields) {
  const out = {};
  const used = new Set();
  for (const [col, key] of Object.entries(raw && typeof raw === "object" ? raw : {})) {
    const c = Number(col);
    if (!Number.isInteger(c) || c < 0 || c >= headers.length || !key) continue;
    if (!fields.some((f) => f.key === key)) continue;
    if (used.has(key)) throw badRequest({ mapping: "fieldTwice" }, "fieldTwice");
    used.add(key);
    out[c] = key;
  }
  for (const f of fields) if (f.required && !used.has(f.key)) throw new HttpError(400, "mappingMissing", { mapping: "required" }, { field: f.key });
  return out;
}

/*
 * where a row's photo comes from, in this order:
 *   1. a picture in the file (in the Photo cell, or anywhere in the row when no column is matched to Photo)
 *   2. the Photo cell: a web link (Google Drive / Dropbox share links work too) or the name of a chosen photo
 *   3. a chosen photo named after the product's barcode ("6001234567890.jpg"), SKU, or name ("Red Shampoo.jpg")
 */
function photoSource(s, row, mapping, value, product = {}) {
  const pics = s.pictures.get(row.line);
  const photoCol = Object.entries(mapping).find(([, k]) => k === "image")?.[0];
  if (pics) {
    const buf = photoCol !== undefined && pics.has(Number(photoCol)) ? pics.get(Number(photoCol)) : photoCol === undefined || !value ? [...pics.values()][0] : null;
    if (buf) return { buf };
  }
  if (value && /^https?:\/\//i.test(value)) {
    const link = shareLink(value);
    return link.bad ? { bad: link.bad } : { url: link.url, drive: link.drive };
  }
  const chosen = (v) => { const k = photoKey(String(v || "").replace(/^.*[\\/]/, "")); return k ? s.photos.get(k) : null; };
  const found = (value && chosen(value)) || chosen(product.barcode) || chosen(product.sku) || chosen(product.name);
  if (found) return { buf: found.buf, key: photoKey(found.name) };
  return value ? { missing: value } : null;
}

async function mapLimit(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

const errorOf = (err) => (err instanceof HttpError
  ? { code: err.code, errors: err.errors || null, data: err.extra || null }
  : { code: "failed", errors: null, data: null });

/*
 * Tries every row inside one transaction, each row in its own savepoint: a row with an error is rolled back alone.
 * check: the whole transaction is rolled back at the end (nothing saved; photos from web links are not downloaded).
 */
async function processRows(req, s, mapping, { save }) {
  const ctx = ctxOf(req);
  const fields = fieldsOf(req);
  const bid = req.business.id;
  const job = s.job;
  const prepared = s.rows.map((row) => {
    const { body, image, supplier } = rowToBody(row.cells, mapping, fields);
    return { row, body, image, supplier, src: photoSource(s, row, mapping, image, body), warnings: [] };
  });
  // chosen photos that no row uses (name not like any product or Photo cell): listed so they can be renamed
  const used = new Set(prepared.map((p) => p.src?.key).filter(Boolean));
  const unusedPhotos = [...s.photos].filter(([k]) => !used.has(k)).map(([, v]) => v.name);
  // photos from web links: downloaded before the transaction (6 at a time)
  if (save) {
    const links = prepared.filter((p) => p.src?.url);
    job.phase = "photos"; job.total = links.length; job.done = 0;
    await mapLimit(links, 6, async (p) => {
      try { p.src = { buf: await fetchImage(p.src.url) }; } catch (e) {
        // a Drive file that is not shared with "Anyone with the link" answers with a sign-in page
        const code = p.src.drive && ["notImage", "notFound"].includes(e.message) ? "drivePrivate" : e.message;
        p.warnings.push({ field: "image", code: `photo_${code}` }); p.src = null;
      }
      job.done++;
    });
  }
  for (const p of prepared) {
    if (p.src?.missing) { p.warnings.push({ field: "image", code: "photo_notFound", value: p.src.missing.slice(0, 80) }); p.src = null; }
    else if (p.src?.bad) { p.warnings.push({ field: "image", code: `photo_${p.src.bad}` }); p.src = null; }
    else if (p.src?.buf && (p.src.buf.length > MAX_IMAGE_BYTES || !imageType(p.src.buf))) {
      p.warnings.push({ field: "image", code: p.src.buf.length > MAX_IMAGE_BYTES ? "photo_tooBig" : "photo_notImage" }); p.src = null;
    }
  }
  job.phase = "rows"; job.total = prepared.length; job.done = 0;
  const DRY = new Error("dryRun");
  const results = [];
  let created = 0;
  const run = async (conn) => {
    results.length = 0; created = 0; job.done = 0;
    const [sups] = await conn.query("SELECT id, name FROM suppliers WHERE business_id = ?", [bid]);
    const supplierIds = new Map(sups.map((x) => [x.name.trim().toLowerCase(), x.id]));
    const groups = new Map();       // same name in several rows with a variant → one variant group
    const variantKeys = req.business.profile.variants || [];
    for (const p of prepared) {
      const out = { line: p.row.line, name: p.body.name || "", warnings: [...p.warnings] };
      await conn.query("SAVEPOINT import_row");
      try {
        const body = { ...p.body };
        if (p.supplier) {
          const key = p.supplier.toLowerCase();
          let sid = supplierIds.get(key);
          if (!sid && can(req.user, "suppliers.edit")) {
            const [r] = await conn.query("INSERT INTO suppliers (business_id, name) VALUES (?, ?)", [bid, text(p.supplier, 150)]);
            sid = r.insertId; supplierIds.set(key, sid);
          }
          if (sid) body.supplierId = sid; else out.warnings.push({ field: "supplier", code: "supplierNotFound", value: p.supplier.slice(0, 80) });
        }
        const nameKey = String(body.name || "").trim().toLowerCase();
        const hasVariant = variantKeys.some((k) => String(body[k] || "").trim());
        if (hasVariant && groups.has(nameKey)) body.variantOf = groups.get(nameKey);
        if (String(body.sellingPrice ?? "").trim() === "") throw badRequest({ sellingPrice: "required" });
        const prep = prepareProduct(ctx, body);
        const image = save && p.src?.buf ? await saveImage(conn, bid, { buffer: p.src.buf }, "product") : null;
        const id = await insertProduct(conn, ctx, prep, image, { source: "import" });
        if (hasVariant && !groups.has(nameKey)) groups.set(nameKey, id);
        await conn.query("RELEASE SAVEPOINT import_row");
        out.ok = true; out.photo = Boolean(p.src?.buf);
        created++;
      } catch (err) {
        if (err?.code === "ER_LOCK_DEADLOCK") throw err;          // the whole transaction is tried again
        await conn.query("ROLLBACK TO SAVEPOINT import_row");
        await conn.query("RELEASE SAVEPOINT import_row");
        if (!(err instanceof HttpError)) console.error("product import row failed:", err?.message);
        Object.assign(out, { ok: false }, errorOf(err));
      }
      results.push(out);
      job.done++;
    }
    if (save && created) await audit(conn, { businessId: bid, userId: req.user.id, action: "product.imported", meta: { count: created, rows: prepared.length, file: s.fileName }, ip: req.ip });
    if (!save) throw DRY;
  };
  try { await withTx(run); } catch (err) { if (err !== DRY) throw err; }
  return {
    rows: results.length, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, created: save ? created : 0,
    photos: results.filter((r) => r.ok && r.photo).length,
    links: save ? 0 : results.filter((r, i) => r.ok && prepared[i]?.src?.url).length,
    unusedPhotos: unusedPhotos.slice(0, 50), unusedCount: unusedPhotos.length,
    problems: results.filter((r) => !r.ok || r.warnings.length).slice(0, 500)
  };
}

function startJob(kind) {
  return ah(async (req, res) => {
    const s = session(req, req.body?.token);
    if (s.job?.state === "running") throw new HttpError(409, "importRunning");
    const mapping = readMapping(req.body?.mapping, s.headers, fieldsOf(req));
    s.job = { kind, state: "running", phase: "rows", done: 0, total: s.rows.length, result: null, error: null };
    s.at = Date.now();
    const job = s.job;
    processRows(req, s, mapping, { save: kind === "run" })
      .then((result) => { job.result = result; job.state = "done"; if (kind === "run") s.finished = true; })
      .catch((err) => { console.error("product import failed:", err?.message); job.error = errorOf(err); job.state = "failed"; });
    res.status(202).json({ job: { kind, state: "running" } });
  });
}
router.post("/check", requirePerm("products.edit"), startJob("check"));
router.post("/run", requirePerm("products.edit"), ah(async (req, res, next) => {
  const s = session(req, req.body?.token);
  if (s.finished) throw new HttpError(409, "importDone");     // the same file is not saved twice
  next();
}), startJob("run"));

router.get("/status", requirePerm("products.edit"), ah(async (req, res) => {
  const s = session(req, req.query.token);
  s.at = Date.now();
  const j = s.job;
  res.json({ job: j ? { kind: j.kind, state: j.state, phase: j.phase, done: j.done, total: j.total, result: j.result, error: j.error } : null });
}));

router.delete("/", requirePerm("products.edit"), ah(async (req, res) => {
  const s = getSession(req.query.token, req.business.id, req.user.id);
  if (s && s.job?.state !== "running") dropSession(req.query.token);
  res.json({ ok: true });
}));

export default router;
