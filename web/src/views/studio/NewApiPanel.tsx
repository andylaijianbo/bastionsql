import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X } from "lucide-react";
import type { DatasourceItem, PublishedAPIItem } from "../../api/client";
import { Panel, btnPrimaryCls, btnSecondaryCls, inputCls, selectCls } from "../../components/ui";
import type { NewApiFormState, NewApiKind } from "./types";

export interface NewApiPanelProps {
  value: NewApiFormState;
  datasources: DatasourceItem[];
  childrenAPIs: PublishedAPIItem[];
  busy: boolean;
  onChange: (patch: Partial<NewApiFormState>) => void;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
}

export function NewApiPanel({ value, datasources, childrenAPIs, busy, onChange, onSubmit, onClose }: NewApiPanelProps) {
  const { t } = useTranslation();

  return (
    <Panel
      title={t("studio.newApiTitle")}
      action={
        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          aria-label={t("common.cancel")}
        >
          <X className="h-4 w-4" />
        </button>
      }
    >
      <form onSubmit={onSubmit} className="grid gap-3 sm:grid-cols-3">
        <input
          aria-label={t("studio.apiIdLabel")}
          value={value.apiId}
          onChange={(e) => onChange({ apiId: e.target.value })}
          placeholder={t("studio.apiIdLabel")}
          required
          className={inputCls}
        />
        <input
          value={value.apiName}
          onChange={(e) => onChange({ apiName: e.target.value })}
          placeholder={t("studio.apiNameLabel")}
          className={inputCls}
        />
        <input
          value={value.path}
          onChange={(e) => onChange({ path: e.target.value })}
          placeholder={t("studio.apiPathLabel")}
          className={`${inputCls} font-mono`}
        />
        <select
          aria-label={t("ops.apiKind")}
          value={value.kind}
          onChange={(e) => onChange({ kind: e.target.value as NewApiKind })}
          className={selectCls}
        >
          <option value="sql-read">sql-read</option>
          <option value="sql-write">sql-write</option>
          <option value="http-upstream">http-upstream</option>
          <option value="workflow">{t("ops.workflow")}</option>
        </select>
        <select value={value.method} onChange={(e) => onChange({ method: e.target.value })} className={selectCls}>
          <option value="GET">GET</option>
          <option value="POST">POST</option>
          <option value="PUT">PUT</option>
          <option value="PATCH">PATCH</option>
          <option value="DELETE">DELETE</option>
        </select>
        {value.kind === "workflow" ? <div className="space-y-2">
          <label>{t("ops.childAPI")}<select required className={selectCls} value={value.childId || ""} onChange={e => {
            const child = childrenAPIs.find(a => a.id === e.target.value);
            onChange({childId:child?.id, returnField:child?.contract.fields?.find(f => f.permission !== "Denied")?.name || ""});
          }}><option value="">—</option>{childrenAPIs.map(a => <option key={a.id}>{a.id}</option>)}</select></label>
          <label>{t("ops.firstField")}<input required className={inputCls} value={value.returnField || ""} onChange={e => onChange({returnField:e.target.value})} /></label>
        </div> : value.kind === "http-upstream" ? (
          <div className="flex gap-2">
            <select
              value={value.upstreamMethod}
              onChange={(e) => onChange({ upstreamMethod: e.target.value })}
              className={selectCls}
              aria-label={t("studioExt.upstreamMethod")}
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
            </select>
            <input
              value={value.upstreamUrl}
              onChange={(e) => onChange({ upstreamUrl: e.target.value })}
              placeholder={t("studioExt.upstreamUrl")}
              required
              className={`${inputCls} flex-1 font-mono`}
            />
          </div>
        ) : (
          <select
            value={value.datasourceId}
            onChange={(e) => onChange({ datasourceId: e.target.value })}
            className={selectCls}
          >
            {datasources.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({d.dialect})
              </option>
            ))}
          </select>
        )}
        <div className="flex justify-end gap-2 sm:col-span-3">
          <button type="button" onClick={onClose} className={btnSecondaryCls}>
            {t("common.cancel")}
          </button>
          <button type="submit" disabled={busy} className={btnPrimaryCls}>
            <Plus className="h-3.5 w-3.5" />
            {t("common.create")}
          </button>
        </div>
      </form>
    </Panel>
  );
}
