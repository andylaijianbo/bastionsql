import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import WorkflowEditor from "./WorkflowEditor";
import type { APIDefinitionPayload, ReleaseEnvironment } from "../../api/client";
import { Badge, Panel, inputCls, selectCls } from "../../components/ui";
import type { ThemeMode } from "../../theme";
import type { DraftUpdater } from "./types";

const SqlEditor = lazy(() => import("../../components/SqlEditor"));

export interface SqlPanelProps {
  draftDef: APIDefinitionPayload;
  env: ReleaseEnvironment;
  theme: ThemeMode;
  dialect: string;
  paramsInput: string;
  onSqlChange: (sql: string) => void;
  onDraftChange: DraftUpdater;
  onParamsInputChange: (value: string) => void;
  jsonValid: boolean;
}

export function SqlPanel({
  draftDef,
  env,
  theme,
  dialect,
  paramsInput,
  onSqlChange,
  onDraftChange,
  onParamsInputChange,
  jsonValid,
}: SqlPanelProps) {
  const { t } = useTranslation();

  const http = draftDef.api.kind === "http-upstream";
  const workflow = draftDef.api.kind === "workflow" ? draftDef.api.workflow : undefined;
  const upstream = draftDef.api.upstream || { url: "", method: draftDef.api.method };
  const updateUpstream = (patch: Partial<typeof upstream>) =>
    onDraftChange({ ...draftDef, api: { ...draftDef.api, upstream: { ...upstream, ...patch } } });

  return (
    <Panel
      title={t(workflow ? "ops.workflow" : http ? "workbench.upstream" : "studio.sqlLabel")}
      action={!http && !workflow &&
        <div className="flex items-center gap-2">
          <Badge tone="neutral">{dialect}</Badge>
          <Badge tone="accent">{draftDef.api.dataSource || t("studio.noDataSource")}</Badge>
        </div>
      }
    >
      <div className="space-y-3">
        {workflow ? <WorkflowEditor key={draftDef.api.id + env} apiId={draftDef.api.id} env={env} value={workflow}
          onChange={next => onDraftChange({...draftDef,api:{...draftDef.api,workflow:next}})} /> : http ? (
          <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)]">
            <label className="text-xs">{t("studioExt.upstreamMethod")}
              <select className={`${selectCls} mt-1 block w-full`} value={upstream.method || draftDef.api.method} onChange={(e) => updateUpstream({ method: e.target.value })}>
                {["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((m) => <option key={m}>{m}</option>)}
              </select>
            </label>
            <label className="min-w-0 text-xs">{t("studioExt.upstreamUrl")}
              <input className={`${inputCls} mt-1 font-mono`} value={upstream.url} onChange={(e) => updateUpstream({ url: e.target.value })} />
            </label>
          </div>
        ) : (
          <Suspense fallback={<div className="h-[220px] animate-pulse rounded-lg border border-border bg-muted/40" />}>
            <SqlEditor value={draftDef.sql || ""} onChange={onSqlChange} dialect={dialect} theme={theme} />
          </Suspense>
        )}
        {draftDef.api.kind === "python-transform" && draftDef.api.python && (
          <label className="block text-xs">Python
            <textarea rows={5} className={`${inputCls} mt-1 font-mono`} value={draftDef.api.python.script} onChange={(e) =>
              onDraftChange({ ...draftDef, api: { ...draftDef.api, python: { ...draftDef.api.python!, script: e.target.value } } })} />
          </label>
        )}
        {draftDef.api.kind === "starlark-transform" && draftDef.api.starlark && (
          <label className="block text-xs">{t("studioExt.starlarkScript")}
            <textarea rows={5} className={`${inputCls} mt-1 font-mono`} value={draftDef.api.starlark.script} onChange={(e) =>
              onDraftChange({ ...draftDef, api: { ...draftDef.api, starlark: { ...draftDef.api.starlark!, script: e.target.value } } })} />
          </label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <input
            aria-label={t("workbench.paramsJson")}
            value={paramsInput}
            onChange={(e) => onParamsInputChange(e.target.value)}
            placeholder={t("studio.debugPlaceholderParams")}
            className={`${inputCls} flex-1 font-mono`}
          />
          <Badge tone={jsonValid ? "success" : "danger"}>
            {jsonValid ? t("studio.validJson") : t("studio.invalidJson")}
          </Badge>
        </div>
      </div>
    </Panel>
  );
}
