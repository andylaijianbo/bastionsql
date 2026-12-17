import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, type AccessBindingItem, type CatalogField, type PublishedAPIItem } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { Badge } from "./ui";

export function isActiveBinding(binding: AccessBindingItem) {
  return !binding.revokedAt && (!binding.expiresAt || Date.parse(binding.expiresAt) > Date.now());
}

export function useBindingPreview(release: PublishedAPIItem, selected: string[]) {
  const qc = useQueryClient();
  const fields = [...new Set(selected.map((name) => name.trim()).filter(Boolean))].sort();
  const preview = useQuery({
    queryKey: queryKeys.fieldScope(release.id, release.environment, release.activeReleaseNo, fields),
    queryFn: () => api.getFieldScope(release.id, release.environment, fields),
    enabled: fields.length > 0,
  });
  const changed = Boolean(preview.data && preview.data.releaseNo !== release.activeReleaseNo);
  useEffect(() => {
    if (changed) void qc.invalidateQueries({ queryKey: queryKeys.publishedAPIs(release.environment) });
  }, [changed, qc, release.environment]);
  const error = fields.length > 0 && (changed || preview.isError);
  const scope = fields.length ? preview.data : release.contract;
  return { scope: error ? undefined : scope, ready: !error && Boolean(scope), error };
}

export function GrantedFields({ release, binding }: { release: PublishedAPIItem; binding: AccessBindingItem }) {
  const { t } = useTranslation();
  const preview = useBindingPreview(release, binding.allowedFields || []);
  if (!preview.scope) return <p>{t(preview.error ? "workbench.previewError" : "workbench.previewLoading")}</p>;
  return <div className="flex flex-wrap gap-2">{preview.scope.fields.length
    ? preview.scope.fields.map((f) => <Badge key={f.name} tone={f.permission === "Masked" ? "warning" : "neutral"}>
        {f.name}{f.permission === "Masked" && ` · ${t("workbench.masked")} (${f.mask})`}
      </Badge>)
    : t(preview.scope.explicitFields ? "workbench.noVisibleFields" : "workbench.dynamicFields")}</div>;
}

export function BindingFieldScope({ fields, selected, preview, onChange }: {
  fields: CatalogField[];
  selected: string[];
  preview: ReturnType<typeof useBindingPreview>;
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
