import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Code2 } from "lucide-react";
import { api, type APIDefinitionPayload } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import type { ThemeMode } from "../theme";
import { EmptyState, NoticeBanner } from "../components/ui";
import QueryError from "../components/QueryError";
import { useDebugRun } from "../hooks/useDebugRun";
import { useDraftEditor } from "../hooks/useDraftEditor";
import { ApiCatalogRail } from "./studio/ApiCatalogRail";
import { ContractTabs } from "./studio/ContractTabs";
import { DebugResultsPanel } from "./studio/DebugResultsPanel";
import { FieldsPanel } from "./studio/FieldsPanel";
import { NewApiPanel } from "./studio/NewApiPanel";
import { OrchestrationPanel } from "./studio/OrchestrationPanel";
import { ParamsPanel } from "./studio/ParamsPanel";
import { ReleasesPanel } from "./studio/ReleasesPanel";
import { SqlPanel } from "./studio/SqlPanel";
import { StudioToolbar } from "./studio/StudioToolbar";
import type { ContractTab, NewApiFormState, StudioEnv } from "./studio/types";

interface StudioViewProps {
  initialApiId?: string;
  theme?: ThemeMode;
}

function buildSqlSeed(kind: NewApiFormState["kind"]): string | undefined {
  if (kind === "http-upstream") {
    return undefined;
  }
  if (kind === "sql-read") {
    return "SELECT 1 AS ok";
  }
  return "UPDATE items SET updated_at = CURRENT_TIMESTAMP WHERE id = :id";
}

export default function StudioView({ initialApiId, theme = "dark" }: StudioViewProps) {
  const { t } = useTranslation();

  const apisQ = useQuery({ queryKey: queryKeys.apis, queryFn: api.listAPIs });
  const dsQ = useQuery({ queryKey: queryKeys.datasources, queryFn: api.listDatasources });
  const compsQ = useQuery({ queryKey: queryKeys.components, queryFn: () => api.listComponents() });
  const apis = apisQ.data?.items || [];
  const datasources = dsQ.data?.items || [];
  const components = compsQ.data?.items || [];

  const [selectedId, setSelectedId] = useState<string>(initialApiId || "");
  const [apiFilter, setApiFilter] = useState("");
  const [env, setEnv] = useState<StudioEnv>("prod");
  const [contractTab, setContractTab] = useState<ContractTab>("fields");
  const activeId = selectedId || apis[0]?.id || "";

  useEffect(() => {
    if (initialApiId) {
      setSelectedId(initialApiId);
    }
  }, [initialApiId]);

  const editor = useDraftEditor({ activeId, env, apis, datasources });
  const debug = useDebugRun({
    activeId,
    env,
    draftDef: editor.draftDef,
    draftLoadSeq: editor.draftLoadSeq,
    runAction: editor.runAction,
  });

  const filteredApis = useMemo(() => {
    const q = apiFilter.trim().toLowerCase();
    if (!q) return apis;
    return apis.filter(
      (a) =>
        a.id.toLowerCase().includes(q) ||
        (a.name || "").toLowerCase().includes(q) ||
        (a.definition?.api.path || "").toLowerCase().includes(q)
    );
  }, [apis, apiFilter]);

  const [showNewModal, setShowNewModal] = useState(false);
  const [newApi, setNewApi] = useState<NewApiFormState>({
    apiId: "",
    apiName: "",
    kind: "sql-read",
    method: "GET",
    path: "",
    datasourceId: "",
    upstreamUrl: "https://api.example.internal/v1/resource",
    upstreamMethod: "GET",
  });

  useEffect(() => {
    if (!newApi.datasourceId && datasources.length > 0) {
      setNewApi((prev) => ({ ...prev, datasourceId: datasources[0].id }));
    }
  }, [datasources, newApi.datasourceId]);

  const handleNewApiChange = (patch: Partial<NewApiFormState>) => {
    setNewApi((prev) => ({ ...prev, ...patch }));
  };

  const handleCreateDraft = async (e: FormEvent) => {
    e.preventDefault();
    const id = newApi.apiId.trim();
    if (!id) return;
    const path = newApi.path.trim() || `/${id}`;
    const def: APIDefinitionPayload = {
      api: {
        id,
        name: newApi.apiName.trim() || id,
        kind: newApi.kind,
        method: newApi.method,
        path: path.startsWith("/") ? path : `/${path}`,
        dataSource: newApi.kind === "http-upstream" ? undefined : newApi.datasourceId || datasources[0]?.id,
        upstream:
          newApi.kind === "http-upstream"
            ? { url: newApi.upstreamUrl.trim() || "https://api.example.internal/v1/resource", method: newApi.upstreamMethod }
            : undefined,
      },
      sql: buildSqlSeed(newApi.kind),
      params: [],
      fields: [],
    };
    const ok = await editor.createDraft(id, def);
    if (!ok) return;
    setShowNewModal(false);
    setNewApi((prev) => ({ ...prev, apiId: "", apiName: "", path: "" }));
    setSelectedId(id);
  };

  const handleSqlChange = (next: string) => {
    if (!editor.draftDef) return;
    editor.setDraftDef({ ...editor.draftDef, sql: next });
  };

  const shortcutRef = useRef({
    save: editor.handleSaveDraft,
    debug: debug.handleDebugRun,
    showNewModal,
  });
  shortcutRef.current = {
    save: editor.handleSaveDraft,
    debug: debug.handleDebugRun,
    showNewModal,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && shortcutRef.current.showNewModal) {
        setShowNewModal(false);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        shortcutRef.current.save();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        shortcutRef.current.debug();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="grid gap-6 lg:grid-cols-[288px_1fr]">
      <ApiCatalogRail
        apis={filteredApis}
        activeId={activeId}
        filter={apiFilter}
        onFilterChange={setApiFilter}
        onSelect={setSelectedId}
        onNewDraft={() => setShowNewModal((v) => !v)}
      />

      <div className="min-w-0 space-y-5">
        <QueryError queries={[apisQ, dsQ, compsQ]} />

        {showNewModal && (
          <NewApiPanel
            value={newApi}
            datasources={datasources}
            busy={editor.busy}
            onChange={handleNewApiChange}
            onSubmit={handleCreateDraft}
            onClose={() => setShowNewModal(false)}
          />
        )}

        {editor.banner && <NoticeBanner kind={editor.banner.kind} text={editor.banner.text} />}

        {editor.draftDef ? (
          <>
            <StudioToolbar
              draftDef={editor.draftDef}
              lock={editor.lock}
              env={env}
              busy={editor.busy}
              jsonParamsValid={debug.jsonParamsState.valid}
              onEnvChange={setEnv}
              onAcquireLock={editor.acquireLock}
              onReleaseLock={editor.releaseLock}
              onSave={editor.handleSaveDraft}
              onDebug={debug.handleDebugRun}
              onPropose={editor.proposeCandidate}
            />

            <SqlPanel
              draftDef={editor.draftDef}
              theme={theme}
              dialect={editor.sqlDialect}
              paramsInput={debug.paramsInput}
              onSqlChange={handleSqlChange}
              onParamsInputChange={debug.setParamsInput}
              jsonValid={debug.jsonParamsState.valid}
            />

            {debug.debugResult && (
              <DebugResultsPanel
                result={debug.debugResult}
                view={debug.resultView}
                onViewChange={debug.setResultView}
              />
            )}

            <div className="space-y-4">
              <ContractTabs
                active={contractTab}
                fieldCount={(editor.draftDef.fields || []).length}
                paramCount={(editor.draftDef.params || []).length}
                releaseCount={editor.releases.length}
                onChange={setContractTab}
              />

              {contractTab === "fields" && (
                <FieldsPanel
                  draftDef={editor.draftDef}
                  components={components}
                  newFieldName={editor.newFieldName}
                  onNewFieldNameChange={editor.setNewFieldName}
                  onAddField={editor.handleAddField}
                  onFieldChange={editor.handleFieldChange}
                  onRemoveField={editor.handleRemoveField}
                  onApplyComponent={editor.handleApplyComponent}
                />
              )}

              {contractTab === "params" && (
                <ParamsPanel
                  draftDef={editor.draftDef}
                  components={components}
                  newParamName={editor.newParamName}
                  onNewParamNameChange={editor.setNewParamName}
                  onAddParam={editor.handleAddParam}
                  onParamChange={editor.handleParamChange}
                  onRemoveParam={editor.handleRemoveParam}
                  onApplyComponent={editor.handleApplyComponent}
                />
              )}

              {contractTab === "orchestration" && (
                <OrchestrationPanel
                  draftDef={editor.draftDef}
                  components={components}
                  busy={editor.busy}
                  activeId={activeId}
                  onApplyComponent={editor.handleApplyComponent}
                  onDraftChange={editor.setDraftDef}
                  onPurgeCache={editor.purgeCache}
                />
              )}

              {contractTab === "releases" && (
                <ReleasesPanel
                  releases={editor.releases}
                  draftSql={editor.draftDef.sql || ""}
                  busy={editor.busy}
                  onRollback={editor.rollback}
                />
              )}
            </div>
          </>
        ) : (
          <EmptyState icon={<Code2 className="h-5 w-5" />} title={t("common.noData")} />
        )}
      </div>
    </div>
  );
}
