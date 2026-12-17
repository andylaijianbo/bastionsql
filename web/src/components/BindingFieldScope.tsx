import { useTranslation } from "react-i18next";
import type { AccessBindingItem, CatalogField } from "../api/client";
import type { BindingPreview } from "../hooks/useBindingPreview";
import { Badge } from "./ui";

export function isActiveBinding(binding: AccessBindingItem) {
  return !binding.revokedAt && (!binding.expiresAt || Date.parse(binding.expiresAt) > Date.now());
}

/** Field picker for a binding plus the server's preview of what it would expose. */
export function BindingFieldScope({ fields, selected, preview, onChange }: {
  fields: CatalogField[];
  selected: string[];
  preview: BindingPreview;
  onChange: (next: string[]) => void;
}) {
  const { t } = useTranslation();
  const selectedLower = new Set(selected.map((name) => name.toLowerCase()));
  const effective = preview.scope?.fields || [];
  return (
    <fieldset className="min-w-0 space-y-2 text-xs">
      <legend className="font-medium text-[var(--text-secondary)]">{t("catalog.fieldsScopeLabel")}</legend>
      {fields.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {fields.map((f) => (
            <label key={f.name} className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1.5">
              <input type="checkbox" checked={selectedLower.has(f.name.toLowerCase())} onChange={(e) => onChange(e.target.checked
                ? [...selected, f.name] : selected.filter((name) => name.toLowerCase() !== f.name.toLowerCase()))} />
              <span className="font-mono">{f.name}</span>
              {f.permission === "Masked" && <Badge tone="warning">{t("workbench.masked")} · {f.mask}</Badge>}
            </label>
          ))}
        </div>
      )}
      <p aria-live="polite" className="break-words text-[var(--text-secondary)]">
        {!preview.scope ? t(preview.error ? "workbench.previewError" : "workbench.previewLoading") : effective.length
          ? t(selected.length ? "workbench.fieldSubset" : "workbench.fieldDefault", { fields: effective.map((f) => f.name).join(", ") })
          : t(preview.scope.explicitFields ? "workbench.noVisibleFields" : "workbench.dynamicFields")}
      </p>
      {effective.some((f) => f.maskExample) && (
        <div className="space-y-1 text-[var(--text-secondary)]">
          <p>{t("workbench.maskExamples")}</p>
          {effective.filter((f) => f.maskExample).map((f) =>
            <div key={f.name} className="break-words font-mono">{f.name} · {f.mask} → {f.maskExample}</div>
          )}
        </div>
      )}
    </fieldset>
  );
}
