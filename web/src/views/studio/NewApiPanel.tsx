import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import type { DatasourceItem, PublishedAPIItem } from "../../api/client";
import { ActionButton, Sheet, btnSecondaryCls, fieldLabelCls, inputCls, selectCls } from "../../components/ui";
import { newApiKinds, type NewApiFormState, type NewApiKind } from "./types";

export interface NewApiPanelProps {
  open: boolean;
  value: NewApiFormState;
  datasources: DatasourceItem[];
  childrenAPIs: PublishedAPIItem[];
  busy: boolean;
  onChange: (patch: Partial<NewApiFormState>) => void;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
}

export function NewApiPanel({ open, value, datasources, childrenAPIs, busy, onChange, onSubmit, onClose }: NewApiPanelProps) {
  const { t } = useTranslation();

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={t("studio.newApiTitle")}
      footer={
        <>
          <button type="button" onClick={onClose} className={btnSecondaryCls}>
            {t("common.cancel")}
          </button>
          <ActionButton type="submit" form="new-api-form" variant="primary" pending={busy}>
            <Plus className="h-3.5 w-3.5" />
            {t("common.create")}
          </ActionButton>
        </>
      }
    >
      <form id="new-api-form" onSubmit={onSubmit} className="space-y-4">
        <div>
          <label htmlFor="new-api-id" className={fieldLabelCls}>
            {t("studio.apiIdLabel")}
          </label>
          <input
            id="new-api-id"
            value={value.apiId}
            onChange={(e) => onChange({ apiId: e.target.value })}
            required
            className={`${inputCls} font-mono`}
          />
        </div>
        <div>
          <label htmlFor="new-api-name" className={fieldLabelCls}>
            {t("studio.apiNameLabel")}
          </label>
          <input
            id="new-api-name"
            value={value.apiName}
            onChange={(e) => onChange({ apiName: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="new-api-path" className={fieldLabelCls}>
            {t("studio.apiPathLabel")}
          </label>
          <input
            id="new-api-path"
            value={value.path}
            onChange={(e) => onChange({ path: e.target.value })}
            placeholder={`/${value.apiId.trim() || "example"}`}
            className={`${inputCls} font-mono`}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="new-api-kind" className={fieldLabelCls}>
              {t("studio.apiKindLabel")}
            </label>
            <select
              id="new-api-kind"
              value={value.kind}
              onChange={(e) => onChange({ kind: e.target.value as NewApiKind })}
              className={`${selectCls} w-full`}
            >
              {newApiKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {kind === "workflow" ? t("ops.workflow") : kind}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="new-api-method" className={fieldLabelCls}>
              {t("studio.apiMethodLabel")}
            </label>
            <select
              id="new-api-method"
              value={value.method}
              onChange={(e) => onChange({ method: e.target.value })}
              className={`${selectCls} w-full`}
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
              <option value="PATCH">PATCH</option>
              <option value="DELETE">DELETE</option>
            </select>
          </div>
        </div>

        {value.kind === "workflow" ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="new-api-child" className={fieldLabelCls}>
                {t("ops.childAPI")}
              </label>
              <select
                id="new-api-child"
                required
                className={`${selectCls} w-full`}
                value={value.childId || ""}
                onChange={(e) => {
                  const child = childrenAPIs.find((a) => a.id === e.target.value);
                  onChange({
                    childId: child?.id,
                    returnField: child?.contract.fields?.find((f) => f.permission !== "Denied")?.name || "",
                  });
                }}
              >
                <option value="">—</option>
                {childrenAPIs.map((a) => (
                  <option key={a.id}>{a.id}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="new-api-return-field" className={fieldLabelCls}>
                {t("ops.firstField")}
              </label>
              <input
                id="new-api-return-field"
                required
                className={`${inputCls} font-mono`}
                value={value.returnField || ""}
                onChange={(e) => onChange({ returnField: e.target.value })}
              />
            </div>
          </div>
        ) : value.kind === "http-upstream" ? (
          <div>
            <label htmlFor="new-api-upstream-url" className={fieldLabelCls}>
              {t("studioExt.upstreamUrl")}
            </label>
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
                id="new-api-upstream-url"
                value={value.upstreamUrl}
                onChange={(e) => onChange({ upstreamUrl: e.target.value })}
                required
                className={`${inputCls} flex-1 font-mono`}
              />
            </div>
          </div>
        ) : (
          <div>
            <label htmlFor="new-api-datasource" className={fieldLabelCls}>
              {t("studio.datasourceLabel")}
            </label>
            <select
              id="new-api-datasource"
              value={value.datasourceId}
              onChange={(e) => onChange({ datasourceId: e.target.value })}
              className={`${selectCls} w-full`}
            >
              {datasources.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.dialect})
                </option>
              ))}
            </select>
          </div>
        )}
      </form>
    </Sheet>
  );
}
