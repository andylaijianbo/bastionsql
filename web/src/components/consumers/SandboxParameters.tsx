import { useTranslation } from "react-i18next";
import type { ParamDef } from "../../api/client";
import { isNumericParamType } from "../../api/releaseRequest";
import { inputCls, selectCls } from "../ui";

export default function SandboxParameters({ params, values, onChange }: {
  params: ParamDef[]; values: Record<string, unknown> | null; onChange: (next: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  if (!params.length) return null;
  return <fieldset disabled={!values} className="grid gap-2 sm:grid-cols-2">
    <legend className="mb-1 text-xs font-semibold">{t("sandbox.parameters")}</legend>
    {params.map((p) => {
      const value = values?.[p.name];
      const display = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
      const numeric = isNumericParamType(p.type);
      const options = p.enum?.length ? p.enum : p.type === "BOOLEAN" ? ["true", "false"] : undefined;
      const change = (raw: string) => {
        const next = { ...values };
        if (!raw) delete next[p.name];
        else next[p.name] = numeric && Number.isFinite(Number(raw)) ? Number(raw) : p.type === "BOOLEAN" ? raw === "true" : raw;
        onChange(next);
      };
      return <label key={p.name} className="block text-xs">{p.name} · {p.type}{p.required ? " *" : ""}
        {options ? <select className={selectCls} value={display} onChange={(e) => change(e.target.value)}>
          <option value="">—</option>{options.map((v) => <option key={v} value={v}>{v}</option>)}
        </select> : <input className={inputCls} value={display} type={numeric ? "number" : p.type === "DATE" ? "date" : "text"}
          step={p.type === "INTEGER" ? 1 : "any"} onChange={(e) => change(e.target.value)} />}
      </label>;
    })}
  </fieldset>;
}
