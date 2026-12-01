import { useApi } from "../app/ui.jsx";
import { useLanguage } from "../i18n/LanguageContext.jsx";

/*
 * The business types registered by the super admin (GET /api/admin/business-types).
 *   list          [{ type, name, active, builtIn, count, activeBusinesses, latest }]
 *   name(code)    built-in types in the chosen language, added types by the name they were given
 */
export function useBusinessTypes() {
  const { t } = useLanguage();
  const d = useApi("/api/admin/business-types");
  const list = d.data?.types || [];
  const name = (code) => {
    const x = list.find((y) => y.type === code);
    if (x && !x.builtIn) return x.name;
    const tr = t(`register.types.${code}`);
    return tr.startsWith("register.") ? x?.name || code : tr;
  };
  return { list, name, ready: Boolean(d.data), reload: d.reload };
}
