import { useEffect, useMemo, useRef, useState } from "react";
import Icon from "../components/Icon.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";
import { apiRequest, fileUrl, getTenant } from "../services/api.js";
import { Modal, FormError, useErrorText } from "./ui.jsx";
import { fill } from "./format.js";
import { useProfile } from "./profile.js";

/*
 * Products → Import & export → Import products.
 *   1 File     download the Excel template (this business's product fields + Photo), or choose any .xlsx / .csv
 *              (also an export from another system); photos can be chosen too (matched by name to the Photo column, or to the product name)
 *   2 Columns  each column of the file is matched to a product field (guessed from the column names; the person checks it)
 *   3 Check    every row is tried without saving: rows with a problem are listed with the reason
 *   4 Import   the rows without problems are saved (a row with a problem is skipped)
 * The server does all the checks (routes/productImport.js), with the same rules as the Add product form.
 */

/* the business's own words for some fields (e.g. Strength in a pharmacy), used in the template and to match columns */
export function useFieldLabels() {
  const { t } = useLanguage();
  const profile = useProfile();
  return useMemo(() => {
    const out = {};
    for (const [key, word] of Object.entries(profile.labels || {})) {
      const field = key === "lowStockAlert" ? "minStock" : key;
      const text = t(`ui.products.${word}`);
      if (!text.startsWith("ui.")) out[field] = text;
    }
    return out;
  }, [profile, t]);
}

/** downloads the Excel template for this business type */
export async function downloadTemplate(lang, labels) {
  const headers = {};
  const tenant = getTenant();
  if (tenant) headers["X-Tenant"] = tenant;
  const res = await fetch(fileUrl(`/api/product-import/template?lang=${lang}&labels=${encodeURIComponent(JSON.stringify(labels))}`), { credentials: "include", headers });
  if (!res.ok) throw new Error("failed");
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = lang === "so" ? "alaabta-template.xlsx" : "products-template.xlsx";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function TemplateButton({ className = "btn btn--outline" }) {
  const { t, lang } = useLanguage();
  const labels = useFieldLabels();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = async () => { setBusy(true); setFailed(false); try { await downloadTemplate(lang, labels); } catch { setFailed(true); } setBusy(false); };
  return (
    <>
      <button type="button" className={className} onClick={go} disabled={busy}><Icon name="download" /><span>{t("ui.imp.template")}</span></button>
      {failed && <span className="imp__err">{t("ui.errors.failed")}</span>}
    </>
  );
}

const STEPS = ["file", "match", "check", "done"];

export default function ProductImport({ onClose, onDone }) {
  const { t, lang } = useLanguage();
  const errText = useErrorText();
  const labels = useFieldLabels();
  const [step, setStep] = useState("file");
  const [fields, setFields] = useState([]);
  const [file, setFile] = useState(null);        // { token, fileName, headers, sample, rowCount, pictures }
  const [mapping, setMapping] = useState({});
  const [photos, setPhotos] = useState({ count: 0, skipped: [] });
  const [job, setJob] = useState(null);
  const [checked, setChecked] = useState(null);  // result of the check
  const [done, setDone] = useState(null);        // result of the import
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const photoRef = useRef(null);
  const tokenRef = useRef(null);
  const pendingPhotos = useRef([]);

  useEffect(() => { apiRequest("/api/product-import/fields").then((d) => setFields(d.fields)).catch(setError); }, []);
  // the server forgets the file when the window closes
  useEffect(() => () => { if (tokenRef.current) apiRequest(`/api/product-import?token=${tokenRef.current}`, { method: "DELETE" }).catch(() => {}); }, []);

  const label = (key) => labels[key] || fields.find((f) => f.key === key)?.[lang === "so" ? "so" : "en"] || key;
  const required = fields.filter((f) => f.required);
  const used = new Set(Object.values(mapping).filter(Boolean));
  const missing = required.filter((f) => !used.has(f.key));

  const sendPhotos = async (token, list) => {
    let count = photos.count; const skipped = [...photos.skipped];
    for (let i = 0; i < list.length; i += 20) {
      const form = new FormData();
      form.append("token", token);
      list.slice(i, i + 20).forEach((p) => form.append("photos", p, p.name));
      const r = await apiRequest("/api/product-import/photos", { method: "POST", body: form });
      count = r.photos; skipped.push(...r.skipped);
    }
    setPhotos({ count, skipped });
  };

  const readFile = async (f) => {
    setBusy(true); setError(null);
    try {
      const form = new FormData();
      form.append("file", f, f.name);
      form.append("labels", JSON.stringify(labels));
      const r = await apiRequest("/api/product-import/read", { method: "POST", body: form });
      tokenRef.current = r.token;
      setFile(r); setMapping(r.mapping); setPhotos({ count: 0, skipped: [] }); setChecked(null); setDone(null);
      if (pendingPhotos.current.length) await sendPhotos(r.token, pendingPhotos.current);
      setStep("match");
    } catch (err) { setError(err); }
    setBusy(false);
  };
  const choosePhotos = async (list) => {
    const arr = [...list];
    if (!file) { pendingPhotos.current = arr; setPhotos({ count: arr.length, skipped: [] }); return; }
    setBusy(true); setError(null);
    try { await sendPhotos(file.token, arr); } catch (err) { setError(err); }
    setBusy(false);
  };

  const startJob = async (kind) => {
    setBusy(true); setError(null);
    try {
      await apiRequest(`/api/product-import/${kind}`, { method: "POST", body: { token: file.token, mapping } });
      setJob({ kind, state: "running", done: 0, total: file.rowCount, phase: "rows" });
      if (kind === "check") setStep("check");
    } catch (err) { setError(err); setBusy(false); }
  };
  // follow the running check / import
  useEffect(() => {
    if (job?.state !== "running") return undefined;
    const timer = setInterval(async () => {
      try {
        const { job: j } = await apiRequest(`/api/product-import/status?token=${file.token}`);
        if (!j) return;
        setJob(j);
        if (j.state === "done") {
          setBusy(false);
          if (j.kind === "check") setChecked(j.result);
          else { setDone(j.result); setStep("done"); onDone?.(); }
        } else if (j.state === "failed") { setBusy(false); setError(j.error || { code: "failed" }); }
      } catch (err) { setBusy(false); setError(err); setJob(null); }
    }, 700);
    return () => clearInterval(timer);
  }, [job?.state, file?.token]);  // eslint-disable-line react-hooks/exhaustive-deps

  /* one line per problem of a row, in words */
  const problemText = (p) => {
    const data = { product: p.name, ...(p.data || {}) };
    const out = [];
    if (!p.ok) {
      const errs = Object.entries(p.errors || {});
      if (!errs.length) out.push(errText({ code: p.code, data }));
      for (const [field, code] of errs) {
        const key = field === "openingQty" || field === "devices" || field.startsWith("rolls") ? "openingStock" : field.split(".")[0];
        let msg = errText({ code, data });
        if (p.data?.usedBy && ["duplicate", "barcodeTaken"].includes(code)) msg = `${t("ui.imp.usedBy")} ${p.data.usedBy}`;
        out.push(`${label(key)}: ${msg}`);
      }
    }
    for (const w of p.warnings || []) out.push(`${label(w.field)}: ${fill(t(`ui.imp.warn.${w.code}`).startsWith("ui.") ? t("ui.imp.warn.photo_failed") : t(`ui.imp.warn.${w.code}`), { value: w.value || "" })}`);
    return out;
  };

  const Problems = ({ list }) => (list.length ? (
    <div className="table-wrap imp__problems">
      <table className="table table--compact">
        <thead><tr><th>{t("ui.imp.row")}</th><th>{t("ui.common.name")}</th><th>{t("ui.imp.problem")}</th></tr></thead>
        <tbody>{list.map((p) => (
          <tr key={p.line} className={p.ok ? "imp__warn" : "imp__bad"}>
            <td>{p.line}</td><td>{p.name || "—"}</td>
            <td><span className={`imp__tag imp__tag--${p.ok ? "warn" : "bad"}`}>{t(p.ok ? "ui.imp.savedWithNote" : "ui.imp.skipped")}</span>{problemText(p).map((x, i) => <div key={i}>{x}</div>)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  ) : null);

  const progress = job?.state === "running" && (
    <div className="imp__progress" role="status">
      <span>{t(job.phase === "photos" ? "ui.imp.downloadingPhotos" : job.kind === "run" ? "ui.imp.saving" : "ui.imp.checking")} {job.total ? `${job.done} / ${job.total}` : ""}</span>
      <div className="imp__bar"><i style={{ width: `${job.total ? Math.round((job.done / job.total) * 100) : 5}%` }} /></div>
    </div>
  );

  const at = STEPS.indexOf(step);
  return (
    <Modal title={t("ui.imp.title")} onClose={onClose} wide>
      <ol className="imp__steps">
        {STEPS.map((s, i) => <li key={s} className={i === at ? "is-on" : i < at ? "is-done" : ""}><b>{i < at ? <Icon name="check" /> : i + 1}</b><span>{t(`ui.imp.step.${s}`)}</span></li>)}
      </ol>

      {step === "file" && (
        <div className="imp__file">
          <section className="imp__card">
            <h3><Icon name="download" /> {t("ui.imp.templateTitle")}</h3>
            <p>{t("ui.imp.templateText")}</p>
            <div><TemplateButton /></div>
          </section>
          <section className="imp__card">
            <h3><Icon name="upload" /> {t("ui.imp.fileTitle")}</h3>
            <p>{t("ui.imp.fileText")}</p>
            <div className="imp__pick">
              <button type="button" className="btn btn--primary" disabled={busy || !fields.length} onClick={() => fileRef.current?.click()}>
                <Icon name="upload" /><span>{busy ? t("ui.imp.reading") : t("ui.imp.chooseFile")}</span>
              </button>
              <button type="button" className="btn btn--outline" disabled={busy} onClick={() => photoRef.current?.click()}>
                <Icon name="image" /><span>{t("ui.imp.choosePhotos")}</span>
              </button>
              {photos.count > 0 && <span className="muted">{fill(t("ui.imp.photosChosen"), { n: photos.count })}</span>}
            </div>
            <p className="imp__note">{t("ui.imp.photoText")}</p>
            <input ref={fileRef} type="file" hidden accept=".xlsx,.csv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) readFile(f); }} />
            <input ref={photoRef} type="file" hidden multiple accept="image/png,image/jpeg,image/webp"
              onChange={(e) => { const l = e.target.files; if (l?.length) choosePhotos(l); e.target.value = ""; }} />
          </section>
        </div>
      )}

      {step === "match" && file && (
        <div className="imp__match">
          <p className="imp__summary">
            <Icon name="file-chart" /> <b>{file.fileName}</b> · {fill(t("ui.imp.rows"), { n: file.rowCount })}
            {file.pictures > 0 && <> · {fill(t("ui.imp.picturesFound"), { n: file.pictures })}</>}
            {photos.count > 0 && <> · {fill(t("ui.imp.photosChosen"), { n: photos.count })}</>}
          </p>
          <p className="imp__note">{t("ui.imp.matchText")}</p>
          <div className="table-wrap">
            <table className="table table--compact imp__map">
              <thead><tr><th>{t("ui.imp.yourColumn")}</th><th>{t("ui.imp.example")}</th><th>{t("ui.imp.field")}</th></tr></thead>
              <tbody>{file.headers.map((h, i) => {
                const ex = file.sample.map((r) => r[i]).filter(Boolean).slice(0, 2).join(" · ");
                const value = mapping[i] || "";
                return (
                  <tr key={i} className={value ? "" : "imp__off"}>
                    <td><b>{h || `(${t("ui.imp.column")} ${i + 1})`}</b></td>
                    <td className="muted imp__ex" title={ex}>{ex || "—"}</td>
                    <td>
                      <select className="input" value={value} aria-label={h}
                        onChange={(e) => setMapping((m) => {
                          const next = { ...m };
                          // a field goes to one column only: the other column is set to "don't import"
                          for (const [c, k] of Object.entries(next)) if (k === e.target.value && e.target.value) delete next[c];
                          if (e.target.value) next[i] = e.target.value; else delete next[i];
                          return next;
                        })}>
                        <option value="">{t("ui.imp.skip")}</option>
                        {fields.map((f) => <option key={f.key} value={f.key}>{label(f.key)}{f.required ? " *" : ""}</option>)}
                      </select>
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
          {missing.length > 0 && <p className="form-status form-status--error">{fill(t("ui.imp.needs"), { fields: missing.map((f) => label(f.key)).join(", ") })}</p>}
          {photos.skipped.length > 0 && <p className="imp__note">{fill(t("ui.imp.photosSkipped"), { n: photos.skipped.length, names: photos.skipped.slice(0, 5).map((s) => s.name).join(", ") })}</p>}
        </div>
      )}

      {step === "check" && (
        <div className="imp__check">
          {job?.kind === "check" && progress}
          {checked && (
            <>
              <div className="imp__totals">
                <div className="imp__total imp__total--ok"><b>{checked.ok}</b><span>{t("ui.imp.ready")}</span></div>
                <div className={`imp__total${checked.failed ? " imp__total--bad" : ""}`}><b>{checked.failed}</b><span>{t("ui.imp.withProblems")}</span></div>
              </div>
              {checked.failed > 0 && <p className="imp__note">{t("ui.imp.fixText")}</p>}
              {checked.photos > 0 && <p className="imp__note"><Icon name="image" /> {fill(t("ui.imp.checkPhotos"), { n: checked.photos })}</p>}
              {checked.links > 0 && <p className="imp__note">{fill(t("ui.imp.checkLinks"), { n: checked.links })}</p>}
              {checked.unusedCount > 0 && <p className="imp__note imp__note--warn">{fill(t("ui.imp.unusedPhotos"), { n: checked.unusedCount, names: checked.unusedPhotos.slice(0, 8).join(", ") + (checked.unusedCount > 8 ? ", …" : "") })}</p>}
              <Problems list={checked.problems} />
            </>
          )}
        </div>
      )}

      {step === "done" && done && (
        <div className="imp__check">
          <p className="form-status form-status--success"><Icon name="check" /> {fill(t("ui.imp.doneText"), { n: done.created })}{done.photos > 0 && ` ${fill(t("ui.imp.donePhotos"), { n: done.photos })}`}</p>
          {done.failed > 0 && <p className="imp__note">{fill(t("ui.imp.doneSkipped"), { n: done.failed })}</p>}
          <Problems list={done.problems} />
        </div>
      )}

      <FormError error={error && (error.errors?.file ? { code: error.errors.file, data: error.data } : error.code === "mappingMissing" ? { code: "importNeeds", data: { field: label(error.data?.field) } } : error)} />

      <div className="form-actions imp__actions">
        {step === "file" && <button type="button" className="btn btn--outline" onClick={onClose}>{t("ui.common.cancel")}</button>}
        {step === "match" && (
          <>
            <button type="button" className="btn btn--outline" onClick={() => setStep("file")} disabled={busy}>{t("ui.common.back")}</button>
            <button type="button" className="btn btn--primary" disabled={busy || missing.length > 0} onClick={() => startJob("check")}><Icon name="check" /><span>{t("ui.imp.checkRows")}</span></button>
          </>
        )}
        {step === "check" && (
          <>
            <button type="button" className="btn btn--outline" onClick={() => { setChecked(null); setJob(null); setStep("match"); }} disabled={busy}>{t("ui.common.back")}</button>
            {job?.kind === "run" && progress}
            <button type="button" className="btn btn--primary" disabled={busy || !checked?.ok} onClick={() => startJob("run")}>
              <Icon name="upload" /><span>{fill(t("ui.imp.importN"), { n: checked?.ok ?? 0 })}</span>
            </button>
          </>
        )}
        {step === "done" && <button type="button" className="btn btn--primary" onClick={onClose}>{t("ui.common.close")}</button>}
      </div>
    </Modal>
  );
}
