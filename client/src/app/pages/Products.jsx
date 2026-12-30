import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import Icon from "../../components/Icon.jsx";
import { useLanguage } from "../../i18n/LanguageContext.jsx";
import { useAuth } from "../../auth/AuthContext.jsx";
import { apiRequest, fileUrl } from "../../services/api.js";
import { PageHeader, Tabs, useApi, usePerm, useSubmit, useMoney, Modal, Field, FormError, Money, EmptyState, Loading, SearchBox, downloadCsv, ActionMenu } from "../ui.jsx";
import { fill, qty, date } from "../format.js";
import CameraScanner from "../CameraScanner.jsx";
import { FoundCard } from "../ProductPicker.jsx";
import { useDraft, DraftBar } from "../Drafts.jsx";
import { useProfile, productLabel, variantText, expiryState } from "../profile.js";
import { DOSAGE_FORMS, PACK_NAMES, templateFor, unitsPer, breakdown, inPacks, packPrice } from "../packaging.js";
import { PRODUCT_TYPES, TRACKING, typeOf, specFieldsFor, variantFromSpecs, trackingShort } from "../electronics.js";
import { useCatalog, asOptions } from "../catalog.js";
import { ProductLists, VariantMatrix } from "../Catalog.jsx";
import SearchSelect from "../SearchSelect.jsx";
import { usePurities, metalName, useWeight } from "../Jewelry.jsx";
import { DeviceEntry } from "../Devices.jsx";
import { RollEntry, rollsPayload } from "../Fabric.jsx";
import ProductImport, { downloadTemplate, useFieldLabels } from "../ProductImport.jsx";

/*
 * Product master data only — stock quantities are entered in the Stock module (opening stock, add stock).
 * The fields and tools follow the business type's profile (app/profile.js), e.g. cosmetics:
 * variants (shade, fragrance, formula, pack size), packaging barcodes, batch & expiry tracking.
 */
export const EMPTY = {
  name: "", size: "", shade: "", fragrance: "", formula: "", packSize: "", description: "", sku: "", barcode: "", category: "", subcategory: "", brand: "",
  unit: "pcs", costPrice: "", sellingPrice: "", wholesalePrice: "", minStock: "", isActive: true, trackBatches: false,
  // pharmacy (profile.medicine)
  genericName: "", dosageForm: "", manufacturer: "", supplierId: "", rxRequired: false, storageInstructions: "",
  // electronics (profile.electronics / serials / warranties)
  productType: "", modelNumber: "", countryOfOrigin: "", notes: "", tracking: "qty", minPrice: "", warrantyMonths: "", warrantyProvider: "", warrantyTerms: "",
  // pricing (every business type): who may change the price at a sale
  priceEdit: "permission",
  // clothing (profile.fashion)
  collection: "", season: "",
  // jewelry (profile.jewelry)
  metal: "", purity: "", grossWeight: "", stoneWeight: "", pricingMode: "fixed", makingCharge: "", makingType: "per_gram", extraCharge: "", costPerGram: "", uniqueItem: false, yardPrice: "", wholesaleYardPrice: "", rollRate: "", minCut: "", remnantLength: "", shadeCode: "", gsm: "", itemStatus: "active",
  // food (profile.itemKinds): menu item, goods, ingredient, packaging, extra, prepared; kitchen station
  itemKind: "", station: ""
};
const unitName = (t, u) => (t(`ui.products.units.${u}`).startsWith("ui.") ? u : t(`ui.products.units.${u}`));
const uniqList = (list) => [...new Set(list.filter(Boolean))];
/* full unit names for dropdowns ("Piece", "Meter"…), falling back to the short ones */
const unitFull = (t, u) => (t(`ui.products.unitNames.${u}`).startsWith("ui.") ? unitName(t, u) : t(`ui.products.unitNames.${u}`));

/* Units of measurement offered in the product form (a unit already saved on a product stays selectable).
 * A business type can have its own list (profile.units, e.g. cosmetics: pcs, bottle, tube, box, carton). */
export const UNITS = ["pcs", "bottle", "box", "pack", "carton", "kg", "g", "liter", "ml", "meter", "yard", "roll", "pair", "dozen"];

/* who may change the selling price at a sale (server: lib/pricing.js) */
const PRICE_EDIT = ["permission", "editable", "fixed"];

const NO_FILTERS = { q: "", brandId: "", categoryId: "", subcategory: "", status: "", stockAt: "", supplierId: "", active: "", expiry: "", variantOf: "", productType: "" };
const PAGE_SIZE = 25;

/* A new variant starts from the product it belongs to: same name, brand, category, prices; new variant fields and codes. */
const variantTemplate = (p) => ({
  ...EMPTY, name: p.baseName ?? p.name, brand: p.brand || "", category: p.category || "", subcategory: p.subcategory || "", description: p.description || "",
  unit: p.unit, costPrice: p.costPrice, sellingPrice: p.sellingPrice, wholesalePrice: p.wholesalePrice ?? "", minStock: p.minStock,
  trackBatches: Boolean(p.trackBatches), variantOf: p.id,
  // electronics: same type, model, maker, supplier, tracking, warranty and specs (the variant changes the ones that differ)
  productType: p.productType || "", modelNumber: p.modelNumber || "", manufacturer: p.manufacturer || "", supplierId: p.supplierId ? String(p.supplierId) : "",
  countryOfOrigin: p.countryOfOrigin || "", tracking: p.tracking || "qty", collection: p.collection || "", season: p.season || "", minPrice: p.minPrice ?? "", priceEdit: p.priceEdit || "permission", warrantyMonths: p.warrantyMonths ?? "",
  warrantyProvider: p.warrantyProvider || "", warrantyTerms: p.warrantyTerms || "", specs: { ...(p.specs || {}) }
});

function ExpiryCell({ value, soonDays }) {
  const { t, lang } = useLanguage();
  if (!value) return "—";
  const state = expiryState(value, soonDays);
  return (
    <span className={"expiry-pill" + (state ? ` is-${state}` : "")} title={state ? t(`ui.products.expiry.${state}`) : undefined}>
      {date(value, lang)}
    </span>
  );
}

const YARD_M = 0.9144;   // fabric: 1 yd in meters
const r4 = (v) => Math.round(Number(v) * 10000) / 10000;
/* fabric rolls: the form works in yards; the product keeps meters (stock, cost, prices) plus its own per-yard prices */
const yardsOf = (p) => {
  const toYd = (v) => (v === null || v === undefined || v === "" ? "" : r4(Number(v) * YARD_M));   // a price per meter → per yard
  const lenYd = (v) => (v === null || v === undefined || v === "" ? "" : r4(Number(v) / YARD_M)); // a length in meters → yards
  return { costYard: toYd(p.costPrice), priceYard: p.yardPrice ?? toYd(p.sellingPrice), wholesaleYard: p.wholesaleYardPrice ?? toYd(p.wholesalePrice),
    rollYard: toYd(p.rollRate), minCutYd: lenYd(p.minCut), remnantYd: lenYd(p.remnantLength), minPriceYd: toYd(p.minPrice), minStockYd: lenYd(p.minStock) };
};
const metersOf = (yd, lockedCost) => {
  const perM = (v) => (v === "" || v === null ? "" : r4(Number(v) / YARD_M));
  const lenM = (v) => (v === "" || v === null ? "" : r4(Number(v) * YARD_M));
  return { costPrice: lockedCost ?? perM(yd.costYard), sellingPrice: perM(yd.priceYard), yardPrice: yd.priceYard, wholesalePrice: perM(yd.wholesaleYard),
    wholesaleYardPrice: yd.wholesaleYard, rollRate: perM(yd.rollYard), minCut: lenM(yd.minCutYd), remnantLength: lenM(yd.remnantYd),
    minPrice: perM(yd.minPriceYd), minStock: lenM(yd.minStockYd) };
};

/*
 * Fabric shops: a short product form, one list without section titles — name, category, type, colour, width, supplier,
 * unit, prices and the stock alert. Everything else waits behind "More details" (it opens by itself when one of those
 * fields needs correcting). Sold from rolls: prices and lengths in yards.
 */
const FABRIC_MORE = ["sku", "formula", "gsm", "rollRate", "minCut", "remnantLength", "minPrice", "priceEdit"];
function FabricFields({ f, setF, set, yd, setYd, err, cat, L, suppliers, units, colorOptions, rollLocked, chooseUnit, costView, costEdit, usedBy }) {
  const { t } = useLanguage();
  const m = useMoney();
  const [open, setOpen] = useState(false);
  const more = open || FABRIC_MORE.some((k) => err[k]);
  const roll = f.tracking === "roll";
  const num = (label, key, ydKey, error) => (
    <Field label={label} error={error}>
      <input className="input" type="number" min="0" step="any" value={roll ? yd[ydKey] : f[key]} onChange={roll ? (e) => setYd((x) => ({ ...x, [ydKey]: e.target.value })) : set(key)} placeholder={label} />
    </Field>
  );
  const pick = (key, options, change = (v) => setF((x) => ({ ...x, [key]: v }))) => (
    <div className="ff">
      <span className="ff__label">{L(key)}</span>
      <SearchSelect freeText value={f[key]} onChange={change} onCreate={change} createLabel={t("ui.common.add")} options={options} placeholder={L(key)} searchPlaceholder={t("ui.common.searchPh")} />
    </div>
  );
  const plain = (label, key, props = {}) => <Field label={label} error={err[key]}><input className="input" value={f[key]} onChange={set(key)} placeholder={label} {...props} /></Field>;
  const fixedCost = roll ? rollLocked || !costEdit : !costEdit;   // rolls in stock: the cost is the average of the rolls
  const costLabel = roll ? t("ui.fabric.costPerYard") : L("costPrice");
  return (
    <>
      <Field label={t("ui.common.name")} error={err.name}><input className="input" value={f.name} onChange={set("name")} placeholder={t("ui.products.namePh")} /></Field>
      {pick("category", asOptions(cat.categories), (v) => setF((x) => ({ ...x, category: v, subcategory: v === x.category ? x.subcategory : "" })))}
      {pick("subcategory", asOptions(cat.subcategoriesOf(f.category)))}
      {pick("shade", colorOptions)}
      {plain(L("packSize"), "packSize", { placeholder: t("ui.products.widthPh") })}
      <Field label={t("ui.common.supplier")} error={err.supplierId}>
        <select className="input" value={f.supplierId} onChange={set("supplierId")}>
          <option value="">—</option>
          {suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
      </Field>
      <Field label={L("unit")} error={err.unit || err.tracking} hint={rollLocked ? t("ui.fabric.rollUnitLocked") : undefined}>
        <select className="input" value={roll ? "roll" : f.unit} onChange={(e) => chooseUnit(e.target.value)} disabled={rollLocked && roll}>
          {units.filter((u) => !(u === "roll" && rollLocked && !roll)).map((u) => <option key={u} value={u}>{unitFull(t, u)}</option>)}
        </select>
      </Field>
      {costView && (fixedCost
        ? <Field label={costLabel}><input className="input packaging__total" readOnly tabIndex={-1} value={roll ? `${m(r4((Number(f.costPrice) || 0) * YARD_M))} / yd` : m(Number(f.costPrice) || 0)} /></Field>
        : num(costLabel, "costPrice", "costYard", err.costPrice))}
      {num(roll ? t("ui.fabric.pricePerYard") : L("sellingPrice"), "sellingPrice", "priceYard", err.sellingPrice || err.yardPrice)}
      {num(t(roll ? "ui.fabric.wholesalePerYard" : "ui.products.wholesalePrice"), "wholesalePrice", "wholesaleYard", err.wholesalePrice || err.wholesaleYardPrice)}
      {num(`${L("lowStockAlert")}${roll ? " (yd)" : ""}`, "minStock", "minStockYd", err.minStock)}
      <div className="ff ff--full fabric-more">
        <button type="button" className="link-btn" aria-expanded={more} onClick={() => setOpen(!more)}><Icon name={more ? "minus" : "plus"} /> {t(more ? "ui.fabric.lessDetails" : "ui.fabric.moreDetails")}</button>
      </div>
      {more && (
        <>
          <Field label={t("ui.products.sku")} error={err.sku} hint={err.sku === "duplicate" && usedBy ? fill(t("ui.products.skuUsedBy"), { name: usedBy }) : undefined}>
            <input className="input" value={f.sku} onChange={set("sku")} placeholder={t("ui.products.sku")} />
          </Field>
          {pick("brand", asOptions(cat.brands))}
          {plain(L("formula"), "formula")}
          {plain(L("modelNumber"), "modelNumber")}
          {plain(L("genericName"), "genericName", { placeholder: t("ui.products.compositionPh") })}
          {plain(t("ui.fabric.shadeCode"), "shadeCode", { maxLength: 40 })}
          {plain(t("ui.fabric.gsm"), "gsm", { type: "number", min: "0", step: "any", placeholder: "g/m²" })}
          {roll && num(t("ui.fabric.rollPerYard"), "rollRate", "rollYard", err.rollRate)}
          {roll && num(t("ui.fabric.minCutYd"), "minCut", "minCutYd", err.minCut)}
          {roll && num(t("ui.fabric.remnantYd"), "remnantLength", "remnantYd", err.remnantLength)}
          {num(`${t("ui.products.minPrice")}${roll ? " / yd" : ""}`, "minPrice", "minPriceYd", err.minPrice)}
          <Field label={t("ui.pricing.priceEdit")} error={err.priceEdit}>
            <select className="input" value={f.priceEdit || "permission"} onChange={set("priceEdit")}>
              {PRICE_EDIT.map((x) => <option key={x} value={x}>{t(`ui.pricing.priceEditOptions.${x}`)}</option>)}
            </select>
          </Field>
          <Field label={t("ui.products.productStatus")}>
            <select className="input" value={f.isActive ? "active" : "archived"} onChange={(e) => setF((x) => ({ ...x, isActive: e.target.value === "active" }))}>
              <option value="active">{t("ui.products.statusValues.active")}</option>
              <option value="archived">{t("ui.products.statusValues.archived")}</option>
            </select>
          </Field>
          <Field label={t("ui.common.description")} full><textarea className="input" rows={2} value={f.description} onChange={set("description")} placeholder={t("ui.common.description")} /></Field>
        </>
      )}
    </>
  );
}

export default function Products() {
  const { t, lang } = useLanguage();
  const can = usePerm();
  const profile = useProfile();
  const L = (k) => productLabel(t, profile, k);
  const showVariant = profile.variants.some((v) => v !== "size");
  const fmtW = useWeight();
  const groups = showVariant || profile.variantGroups;          // product families: "Add variant", "n variants"
  const [specSettings, setSpecSettings] = useState(false);
  const [lists, setLists] = useState(false);
  // ?q= / ?categoryId= (global search, Ctrl + K) start the list filtered; a new search link while here filters again
  const [params] = useSearchParams();
  const fromUrl = () => ({ ...NO_FILTERS, q: params.get("q") || "", categoryId: params.get("categoryId") || "" });
  const [f, setF] = useState(fromUrl);
  useEffect(() => { if (params.get("q") || params.get("categoryId")) { setF(fromUrl()); setPage(1); } }, [params]); // eslint-disable-line react-hooks/exhaustive-deps
  const [sort, setSort] = useState({ by: "name", dir: "asc" });
  const [page, setPage] = useState(1);
  const options = useApi("/api/products/filters");
  const query = useMemo(() => {
    const params = Object.fromEntries(Object.entries(f).filter(([, v]) => v));
    return new URLSearchParams({ ...params, sort: sort.by, dir: sort.dir, page, pageSize: PAGE_SIZE });
  }, [f, sort, page]);
  const list = useApi(`/api/products?${query}`);
  const [editing, setEditing] = useState(null);   // product, EMPTY or a variant template
  const [history, setHistory] = useState(null);
  const [importing, setImporting] = useState(false);
  const fieldLabels = useFieldLabels();
  const [settings, setSettings] = useState(false);
  const [notice, setNotice] = useState(null);
  const [deleting, setDeleting] = useState(null);   // product in the delete confirmation box
  const [filtersOpen, setFiltersOpen] = useState(false);   // phones: the drop-down filters hide behind one button
  const products = list.data?.products || [];
  const o = options.data || {};
  const set = (k, v) => { setF((x) => ({ ...x, [k]: v })); setPage(1); };
  const active = Object.entries(f).filter(([, v]) => v).length;
  const sortBy = (by) => { setSort((s) => ({ by, dir: s.by === by && s.dir === "asc" ? "desc" : "asc" })); setPage(1); };
  const Th = ({ by, children, num }) => (
    <th className={(num ? "num " : "") + "th-sort"} aria-sort={sort.by === by ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => sortBy(by)}>{children}<span aria-hidden="true">{sort.by === by ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}</span></button>
    </th>
  );
  const setStatus = async (p, archive) => {
    try {
      await apiRequest(`/api/products/${p.id}/${archive ? "archive" : "restore"}`, { method: "POST" });
      setNotice(fill(t(archive ? "ui.products.archivedDone" : "ui.products.restoredDone"), { name: p.name }));
      list.reload();
    } catch { setNotice(t("ui.errors.failed")); }
  };

  // the file shows rolls in yards, like the list (and the import reads them back in yards)
  const inYards = (p) => { if (p.tracking !== "roll") return p; const y = yardsOf(p); return { ...p, unit: "yard", costPrice: y.costYard, sellingPrice: y.priceYard, wholesalePrice: y.wholesaleYard, minPrice: y.minPriceYd, minStock: y.minStockYd, stock: r4(p.stock / YARD_M) }; };
  const exportCsv = () => downloadCsv("products.csv",
    ["name", "size", "shade", "fragrance", "formula", "packSize", "sku", "barcode", "brand", "category", "subcategory", "unit", ...(can("costs.view") ? ["costPrice"] : []), "sellingPrice", "wholesalePrice", "minPrice", "priceEdit", "lowStockAlertLevel", "stock", "status"],
    products.map(inYards).map((p) => [p.baseName ?? p.name, p.size, p.shade, p.fragrance, p.formula, p.packSize, p.sku, p.barcode, p.brand, p.category, p.subcategory, p.unit, ...(can("costs.view") ? [p.costPrice] : []), p.sellingPrice,
      p.wholesalePrice ?? "", p.minPrice ?? "", p.priceEdit, p.minStock, p.stock, p.isActive ? "active" : "archived"]));
  const hidden = (k) => profile.hiddenFields?.includes(k);
  const costView = can("costs.view");   // cost price and stock value columns
  const lead = (costView ? 7 : 6) + (showVariant ? 1 : 0) + (hidden("wholesalePrice") ? 0 : 1) + (profile.medicine ? 2 : 0) + (profile.electronics ? 2 : 0) + (profile.jewelry ? 2 : 0);   // columns before "Current stock" (totals row)

  return (
    <div className="page">
      <PageHeader icon="package" title={t("ui.products.title")} actions={
        <>
          {/* setup: lists (categories, brands…), spec fields, product settings */}
          <ActionMenu label={t("ui.groups.setup")} icon="settings" items={[
            can("products.edit") && { label: t("ui.lists.title"), icon: "layers", onClick: () => setLists(true) },
            can("settings.edit") && profile.electronics && { label: t("ui.products.specFields"), icon: "layers", onClick: () => setSpecSettings(true) },
            can("settings.edit") && { label: t("ui.products.settings"), icon: "settings", onClick: () => setSettings(true) }
          ]} />
          {/* bring products in / take them out */}
          <ActionMenu label={t("ui.groups.importExport")} icon="upload" items={[
            can("products.edit") && { label: t("ui.products.import"), icon: "upload", onClick: () => setImporting(true) },
            can("products.edit") && { label: t("ui.imp.template"), icon: "download", onClick: () => downloadTemplate(lang, fieldLabels).catch(() => {}) },
            { label: t("ui.common.exportCsv"), icon: "download", onClick: exportCsv }
          ]} />
          {can("products.edit") && <button type="button" className="btn btn--primary" onClick={() => setEditing(EMPTY)}><Icon name="plus" /><span>{t("ui.products.add")}</span></button>}
        </>
      } />

      <div className={`filters filters--collapsible${filtersOpen ? " is-open" : ""}`}>
        <SearchBox value={f.q} onChange={(v) => set("q", v)} placeholder={t(profile.variants.includes("shade") ? "ui.products.searchPhVariants" : "ui.products.searchPh")} />
        <button type="button" className="btn btn--outline filters__toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((v) => !v)}>
          <Icon name="layers" /><span>{t("ui.products.filtersBtn")}</span>{active - (f.q ? 1 : 0) > 0 && <span className="filters__count">{active - (f.q ? 1 : 0)}</span>}
        </button>
        <select className="input input--auto" value={f.brandId} onChange={(e) => set("brandId", e.target.value)} aria-label={t("ui.products.brand")}>
          <option value="">{t("ui.products.allBrands")}</option>
          {(o.brands || []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <select className="input input--auto" value={f.categoryId} onChange={(e) => set("categoryId", e.target.value)} aria-label={t("ui.common.category")}>
          <option value="">{t("ui.products.allCategories")}</option>
          {(o.categories || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        {!hidden("subcategory") && (
          <select className="input input--auto" value={f.subcategory} onChange={(e) => set("subcategory", e.target.value)} aria-label={t("ui.products.subcategory")}>
            <option value="">{t("ui.products.allSubcategories")}</option>
            {(o.subcategories || []).map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        )}
        <select className="input input--auto" value={f.status} onChange={(e) => set("status", e.target.value)} aria-label={t("ui.stock.stockStatus")}>
          <option value="">{t("ui.stock.allStatuses")}</option>
          {["in", "low", "out", "negative"].map((s) => <option key={s} value={s}>{t(`ui.stock.status.${s}`)}</option>)}
        </select>
        {profile.electronics && (
          <select className="input input--auto" value={f.productType} onChange={(e) => set("productType", e.target.value)} aria-label={t("ui.products.productType")}>
            <option value="">{t("ui.products.allTypes")}</option>
            {PRODUCT_TYPES.map((x) => <option key={x.key} value={x.key}>{x.key}</option>)}
          </select>
        )}
        {profile.batches && (
          <select className="input input--auto" value={f.expiry} onChange={(e) => set("expiry", e.target.value)} aria-label={t("ui.products.expiryFilter")}>
            <option value="">{t("ui.products.expiry.all")}</option>
            <option value="soon">{fill(t("ui.products.expiry.soonDays"), { n: profile.expirySoonDays })}</option>
            <option value="expired">{t("ui.products.expiry.expired")}</option>
          </select>
        )}
        {(o.locations || []).length > 1 && (
          <select className="input input--auto" value={f.stockAt} onChange={(e) => set("stockAt", e.target.value)} aria-label={t("ui.stock.location")}>
            <option value="">{t("ui.products.anyLocation")}</option>
            {o.locations.map((l) => <option key={l.id} value={l.id}>{fill(t("ui.products.stockAt"), { location: l.name })}</option>)}
          </select>
        )}
        <select className="input input--auto" value={f.supplierId} onChange={(e) => set("supplierId", e.target.value)} aria-label={t("ui.common.supplier")}>
          <option value="">{t("ui.products.allSuppliers")}</option>
          {(o.suppliers || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select className="input input--auto" value={f.active} onChange={(e) => set("active", e.target.value)} aria-label={t("ui.products.productStatus")}>
          <option value="">{t("ui.products.statusFilter.active")}</option>
          <option value="archived">{t("ui.products.statusFilter.archived")}</option>
          <option value="all">{t("ui.products.statusFilter.all")}</option>
        </select>
        {active > 0 && <button type="button" className="btn btn--outline btn--sm" onClick={() => { setF(NO_FILTERS); setPage(1); }}><Icon name="x" /><span>{fill(t("ui.products.resetFilters"), { n: active })}</span></button>}
      </div>
      {f.variantOf && <p className="page-help"><Icon name="layers" /> {t("ui.products.showingVariants")} <button type="button" className="link-btn" onClick={() => set("variantOf", "")}>{t("ui.products.showAll")}</button></p>}
      {notice && <p className="form-status form-status--info" role="status">{notice} <button type="button" className="link-btn" onClick={() => setNotice(null)} aria-label={t("ui.common.close")}>✕</button></p>}

      {list.loading && !list.data ? <Loading /> : products.length === 0 ? (
        <EmptyState icon="package" text={active ? t("ui.common.noResults") : t("ui.products.empty")} action={!active && can("products.edit") && <button className="btn btn--primary" onClick={() => setEditing(EMPTY)}><Icon name="plus" /><span>{t("ui.products.add")}</span></button>} />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr>
              <Th by="name">{t("ui.common.name")}</Th><Th by="size">{L("size")}</Th>
              {showVariant && <th>{t("ui.products.variant")}</th>}
              {profile.medicine && <><th>{t("ui.products.dosageForm")}</th><th>{t("ui.products.packagingShort")}</th></>}
              {profile.electronics && <><th>{t("ui.products.productType")}</th><th>{t("ui.products.modelNumber")}</th></>}
              {profile.jewelry && <><th>{t("ui.jewelry.metalPurity")}</th><th className="num">{t("ui.jewelry.netWeight")}</th></>}
              <Th by="sku">{t("ui.products.sku")}</Th><Th by="brand">{L("brand")}</Th><Th by="category">{L("category")}</Th>
              {costView && <Th by="cost" num>{L("costPrice")}</Th>}<Th by="price" num>{L("sellingPrice")}</Th>
              {!hidden("wholesalePrice") && <th className="num">{t("ui.products.wholesalePrice")}</th>}<Th by="stock" num>{t("ui.stock.current")}</Th><th>{L("unit")}</th>
              <th className="num">{L("lowStockShort")}</th>
              {profile.batches && <Th by="expiry">{t("ui.products.nextExpiry")}</Th>}
              {costView && <Th by="value" num>{t("ui.products.stockValue")}</Th>}<th />
            </tr></thead>
            <tbody>
              {products.map((p) => (
                <tr key={p.id} className={!p.isActive ? "is-muted" : ""}>
                  <td>
                    <div className="prod-cell">
                      <span className="prod-thumb">{p.imagePath ? <img src={fileUrl(p.imagePath)} alt="" loading="lazy" /> : <Icon name="package" />}</span>
                      <div>
                        <strong>{p.name}</strong>{p.rxRequired && <span className="rx-tag" title={t("ui.products.rxRequired")}>Rx</span>}
                        {p.genericName && <small className="cell-sub">{p.genericName}</small>}
                        {p.barcode && <small className="cell-sub"><Icon name="barcode" /> {p.barcode}</small>}
                        {!p.isActive && <small className="cell-sub archived-tag">{t("ui.products.statusValues.archived")}</small>}
                        {profile.itemKinds && <small className="cell-sub"><span className={`track-tag kind-${p.itemKind}`}>{t(`ui.food.kinds.${p.itemKind}`)}</span></small>}
                        {p.tracking && p.tracking !== "qty" && <small className="cell-sub"><span className="track-tag">{p.tracking === "roll" ? t("ui.fabric.rollsTag") : trackingShort(p.tracking)}</span></small>}
                        {profile.jewelry && (p.uniqueItem || (p.itemStatus && p.itemStatus !== "active")) && <small className="cell-sub">{p.uniqueItem && <span className="track-tag">{t("ui.jewelry.uniqueShort")}</span>} {p.itemStatus !== "active" && <span className={`gb-status is-${p.itemStatus}`}>{t(`ui.jewelry.itemStatus.${p.itemStatus}`)}</span>}</small>}
                        {groups && p.variantCount > 1 && !f.variantOf && (
                          <button type="button" className="link-btn cell-sub" onClick={() => set("variantOf", String(p.variantOf || p.id))}>
                            <Icon name="layers" /> {fill(t("ui.products.variantsCount"), { n: p.variantCount })}
                          </button>
                        )}
                      </div>
                    </div>
                  </td>
                  <td>{p.size || "—"}</td>
                  {showVariant && <td>{variantText(p) || "—"}</td>}
                  {profile.electronics && <><td>{p.productType || "—"}</td><td>{p.modelNumber || "—"}</td></>}
                  {profile.jewelry && <>
                    <td>{p.metal ? `${metalName(t, p.metal)} ${p.purity || ""}` : "—"}{p.pricingMode === "weight" && <small className="cell-sub">{p.noRate ? t("ui.jewelry.noRateShort") : t("ui.jewelry.byWeight")}</small>}</td>
                    <td className="num">{p.netWeight ? fmtW(p.netWeight) : "—"}</td>
                  </>}
                  {profile.medicine && <>
                    <td>{p.dosageForm ? t(`ui.products.forms.${p.dosageForm}`) : "—"}</td>
                    <td className="nowrap">{p.packaging.length ? <span title={breakdown(p, p.packaging[0].name, 1, (u) => unitName(t, u))}>{p.packaging.map((l) => `${qty(l.per)}`).join(" × ")}<small className="cell-sub">{p.packaging.map((l) => l.name).join(" › ")} › {unitName(t, p.unit)}</small></span> : "—"}</td>
                  </>}
                  <td>{p.sku || "—"}</td>
                  <td>{p.brand || "—"}</td>
                  <td>{p.category || "—"}{p.subcategory && <small className="cell-sub">{p.subcategory}</small>}</td>
                  {/* fabric rolls: per yard, as entered (stock and costs are kept per meter) */}
                  {(() => { const y = yardsOf(p); const roll = p.tracking === "roll"; const cell = (v, ydv) => (roll ? (ydv === "" ? "—" : <><Money value={ydv} /><small className="cell-sub">/ yd</small></>) : v === null ? "—" : <Money value={v} />);
                    return <>
                      {costView && <td className="num">{cell(p.costPrice, y.costYard)}</td>}
                      <td className="num">{cell(p.sellingPrice, y.priceYard)}</td>
                      {!hidden("wholesalePrice") && <td className="num">{cell(p.wholesalePrice, y.wholesaleYard)}</td>}
                    </>; })()}
                  <td className="num">
                    <span className={"stock-pill" + (p.stockStatus === "low" ? " is-low" : p.stockStatus === "in" ? "" : " is-out")} title={t(`ui.stock.status.${p.stockStatus}`)}>{p.tracking === "roll" ? `${qty(r4(p.stock / YARD_M))} yd` : qty(p.stock)}</span>
                    {p.tracking === "roll" && p.stock > 0 && <small className="cell-sub">{qty(p.stock)} m</small>}
                    {p.packaging?.length > 0 && p.stock > 0 && <small className="cell-sub">{inPacks(p, p.stock, (u) => unitName(t, u))}</small>}
                  </td>
                  <td>{unitName(t, p.tracking === "roll" ? "roll" : p.unit)}</td>
                  <td className="num">{p.tracking === "roll" ? `${qty(r4(p.minStock / YARD_M))} yd` : qty(p.minStock)}</td>
                  {profile.batches && <td>{p.trackBatches ? <ExpiryCell value={p.nextExpiry} soonDays={profile.expirySoonDays} /> : <span className="muted">{t("ui.products.notTracked")}</span>}</td>}
                  {costView && <td className="num"><Money value={Math.round(p.stock * p.costPrice * 10000) / 10000} /></td>}
                  <td className="row-actions">
                    {can("products.edit") && <button type="button" className="icon-btn" title={t("ui.common.edit")} aria-label={t("ui.common.edit")} onClick={() => setEditing(p)}><Icon name="pencil" /></button>}
                    <ActionMenu title={p.name} items={[
                      { label: t("ui.products.history"), icon: "history", onClick: () => setHistory(p) },
                      { label: t("ui.rpt.productPdf"), icon: "printer", to: `/app/m/pdfReports?report=product_details&product=${p.id}` },
                      can("stock.adjust") && p.isActive && { label: t("ui.stock.adjust"), icon: "swap", to: `/app/m/stock?tab=adjust&product=${p.id}` },
                      can("products.edit") && groups && { label: t("ui.products.addVariant"), icon: "copy", onClick: () => setEditing(variantTemplate(p)) },
                      (can("products.edit") || can("products.delete")) && { divider: true },
                      can("products.edit") && { label: t(p.isActive ? "ui.products.archive" : "ui.products.restore"), icon: p.isActive ? "archive" : "archive-restore", danger: p.isActive, onClick: () => setStatus(p, p.isActive) },
                      can("products.delete") && { label: t("ui.products.del.action"), icon: "trash", danger: true, onClick: () => setDeleting(p) }
                    ]} />
                  </td>
                </tr>
              ))}
            </tbody>
            {list.data.summary && (
              <tfoot className="table-summary">
                <tr>
                  <td colSpan={lead}><strong>{fill(t("ui.products.totalProducts"), { n: list.data.summary.count })}</strong>{list.data.total > PAGE_SIZE && <small className="cell-sub">{t("ui.products.totalAllPages")}</small>}</td>
                  <td className="num"><strong>{qty(list.data.summary.units)}</strong></td>
                  <td colSpan={profile.batches ? 3 : 2} />
                  {costView && <td className="num"><strong><Money value={list.data.summary.stockValue} /></strong></td>}
                  <td />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      {list.data && list.data.total > PAGE_SIZE && (
        <div className="pager">
          <span className="muted">{fill(t("ui.stock.pageOf"), { page: list.data.page, pages: Math.ceil(list.data.total / PAGE_SIZE), n: list.data.total })}</span>
          <button type="button" className="btn btn--outline btn--sm" disabled={page <= 1} onClick={() => setPage(page - 1)}><Icon name="arrow-left" /></button>
          <button type="button" className="btn btn--outline btn--sm" disabled={page * PAGE_SIZE >= list.data.total} onClick={() => setPage(page + 1)}><Icon name="arrow-right" /></button>
        </div>
      )}
      {list.data && list.data.total <= PAGE_SIZE && <p className="muted pager__info">{fill(t("ui.stock.results"), { n: list.data.total })}</p>}

      {editing && <ProductForm key={editing.id || `new-${editing.variantOf || ""}`} product={editing} onClose={() => setEditing(null)}
        onSaved={() => { setEditing(null); list.reload(); options.reload(); }} onOpen={(p) => setEditing(p)} />}
      {history && <HistoryModal product={history} lang={lang} onClose={() => setHistory(null)} />}
      {importing && <ProductImport onClose={() => setImporting(false)} onDone={() => { list.reload(); options.reload(); }} />}
      {deleting && <DeleteProduct product={deleting} onClose={() => setDeleting(null)}
        onArchive={can("products.edit") ? async () => { const p = deleting; setDeleting(null); await setStatus(p, true); } : null}
        onDone={() => { setNotice(fill(t("ui.products.del.done"), { name: deleting.name })); setDeleting(null); list.reload(); options.reload(); }} />}
      {settings && <ProductSettings onClose={() => setSettings(false)} />}
      {specSettings && <SpecFieldsSettings onClose={() => setSpecSettings(false)} />}
      {lists && <ProductLists onClose={() => { setLists(false); options.reload(); }} />}
    </div>
  );
}

/* Add / edit product form. Scanning a barcode checks it first: if another product already has it,
 * that product is shown (highlighted) instead of creating a duplicate (unless the business allows duplicates).
 * The fields follow the business profile (variants, packaging barcodes, batch tracking, labels).
 * onSaved(result, fields): result is { id } when created. onOpen(product): switch to editing that product (or a new variant). */
export function ProductForm({ product, onClose, onSaved, onOpen }) {
  const { t } = useLanguage();
  const m = useMoney();
  const can = usePerm();
  const profile = useProfile();
  const { business } = useAuth();
  const L = (k) => productLabel(t, profile, k);
  const costView = can("costs.view");
  const costEdit = can("costs.edit");   // the server keeps the saved cost for everyone else
  const isNew = !product.id;
  const [f, setF] = useState(isNew ? { ...EMPTY, ...product, ...(profile.fabric && !product.name && !product.variantOf ? { tracking: "roll", unit: "meter" } : {}) } : {   // new fabric: sold from rolls
    ...EMPTY, ...product, name: product.baseName ?? product.name, size: product.size || "", shade: product.shade || "", fragrance: product.fragrance || "",
    formula: product.formula || "", packSize: product.packSize || "", description: product.description || "", category: product.category || "",
    subcategory: product.subcategory || "", brand: product.brand || "", sku: product.sku || "", barcode: product.barcode || "",
    wholesalePrice: product.wholesalePrice ?? "", minStock: product.minStock, trackBatches: Boolean(product.trackBatches),
    genericName: product.genericName || "", dosageForm: product.dosageForm || "", manufacturer: product.manufacturer || "",
    supplierId: product.supplierId ? String(product.supplierId) : "", rxRequired: Boolean(product.rxRequired), storageInstructions: product.storageInstructions || "",
    productType: product.productType || "", modelNumber: product.modelNumber || "", countryOfOrigin: product.countryOfOrigin || "", notes: product.notes || "",
    tracking: product.tracking || "qty", minPrice: product.minPrice ?? "", priceEdit: product.priceEdit || "permission", warrantyMonths: product.warrantyMonths ?? "",
    warrantyProvider: product.warrantyProvider || "", warrantyTerms: product.warrantyTerms || "",
    collection: product.collection || "", season: product.season || "",
    metal: product.metal || "", purity: product.purity || "", grossWeight: product.grossWeight ?? "", stoneWeight: product.stoneWeight ?? "",
    pricingMode: product.pricingMode || "fixed", makingCharge: product.makingCharge ?? "", makingType: product.makingType || "per_gram",
    extraCharge: product.extraCharge ?? "", costPerGram: product.costPerGram ?? "", yardPrice: product.yardPrice ?? "", wholesaleYardPrice: product.wholesaleYardPrice ?? "", rollRate: product.rollRate ?? "",
    minCut: product.minCut ?? "", remnantLength: product.remnantLength ?? "", shadeCode: product.shadeCode || "", gsm: product.gsm ?? "", uniqueItem: Boolean(product.uniqueItem), itemStatus: product.itemStatus || "active",
    sellingPrice: product.fixedPrice ?? product.sellingPrice ?? ""
  });
  /* jewelry: purity options and today's rates (price preview) */
  const purities = usePurities();
  const jRates = useApi(profile.jewelry ? "/api/jewelry/rates" : null);
  const jRate = (jRates.data?.rates || []).find((r) => r.metal === f.metal && r.purity === f.purity)?.rate;
  const jNet = Math.max(0, Math.round(((Number(f.grossWeight) || 0) - (Number(f.stoneWeight) || 0)) * 10000) / 10000);
  const jMaking = f.makingType === "fixed" ? Number(f.makingCharge) || 0 : jNet * (Number(f.makingCharge) || 0);
  const jPrice = jRate !== undefined ? Math.round((jNet * jRate + jMaking + (Number(f.extraCharge) || 0)) * 100) / 100 : null;
  const wStep = 1 / 10 ** (jRates.data?.weightDecimals ?? 3);
  // cost price = net weight × cost per gram (the cost price field is locked for jewelry)
  const jCost = profile.jewelry && f.costPerGram !== "" ? Math.round(jNet * (Number(f.costPerGram) || 0) * 10000) / 10000 : null;
  /* dropdown lists: ready-made for the business type + the business's own (Product lists) */
  const cat = useCatalog();
  const [matrix, setMatrix] = useState(false);
  /* clothing / fabric: the variant attributes the category uses (size + colour, colour + pattern + width…) */
  const variantFields = profile.categoryVariants ? (profile.categoryVariants[f.category] || profile.defaultVariants || ["size", "shade"]) : profile.variants;
  const sizeOptions = asOptions(uniqList([...(cat.sizeSystems[cat.systemFor(f.category)] || []), ...Object.entries(cat.sizeSystems).filter(([k]) => k !== cat.systemFor(f.category)).flatMap(([, v]) => v)]));
  const colorOptions = cat.colors.map((c) => ({ value: c.name, label: c.name, swatch: c.code }));
  /* electronics: technical specifications by product type (template + the owner's extra fields) */
  const [specs, setSpecs] = useState(() => ({ ...(product.specs || {}) }));
  const specExtra = useApi(profile.electronics ? "/api/products/spec-fields" : null);
  const specFields = profile.electronics ? specFieldsFor(f.productType, specExtra.data?.fields || {}) : [];
  /* choosing a product type suggests its unit and tracking method (new products) */
  const chooseType = (key) => {
    const tp = typeOf(key);
    setF((x) => ({
      ...x, productType: key,
      unit: tp && !tp.units.includes(x.unit) ? tp.units[0] : x.unit,
      tracking: tp && isNew ? tp.tracking : x.tracking
    }));
  };
  /* packaging structure (pharmacy): packs above the base unit, largest first */
  const [pack, setPack] = useState(() => (product.packaging || []).map((l) => ({ ...l, per: l.per, price: l.price ?? "" })));
  const suppliers = useApi(profile.medicine || profile.electronics || profile.fabric ? "/api/suppliers" : null);
  const foodSettings = useApi(profile.food ? "/api/food/settings" : null);   // kitchen stations
  /* choosing a dosage form fills its usual packaging, unless counts were already entered */
  const chooseForm = (form) => {
    setF((x) => ({ ...x, dosageForm: form }));
    if (!form || pack.some((l) => String(l.per).trim())) return;
    const tpl = templateFor(form);
    setPack(tpl.packaging);
    setF((x) => ({ ...x, dosageForm: form, unit: tpl.unit }));
  };
  const [barcodes, setBarcodes] = useState([]);        // packaging barcodes [{ barcode, label, qty }]
  const details = useApi(isNew ? null : `/api/products/${product.id}/details`);
  useEffect(() => { if (details.data) setBarcodes(details.data.barcodes); }, [details.data]);
  const sub = useSubmit();
  const draft = useDraft("product");
  /* opening stock, entered with a new product (saved together with it); its fields follow the product: quantity,
     batch & expiry, serial / IMEI numbers, or fabric rolls. Menu items and extras have no stock. */
  const canOpen = isNew && can("stock.add");
  const [op, setOp] = useState({ qty: "", devices: [], rolls: { unit: "yard", rolls: [] } });
  const setOpQty = (e) => { const v = e.target.value; setOp((x) => ({ ...x, qty: v })); };
  const noStock = Boolean(profile.itemKinds) && ["menu", "modifier"].includes(f.itemKind);
  const serialTracked = ["serial", "imei", "serial_imei"].includes(f.tracking);
  const rollOpening = f.tracking === "roll";
  /* fabric: unit "Roll" = sold from rolls; the roll section is priced per yard (saved per meter: 1 yd = 0.9144 m) */
  const fabricRoll = profile.fabric && f.tracking === "roll";
  const rollLocked = profile.fabric && !isNew && Number(product.stock) !== 0;   // sold from rolls or not can change only with no stock
  const chooseUnit = (u) => setF((x) => (profile.fabric && u === "roll" ? { ...x, tracking: "roll", unit: "meter" } : { ...x, tracking: x.tracking === "roll" ? "qty" : x.tracking, unit: u }));
  const [yd, setYd] = useState(() => yardsOf(product));
  const [image, setImage] = useState(null);            // newly chosen File
  const [preview, setPreview] = useState(null);
  const [removeImage, setRemoveImage] = useState(false);
  const [owner, setOwner] = useState(null);            // product that already has the scanned / typed barcode
  const [camera, setCamera] = useState(false);
  const fileRef = useRef(null);
  const options = useApi("/api/products/filters");      // existing brands / categories as suggestions
  useEffect(() => () => preview && URL.revokeObjectURL(preview), [preview]);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));
  const pick = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImage(file); setPreview(URL.createObjectURL(file)); setRemoveImage(false);
  };
  const shown = preview || (!removeImage && product.imagePath ? fileUrl(product.imagePath) : null);
  const unitList = uniqList([...((profile.electronics && typeOf(f.productType)?.units) || profile.units || UNITS), ...cat.units]);
  const units = unitList.includes(f.unit) || !f.unit ? unitList : [f.unit, ...unitList];
  const fullName = [f.name, ...profile.variants.map((v) => f[v])].filter((v) => v && String(v).trim()).join(" ");

  /* barcode check (scanner, camera or typed + Enter / leaving the field) */
  const checkBarcode = async (code) => {
    const value = String(code || "").trim();
    setOwner(null);
    if (!value) return;
    setF((x) => ({ ...x, barcode: value }));
    if (business?.allowDuplicateCodes) return;
    try {
      const { product: found } = await apiRequest(`/api/products/check-barcode/${encodeURIComponent(value)}`);
      if (found && found.id !== product.id) setOwner(found);
    } catch { /* checked again on save */ }
  };

  const save = async (e) => {
    e.preventDefault();
    if (owner) return;
    const fd = new FormData();
    // clothing: attributes the category does not use are not kept (e.g. a bag has no size)
    const unused = (k) => (profile.fashion && ["size", "shade", "formula", "packSize"].includes(k) && !variantFields.includes(k)) || (!profile.itemKinds && ["itemKind", "station"].includes(k));
    const values = jCost !== null ? { ...f, costPrice: jCost } : fabricRoll ? { ...f, ...metersOf(yd, rollLocked ? f.costPrice : null) } : f;
    Object.keys(EMPTY).forEach((k) => fd.append(k, unused(k) || values[k] === null || values[k] === undefined ? "" : String(values[k])));
    if (profile.extraBarcodes) fd.append("barcodes", JSON.stringify(barcodes.filter((b) => String(b.barcode).trim())));
    if (profile.electronics) fd.append("specs", JSON.stringify(Object.fromEntries(Object.entries(specs).filter(([k, v]) => specFields.includes(k) && String(v).trim()))));
    if (profile.packaging) fd.append("packaging", JSON.stringify(pack.filter((l) => String(l.name).trim()).map((l) => ({ ...l, price: l.sell && l.price !== "" ? l.price : null }))));
    if (isNew && f.variantOf) fd.append("variantOf", String(f.variantOf));
    if (canOpen && !noStock && (rollOpening ? op.rolls.rolls.length > 0 : Number(op.qty) > 0)) {
      fd.append("opening", JSON.stringify({ qty: op.qty,
        ...(serialTracked ? { devices: op.devices } : {}), ...(rollOpening ? { rolls: rollsPayload(op.rolls), lengthUnit: op.rolls.unit } : {}) }));
    }
    if (image) fd.append("image", image);
    if (removeImage) fd.append("removeImage", "true");
    const ok = await sub.run(() => apiRequest(isNew ? "/api/products" : `/api/products/${product.id}`, { method: isNew ? "POST" : "PUT", body: fd }));
    if (ok) { if (isNew) await draft.finish(); onSaved(ok, f); }
  };
  const err = sub.fieldErrors;
  const usedBy = sub.formError?.data?.usedBy;
  const variants = (details.data?.variants || []).filter((v) => v.id !== product.id);
  const title = isNew ? (f.variantOf ? fill(t("ui.products.newVariantOf"), { name: f.name }) : t("ui.products.add")) : t("ui.products.edit");
  return (
    <Modal title={title} onClose={onClose} wide>
      <form onSubmit={save} className="form-grid form-grid--2 sheet-form">
        {isNew && (
          <div className="ff ff--full">
            <DraftBar draft={draft} canSave={Boolean(f.name || f.barcode)} title={fullName || f.barcode}
              getData={() => ({ f, barcodes, ...(fabricRoll ? { yd } : {}) })} onLoad={(d) => { setOwner(null); setF({ ...EMPTY, ...d.f }); if (d.yd) setYd((x) => ({ ...x, ...d.yd })); setBarcodes(d.barcodes || []); }} />
            {image && <small className="ff__hint">{t("ui.drafts.noPhoto")}</small>}
          </div>
        )}
        <div className="ff ff--full prod-photo">
          <span className="ff__label">{t("ui.products.image")}</span>
          <div className="prod-photo__row">
            <button type="button" className="prod-photo__drop" onClick={() => fileRef.current?.click()} aria-label={t(shown ? "ui.products.imageChange" : "ui.products.imageChoose")}>
              {shown ? <img src={shown} alt="" /> : <Icon name="image" />}
            </button>
            <div className="prod-photo__actions">
              <button type="button" className="btn btn--outline btn--sm" onClick={() => fileRef.current?.click()}><Icon name="upload" /><span>{t(shown ? "ui.products.imageChange" : "ui.products.imageChoose")}</span></button>
              {shown && <button type="button" className="link-btn" onClick={() => { setImage(null); setPreview(null); setRemoveImage(true); }}>{t("ui.products.imageRemove")}</button>}
              {err.image && <span className="ff__error">{t(`ui.errors.${err.image}`)}</span>}
            </div>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={pick} />
          </div>
        </div>

        <div className={"ff" + (profile.fabric ? "" : " ff--full")}>
          <span className="ff__label">{t("ui.products.barcode")}</span>
          <div className="barcode-row">
            <input className={"input" + (err.barcode || owner ? " has-error" : "")} value={f.barcode} onChange={(e) => { setOwner(null); setF({ ...f, barcode: e.target.value }); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); checkBarcode(f.barcode); } }} onBlur={() => checkBarcode(f.barcode)}
              placeholder={t("ui.products.barcodePh")} aria-label={t("ui.products.barcode")} />
            <button type="button" className="btn btn--navy" onClick={() => setCamera(true)}><Icon name="barcode" /><span>{t("ui.pos.scan")}</span></button>
          </div>
          {(err.barcode || owner) && <span className="ff__error">{fill(t("ui.errors.barcodeTaken"), { product: owner?.name || usedBy || "" })}</span>}
          {owner && (
            <FoundCard product={owner} stockLabel={fill(t("ui.stock.totalNow"), { qty: qty(owner.totalStock ?? owner.stock), unit: owner.unit })}>
              <p className="muted">{t("ui.products.barcodeExistsHelp")}</p>
              <div className="form-actions found-card__actions">
                {onOpen && can("products.edit") && <button type="button" className="btn btn--outline btn--sm" onClick={() => onOpen(owner)}>{t("ui.products.openExisting")}</button>}
                {can("stock.add") && <Link className="btn btn--primary btn--sm" to="/app/m/stock?tab=add">{t("ui.stock.tabs.add")}</Link>}
              </div>
            </FoundCard>
          )}
        </div>

        {profile.fabric ? (
          <FabricFields f={f} setF={setF} set={set} yd={yd} setYd={setYd} err={err} cat={cat} L={L} suppliers={suppliers.data?.suppliers || []} units={units}
            colorOptions={colorOptions} rollLocked={rollLocked} chooseUnit={chooseUnit} costView={costView} costEdit={costEdit} usedBy={usedBy} />
        ) : (<>
        <Field label={t("ui.common.name")} error={err.name}><input className="input" value={f.name} onChange={set("name")} placeholder={t("ui.products.namePh")} /></Field>
        <Field label={t("ui.products.sku")} error={err.sku} hint={err.sku === "duplicate" && usedBy ? fill(t("ui.products.skuUsedBy"), { name: usedBy }) : undefined}>
          <input className="input" value={f.sku} onChange={set("sku")} placeholder={t("ui.products.sku")} />
        </Field>
        {/* category first: it decides the subcategories and (clothing) the variant fields */}
        <div className="ff">
          <span className="ff__label">{L("category")}</span>
          <SearchSelect freeText value={f.category} onChange={(x) => setF((y) => ({ ...y, category: x, subcategory: x === y.category ? y.subcategory : "" }))}
            onCreate={(x) => setF((y) => ({ ...y, category: x, subcategory: "" }))} createLabel={t("ui.common.add")}
            options={asOptions(cat.categories)} placeholder={L("category")} searchPlaceholder={t("ui.common.searchPh")} />
        </div>
        {!profile.hiddenFields?.includes("subcategory") && (
          <div className="ff">
            <span className="ff__label">{`${L("subcategory")} ${t("ui.common.optional")}`}</span>
            <SearchSelect freeText value={f.subcategory} onChange={(x) => setF((y) => ({ ...y, subcategory: x }))} onCreate={(x) => setF((y) => ({ ...y, subcategory: x }))} createLabel={t("ui.common.add")}
              options={asOptions(cat.subcategoriesOf(f.category))} placeholder={L("subcategory")} searchPlaceholder={t("ui.common.searchPh")} />
          </div>
        )}
        <div className="ff">
          <span className="ff__label">{L("brand")}</span>
          <SearchSelect freeText value={f.brand} onChange={(x) => setF((y) => ({ ...y, brand: x }))} onCreate={(x) => setF((y) => ({ ...y, brand: x }))} createLabel={t("ui.common.add")}
            options={asOptions(cat.brands)} placeholder={L("brand")} searchPlaceholder={t("ui.common.searchPh")} />
        </div>

        {profile.itemKinds && (
          <>
            <Field label={t("ui.food.itemKind")} error={err.itemKind}>
              <select className="input" value={f.itemKind || "goods"} onChange={set("itemKind")}>{profile.itemKinds.map((k) => <option key={k} value={k}>{t(`ui.food.kinds.${k}`)}</option>)}</select>
            </Field>
            {["menu", "modifier"].includes(f.itemKind) && (
              <Field label={`${t("ui.food.station")} ${t("ui.common.optional")}`}>
                <select className="input" value={f.station} onChange={set("station")}>
                  <option value="">—</option>
                  {uniqList([...(foodSettings.data?.stations || profile.food?.stations || []), f.station]).map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </Field>
            )}
          </>
        )}
        {profile.electronics && (
          <>
            <Field label={t("ui.products.productType")}>
              <select className="input input--type-sm" value={f.productType} onChange={(e) => chooseType(e.target.value)}>
                <option value="">{t("ui.common.choose")}</option>
                {PRODUCT_TYPES.map((x) => <option key={x.key} value={x.key}>{x.key}</option>)}
              </select>
            </Field>
            <Field label={`${t("ui.products.modelNumber")} ${t("ui.common.optional")}`}><input className="input" value={f.modelNumber} onChange={set("modelNumber")} placeholder={t("ui.products.modelNumberPh")} /></Field>
          </>
        )}
        {variantFields.map((v) => (
          <Field key={v} label={`${L(v)} ${t("ui.common.optional")}`} error={err[v]}>
            <div className="qty-unit">
              {profile.fashion && v === "size" ? (
                <SearchSelect freeText value={f.size} onChange={(x) => setF((y) => ({ ...y, size: x }))} onCreate={(x) => setF((y) => ({ ...y, size: x }))} createLabel={t("ui.common.add")}
                  options={sizeOptions} placeholder={L("size")} searchPlaceholder={t("ui.common.searchPh")} />
              ) : profile.fashion && v === "shade" ? (
                <SearchSelect freeText value={f.shade} onChange={(x) => setF((y) => ({ ...y, shade: x }))} onCreate={(x) => setF((y) => ({ ...y, shade: x }))} createLabel={t("ui.common.add")}
                  options={colorOptions} placeholder={L("shade")} searchPlaceholder={t("ui.common.searchPh")} />
              ) : <input className="input" value={f[v]} onChange={set(v)} placeholder={t(`ui.products.${profile.labels?.[v] || v}Ph`)} />}
              {profile.electronics && v === "size" && variantFromSpecs(specs) && f.size !== variantFromSpecs(specs) && (
                <button type="button" className="btn btn--outline btn--sm" onClick={() => setF((x) => ({ ...x, size: variantFromSpecs(specs) }))} title={variantFromSpecs(specs)}>{t("ui.products.fromSpecs")}</button>
              )}
            </div>
          </Field>
        ))}
        {profile.medicine && (
          <>
            <Field label={`${t("ui.products.genericName")} ${t("ui.common.optional")}`}><input className="input" value={f.genericName} onChange={set("genericName")} placeholder={t("ui.products.genericNamePh")} /></Field>
            <Field label={t("ui.products.dosageForm")}>
              <select className="input" value={f.dosageForm} onChange={(e) => chooseForm(e.target.value)}>
                <option value="">{t("ui.common.choose")}</option>
                {Object.keys(DOSAGE_FORMS).map((k) => <option key={k} value={k}>{t(`ui.products.forms.${k}`)}</option>)}
              </select>
            </Field>
          </>
        )}
        {profile.fashion && (
          <>
            <Field label={`${t("ui.products.modelStyle")} ${t("ui.common.optional")}`}><input className="input" value={f.modelNumber} onChange={set("modelNumber")} placeholder={t("ui.products.modelStyle")} /></Field>
            <Field label={`${t("ui.products.collection")} ${t("ui.common.optional")}`}>
              <SearchSelect freeText value={f.collection} onChange={(x) => setF((y) => ({ ...y, collection: x }))} onCreate={(x) => setF((y) => ({ ...y, collection: x }))} createLabel={t("ui.common.add")}
                options={asOptions(cat.collections)} placeholder={t("ui.products.collection")} searchPlaceholder={t("ui.common.searchPh")} />
            </Field>
            <Field label={`${t("ui.products.season")} ${t("ui.common.optional")}`}>
              <SearchSelect freeText value={f.season} onChange={(x) => setF((y) => ({ ...y, season: x }))} onCreate={(x) => setF((y) => ({ ...y, season: x }))} createLabel={t("ui.common.add")}
                options={asOptions(cat.seasons)} placeholder={t("ui.products.season")} searchPlaceholder={t("ui.common.searchPh")} />
            </Field>
          </>
        )}
        {f.name && fullName !== f.name && <p className="ff__hint ff--full">{fill(t("ui.products.showsAs"), { name: fullName })}</p>}

        {profile.jewelry && (
          <>
            <Field label={t("ui.jewelry.metal")}>
              <select className="input" value={f.metal} onChange={(e) => setF((x) => ({ ...x, metal: e.target.value, purity: "" }))}>
                <option value="">{t("ui.common.choose")}</option>
                {(profile.metals || ["gold", "silver"]).map((x) => <option key={x} value={x}>{metalName(t, x)}</option>)}
              </select>
            </Field>
            <Field label={t("ui.jewelry.purity")}>
              <select className="input" value={f.purity} onChange={set("purity")} disabled={!f.metal}>
                <option value="">{t("ui.common.choose")}</option>
                {purities(f.metal).map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </Field>
            <Field label={t("ui.jewelry.grossWeight")} error={err.grossWeight}><input className="input" type="number" min="0" step={wStep} value={f.grossWeight} onChange={set("grossWeight")} placeholder={t("ui.jewelry.grams")} /></Field>
            <Field label={`${t("ui.jewelry.stoneWeight")} ${t("ui.common.optional")}`} error={err.stoneWeight}><input className="input" type="number" min="0" step={wStep} value={f.stoneWeight} onChange={set("stoneWeight")} placeholder={t("ui.jewelry.grams")} /></Field>
            <Field label={t("ui.jewelry.netWeight")}><input className="input packaging__total" readOnly tabIndex={-1} value={`${jNet.toFixed(jRates.data?.weightDecimals ?? 3)} g`} /></Field>
            {costView && (
              <Field label={t("ui.jewelry.costPerGram")} error={err.costPerGram || err.pricingMode}>
                <input className="input" type="number" min="0" step="any" value={f.costPerGram} onChange={set("costPerGram")} placeholder={t("ui.jewelry.costPerGram")} disabled={!costEdit} />
              </Field>
            )}
            {f.pricingMode === "weight" && (
              <>
                <Field label={`${t("ui.jewelry.making")} ${t("ui.common.optional")}`} error={err.makingCharge}>
                  <div className="qty-unit">
                    <input className="input" type="number" min="0" step="any" value={f.makingCharge} onChange={set("makingCharge")} placeholder={t("ui.jewelry.making")} />
                    <select className="input input--auto" value={f.makingType} onChange={set("makingType")}><option value="per_gram">{t("ui.jewelry.perGram")}</option><option value="fixed">{t("ui.jewelry.fixedAmount")}</option></select>
                  </div>
                </Field>
                <Field label={`${t("ui.jewelry.extra")} ${t("ui.common.optional")}`} error={err.extraCharge}><input className="input" type="number" min="0" step="any" value={f.extraCharge} onChange={set("extraCharge")} placeholder={t("ui.jewelry.extra")} /></Field>
                <p className="ff--full jewel-price">{jPrice !== null
                  ? fill(t("ui.jewelry.pricePreview"), { net: jNet.toFixed(jRates.data?.weightDecimals ?? 3), rate: m(jRate), making: m(jMaking), extra: m(Number(f.extraCharge) || 0), price: m(jPrice) })
                  : t(f.metal && f.purity ? "ui.jewelry.noRateHint" : "ui.jewelry.pickPurity")}</p>
              </>
            )}
            <div className="ff">
              <label className="checkbox"><input type="checkbox" checked={f.uniqueItem} onChange={set("uniqueItem")} /><span>{t("ui.jewelry.unique")}</span></label>
            </div>
            <Field label={t("ui.jewelry.itemStatusLabel")}>
              <select className="input" value={f.itemStatus} onChange={set("itemStatus")} disabled={f.itemStatus === "sold"}>
                {(f.itemStatus === "sold" ? ["sold"] : ["active", "returned", "damaged"]).map((x) => <option key={x} value={x}>{t(`ui.jewelry.itemStatus.${x}`)}</option>)}
              </select>
            </Field>
          </>
        )}
        {!profile.hiddenFields?.includes("description") && <Field label={`${t("ui.common.description")} ${t("ui.common.optional")}`} full><textarea className="input" rows={2} value={f.description} onChange={set("description")} placeholder={t("ui.common.description")} /></Field>}
        {profile.electronics && <Field label={`${t("ui.products.countryOfOrigin")} ${t("ui.common.optional")}`}><input className="input" value={f.countryOfOrigin} onChange={set("countryOfOrigin")} placeholder={t("ui.products.countryOfOrigin")} /></Field>}
        {(profile.medicine || profile.electronics) && (
          <>
            <Field label={`${t("ui.products.manufacturer")} ${t("ui.common.optional")}`}><input className="input" value={f.manufacturer} onChange={set("manufacturer")} placeholder={t("ui.products.manufacturer")} /></Field>
            <Field label={`${t("ui.common.supplier")} ${t("ui.common.optional")}`} error={err.supplierId}>
              <select className="input" value={f.supplierId} onChange={set("supplierId")}>
                <option value="">—</option>
                {(suppliers.data?.suppliers || []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </Field>
          </>
        )}
        <Field label={L("unit")} error={err.unit || err.tracking}>
          <select className="input" value={f.unit} onChange={(e) => chooseUnit(e.target.value)}>
            {units.map((u) => <option key={u} value={u}>{unitFull(t, u)}</option>)}
          </select>
        </Field>
        {profile.serials && (
          <Field label={t("ui.products.tracking")} error={err.tracking}>
            <select className="input" value={f.tracking} onChange={set("tracking")}>{TRACKING.map((x) => <option key={x} value={x}>{t(`ui.products.trackingOptions.${x}`)}</option>)}</select>
          </Field>
        )}
        {profile.packaging && <PackagingEditor pack={pack} setPack={setPack} unit={f.unit} sellingPrice={f.sellingPrice} errors={err} />}
        {/* prices (every business type): cost (costs.view / costs.edit), retail, wholesale, minimum, and who may change the price at a sale */}
        {!costView ? null : profile.jewelry
          ? <Field label={L("costPrice")} error={err.costPrice} hint={jCost !== null ? fill(t("ui.jewelry.costFormula"), { net: jNet.toFixed(jRates.data?.weightDecimals ?? 3), rate: m(Number(f.costPerGram) || 0) }) : undefined}>
              <input className="input packaging__total" readOnly tabIndex={-1} value={jCost !== null ? m(jCost) : f.costPrice === "" ? "—" : m(Number(f.costPrice) || 0)} />
            </Field>
          : !costEdit
            ? <Field label={L("costPrice")}><input className="input packaging__total" readOnly tabIndex={-1} value={m(Number(f.costPrice) || 0)} /></Field>
            : <Field label={L("costPrice")} error={err.costPrice}><input className="input" type="number" min="0" step="any" value={f.costPrice} onChange={set("costPrice")} placeholder={L("costPrice")} /></Field>}
        <Field label={profile.jewelry && f.pricingMode === "weight" ? t("ui.jewelry.fallbackPrice") : L("sellingPrice")} error={err.sellingPrice}><input className="input" type="number" min="0" step="any" value={f.sellingPrice} onChange={set("sellingPrice")} placeholder={L("sellingPrice")} /></Field>
        {!profile.hiddenFields?.includes("wholesalePrice") && <Field label={`${t("ui.products.wholesalePrice")} ${t("ui.common.optional")}`} error={err.wholesalePrice}><input className="input" type="number" min="0" step="any" value={f.wholesalePrice} onChange={set("wholesalePrice")} placeholder={t("ui.products.wholesalePrice")} /></Field>}
        <Field label={`${t("ui.products.minPrice")} ${t("ui.common.optional")}`} error={err.minPrice}><input className="input" type="number" min="0" step="any" value={f.minPrice} onChange={set("minPrice")} placeholder={t("ui.products.minPrice")} /></Field>
        <Field label={t("ui.pricing.priceEdit")} error={err.priceEdit}>
          <select className="input" value={f.priceEdit || "permission"} onChange={set("priceEdit")}>
            {PRICE_EDIT.map((x) => <option key={x} value={x}>{t(`ui.pricing.priceEditOptions.${x}`)}</option>)}
          </select>
        </Field>
        <Field label={L("lowStockAlert")} error={err.minStock}><input className="input" type="number" min="0" step="any" value={f.minStock} onChange={set("minStock")} placeholder={L("lowStockAlert")} /></Field>
        {profile.warranties && (
          <>
            <Field label={`${t("ui.warranty.duration")} ${t("ui.common.optional")}`} error={err.warrantyMonths}><input className="input" type="number" min="0" max="240" step="1" value={f.warrantyMonths} onChange={set("warrantyMonths")} placeholder={t("ui.warranty.duration")} /></Field>
            <Field label={`${t("ui.warranty.provider")} ${t("ui.common.optional")}`}><input className="input" value={f.warrantyProvider} onChange={set("warrantyProvider")} placeholder={t("ui.warranty.providerPh")} /></Field>
            <Field label={`${t("ui.warranty.terms")} ${t("ui.common.optional")}`} full><input className="input" value={f.warrantyTerms} onChange={set("warrantyTerms")} maxLength={255} placeholder={t("ui.warranty.terms")} /></Field>
          </>
        )}
        {profile.electronics && specFields.length > 0 && (
          <div className="ff ff--full specs">
            <div className="specs__grid">
              {specFields.map((k) => (
                <label key={k} className="specs__field">
                  <span>{k}</span>
                  <input className="input" value={specs[k] || ""} onChange={(e) => setSpecs((x) => ({ ...x, [k]: e.target.value }))} placeholder={k} />
                </label>
              ))}
            </div>
          </div>
        )}
        {profile.electronics && <Field label={`${t("ui.products.notes")} ${t("ui.common.optional")}`} full><textarea className="input" rows={2} value={f.notes} onChange={set("notes")} placeholder={t("ui.products.notes")} /></Field>}
        {profile.medicine && (
          <>
            <div className="ff">
              <label className="checkbox"><input type="checkbox" checked={f.rxRequired} onChange={set("rxRequired")} /><span>{t("ui.products.rxRequired")}</span></label>
            </div>
            <Field label={`${t("ui.products.storage")} ${t("ui.common.optional")}`}><input className="input" value={f.storageInstructions} onChange={set("storageInstructions")} placeholder={t("ui.products.storagePh")} maxLength={255} /></Field>
          </>
        )}
        <Field label={t("ui.products.productStatus")}>
          <select className="input" value={f.isActive ? "active" : "archived"} onChange={(e) => setF((x) => ({ ...x, isActive: e.target.value === "active" }))}>
            <option value="active">{t("ui.products.statusValues.active")}</option>
            <option value="archived">{t("ui.products.statusValues.archived")}</option>
          </select>
        </Field>
        </>)}

        {/* packaging barcodes are no longer edited here; codes already saved are kept (loaded and sent back unchanged) */}

        {!isNew && (profile.variants.length > 1 || profile.variantGroups) && (
          <div className="ff ff--full variant-list">
            <span className="ff__label">{t("ui.products.otherVariants")}</span>
            {variants.length === 0 ? <small className="ff__hint">{t("ui.products.noVariants")}</small> : (
              <ul>
                {variants.map((v) => (
                  <li key={v.id}><button type="button" className="link-btn" onClick={() => onOpen?.(v)}>{v.name}</button><small className="muted"> · {qty(v.stock)} {v.unit}{!v.isActive ? ` · ${t("ui.products.statusValues.archived")}` : ""}</small></li>
                ))}
              </ul>
            )}
            {profile.fashion && <div><button type="button" className="btn btn--primary btn--sm" onClick={() => setMatrix(true)}><Icon name="grid" /><span>{t("ui.lists.createVariants")}</span></button></div>}
            {onOpen && <div><button type="button" className="btn btn--outline btn--sm" onClick={() => onOpen(variantTemplate({ ...product, ...f, specs, id: product.id }))}><Icon name="copy" /><span>{t("ui.products.addVariant")}</span></button></div>}
          </div>
        )}

        <datalist id="brand-options">{(options.data?.brands || []).map((b) => <option key={b.id} value={b.name} />)}</datalist>
        <datalist id="category-options">{(options.data?.categories || []).map((c) => <option key={c.id} value={c.name} />)}</datalist>
        {/* opening stock: one quantity box (serial / IMEI products then ask for each number, fabric rolls for each roll) */}
        {canOpen && !noStock && (rollOpening ? (
          <div className="ff ff--full"><span className="ff__label">{t("ui.products.openingTitle")}</span><RollEntry simple value={op.rolls} onChange={(rolls) => setOp((x) => ({ ...x, rolls }))} errors={err} /></div>
        ) : (<>
          <Field label={t("ui.products.openingTitle")} error={err.openingQty}>
            <input className="input" type="number" min="0" max={f.uniqueItem ? 1 : undefined} step={serialTracked || f.uniqueItem ? 1 : "any"} inputMode="decimal" value={op.qty} onChange={setOpQty} placeholder={t("ui.products.openingPh")} />
          </Field>
          {serialTracked && Number.isInteger(Number(op.qty)) && Number(op.qty) > 0 && (
            <div className="ff--full"><DeviceEntry tracking={f.tracking} qty={Number(op.qty)} value={op.devices} onChange={(devices) => setOp((x) => ({ ...x, devices }))} errors={err} /></div>
          )}
        </>))}
        <FormError error={err.barcode || err.sku || Object.keys(err).some((k) => k.startsWith("barcodes.")) ? null : sub.formError} />
        <div className="form-actions ff--full sheet-actions">
          <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
          <button type="submit" className="btn btn--primary" disabled={sub.busy || Boolean(owner)}>{t(sub.busy ? "ui.common.saving" : "ui.common.save")}</button>
        </div>
      </form>
      {camera && <CameraScanner onCode={(code) => { setCamera(false); checkBarcode(code); }} onClose={() => setCamera(false)} />}
      {matrix && <VariantMatrix product={{ ...product, ...f, id: product.id }} fields={variantFields} onClose={() => setMatrix(false)}
        onDone={(r) => { setMatrix(false); onSaved({ id: product.id, variants: r }, f); }} />}
    </Modal>
  );
}

/*
 * Packaging structure (pharmacy): e.g. Carton → Box → Strip → tablet, with "Boxes per Carton", "Strips per Box",
 * "Tablets per Strip" and a calculator: Cartons × … = total tablets (updates as you type; it does not add stock).
 */
/*
 * Delete a product (products.delete). The server says first whether it can be deleted: a product never
 * sold, bought, returned or transferred can; one with history can't, and archiving is offered instead.
 * Deleting always asks for confirmation, for the owner too.
 */
function DeleteProduct({ product, onClose, onDone, onArchive }) {
  const { t } = useLanguage();
  const check = useApi(`/api/products/${product.id}/delete-check`);
  const sub = useSubmit();
  const c = check.data;
  const name = product.name;
  const remove = async () => {
    const ok = await sub.run(() => apiRequest(`/api/products/${product.id}`, { method: "DELETE" }));
    if (ok) onDone();
    else check.reload();   // used meanwhile: show why
  };
  return (
    <Modal title={t("ui.products.del.title")} onClose={onClose} footer={
      <div className="form-actions">
        <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
        {c?.canDelete && <button type="button" className="btn btn--danger" disabled={sub.busy} onClick={remove}><Icon name="trash" /><span>{t("ui.products.del.button")}</span></button>}
        {c && !c.canDelete && c.isActive && onArchive && <button type="button" className="btn btn--primary" onClick={onArchive}><Icon name="archive" /><span>{t("ui.products.del.archive")}</span></button>}
      </div>
    }>
      <div className="del-product">
        <div className="del-product__head">
          <span className="prod-thumb">{product.imagePath ? <img src={fileUrl(product.imagePath)} alt="" /> : <Icon name="package" />}</span>
          <div><strong>{name}</strong>{product.sku && <small className="cell-sub">{product.sku}</small>}</div>
        </div>
        {check.loading && !c ? <p className="muted">{t("ui.products.del.checking")}</p> : check.error ? <FormError error={check.error} /> : c?.canDelete ? (
          <>
            <p className="del-product__warn"><Icon name="alert" /> {fill(t("ui.products.del.confirm"), { name })}</p>
            {c.stock !== 0 && <p>{fill(t("ui.products.del.stock"), { n: qty(c.stock), unit: unitName(t, c.unit) })}</p>}
            {c.variants > 0 && <p className="muted">{fill(t("ui.products.del.variants"), { n: c.variants })}</p>}
          </>
        ) : c && (
          <>
            <p>{fill(t("ui.products.del.blocked"), { name, list: c.blockers.map((b) => t(`ui.products.del.blockers.${b}`)).join(", ") })}</p>
            <p className="muted">{c.isActive ? t("ui.products.del.archiveInstead") : t("ui.products.del.archivedNote")}</p>
          </>
        )}
        <FormError error={sub.formError} />
      </div>
    </Modal>
  );
}

function PackagingEditor({ pack, setPack, unit, sellingPrice, errors }) {
  const { t, lang } = useLanguage();
  // English labels use plurals: "Boxes per Carton", "Tablets per Strip"
  const many = (w) => (lang !== "en" || !w || w === "…" ? w : (w[0].toUpperCase() + w.slice(1)).replace(/(x|s|ch|sh)$/i, "$1e") + "s");
  const m = useMoney();
  const [calc, setCalc] = useState("");
  const base = unitName(t, unit);
  const product = { unit, packaging: pack, sellingPrice: Number(sellingPrice) || 0 };
  const setLevel = (i, k, v) => setPack((list) => list.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const childOf = (i) => (i + 1 < pack.length ? pack[i + 1].name || "…" : base);
  const top = pack[0];
  const total = top ? unitsPer(product, top.name) : null;
  const calcTotal = total && Number(calc) > 0 ? Math.round(Number(calc) * total * 10000) / 10000 : null;
  return (
    <div className="ff ff--full packaging">
      <span className="ff__label">{t("ui.products.packagingTitle")}</span>
      {pack.map((l, i) => (
        <div key={i} className="packaging__row">
          <input className={"input" + (errors[`packaging.${i}.name`] ? " has-error" : "")} value={l.name} onChange={(e) => setLevel(i, "name", e.target.value)}
            list="pack-names" placeholder={t("ui.products.packName")} aria-label={t("ui.products.packName")} />
          <label className="packaging__per">
            <span>{fill(t("ui.products.perLabel"), { child: many(childOf(i)), pack: l.name || "…" })}</span>
            <input className={"input" + (errors[`packaging.${i}.per`] ? " has-error" : "")} type="number" min="0" step="any" inputMode="numeric" value={l.per}
              onChange={(e) => setLevel(i, "per", e.target.value)} />
          </label>
          <label className="checkbox packaging__flag"><input type="checkbox" checked={l.buy !== false} onChange={(e) => setLevel(i, "buy", e.target.checked)} /><span>{t("ui.products.buyUnit")}</span></label>
          <label className="checkbox packaging__flag"><input type="checkbox" checked={Boolean(l.sell)} onChange={(e) => setLevel(i, "sell", e.target.checked)} /><span>{t("ui.products.sellUnit")}</span></label>
          {l.sell ? (
            <label className="packaging__price">
              <span>{fill(t("ui.products.pricePer"), { pack: l.name || "…" })}</span>
              <input className={"input" + (errors[`packaging.${i}.price`] ? " has-error" : "")} type="number" min="0" step="any" value={l.price}
                onChange={(e) => setLevel(i, "price", e.target.value)} placeholder={unitsPer(product, l.name) ? m(packPrice(product, l.name)) : ""} />
            </label>
          ) : <span />}
          <button type="button" className="icon-btn" onClick={() => setPack((list) => list.filter((_, j) => j !== i))} aria-label={t("ui.common.remove")}><Icon name="x" /></button>
        </div>
      ))}
      <div className="packaging__base"><Icon name="package" /> {fill(t("ui.products.baseUnitRow"), { unit: base })}</div>
      {errors.packaging && <span className="ff__error">{t("ui.products.packSameAsUnit")}</span>}
      <div className="packaging__actions">
        <button type="button" className="btn btn--outline btn--sm" onClick={() => setPack((list) => [{ name: "", per: "", buy: true, sell: false, price: "" }, ...list])}><Icon name="plus" /><span>{t("ui.products.addLargerPack")}</span></button>
        <button type="button" className="btn btn--outline btn--sm" onClick={() => setPack((list) => [...list, { name: "", per: "", buy: false, sell: true, price: "" }])}><Icon name="plus" /><span>{fill(t("ui.products.addSmallerPack"), { unit: base })}</span></button>
      </div>
      {top && (
        <div className="packaging__calc">
          <label>
            <span>{fill(t("ui.products.calcQty"), { pack: many(top.name || "…") })}</span>
            <input className="input" type="number" min="0" step="any" value={calc} onChange={(e) => setCalc(e.target.value)} placeholder="0" />
          </label>
          <label>
            <span>{fill(t("ui.products.calcTotal"), { unit: many(base) })}</span>
            <input className="input packaging__total" readOnly tabIndex={-1} value={calcTotal === null ? "" : qty(calcTotal)} placeholder={total ? "0" : t("ui.products.calcIncomplete")} />
          </label>
          <p className="packaging__chain">
            {total ? (Number(calc) > 0 ? breakdown(product, top.name, calc, (u) => unitName(t, u)) : breakdown(product, top.name, 1, (u) => unitName(t, u))) : t("ui.products.calcIncomplete")}
          </p>
          <small className="ff__hint">{t("ui.products.calcHint")}</small>
        </div>
      )}
      <datalist id="pack-names">{PACK_NAMES.map((n) => <option key={n} value={n} />)}</datalist>
    </div>
  );
}

/* Owner setting (electronics): extra technical specification fields per product type. */
function SpecFieldsSettings({ onClose }) {
  const { t } = useLanguage();
  const cur = useApi("/api/products/spec-fields");
  const [type, setType] = useState(PRODUCT_TYPES[0].key);
  const [fields, setFields] = useState(null);
  const [name, setName] = useState("");
  useEffect(() => { if (cur.data && !fields) setFields(cur.data.fields || {}); }, [cur.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const sub = useSubmit();
  const extra = fields?.[type] || [];
  const add = () => { const n = name.trim(); if (!n) return; setFields((x) => ({ ...x, [type]: [...new Set([...(x[type] || []), n])] })); setName(""); };
  const remove = (n) => setFields((x) => ({ ...x, [type]: (x[type] || []).filter((y) => y !== n) }));
  const save = async () => { if (await sub.run(() => apiRequest("/api/products/spec-fields", { method: "PUT", body: { fields } }))) onClose(); };
  return (
    <Modal title={t("ui.products.specFields")} onClose={onClose} wide>
      {!fields ? <Loading /> : (
        <div className="form-grid">
          <p className="modal__help">{t("ui.products.specFieldsHelp")}</p>
          <Field label={t("ui.products.productType")}>
            <select className="input" value={type} onChange={(e) => setType(e.target.value)}>{PRODUCT_TYPES.map((x) => <option key={x.key} value={x.key}>{x.key}</option>)}</select>
          </Field>
          <p className="muted">{t("ui.products.specFieldsBuiltIn")}: {typeOf(type)?.specs.join(", ") || "—"}</p>
          <ul className="chip-list">
            {extra.map((n) => <li key={n}>{n}<button type="button" className="link-btn" onClick={() => remove(n)} aria-label={t("ui.common.remove")}> ✕</button></li>)}
          </ul>
          <div className="qty-unit">
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} placeholder={t("ui.products.specFieldPh")} />
            <button type="button" className="btn btn--outline" onClick={add}><Icon name="plus" /><span>{t("ui.common.add")}</span></button>
          </div>
          <FormError error={sub.formError} />
          <div className="form-actions sheet-actions">
            <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
            <button type="button" className="btn btn--primary" disabled={sub.busy} onClick={save}>{t("ui.common.save")}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/* Owner setting: may two products share a SKU or barcode? (normally no) */
function ProductSettings({ onClose }) {
  const { t } = useLanguage();
  const { business, refresh } = useAuth();
  const [allow, setAllow] = useState(Boolean(business?.allowDuplicateCodes));
  const sub = useSubmit();
  const save = async (e) => {
    e.preventDefault();
    if (await sub.run(() => apiRequest("/api/products/settings", { method: "PUT", body: { allowDuplicateCodes: allow } }))) { await refresh(); onClose(); }
  };
  return (
    <Modal title={t("ui.products.settings")} onClose={onClose}>
      <form onSubmit={save} className="form-grid">
        <label className="checkbox"><input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)} /><span>{t("ui.products.allowDuplicates")}</span></label>
        <p className="modal__help">{t("ui.products.allowDuplicatesHelp")}</p>
        <FormError error={sub.formError} />
        <div className="form-actions sheet-actions">
          <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>
          <button type="submit" className="btn btn--primary" disabled={sub.busy}>{t("ui.common.save")}</button>
        </div>
      </form>
    </Modal>
  );
}

/* Product history: stock movements · changes to costs, prices, reorder level and status · batches on hand */
function HistoryModal({ product, lang, onClose }) {
  const { t } = useLanguage();
  const profile = useProfile();
  const m = useMoney();
  const can = usePerm();
  const L = (k) => productLabel(t, profile, k);
  const [tab, setTab] = useState("movements");
  const moves = useApi(`/api/products/${product.id}/movements`);
  const changes = useApi(tab === "changes" ? `/api/products/${product.id}/changes` : null);
  const details = useApi(tab === "batches" ? `/api/products/${product.id}/details` : null);
  const FIELD = { costPrice: L("costPrice"), sellingPrice: L("sellingPrice"), wholesalePrice: t("ui.products.wholesalePrice"), minStock: L("lowStockAlert"),
    status: t("ui.products.productStatus"), trackBatches: t("ui.products.trackBatches"), minPrice: t("ui.products.minPrice"), priceEdit: t("ui.pricing.priceEdit") };
  const value = (field, v) => {
    if (v === null || v === undefined || v === "") return "—";
    if (field === "status") return t(`ui.products.statusValues.${v}`);
    if (field === "priceEdit") return t(`ui.pricing.priceEditOptions.${v}`);
    if (field === "trackBatches") return t(v ? "ui.common.yes" : "ui.common.no");
    if (field === "minStock") return qty(v);
    return m(v);
  };
  const tabs = [
    { id: "movements", label: t("ui.products.tabs.movements"), icon: "history" },
    { id: "changes", label: t("ui.products.tabs.changes"), icon: "activity" },
    ...(profile.batches || product.trackBatches ? [{ id: "batches", label: t("ui.products.tabs.batches"), icon: "calendar" }] : [])
  ];
  return (
    <Modal title={`${t("ui.products.history")} · ${product.name}`} onClose={onClose} wide>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === "movements" && (moves.loading ? <Loading /> : (moves.data?.movements || []).length === 0 ? <EmptyState text={t("ui.common.noResults")} /> : (
        <div className="table-wrap">
          <table className="table table--compact">
            <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.audit.action")}</th><th className="num">{t("ui.common.qty")}</th><th>{t("ui.common.notes")}</th><th>{t("ui.common.user")}</th></tr></thead>
            <tbody>
              {moves.data.movements.map((mv, i) => (
                <tr key={i}>
                  <td>{date(mv.at, lang, true)}</td>
                  <td>{t(`ui.stock.types.${mv.type}`)}</td>
                  <td className={"num " + (mv.change < 0 ? "is-neg" : "is-pos")}>{mv.change > 0 ? "+" : ""}{qty(mv.change)}</td>
                  <td>{mv.note || "—"}</td>
                  <td>{mv.user || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {tab === "changes" && (!changes.data ? <Loading /> : changes.data.changes.length === 0 ? <EmptyState text={t("ui.products.noChanges")} /> : (
        <div className="table-wrap">
          <table className="table table--compact">
            <thead><tr><th>{t("ui.common.date")}</th><th>{t("ui.products.change")}</th><th>{t("ui.common.user")}</th></tr></thead>
            <tbody>
              {changes.data.changes.map((c, i) => (
                <tr key={i}>
                  <td>{date(c.at, lang, true)}</td>
                  <td>
                    {c.action === "product.created"
                      ? <>{t("ui.products.created")}: {can("costs.view") && <>{L("costPrice")} {value("costPrice", c.costPrice)} · </>}{L("sellingPrice")} {value("sellingPrice", c.sellingPrice)}</>
                      : (c.changes || []).map((x, j) => <div key={j}><strong>{FIELD[x.field] || x.field}</strong>: {value(x.field, x.from)} → {value(x.field, x.to)}{c.source ? <small className="muted"> · {c.source}</small> : null}</div>)}
                  </td>
                  <td>{c.user || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {tab === "batches" && (!details.data ? <Loading /> : details.data.batches.length === 0 ? <EmptyState text={t(product.trackBatches ? "ui.products.noBatches" : "ui.products.batchesOff")} /> : (
        <div className="table-wrap">
          <table className="table table--compact">
            <thead><tr><th>{t("ui.stock.location")}</th><th>{t("ui.products.batchNo")}</th><th>{t("ui.products.expiryDate")}</th><th className="num">{t("ui.common.qty")}</th></tr></thead>
            <tbody>
              {details.data.batches.map((b) => (
                <tr key={b.id}>
                  <td>{b.location}</td>
                  <td>{b.batchNo || <span className="muted">{t("ui.products.noBatchNo")}</span>}</td>
                  <td><ExpiryCell value={b.expiryDate} soonDays={profile.expirySoonDays} /></td>
                  <td className="num">{qty(b.qty)} {product.unit}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </Modal>
  );
}
