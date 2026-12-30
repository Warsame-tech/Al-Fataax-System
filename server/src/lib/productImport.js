import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { writeXlsx } from "./xlsx.js";
import { YARD } from "./rolls.js";
import { MAX_IMAGE_BYTES, imageType } from "./files.js";

/*
 * Product import (Products → Import & export): the fields a business can import (they follow the business type,
 * like the product form), the Excel template, matching another system's column names to ours, the uploaded files
 * kept for a short while between the steps, and photos from web links (downloaded safely).
 */

const UNITS = ["pcs", "bottle", "box", "pack", "carton", "kg", "g", "liter", "ml", "meter", "yard", "roll", "pair", "dozen"];
const YES_NO = { en: ["Yes", "No"], so: ["Haa", "Maya"] };

/* label per language + other names the column may have in files from other systems (lower case, no spaces / signs) */
const F = (key, en, so, aliases = [], extra = {}) => ({ key, en, so, aliases, ...extra });
const COMMON = [
  F("name", "Product name", "Magaca alaabta", ["name", "product", "productname", "item", "itemname", "title", "description1", "magaca"], { required: true, width: 30 }),
  F("sku", "SKU", "SKU", ["sku", "code", "itemcode", "productcode", "ref", "reference", "article", "articleno"], { text: true }),
  F("barcode", "Barcode", "Barcode", ["barcode", "ean", "upc", "gtin", "ean13", "barcodeno", "productbarcode", "itembarcode"], { text: true, width: 18 }),
  F("category", "Category", "Qaybta", ["category", "categoryname", "group", "department", "family", "qaybta", "productcategory", "qaybtaalaabta"]),
  F("subcategory", "Subcategory", "Qayb-hoosaad", ["subcategory", "subgroup", "subcat", "productsubcategory", "qaybhoosaadkaalaabta"], { hidden: "subcategory" }),
  F("brand", "Brand", "Summadda", ["brand", "brandname", "make", "manufacturerbrand", "summadda"]),
  F("description", "Description", "Sharaxaad", ["description", "details", "longdescription", "notesdescription", "sharaxaad"], { width: 34, hidden: "description" }),
  F("unit", "Unit", "Halbeegga", ["unit", "uom", "unitofmeasure", "measure", "halbeeg"], { list: "units" }),
  F("costPrice", "Cost price", "Qiimaha iibsiga", ["cost", "costprice", "purchaseprice", "buyprice", "buyingprice", "unitcost", "purchasecost", "qiimahaiibsiga", "productcostprice", "productcost"], { number: true }),
  F("sellingPrice", "Retail price", "Qiimaha tafaariiqda", ["price", "sellingprice", "saleprice", "retailprice", "unitprice", "sellprice", "rrp", "qiimaha", "productsellingprice", "productprice", "qiimahaiibka"], { required: true, number: true }),
  F("wholesalePrice", "Wholesale price", "Qiimaha jumladda", ["wholesale", "wholesaleprice", "tradeprice", "bulkprice"], { number: true }),
  F("minPrice", "Minimum selling price", "Qiimaha ugu hooseeya", ["minprice", "minimumprice", "minsellingprice", "floorprice", "lowestprice"], { number: true }),
  F("minStock", "Low stock alert", "Digniinta kayd yar", ["minstock", "reorderlevel", "reorderpoint", "lowstock", "alertlevel", "minimumstock", "safetystock"], { number: true }),
  F("openingStock", "Opening stock", "Kaydka furitaanka", ["stock", "qty", "quantity", "onhand", "quantityonhand", "instock", "openingstock", "currentstock", "stockqty", "kayd", "productopeningquantity", "openingquantity", "productquantity", "productstock", "tiradafuritaanka"], { number: true }),
  F("status", "Status", "Xaaladda", ["status", "active", "isactive", "enabled", "xaaladda"], { list: "status" }),
  F("image", "Photo", "Sawirka", ["image", "photo", "picture", "imageurl", "photourl", "img", "imagelink", "thumbnail", "sawir", "sawirka", "productimage", "productphoto", "productpicture", "sawirkaalaabta"], { width: 24 })
];
const VARIANT = {
  size: F("size", "Size", "Cabbirka", ["size", "volume", "weight", "capacity", "cabbir"]),
  shade: F("shade", "Shade / colour", "Midabka", ["shade", "color", "colour", "midab"]),
  fragrance: F("fragrance", "Fragrance", "Udgoon", ["fragrance", "scent", "flavour", "flavor"]),
  formula: F("formula", "Formula", "Nooca", ["formula", "type", "variant"]),
  packSize: F("packSize", "Pack size", "Cabbirka xirmada", ["packsize", "pack", "packing"])
};
const FASHION_LABELS = { shade: ["Colour", "Midabka"], formula: ["Fabric type", "Nooca maradda"], packSize: ["Width", "Ballaca"] };
const MEDICINE = [
  F("genericName", "Generic name", "Magaca guud", ["genericname", "generic", "activeingredient", "inn"]),
  F("dosageForm", "Dosage form", "Qaabka daawada", ["dosageform", "form", "dosage"]),
  F("manufacturer", "Manufacturer", "Shirkadda samaysay", ["manufacturer", "maker", "producer", "company"]),
  F("supplier", "Supplier", "Alaab-qeybiyaha", ["supplier", "vendor", "suppliername", "vendorname"]),
  F("rxRequired", "Prescription needed", "Warqad dhakhtar", ["rx", "prescription", "rxrequired", "prescriptiononly"], { list: "yesno" }),
  F("storageInstructions", "Storage", "Kaydinta", ["storage", "storageinstructions", "keep"])
];
const ELECTRONICS = [
  F("productType", "Product type", "Nooca alaabta", ["producttype", "type", "itemtype"]),
  F("modelNumber", "Model number", "Lambarka moodeelka", ["model", "modelnumber", "modelno"]),
  F("manufacturer", "Manufacturer", "Shirkadda samaysay", ["manufacturer", "maker", "producer"]),
  F("supplier", "Supplier", "Alaab-qeybiyaha", ["supplier", "vendor", "suppliername", "vendorname"]),
  F("tracking", "Tracking", "Raadraaca", ["tracking", "serialtracking", "trackby"], { list: "tracking" }),
  F("warrantyMonths", "Warranty (months)", "Dammaanad (bilo)", ["warranty", "warrantymonths", "guarantee"], { number: true }),
  F("warrantyProvider", "Warranty provider", "Bixiyaha dammaanadda", ["warrantyprovider"]),
  F("warrantyTerms", "Warranty terms", "Shuruudaha dammaanadda", ["warrantyterms", "guaranteeterms"]),
  F("countryOfOrigin", "Country of origin", "Dalka laga keenay", ["country", "countryoforigin", "origin", "madein"]),
  F("notes", "Notes", "Qoraal", ["notes", "remarks", "comment", "comments"])
];
const FASHION = [
  F("modelNumber", "Model / style", "Moodeelka", ["model", "style", "modelnumber", "styleno", "stylecode"]),
  F("collection", "Collection", "Ururinta", ["collection"]),
  F("season", "Season", "Xilliga", ["season"])
];
const JEWELRY = [
  F("metal", "Metal", "Macdanta", ["metal", "material"]),
  F("purity", "Purity / karat", "Saafinimada", ["purity", "karat", "carat", "kt"]),
  F("grossWeight", "Gross weight (g)", "Miisaanka guud (g)", ["grossweight", "weight", "gross"], { number: true }),
  F("stoneWeight", "Stone weight (g)", "Miisaanka dhagaxa (g)", ["stoneweight", "stones"], { number: true }),
  F("pricingMode", "Price by", "Qiimeynta", ["pricingmode", "priceby"], { list: "pricing" }),
  F("makingCharge", "Making charge", "Kharashka samaynta", ["makingcharge", "making", "labour", "labor"], { number: true }),
  F("makingType", "Making charge type", "Nooca kharashka", ["makingtype"], { list: "making" }),
  F("extraCharge", "Extra charge", "Kharash dheeri ah", ["extracharge", "extra"], { number: true }),
  F("costPerGram", "Cost per gram", "Qiimaha garaamkii", ["costpergram", "costgram"], { number: true }),
  F("uniqueItem", "One-of-a-kind", "Shay keli ah", ["unique", "uniqueitem", "oneofakind"], { list: "yesno" })
];
const FABRIC = [
  F("modelNumber", "Quality / grade", "Tayada", ["quality", "grade", "qualitygrade", "modelnumber"]),
  F("genericName", "Composition", "Halabuurka", ["composition", "material", "content", "fibre", "fiber"]),
  F("supplier", "Supplier", "Alaab-qeybiyaha", ["supplier", "vendor", "suppliername"]),
  F("soldFromRolls", "Sold from rolls (per yard)", "Laga iibiyo duub (yaardkiiba)", ["rolls", "soldfromrolls", "roll", "laga iibiyo duub"], { list: "yesno" }),
  F("shadeCode", "Shade code", "Koodhka midabka", ["shadecode", "colorcode", "colourcode"]),
  F("gsm", "GSM", "GSM", ["gsm", "weightgsm"], { number: true })
];
const FOOD = [
  F("itemKind", "Item kind", "Nooca shayga", ["itemkind", "kind", "itemtype"], { list: "kinds" }),
  F("station", "Kitchen station", "Qaybta jikada", ["station", "kitchen", "printer"])
];

/** the fields this business can import, in template order */
export function importFields(profile) {
  const list = [];
  const add = (f) => { if (!list.some((x) => x.key === f.key) && !(f.hidden && profile.hiddenFields?.includes(f.hidden))) list.push(f); };
  COMMON.slice(0, 6).forEach(add);
  for (const v of profile.variants || []) {
    const f = VARIANT[v]; if (!f) continue;
    const label = profile.fashion && FASHION_LABELS[v];
    add(label ? { ...f, en: label[0], so: label[1] } : f);
  }
  if (profile.medicine) MEDICINE.forEach(add);
  if (profile.electronics) ELECTRONICS.forEach(add);
  if (profile.fashion && !profile.fabric) FASHION.forEach(add);
  if (profile.jewelry) JEWELRY.forEach(add);
  if (profile.fabric) FABRIC.forEach(add);
  if (profile.itemKinds) FOOD.forEach(add);
  COMMON.slice(6).forEach(add);
  return list;
}

const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
/** column headers → { columnIndex: fieldKey } (exact template headers first, then other names) */
export function suggestMapping(headers, fields, labels = {}) {
  const map = {}, used = new Set();
  const pass = (test) => headers.forEach((h, i) => {
    if (map[i] !== undefined) return;
    const n = norm(h);
    if (!n) return;
    const f = fields.find((x) => !used.has(x.key) && test(x, n));
    if (f) { map[i] = f.key; used.add(f.key); }
  });
  pass((f, n) => n === norm(labels[f.key]) || n === norm(f.en) || n === norm(f.so) || n === norm(f.key));
  pass((f, n) => f.aliases.includes(n) || f.aliases.some((a) => n === a + "usd" || n.replace(/(usd|sos|eur|kes|etb|aed)$/, "") === a));
  headers.forEach((h, i) => {
    if (map[i] !== undefined) return;
    const n = norm(h);
    if (n.length <= 3) return;
    let best = null, len = 0;
    for (const f of fields) {
      if (used.has(f.key)) continue;
      for (const a of f.aliases) if (a.length > 3 && a.length > len && (n.includes(a) || a.includes(n))) { best = f; len = a.length; }
    }
    if (best) { map[i] = best.key; used.add(best.key); }
  });
  return map;
}

/* values in cells → what the product form sends */
const YES = new Set(["yes", "y", "true", "1", "haa", "x", "✓"]);
export const yesNo = (v) => YES.has(String(v || "").trim().toLowerCase());
export const cleanNumber = (v) => {
  const s = String(v ?? "").trim();
  if (!s) return "";
  const t = s.replace(/[^\d.,-]/g, "");
  // "1.250,50" (comma decimals) → 1250.50 ; "1,250.50" → 1250.50
  if (/,\d{1,2}$/.test(t) && t.includes(".")) return t.replace(/\./g, "").replace(",", ".");
  if (/^\d+,\d{1,2}$/.test(t)) return t.replace(",", ".");
  return t.replace(/,/g, "");
};

/*
 * Opening stock of a fabric sold from rolls (yards), rolls separated by ";":
 *   "50" one roll of 50 yd · "3x40" three rolls of 40 yd · "SILK-01:50; SILK-02:45" (older files) two rolls, the IDs are not kept
 * A part that can't be read becomes a roll without a length, so the row is refused instead of guessed.
 */
export function readRollCell(raw) {
  const rolls = [];
  for (const part of String(raw || "").split(/[;\n]|,(?=[^,;:]*:)/).map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^(?:(.{1,40}?)\s*:\s*)?(?:(\d{1,3})\s*[x×*]\s*)?(\d+(?:[.,]\d+)?)\s*(?:yd|yds|yard|yards|yaard)?$/i);
    const n = m?.[2] ? Number(m[2]) : 1;
    if (!m || n < 1 || rolls.length + n > 200 || (m[1] && m[2])) { rolls.push({ code: part.slice(0, 40), verified: 0 }); continue; }
    for (let i = 0; i < n; i++) rolls.push({ code: "", verified: m[3].replace(",", ".") });
  }
  return rolls;
}

/** one row of the file → { body (product form fields), image, supplier, soldFromRolls } */
export function rowToBody(row, mapping, fields) {
  const body = { costPrice: "" }, extra = { image: "", supplier: "" };   // no cost column: cost 0 (as an empty box on the form)
  for (const [col, key] of Object.entries(mapping)) {
    if (!key) continue;
    const f = fields.find((x) => x.key === key);
    if (!f) continue;
    const raw = String(row[Number(col)] ?? "").trim();
    if (key === "image") { extra.image = raw; continue; }
    if (key === "supplier") { extra.supplier = raw; continue; }
    if (key === "soldFromRolls") { extra.soldFromRolls = yesNo(raw); continue; }
    if (key === "status") { body.isActive = !/^(archived|inactive|no|false|0|off|la kaydiyay|maya)$/i.test(raw); continue; }
    if (f.list === "yesno") { body[key] = yesNo(raw) ? "true" : "false"; continue; }
    if (key === "pricingMode") { body[key] = /weight|miisaan/i.test(raw) ? "weight" : "fixed"; continue; }
    if (key === "makingType") { body[key] = /fixed|go'an|goan/i.test(raw) ? "fixed" : "per_gram"; continue; }
    if (key === "tracking") { const t = norm(raw); body[key] = t.includes("serial") && t.includes("imei") ? "serial_imei" : t.includes("imei") ? "imei" : t.includes("serial") ? "serial" : "qty"; continue; }
    if (key === "itemKind") { body[key] = norm(raw) || undefined; continue; }
    if (key === "unit") { const u = raw.toLowerCase(); body[key] = UNITS.find((x) => x === u) || { pieces: "pcs", piece: "pcs", pc: "pcs", each: "pcs", ea: "pcs", unit: "pcs", units: "pcs", l: "liter", litre: "liter", lt: "liter", kgs: "kg", grams: "g", gram: "g", m: "meter", metre: "meter", bottles: "bottle", boxes: "box", packs: "pack", cartons: "carton", pairs: "pair", rolls: "roll", yards: "yard", yd: "yard" }[u] || u; continue; }
    body[key] = f.number ? cleanNumber(raw) : raw;
  }
  if (extra.soldFromRolls) {
    const openCol = Object.entries(mapping).find(([, k]) => k === "openingStock")?.[0];
    const cell = openCol === undefined ? "" : String(row[Number(openCol)] ?? "").trim();
    delete body.openingStock;
    if (cell && !/^0+([.,]0+)?$/.test(cell)) body.opening = { rolls: readRollCell(cell), lengthUnit: "yard" };
    // fabric rolls: the file is in yards (prices per yard, stock alert in yards); the product keeps meters, as the form does
    const conv = (k, f) => { if (body[k] !== undefined && body[k] !== "" && Number.isFinite(Number(body[k]))) body[k] = String(Math.round(f(Number(body[k])) * 10000) / 10000); };
    if (body.sellingPrice) body.yardPrice = body.sellingPrice;
    if (body.wholesalePrice) body.wholesaleYardPrice = body.wholesalePrice;
    for (const k of ["costPrice", "sellingPrice", "wholesalePrice", "minPrice"]) conv(k, (v) => v / Number(YARD));
    conv("minStock", (v) => v * Number(YARD));
    body.tracking = "roll"; body.unit = "meter";
  }
  return { body, ...extra };
}

/* the business's own words for some fields (sent by the app, e.g. "Strength" for size in a pharmacy) */
export function readLabels(raw, fields) {
  let o = raw;
  if (typeof raw === "string") { try { o = JSON.parse(raw); } catch { o = {}; } }
  const out = {};
  if (!o || typeof o !== "object") return out;
  for (const f of fields) { const v = typeof o[f.key] === "string" ? o[f.key].replace(/[\u0000-\u001f]/g, "").trim().slice(0, 60) : ""; if (v) out[f.key] = v; }
  return out;
}

/* ---------------- the template ---------------- */
export function buildTemplate(profile, { lang = "en", categories = [], units = null, labels = {} } = {}) {
  const L = lang === "so" ? "so" : "en";
  const fields = importFields(profile);
  const lists = {
    units: units || profile.units || UNITS, yesno: YES_NO[L], status: L === "so" ? ["Firfircoon", "La kaydiyay"] : ["Active", "Archived"],
    tracking: ["Quantity", "Serial", "IMEI", "Serial + IMEI"], pricing: L === "so" ? ["Go'an", "Miisaan"] : ["Fixed", "By weight"],
    making: L === "so" ? ["Garaamkii", "Go'an"] : ["Per gram", "Fixed"], kinds: profile.itemKinds || []
  };
  const columns = fields.map((f) => { const header = labels[f.key] || f[L]; return { header, width: f.width || (header.length > 16 ? header.length + 4 : 18), text: f.text, required: f.required,
    list: f.list ? lists[f.list] : f.key === "category" && categories.length ? `Lists!$A$2:$A${categories.length + 1}` : undefined }; });
  const help = L === "so" ? [
    ["Sida loo buuxiyo"],
    ["1. Ku qor alaab kasta hal saf (row) xaashida \"Products\". Ha beddelin magacyada tiirarka (safka 1aad)."],
    ["2. Tiirarka oranjiga ah waa qasab: Magaca alaabta iyo Qiimaha tafaariiqda. Kuwa kale waa ikhtiyaari."],
    ["3. Sawirka: geli sawir unugga (Insert → Pictures → Place in Cell), ama qor link (https://…, link Google Drive oo la wadaagay \"Anyone with the link\" waa shaqeynayaa), ama magaca faylka sawirka oo aad la soo dooran doonto marka aad soo dejinayso."],
    ["   Sida ugu fudud: sawir kasta u bixi barcode-ka alaabtiisa (tusaale \"737730.jpg\" alaabta barcode-keedu yahay 737730) ama magaceeda (\"Shampoo Cas.jpg\"), tiirka Sawirka banaan u daa, kadibna marka aad soo dejinayso dooro dhammaan sawirrada. Si toos ah ayay isugu xirmayaan."],
    ["4. Kaydka furitaanka: tirada aad hadda haysato (ikhtiyaari)."],
    ...(profile.fabric ? [["   Dharka duubka laga iibiyo: qor tirada duubabka x yaardka duub kasta. Tusaale: 3x50 waa saddex duub oo mid kasta 50 yaard yahay. Haddii aad qorto 50 oo keliya, waa hal duub oo 50 yaard ah."]] : []),
    ["5. Qaybaha iyo summadaha cusub si toos ah ayaa loo abuurayaa."],
    ["6. Kaydi faylka (.xlsx), kadibna Alaabta → Soo dejin & dhoofin → Soo deji alaab."]
  ] : [
    ["How to fill this template"],
    ["1. One product per row on the \"Products\" sheet. Do not change the column names (row 1)."],
    ["2. Orange columns are required: Product name and Retail price. All others are optional."],
    ["3. Photo: put a picture in the cell (Insert → Pictures → Place in Cell), or a web link (https://…; a Google Drive link shared as \"Anyone with the link\" works), or the file name of a photo you will choose when importing."],
    ["   Easiest: name each photo after its product's barcode (for example \"737730.jpg\" for the product with barcode 737730) or its name (\"Red Shampoo.jpg\"), leave the Photo column empty, and choose all the photos when importing. They are matched automatically."],
    ["4. Opening stock: the quantity you have now (optional)."],
    ...(profile.fabric ? [["   Fabrics sold from rolls: write the number of rolls x the yards in each roll. Example: 3x50 means three rolls of 50 yards. Only 50 means one roll of 50 yards."]] : []),
    ["5. New categories and brands are created automatically."],
    ["6. Save the file (.xlsx), then Products → Import & export → Import products."]
  ];
  const sheets = [
    { name: "Products", columns, rows: [], freeze: true },
    { name: L === "so" ? "Tilmaamo" : "Instructions", columns: [{ header: help[0][0], width: 120 }], rows: help.slice(1), wrap: true }
  ];
  if (categories.length) sheets.push({ name: "Lists", columns: [{ header: L === "so" ? "Qaybaha" : "Categories", width: 30 }], rows: categories.map((c) => [c]) });
  return writeXlsx(sheets);
}

/* ---------------- files kept between the steps (30 minutes, in memory) ---------------- */
const SESSIONS = new Map();
const TTL = 30 * 60 * 1000;
function sweep() { const now = Date.now(); for (const [k, s] of SESSIONS) if (now - s.at > TTL) SESSIONS.delete(k); }
export function saveSession(data) {
  sweep();
  // one open import per user
  for (const [k, s] of SESSIONS) if (s.businessId === data.businessId && s.userId === data.userId) SESSIONS.delete(k);
  const token = crypto.randomBytes(18).toString("hex");
  SESSIONS.set(token, { ...data, at: Date.now() });
  return token;
}
export function getSession(token, businessId, userId) {
  sweep();
  const s = SESSIONS.get(String(token || ""));
  return s && s.businessId === businessId && s.userId === userId ? s : null;
}
export const dropSession = (token) => SESSIONS.delete(String(token || ""));

/* ---------------- chosen photos: matched by name ---------------- */
/**
 * the part of a photo's name (or a product's name) used for matching: no picture extension, no case, no
 * punctuation or spacing — "Red-Shampoo.JPG", "red_shampoo.png" and the product "Red Shampoo" all give "red shampoo".
 * (A dot in a product name like "Shampoo 2.5L" is kept apart from the extension.)
 */
export function photoKey(v) {
  return String(v || "").normalize("NFKC").trim()
    .replace(/\.(jpe?g|jfif|png|webp|gif|bmp|heic|heif|avif|tiff?)$/i, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * share links of photo services turned into the photo itself:
 *   Google Drive  drive.google.com/file/d/<id>/view · open?id=<id> · uc?id=<id>  → the file's download address
 *   Dropbox       ?dl=0 → ?raw=1
 * A Drive folder link holds many photos and cannot be used for one product: { bad: "driveFolder" }.
 */
export function shareLink(value) {
  let u;
  try { u = new URL(String(value).trim()); } catch { return { url: value }; }
  const host = u.hostname.toLowerCase();
  if (host === "drive.google.com" || host === "docs.google.com") {
    if (/\/folders\//.test(u.pathname) || u.pathname.startsWith("/drive/")) return { bad: "driveFolder" };
    const id = u.pathname.match(/\/(?:file\/)?d\/([\w-]{10,})/)?.[1] || u.searchParams.get("id");
    if (id && /^[\w-]{10,}$/.test(id)) return { url: `https://drive.google.com/uc?export=download&id=${id}`, drive: true };
    return { url: u.toString(), drive: true };
  }
  if (host === "www.dropbox.com" || host === "dropbox.com") {
    u.searchParams.delete("dl"); u.searchParams.set("raw", "1");
    return { url: u.toString() };
  }
  return { url: u.toString() };
}

/* ---------------- photos from web links ---------------- */
/* only public addresses: no localhost, private networks, link-local / metadata addresses */
function publicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224 || (a === 198 && (b === 18 || b === 19)));
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return publicIp(v.slice(7));
  return !(v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff"));
}
/* Node asks with { all: true } (it tries IPv4 and IPv6) and then expects a list back; every address must be public */
function safeLookup(host, opts, cb) {
  const all = Boolean(opts?.all);
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some((a) => !publicIp(a.address))) return cb(Object.assign(new Error("blockedAddress"), { code: "blockedAddress" }));
    if (all) cb(null, list); else cb(null, list[0].address, list[0].family);
  });
}
/** downloads one image (http/https, public address, ≤ 2 MB, PNG/JPG/WEBP); follows up to 3 redirects. Returns a Buffer or throws. */
export function fetchImage(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error("badLink")); }
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return reject(new Error("badLink"));
    if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) return reject(new Error("badLink"));
    // an address written as numbers is not looked up (safeLookup is not called): checked here
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && !publicIp(host)) return reject(new Error("blockedAddress"));
    if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) return reject(new Error("blockedAddress"));
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: 10000, headers: { "User-Agent": "Faatix-Import/1.0", Accept: "image/*" } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return fetchImage(new URL(res.headers.location, u).toString(), redirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("notFound")); }
      if (Number(res.headers["content-length"]) > MAX_IMAGE_BYTES) { res.destroy(); return reject(new Error("tooBig")); }
      const chunks = []; let size = 0;
      res.on("data", (c) => { size += c.length; if (size > MAX_IMAGE_BYTES) { res.destroy(); reject(new Error("tooBig")); } else chunks.push(c); });
      res.on("end", () => { const buf = Buffer.concat(chunks); return imageType(buf) ? resolve(buf) : reject(new Error("notImage")); });
      res.on("error", () => reject(new Error("failed")));
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    req.on("error", (e) => reject(new Error(e.code === "blockedAddress" ? "blockedAddress" : "failed")));
  });
}
