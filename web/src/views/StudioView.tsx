import { queries } from "../api/queries";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Code2, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import type { APIDefinitionPayload, ReleaseEnvironment } from "../api/client";
import { isWorkflowStepCandidate } from "../api/releaseRequest";
import type { ThemeMode } from "../theme";
import { ActionButton, EmptyState, NoticeBanner, btnSecondaryCls } from "../components/ui";
import QueryError from "../components/QueryError";
import { useDebugRun } from "./studio/useDebugRun";
import SandboxCaseForm from "../components/consumers/SandboxCaseForm";
import { useCan } from "../components/permissions";
import { useDraftEditor } from "./studio/useDraftEditor";
import { ApiCatalogRail } from "./studio/ApiCatalogRail";
import { ComponentPicker } from "./studio/ComponentPicker";
import { ContractTabs } from "./studio/ContractTabs";
import { DebugResultsPanel } from "./studio/DebugResultsPanel";
import { FieldsPanel } from "./studio/FieldsPanel";
import { NewApiPanel } from "./studio/NewApiPanel";
import { GuardrailPanel } from "./studio/GuardrailPanel";
import { OboPanel } from "./studio/OboPanel";
import { ParamsPanel } from "./studio/ParamsPanel";
import { ReleasesPanel } from "./studio/ReleasesPanel";
import { SqlPanel } from "./studio/SqlPanel";
import { StudioToolbar } from "./studio/StudioToolbar";
import type { ContractTab, NewApiFormState } from "./studio/types";

interface StudioViewProps {
  initialApiId?: string;
  initialEnv?: ReleaseEnvironment;
  onTargetChange?: (id: string, env: ReleaseEnvironment, automatic?: boolean) => void;
  theme?: ThemeMode;
  localDrafts?: Map<string, APIDefinitionPayload>;
}

function buildSqlSeed(kind: NewApiFormState["kind"]): string | undefined {
  if (kind === "http-upstream" || kind === "workflow") {
    return undefined;
  }
  if (kind === "sql-read") {
    return "SELECT 1 AS ok";
  }
  return "UPDATE items SET updated_at = CURRENT_TIMESTAMP WHERE id = :id";
}

export default function StudioView({ initialApiId, initialEnv = "prod", onTargetChange, theme = "dark", localDrafts }: StudioViewProps) {
  const { t } = useTranslation();
  const canSaveCase = useCan("api:edit");

  const apisQ = useQuery(queries.apis());
  const dsQ = useQuery(queries.datasources());
  const compsQ = useQuery(queries.components());
  const apis = apisQ.data?.items || [];
  const datasources = dsQ.data?.items || [];
  const components = compsQ.data?.items || [];

  const [selectedId, setSelectedId] = useState<string>(initialApiId || "");
  const [apiFilter, setApiFilter] = useState("");
  const [localEnv, setEnv] = useState<ReleaseEnvironment>(initialEnv);
  const env = onTargetChange ? initialEnv : localEnv;
  const [contractTab, setContractTab] = useState<ContractTab>("fields");
  const activeId = (onTargetChange ? initialApiId : selectedId) || apis[0]?.id || "";
  const railToggle = useRef<HTMLButtonElement>(null);
  const [showRail, setShowRail] = useState(() => !initialApiId || !window.matchMedia?.("(width < 64rem)").matches);
  const selectApi = (id: string) => {
    if (window.matchMedia?.("(width < 64rem)").matches) {
      setShowRail(false);
      railToggle.current?.focus();
    }
    if (onTargetChange) onTargetChange(id, env);
    else setSelectedId(id);
  };

  useEffect(() => {
    if (onTargetChange && !initialApiId && activeId) onTargetChange(activeId, env, true);
  }, [initialApiId, activeId, env, onTargetChange]);

  useEffect(() => {
    if (initialApiId) setSelectedId(initialApiId);
  }, [initialApiId]);

  const [ownDrafts] = useState(() => new Map<string, APIDefinitionPayload>());
  const editor = useDraftEditor({ activeId, env, apis, datasources, localDrafts: localDrafts || ownDrafts });
  const picker = { components, onApply: editor.handleApplyComponent };
  const debug = useDebugRun({
    activeId,
    env,
    draftDef: editor.draftDef,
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

  const childrenQ = useQuery({...queries.publishedAPIs(env), enabled:showNewModal && newApi.kind === "workflow"});
  const childrenAPIs = (childrenQ.data?.items || []).filter(isWorkflowStepCandidate);
  const handleNewApiChange = (patch: Partial<NewApiFormState>) => {
    setNewApi((prev) => ({ ...prev, ...patch }));
  };

  const handleCreateDraft = async (e: FormEvent) => {
    e.preventDefault();
    const id = newApi.apiId.trim();
    if (!id) return;
    const path = newApi.path.trim() || `/${id}`;
    const firstField = newApi.returnField?.trim();
    const workflow = newApi.kind === "workflow" && newApi.childId && firstField ? {
      steps:[{id:"first",apiId:newApi.childId}], rowsFrom:"first", output:{[firstField]:"row." + firstField},
    } : undefined;
    if (newApi.kind === "workflow" && (!workflow || !childrenAPIs.some(a => a.id === newApi.childId))) return;
    const def: APIDefinitionPayload = {
      api: {
        id,
        name: newApi.apiName.trim() || id,
        kind: newApi.kind,
        method: newApi.method,
        path: path.startsWith("/") ? path : `/${path}`,
        workflow,
        dataSource: newApi.kind === "http-upstream" || workflow ? undefined : newApi.datasourceId || datasources[0]?.id,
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
    selectApi(id);
  };

  const handleSqlChange = (next: string) => {
    if (!editor.draftDef) return;
    editor.setDraftDef({ ...editor.draftDef, sql: next });
  };

  const undoButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editor.lastRemoval && document.activeElement === document.body) undoButton.current?.focus({ preventScroll: true });
  }, [editor.lastRemoval]);
  const shortcuts = { save: editor.handleSaveDraft, debug: debug.handleDebugRun, undo: editor.lastRemoval && editor.undoRemoval, showNewModal };
  const shortcutRef = useRef(shortcuts);
  shortcutRef.current = shortcuts;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (shortcutRef.current.showNewModal) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && shortcutRef.current.undo &&
          !(e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable=true]"))) {
        e.preventDefault();
        shortcutRef.current.undo();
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
    <div className="space-y-3">
      <button ref={railToggle} type="button" aria-expanded={showRail} aria-controls="studio-api-list" onClick={() => setShowRail(!showRail)} className={btnSecondaryCls}>
        {showRail ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
        {t(showRail ? "workbench.collapseRail" : "workbench.expandRail")}
      </button>
      <div className={showRail ? "grid gap-5 lg:grid-cols-[minmax(13rem,16rem)_minmax(0,1fr)]" : "min-w-0"}>
      {showRail && <div id="studio-api-list"><ApiCatalogRail
        apis={filteredApis}
        activeId={activeId}
        filter={apiFilter}
        emptyMessage={t(apisQ.isLoading ? "common.loading" : apisQ.isError ? "common.loadFailed" : apiFilter.trim() ? "workbench.noMatches" : "common.noData")}
        onFilterChange={setApiFilter}
        onSelect={selectApi}
        onNewDraft={() => setShowNewModal((v) => !v)}
      /></div>}

      <div className="min-w-0 space-y-5">
        <QueryError queries={[apisQ, dsQ, compsQ, childrenQ, editor.detailQ]} />

        <NewApiPanel
          open={showNewModal}
          value={newApi}
          childrenAPIs={childrenAPIs}
          datasources={datasources}
          busy={editor.busy}
          onChange={handleNewApiChange}
          onSubmit={handleCreateDraft}
          onClose={() => setShowNewModal(false)}
        />

        {editor.banner && <div className="space-y-2">
          <NoticeBanner kind={editor.banner.kind} text={editor.banner.text} />
          {editor.banner.retrySave && <ActionButton variant="secondary" disabled={editor.busy || editor.saving} onClick={editor.handleSaveDraft}>{t("interaction.retrySave")}</ActionButton>}
        </div>}

        {editor.draftDef ? (
          <>
            <StudioToolbar
              draftDef={editor.draftDef}
              lock={editor.lock}
              dirty={editor.dirty}
              releaseNo={editor.activeRelease?.releaseNo}
              env={env}
              busy={editor.busy || editor.saving}
              saving={editor.saving}
              jsonParamsValid={debug.jsonParamsState.valid}
              onEnvChange={(next) => onTargetChange ? onTargetChange(activeId, next) : setEnv(next)}
              onAcquireLock={editor.acquireLock}
              onReleaseLock={editor.releaseLock}
              onSave={editor.handleSaveDraft}
              onDebug={debug.handleDebugRun}
              onPropose={editor.proposeCandidate}
            />

            <SqlPanel
              env={env}
              draftDef={editor.draftDef}
              theme={theme}
              dialect={editor.sqlDialect}
              paramsInput={debug.paramsInput}
              onSqlChange={handleSqlChange}
              onDraftChange={editor.setDraftDef}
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

            {canSaveCase && !editor.dirty && debug.lastRun && JSON.stringify(debug.lastRun.definition) === JSON.stringify(editor.draftDef) && (
              <SandboxCaseForm key={activeId + env + String(debug.lastRun.result.meta.traceId)} apiId={activeId}
                example={{params:debug.lastRun.params, fields:Object.keys(debug.lastRun.result.data[0] || {}),
                  environment:env, releaseNo:0, draft:true, dryRun:false}} />
            )}
            <div className="space-y-4">
              <ContractTabs
                active={contractTab}
                fieldCount={(editor.draftDef.fields || []).length}
                paramCount={(editor.draftDef.params || []).length}
                releaseCount={editor.releases.length}
                onChange={setContractTab}
              />

              {editor.lastRemoval && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-[var(--bg-inset)] px-3 py-2 text-xs">
                <span role="status">{t(editor.lastRemoval.kind === "field" ? "interaction.removedField" : "interaction.removedParam", { name: editor.lastRemoval.item.name })}</span>
                <button ref={undoButton} type="button" aria-keyshortcuts="Control+Z Meta+Z" className={btnSecondaryCls} onClick={editor.undoRemoval}>{t("interaction.undo")}</button>
              </div>}
              {contractTab === "fields" && (
                <FieldsPanel
                  draftDef={editor.draftDef}
                  componentPicker={<ComponentPicker {...picker} kind="mask_profile" />}
                  newFieldName={editor.newFieldName}
                  onNewFieldNameChange={editor.setNewFieldName}
                  onAddField={editor.handleAddField}
                  onFieldChange={editor.handleFieldChange}
                  onRemoveField={editor.handleRemoveField}
                />
              )}

              {contractTab === "params" && (
                <ParamsPanel
                  draftDef={editor.draftDef}
                  componentPicker={<ComponentPicker {...picker} kind="param_schema" />}
                  newParamName={editor.newParamName}
                  onNewParamNameChange={editor.setNewParamName}
                  onAddParam={editor.handleAddParam}
                  onParamChange={editor.handleParamChange}
                  onRemoveParam={editor.handleRemoveParam}
                />
              )}

              {contractTab === "orchestration" && (
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))] items-start gap-5">
                  <OboPanel
                    draftDef={editor.draftDef}
                    componentPicker={<ComponentPicker {...picker} kind="row_scope" />}
                    onDraftChange={editor.setDraftDef}
                  />
                  <GuardrailPanel
                    draftDef={editor.draftDef}
                    componentPicker={<ComponentPicker {...picker} kind="guardrail_profile" />}
                    busy={editor.busy}
                    activeId={activeId}
                    onDraftChange={editor.setDraftDef}
                    onPurgeCache={editor.purgeCache}
                  />
                </div>
              )}

              {contractTab === "releases" && (
                <ReleasesPanel
                  key={`${activeId}:${env}`}
                  datasources={datasources}
                  releases={editor.releases}
                  draft={editor.draftDef}
                  busy={editor.busy}
                  onRollback={editor.rollback}
                />
              )}
            </div>
          </>
        ) : (
          <EmptyState icon={<Code2 className="h-5 w-5" />} title={t(apisQ.isLoading || editor.detailQ.isLoading ? "common.loading" : apisQ.isError || editor.detailQ.isError ? "common.loadFailed" : "common.noData")} />
        )}
      </div>
      </div>
    </div>
  );
}
