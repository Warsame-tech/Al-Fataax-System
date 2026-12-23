import zlib from "node:zlib";

/*
 * Small Excel (.xlsx) reader and writer — no outside library.
 * An .xlsx file is a ZIP of XML files. We read: the first worksheet (or the one named "Products"), shared strings,
 * and pictures (floating pictures anchored to a cell, and Excel 365 "Place in cell" pictures).
 * We write: one or more sheets with a bold header row, column widths, a frozen header, text-formatted columns,
 * and drop-down lists (data validation).
 */

/* ---------------- ZIP ---------------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

export function zip(files) {   // files: [{ name, data: Buffer|string }]
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, "utf8");
    const comp = zlib.deflateRawSync(data);
    const name = Buffer.from(f.name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const MAX_UNZIPPED = 200 * 1024 * 1024;   // a "zip bomb" stops here
export function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("notZip");
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const out = new Map();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("badZip");
    const method = buf.readUInt16LE(p + 10), compSize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), localAt = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    total += size;
    if (total > MAX_UNZIPPED) throw new Error("tooBig");
    const start = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    const raw = buf.subarray(start, start + compSize);
    out.set(name, method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) + 1024 }) : null);
  }
  return out;
}

/* ---------------- XML helpers ---------------- */
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const unesc = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, "&");
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? unesc(m[1]) : null; };
const colName = (i) => { let s = ""; i += 1; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const colIndex = (ref) => { const letters = ref.match(/^[A-Z]+/)[0]; let n = 0; for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
const resolve = (base, target) => {   // "xl/worksheets/sheet1.xml" + "../drawings/drawing1.xml"
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const seg of target.split("/")) { if (seg === "..") parts.pop(); else if (seg !== ".") parts.push(seg); }
  return parts.join("/");
};
const relsOf = (files, path) => {
  const relPath = path.replace(/([^/]+)$/, "_rels/$1.rels");
  const xml = files.get(relPath)?.toString("utf8") || "";
  const map = new Map();
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) map.set(attr(m[0], "Id"), { target: resolve(path, attr(m[0], "Target") || ""), type: attr(m[0], "Type") || "" });
  return map;
};

/* ---------------- read ---------------- */
/**
 * Reads an .xlsx buffer → { sheet, rows: [[text…]…], images: Map("row:col" → Buffer) } (row / col 0-based, row 0 = header).
 * prefer: sheet name to use when present (else the first sheet).
 */
export function readXlsx(buf, { prefer = "Products" } = {}) {
  const files = unzip(buf);
  const wbPath = "xl/workbook.xml";
  const wb = files.get(wbPath)?.toString("utf8");
  if (!wb) throw new Error("notXlsx");
  const wbRels = relsOf(files, wbPath);
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: attr(m[0], "name"), rid: attr(m[0], "r:id") }));
  const chosen = sheets.find((s) => s.name?.toLowerCase() === prefer.toLowerCase()) || sheets[0];
  if (!chosen) throw new Error("noSheet");
  const sheetPath = wbRels.get(chosen.rid)?.target;
  const xml = files.get(sheetPath)?.toString("utf8");
  if (!xml) throw new Error("noSheet");

  const shared = [];
  const ss = files.get("xl/sharedStrings.xml")?.toString("utf8") || "";
  for (const si of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push([...si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => unesc(t[1])).join(""));

  const rows = [];
  const cellImages = new Map();          // "row:col" → value-metadata index (Place in cell pictures)
  for (const r of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNo = Number(attr(r[0].slice(0, r[0].indexOf(">") + 1), "r")) - 1;
    if (!(rowNo >= 0) || rowNo > 100000) continue;
    const cells = [];
    for (const c of (r[1] || "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const head = `<c${c[1]}>`;
      const ref = attr(head, "r");
      if (!ref) continue;
      const col = colIndex(ref);
      if (col > 200) continue;
      const type = attr(head, "t");
      const body = c[2] || "";
      const vm = attr(head, "vm");
      if (vm) cellImages.set(`${rowNo}:${col}`, Number(vm));
      let v = "";
      if (type === "s") v = shared[Number((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1])] ?? "";
      else if (type === "inlineStr") v = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => unesc(t[1])).join("");
      else if (type === "b") v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] === "1" ? "TRUE" : "FALSE";
      else if (type === "e") v = "";
      else v = unesc((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] ?? "");
      cells[col] = v;
    }
    rows[rowNo] = Array.from(cells, (x) => x ?? "");
  }
  const table = Array.from(rows, (r) => r || []);

  const images = new Map();
  // floating pictures (Insert → Pictures → Place over cells): anchored by their top-left cell
  const sheetRels = relsOf(files, sheetPath);
  for (const [, rel] of sheetRels) {
    if (!rel.type.endsWith("/drawing")) continue;
    const dxml = files.get(rel.target)?.toString("utf8") || "";
    const dRels = relsOf(files, rel.target);
    for (const a of dxml.matchAll(/<xdr:(?:twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/xdr:(?:twoCellAnchor|oneCellAnchor)>/g)) {
      const from = a[0].match(/<xdr:from>[\s\S]*?<xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/);
      const embed = a[0].match(/<a:blip\b[^>]*r:embed="([^"]+)"/);
      if (!from || !embed) continue;
      const media = files.get(dRels.get(embed[1])?.target);
      if (media) images.set(`${Number(from[2])}:${Number(from[1])}`, media);
    }
  }
  // Excel 365 "Place in cell" pictures: cell vm → metadata → rich value → image relationship
  if (cellImages.size && files.has("xl/metadata.xml")) {
    try {
      const meta = files.get("xl/metadata.xml").toString("utf8");
      const rvbs = [...meta.matchAll(/<xlrd:rvb\b[^>]*i="(\d+)"/g)].map((m) => Number(m[1]));
      const vmBlock = (meta.match(/<valueMetadata\b[\s\S]*?<\/valueMetadata>/) || [""])[0];
      const vmRc = [...vmBlock.matchAll(/<bk>\s*<rc\b[^>]*v="(\d+)"/g)].map((m) => Number(m[1]));
      const rvXml = files.get("xl/richData/rdrichvalue.xml")?.toString("utf8") || "";
      const rvs = [...rvXml.matchAll(/<rv\b[^>]*>([\s\S]*?)<\/rv>/g)].map((m) => [...m[1].matchAll(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/g)].map((v) => v[1]));
      const relXml = files.get("xl/richData/richValueRel.xml")?.toString("utf8") || "";
      const relIds = [...relXml.matchAll(/<rel\b[^>]*r:id="([^"]+)"/g)].map((m) => m[1]);
      const relMap = relsOf(files, "xl/richData/richValueRel.xml");
      for (const [key, vm] of cellImages) {
        const rv = rvs[rvbs[vmRc[vm - 1]]];
        const media = rv && files.get(relMap.get(relIds[Number(rv[0])])?.target);
        if (media && !images.has(key)) images.set(key, media);
      }
    } catch { /* an unusual workbook: pictures in cells are skipped, the rest is read */ }
  }
  return { sheet: chosen.name, rows: table, images };
}

/* CSV / TSV text → rows (quotes, commas or semicolons or tabs, BOM) */
export function readCsv(text) {
  const s = String(text).replace(/^﻿/, "");
  // the delimiter used most on the first lines (a title line above the headers has none)
  const first = s.split(/\r?\n/).filter((l) => l.trim()).slice(0, 10).join("\n");
  const counts = [",", ";", "\t"].map((d) => [d, first.split(d).length]);
  const delim = counts.sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && s[i + 1] === "\n") i++; row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += ch;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

/* ---------------- write ---------------- */
/**
 * sheets: [{ name, columns: [{ header, width, text?, list?: [..] | "Lists!$A$2:$A$50", required? }], rows: [[…]], note? }]
 * The first sheet gets the frozen header; columns with `list` get a drop-down for 1000 rows; `text` columns keep
 * long numbers (barcodes) as text.
 * look: "import" (product import template) — dark centred header 36 pt high, rows 78 pt (room for a picture), filters;
 * money columns use opts.money as their number format.
 */
export function writeXlsx(sheets, opts = {}) {
  const files = [];
  const sheetXml = (sh) => {
    const imp = sh.look === "import";
    const cols = sh.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 18}" customWidth="1"${c.text ? ' style="3"' : c.money ? ' style="6"' : ""}/>`).join("");
    const head = `<row r="1" ht="${imp ? 36 : 22}" customHeight="1">${sh.columns.map((c, i) => `<c r="${colName(i)}1" t="inlineStr" s="${imp ? 5 : c.required ? 2 : 1}"><is><t>${esc(c.header)}</t></is></c>`).join("")}</row>`;
    const body = (sh.rows || []).map((r, ri) => `<row r="${ri + 2}">${r.map((v, ci) => (v === "" || v == null ? "" : typeof v === "number"
      ? `<c r="${colName(ci)}${ri + 2}"${sh.columns[ci]?.money ? ' s="6"' : ""}><v>${v}</v></c>`
      : `<c r="${colName(ci)}${ri + 2}" t="inlineStr"${sh.columns[ci]?.text ? ' s="3"' : sh.wrap ? ' s="4"' : ""}><is><t xml:space="preserve">${esc(v)}</t></is></c>`)).join("")}</row>`).join("");
    const lists = sh.columns.map((c, i) => (c.list ? { c, i } : null)).filter(Boolean);
    const dv = lists.length ? `<dataValidations count="${lists.length}">${lists.map(({ c, i }) => {
      const f = Array.isArray(c.list) ? `"${c.list.map((x) => String(x).replace(/"/g, "")).join(",")}"` : c.list;
      return `<dataValidation type="list" allowBlank="1" showErrorMessage="${c.strict ? 1 : 0}" sqref="${colName(i)}2:${colName(i)}1001"><formula1>${esc(f)}</formula1></dataValidation>`;
    }).join("")}</dataValidations>` : "";
    const pane = sh.freeze ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${pane}<sheetFormatPr defaultRowHeight="${imp ? 78 : 18}"${imp ? ' customHeight="1"' : ""}/><cols>${cols}</cols><sheetData>${head}${body}</sheetData>${imp ? `<autoFilter ref="A1:${colName(sh.columns.length - 1)}1"/>` : ""}${dv}</worksheet>`;
  };
  sheets.forEach((sh, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(sh) }));
  files.push({ name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>` });
  files.push({ name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` });
  const filters = sheets.map((s, i) => (s.look === "import" ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${esc(s.name).replace(/'/g, "''")}'!$A$1:${colName(s.columns.length - 1)}$1</definedName>` : "")).join("");
  files.push({ name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>${filters ? `<definedNames>${filters}</definedNames>` : ""}</workbook>` });
  files.push({ name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` });
  // styles: 0 normal · 1 header · 2 required header (orange) · 3 text format (@) · 4 wrapped text
  //         5 import header (dark blue, white bold, centred, wrapped) · 6 money (opts.money)
  files.push({ name: "xl/styles.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="${esc(opts.money || "#,##0.00")}"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF0B0D3D"/><name val="Calibri"/></font></fonts><fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B0D3D"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFF8A3D"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF17365D"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf><xf numFmtId="0" fontId="1" fillId="4" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` });
  return zip(files);
}
