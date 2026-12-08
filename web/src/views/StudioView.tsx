import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Code2, Lock, Play, Plus, RotateCcw, Save, Search, Send, Trash2, Unlock, X } from "lucide-react";
import { api, type APIDefinitionPayload, type ComponentRecord, type FieldDef, type ParamDef } from "../api/client";
import type { ThemeMode } from "../theme";
import SqlEditor from "../components/SqlEditor";
import {
  Badge,
  CopyButton,
  EmptyState,
  MethodBadge,
  NoticeBanner,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../components/ui";

interface StudioViewProps {
  initialApiId?: string;
  theme?: ThemeMode;
}

export default function StudioView({ initialApiId, theme = "dark" }: StudioViewProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const apisQ = useQuery({ queryKey: ["apis"], queryFn: api.listAPIs });
  const dsQ = useQuery({ queryKey: ["datasources"], queryFn: api.listDatasources });
  const compsQ = useQuery({ queryKey: ["components"], queryFn: () => api.listComponents() });
  const apis = apisQ.data?.items || [];
  const datasources = dsQ.data?.items || [];
  const components = compsQ.data?.items || [];

  const [selectedId, setSelectedId] = useState<string>(initialApiId || "");
  const [apiFilter, setApiFilter] = useState("");
  const [env, setEnv] = useState<"prod" | "dev" | "test">("prod");
  const activeId = selectedId || apis[0]?.id || "";

  useEffect(() => {
    if (initialApiId) {
      setSelectedId(initialApiId);
    }
  }, [initialApiId]);

  const detailQ = useQuery({
    queryKey: ["apiDetail", activeId, env],
    queryFn: () => api.getAPI(activeId, env),
    enabled: Boolean(activeId),
  });

  const [draftDef, setDraftDef] = useState<APIDefinitionPayload | null>(null);
  const [paramsInput, setParamsInput] = useState("{}");
  const [debugResult, setDebugResult] = useState<{ data: Record<string, unknown>[]; meta: Record<string, unknown> } | null>(null);
  const [resultView, setResultView] = useState<"table" | "json">("table");
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [newFieldName, setNewFieldName] = useState("");
  const [newParamName, setNewParamName] = useState("");
  const [contractTab, setContractTab] = useState<"fields" | "params" | "orchestration" | "releases">("fields");
  const [showNewModal, setShowNewModal] = useState(false);
  const [newApiId, setNewApiId] = useState("");
  const [newApiName, setNewApiName] = useState("");
  const [newApiKind, setNewApiKind] = useState<"sql-read" | "sql-write" | "http-upstream">("sql-read");
  const [newApiMethod, setNewApiMethod] = useState("GET");
  const [newApiPath, setNewApiPath] = useState("");
  const [newApiDs, setNewApiDs] = useState("");
  const [newUpstreamUrl, setNewUpstreamUrl] = useState("https://api.example.internal/v1/resource");
  const [newUpstreamMethod, setNewUpstreamMethod] = useState("GET");

  const loadedForRef = useRef<string>("");

  useEffect(() => {
    if (!newApiDs && datasources.length > 0) {
      setNewApiDs(datasources[0].id);
    }
  }, [datasources, newApiDs]);

  useEffect(() => {
    if (!activeId) {
      return;
    }
    const loadKey = `${activeId}:${env}`;
    if (loadedForRef.current === loadKey) {
      return;
    }
    const envRel = detailQ.data?.releases?.find((r) => r.environment === env)?.definition;
    const matched = apis.find((a) => a.id === activeId);
    const matchedRel = matched?.environment === env ? matched.definition : undefined;
    const def = envRel || matchedRel || (detailQ.isFetched ? matched?.definition || detailQ.data?.releases?.[0]?.definition : undefined);
    if (def) {
      loadedForRef.current = loadKey;
      setDraftDef(structuredClone(def));
      setDebugResult(null);
      setBanner(null);
    }
  }, [activeId, env, apis, detailQ.data?.releases, detailQ.isFetched]);

  const lock = detailQ.data?.lock;
  const releases = detailQ.data?.releases || [];

  const jsonParamsState = useMemo(() => {
    try {
      const parsed = JSON.parse(paramsInput || "{}");
      return { valid: true, value: parsed as Record<string, unknown> };
    } catch {
      return { valid: false, value: null };
    }
  }, [paramsInput]);

  const sqlDialect = useMemo(() => {
    const dsId = draftDef?.api.dataSource;
    const ds = datasources.find((d) => d.id === dsId);
    return ds?.dialect || "postgresql";
  }, [datasources, draftDef?.api.dataSource]);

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

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setBanner(null);
    try {
      await fn();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleFieldChange = (idx: number, patch: Partial<FieldDef>) => {
    if (!draftDef) return;
    const nextFields = [...(draftDef.fields || [])];
    nextFields[idx] = { ...nextFields[idx], ...patch };
    setDraftDef({ ...draftDef, fields: nextFields });
  };

  const handleAddField = () => {
    const name = newFieldName.trim();
    if (!name || !draftDef) return;
    if ((draftDef.fields || []).some((f) => f.name === name)) return;
    setDraftDef({
      ...draftDef,
      fields: [...(draftDef.fields || []), { name, type: "STRING", permission: "Allowed" }],
    });
    setNewFieldName("");
  };

  const applyComponentToDraft = (comp: ComponentRecord | undefined) => {
    if (!comp || !draftDef) return;
    const spec = comp.spec || {};
    if (comp.kind === "mask_profile" && Array.isArray(spec.fields)) {
      const incoming = spec.fields as FieldDef[];
      const merged = [...(draftDef.fields || [])];
      for (const inf of incoming) {
        const idx = merged.findIndex((f) => f.name === inf.name);
        if (idx >= 0) {
          merged[idx] = { ...merged[idx], ...inf };
        } else {
          merged.push({ ...inf, type: inf.type || "TEXT" });
        }
      }
      setDraftDef({ ...draftDef, fields: merged });
      setBanner({ kind: "ok", text: `Applied mask profile: ${comp.name}` });
    } else if (comp.kind === "param_schema" && Array.isArray(spec.params)) {
      const incoming = spec.params as ParamDef[];
      const merged = [...(draftDef.params || [])];
      for (const inp of incoming) {
        const idx = merged.findIndex((p) => p.name === inp.name);
        if (idx >= 0) {
          merged[idx] = { ...merged[idx], ...inp };
        } else {
          merged.push({ ...inp });
        }
      }
      setDraftDef({ ...draftDef, params: merged });
      setBanner({ kind: "ok", text: `Applied param schema: ${comp.name}` });
    } else if (comp.kind === "row_scope" && spec.agentic && typeof spec.agentic === "object") {
      const ag = spec.agentic as NonNullable<APIDefinitionPayload["api"]["agentic"]>;
      setDraftDef({ ...draftDef, api: { ...draftDef.api, agentic: structuredClone(ag) } });
      setBanner({ kind: "ok", text: `Applied row-scope profile: ${comp.name}` });
    } else if (comp.kind === "guardrail_profile") {
      const nextApi = { ...draftDef.api };
      if (spec.limits && typeof spec.limits === "object") {
        nextApi.limits = { ...nextApi.limits, ...(spec.limits as Record<string, number>) };
      }
      if (spec.pagination && typeof spec.pagination === "object") {
        nextApi.pagination = structuredClone(spec.pagination as APIDefinitionPayload["api"]["pagination"]);
      }
      setDraftDef({ ...draftDef, api: nextApi });
      setBanner({ kind: "ok", text: `Applied guardrail profile: ${comp.name}` });
    }
  };

  const handleAddParam = () => {
    const name = newParamName.trim();
    if (!name || !draftDef) return;
    if ((draftDef.params || []).some((p) => p.name === name)) return;
    setDraftDef({
      ...draftDef,
      params: [...(draftDef.params || []), { name, type: "STRING", source: "QUERY", required: false }],
    });
    setNewParamName("");
  };

  const sqlDiffLines = useMemo(() => {
    const baseSql = (releases[0]?.definition?.sql || "").split("\n");
    const curSql = (draftDef?.sql || "").split("\n");
    const maxLen = Math.max(baseSql.length, curSql.length);
    const out: { type: "same" | "del" | "add"; text: string }[] = [];
    for (let i = 0; i < maxLen; i++) {
      const a = baseSql[i];
      const b = curSql[i];
      if (a === b && a !== undefined) {
        out.push({ type: "same", text: a });
      } else {
        if (a !== undefined && a !== "") out.push({ type: "del", text: a });
        if (b !== undefined && b !== "") out.push({ type: "add", text: b });
      }
    }
    return out;
  }, [releases, draftDef?.sql]);

  const handleSaveDraftAction = () => {
    if (!draftDef || !activeId) return;
    void runAction(async () => {
      await api.saveDraft(activeId, draftDef);
      await qc.invalidateQueries({ queryKey: ["apis"] });
      setBanner({ kind: "ok", text: `${t("studio.saveDraft")}: OK` });
    });
  };

  const handleDebugRunAction = () => {
    if (!draftDef || !activeId || draftDef.api.kind === "sql-write" || !jsonParamsState.valid) return;
    void runAction(async () => {
      const res = await api.debugRun(activeId, {
        environment: env,
        params: jsonParamsState.value || {},
        definition: draftDef,
      });
      setDebugResult(res);
    });
  };

  const shortcutRef = useRef({
    save: handleSaveDraftAction,
    debug: handleDebugRunAction,
    showNewModal,
  });
  shortcutRef.current = {
    save: handleSaveDraftAction,
    debug: handleDebugRunAction,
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

  const handleCreateDraft = async (e: FormEvent) => {
    e.preventDefault();
    const id = newApiId.trim();
    if (!id) return;
    const path = newApiPath.trim() || `/${id}`;
    const def: APIDefinitionPayload = {
      api: {
        id,
        name: newApiName.trim() || id,
        kind: newApiKind,
        method: newApiMethod,
        path: path.startsWith("/") ? path : `/${path}`,
        dataSource: newApiKind === "http-upstream" ? undefined : newApiDs || datasources[0]?.id,
        upstream:
          newApiKind === "http-upstream"
            ? { url: newUpstreamUrl.trim() || "https://api.example.internal/v1/resource", method: newUpstreamMethod }
            : undefined,
      },
      sql:
        newApiKind === "http-upstream"
          ? undefined
          : newApiKind === "sql-read"
          ? "SELECT 1 AS ok"
          : "UPDATE items SET updated_at = CURRENT_TIMESTAMP WHERE id = :id",
      params: [],
      fields: [],
    };
    await runAction(async () => {
      await api.saveDraft(id, def);
      await qc.invalidateQueries({ queryKey: ["apis"] });
      setShowNewModal(false);
      setNewApiId("");
      setNewApiName("");
      setNewApiPath("");
      loadedForRef.current = `${id}:${env}`;
      setSelectedId(id);
      setDraftDef(def);
      setBanner({ kind: "ok", text: `${t("studio.saveDraft")}: ${id}` });
    });
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[288px_1fr]">
      {/* Left API Catalog Rail */}
      <aside
        style={{ boxShadow: "var(--shadow-card)" }}
        className="flex h-fit flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            {t("studio.catalogTitle")}
          </span>
          <button
            type="button"
            onClick={() => setShowNewModal((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
          >
            <Plus className="h-3 w-3" />
            {t("studio.newApiBtn")}
          </button>
        </div>

        <div className="border-b border-[var(--border-subtle)] p-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={apiFilter}
              onChange={(e) => setApiFilter(e.target.value)}
              placeholder={t("studio.searchApis")}
              className={`${inputCls} py-1.5 pl-8`}
            />
          </div>
        </div>

        <div className="max-h-[68vh] space-y-1 overflow-y-auto p-2">
          {filteredApis.map((item) => {
            const active = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedId(item.id)}
                className={`flex w-full flex-col rounded-lg px-3 py-2.5 text-left transition ${
                  active
                    ? "bg-[var(--accent-soft)] ring-1 ring-inset ring-[var(--accent-border)]"
                    : "hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`truncate text-xs font-semibold ${
                      active ? "text-[var(--accent-fg)]" : "text-[var(--text-primary)]"
                    }`}
                  >
                    {item.name || item.id}
                  </span>
                  <span className="tabular-nums shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                    v{item.activeReleaseNo}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <MethodBadge method={item.definition?.api.method || "GET"} />
                  <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                    {item.definition?.api.kind || "sql-read"}
                  </span>
                </div>
              </button>
            );
          })}
          {filteredApis.length === 0 && (
            <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">{t("common.noData")}</div>
          )}
        </div>
      </aside>

      {/* Main Studio Workspace */}
      <div className="min-w-0 space-y-5">
        {showNewModal && (
          <Panel
            title={t("studio.newApiTitle")}
            action={
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                aria-label={t("common.cancel")}
              >
                <X className="h-4 w-4" />
              </button>
            }
          >
            <form onSubmit={handleCreateDraft} className="grid gap-3 sm:grid-cols-3">
              <input
                value={newApiId}
                onChange={(e) => setNewApiId(e.target.value)}
                placeholder={t("studio.apiIdLabel")}
                required
                className={inputCls}
              />
              <input
                value={newApiName}
                onChange={(e) => setNewApiName(e.target.value)}
                placeholder={t("studio.apiNameLabel")}
                className={inputCls}
              />
              <input
                value={newApiPath}
                onChange={(e) => setNewApiPath(e.target.value)}
                placeholder={t("studio.apiPathLabel")}
                className={`${inputCls} font-mono`}
              />
              <select
                value={newApiKind}
                onChange={(e) => setNewApiKind(e.target.value as "sql-read" | "sql-write" | "http-upstream")}
                className={selectCls}
              >
                <option value="sql-read">sql-read</option>
                <option value="sql-write">sql-write</option>
                <option value="http-upstream">http-upstream</option>
              </select>
              <select value={newApiMethod} onChange={(e) => setNewApiMethod(e.target.value)} className={selectCls}>
                <option value="GET">GET</option>
                <option value="POST">POST</option>
                <option value="PUT">PUT</option>
                <option value="PATCH">PATCH</option>
                <option value="DELETE">DELETE</option>
              </select>
              {newApiKind === "http-upstream" ? (
                <div className="flex gap-2">
                  <select
                    value={newUpstreamMethod}
                    onChange={(e) => setNewUpstreamMethod(e.target.value)}
                    className={selectCls}
                    aria-label={t("studioExt.upstreamMethod")}
                  >
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                  </select>
                  <input
                    value={newUpstreamUrl}
                    onChange={(e) => setNewUpstreamUrl(e.target.value)}
                    placeholder={t("studioExt.upstreamUrl")}
                    required
                    className={`${inputCls} flex-1 font-mono`}
                  />
                </div>
              ) : (
                <select value={newApiDs} onChange={(e) => setNewApiDs(e.target.value)} className={selectCls}>
                  {datasources.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.dialect})
                    </option>
                  ))}
                </select>
              )}
              <div className="flex justify-end gap-2 sm:col-span-3">
                <button type="button" onClick={() => setShowNewModal(false)} className={btnSecondaryCls}>
                  {t("common.cancel")}
                </button>
                <button type="submit" disabled={busy} className={btnPrimaryCls}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("common.create")}
                </button>
              </div>
            </form>
          </Panel>
        )}

        {banner && <NoticeBanner kind={banner.kind} text={banner.text} />}

        {draftDef ? (
          <>
            {/* Top Toolbar */}
            <div
              style={{ boxShadow: "var(--shadow-card)" }}
              className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    {draftDef.api.name || draftDef.api.id}
                  </h2>
                  <MethodBadge method={draftDef.api.method} />
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-0.5 font-mono text-xs text-[var(--accent-fg)]">
                    /svc{draftDef.api.path}
                  </span>
                  {lock ? (
                    <Badge tone="warning">
                      <Lock className="h-3 w-3" />
                      {t("studio.lockedBy")}: {lock.holderName} ({lock.holderId})
                    </Badge>
                  ) : (
                    <Badge tone="neutral">{t("studio.unlockedHint")}</Badge>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={env}
                  onChange={(e) => setEnv(e.target.value as "prod" | "dev" | "test")}
                  aria-label={t("common.environment")}
                  className={selectCls}
                >
                  <option value="prod">prod</option>
                  <option value="dev">dev</option>
                  <option value="test">test</option>
                </select>

                {!lock ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        await api.acquireLock(activeId);
                        await qc.invalidateQueries({ queryKey: ["apiDetail", activeId, env] });
                      })
                    }
                    className={btnSecondaryCls}
                  >
                    <Lock className="h-3.5 w-3.5" />
                    {t("studio.lockAcquire")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        await api.releaseLock(activeId);
                        await qc.invalidateQueries({ queryKey: ["apiDetail", activeId, env] });
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-1.5 text-xs font-medium text-[var(--warning-fg)]"
                  >
                    <Unlock className="h-3.5 w-3.5" />
                    {t("studio.lockRelease")}
                  </button>
                )}

                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await api.saveDraft(activeId, draftDef);
                      await qc.invalidateQueries({ queryKey: ["apis"] });
                      setBanner({ kind: "ok", text: `${t("studio.saveDraft")}: OK` });
                    })
                  }
                  className={btnSecondaryCls}
                >
                  <Save className="h-3.5 w-3.5" />
                  {t("studio.saveDraft")}
                </button>

                <button
                  type="button"
                  disabled={busy || draftDef.api.kind === "sql-write" || !jsonParamsState.valid}
                  onClick={() =>
                    runAction(async () => {
                      const res = await api.debugRun(activeId, {
                        environment: env,
                        params: jsonParamsState.value || {},
                        definition: draftDef,
                      });
                      setDebugResult(res);
                    })
                  }
                  className={btnPrimaryCls}
                >
                  <Play className="h-3.5 w-3.5" />
                  {t("studio.debugRun")}
                </button>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await api.proposeCandidate(activeId, env, draftDef);
                      await qc.invalidateQueries({ queryKey: ["candidates"] });
                      await qc.invalidateQueries({ queryKey: ["apiDetail", activeId, env] });
                      setBanner({ kind: "ok", text: t("studio.proposeSuccess") });
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  {t("studio.proposeCandidate")}
                </button>
              </div>
            </div>

            {/* CodeMirror 6 SQL Editor */}
            <Panel
              title={t("studio.sqlLabel")}
              action={
                <div className="flex items-center gap-2">
                  <Badge tone="neutral">{sqlDialect}</Badge>
                  <Badge tone="accent">{draftDef.api.dataSource || "unassigned"}</Badge>
                </div>
              }
            >
              <div className="space-y-3">
                <SqlEditor
                  value={draftDef.sql || ""}
                  onChange={(next) => setDraftDef({ ...draftDef, sql: next })}
                  dialect={sqlDialect}
                  theme={theme}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={paramsInput}
                    onChange={(e) => setParamsInput(e.target.value)}
                    placeholder={t("studio.debugPlaceholderParams")}
                    className={`${inputCls} flex-1 font-mono`}
                  />
                  <Badge tone={jsonParamsState.valid ? "success" : "danger"}>
                    {jsonParamsState.valid ? t("studio.validJson") : t("studio.invalidJson")}
                  </Badge>
                </div>
              </div>
            </Panel>

            {/* Debug Run Results */}
            {debugResult && (
              <Panel
                title={t("studio.debugResults")}
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
                      {`rows=${String(debugResult.meta?.rowCount ?? debugResult.data.length)} | trace=${String(debugResult.meta?.traceId ?? "-")}`}
                    </span>
                    <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setResultView("table")}
                        className={`rounded px-2 py-0.5 font-medium ${
                          resultView === "table" ? "bg-[var(--bg-surface)] text-[var(--text-primary)]" : "text-[var(--text-muted)]"
                        }`}
                      >
                        {t("studio.viewTable")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setResultView("json")}
                        className={`rounded px-2 py-0.5 font-medium ${
                          resultView === "json" ? "bg-[var(--bg-surface)] text-[var(--text-primary)]" : "text-[var(--text-muted)]"
                        }`}
                      >
                        {t("studio.viewJson")}
                      </button>
                    </div>
                    <CopyButton
                      value={JSON.stringify(debugResult, null, 2)}
                      label={t("common.copy")}
                      copiedLabel={t("common.copied")}
                    />
                  </div>
                }
                noPad={resultView === "table"}
              >
                {resultView === "table" ? (
                  <div className="max-h-72 overflow-auto">
                    <table className="w-full border-collapse text-left font-mono text-xs">
                      <thead className="sticky top-0 bg-[var(--bg-inset)]">
                        <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                          {Object.keys(debugResult.data[0] || {}).map((col) => (
                            <th key={col} className="px-3 py-2 font-semibold">
                              {col}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {debugResult.data.map((row, idx) => (
                          <tr
                            key={idx}
                            className="border-b border-[var(--border-subtle)]/60 text-[var(--text-primary)] last:border-b-0 hover:bg-[var(--bg-hover)]"
                          >
                            {Object.keys(debugResult.data[0] || {}).map((col) => (
                              <td key={col} className="whitespace-nowrap px-3 py-1.5">
                                {String(row[col] ?? "")}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-[11px] text-[var(--success-fg)]">
                    {JSON.stringify(debugResult, null, 2)}
                  </pre>
                )}
              </Panel>
            )}

            {/* Contract Orchestration Workbench Tabs */}
            <div className="space-y-4">
              <div
                role="tablist"
                aria-label="Contract orchestration sections"
                className="flex w-fit flex-wrap gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
              >
                {(
                  [
                    { id: "fields", label: `${t("studioExt.tabFields")} (${(draftDef.fields || []).length})` },
                    { id: "params", label: `${t("studioExt.tabParams")} (${(draftDef.params || []).length})` },
                    { id: "orchestration", label: t("studioExt.tabOrchestration") },
                    { id: "releases", label: `${t("studioExt.tabReleases")} (${releases.length})` },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={contractTab === item.id}
                    onClick={() => setContractTab(item.id)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                      contractTab === item.id
                        ? "bg-[var(--accent-soft)] text-[var(--accent-fg)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {contractTab === "fields" && (
                <Panel
                  title={t("studio.fieldsTitle")}
                  action={
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value=""
                        onChange={(e) => applyComponentToDraft(components.find((c) => c.id === e.target.value))}
                        className={selectCls}
                        aria-label={t("studioExt.applyMaskComponent")}
                      >
                        <option value="">{t("studioExt.applyMaskComponent")}</option>
                        {components
                          .filter((c) => c.kind === "mask_profile")
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                      <input
                        value={newFieldName}
                        onChange={(e) => setNewFieldName(e.target.value)}
                        placeholder={t("studio.fieldNamePlaceholder")}
                        className="w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                      />
                      <button type="button" onClick={handleAddField} className={`${btnSecondaryCls} px-2 py-1 text-[11px]`}>
                        <Plus className="h-3 w-3" />
                        {t("studio.addFieldBtn")}
                      </button>
                    </div>
                  }
                >
                  {(draftDef.fields || []).length > 0 ? (
                    <div className="space-y-2">
                      {(draftDef.fields || []).map((f, idx) => (
                        <div
                          key={f.name}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs"
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium text-[var(--text-primary)]">{f.name}</span>
                            <Badge tone="neutral">{f.type || "STRING"}</Badge>
                          </div>
                          <div className="flex items-center gap-2">
                            {f.permission === "Masked" && (
                              <select
                                value={f.mask || "redact"}
                                onChange={(e) => handleFieldChange(idx, { mask: e.target.value })}
                                aria-label={t("studio.maskTypePlaceholder")}
                                className={selectCls}
                              >
                                <option value="email">email</option>
                                <option value="phone">phone</option>
                                <option value="partial">partial</option>
                                <option value="hash">hash</option>
                                <option value="redact">redact</option>
                              </select>
                            )}
                            <select
                              value={f.permission}
                              onChange={(e) =>
                                handleFieldChange(idx, { permission: e.target.value as FieldDef["permission"] })
                              }
                              className={selectCls}
                            >
                              <option value="Allowed">Allowed</option>
                              <option value="Masked">Masked</option>
                              <option value="Denied">Denied</option>
                            </select>
                            <button
                              type="button"
                              title={t("studioExt.removeField")}
                              onClick={() =>
                                setDraftDef({
                                  ...draftDef,
                                  fields: (draftDef.fields || []).filter((_, i) => i !== idx),
                                })
                              }
                              className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger-fg)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[var(--text-muted)]">{t("studio.noFieldsHint")}</p>
                  )}
                </Panel>
              )}

              {contractTab === "params" && (
                <Panel
                  title={t("studioExt.tabParams")}
                  action={
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value=""
                        onChange={(e) => applyComponentToDraft(components.find((c) => c.id === e.target.value))}
                        className={selectCls}
                        aria-label={t("studioExt.applyParamComponent")}
                      >
                        <option value="">{t("studioExt.applyParamComponent")}</option>
                        {components
                          .filter((c) => c.kind === "param_schema")
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                      <input
                        value={newParamName}
                        onChange={(e) => setNewParamName(e.target.value)}
                        placeholder={t("studioExt.paramNamePlaceholder")}
                        className="w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                      />
                      <button type="button" onClick={handleAddParam} className={`${btnSecondaryCls} px-2 py-1 text-[11px]`}>
                        <Plus className="h-3 w-3" />
                        {t("studioExt.addParamBtn")}
                      </button>
                    </div>
                  }
                >
                  {(draftDef.params || []).length > 0 ? (
                    <div className="space-y-2">
                      {(draftDef.params || []).map((p, idx) => (
                        <div
                          key={p.name}
                          className="grid gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 text-xs sm:grid-cols-[120px_110px_100px_auto_1fr_auto]"
                        >
                          <span className="self-center font-mono font-semibold text-[var(--text-primary)]">:{p.name}</span>
                          <select
                            value={p.type}
                            onChange={(e) => {
                              const next = [...(draftDef.params || [])];
                              next[idx] = { ...next[idx], type: e.target.value };
                              setDraftDef({ ...draftDef, params: next });
                            }}
                            className={selectCls}
                          >
                            {["STRING", "INTEGER", "NUMBER", "BOOLEAN", "DATE", "TIMESTAMP", "UUID", "JSON"].map((tp) => (
                              <option key={tp} value={tp}>
                                {tp}
                              </option>
                            ))}
                          </select>
                          <select
                            value={p.source || "QUERY"}
                            onChange={(e) => {
                              const next = [...(draftDef.params || [])];
                              next[idx] = { ...next[idx], source: e.target.value };
                              setDraftDef({ ...draftDef, params: next });
                            }}
                            className={selectCls}
                          >
                            {["QUERY", "PATH", "BODY", "HEADER"].map((sr) => (
                              <option key={sr} value={sr}>
                                {sr}
                              </option>
                            ))}
                          </select>
                          <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                            <input
                              type="checkbox"
                              checked={Boolean(p.required)}
                              onChange={(e) => {
                                const next = [...(draftDef.params || [])];
                                next[idx] = { ...next[idx], required: e.target.checked };
                                setDraftDef({ ...draftDef, params: next });
                              }}
                            />
                            required
                          </label>
                          <input
                            value={(p.enum || []).join(",")}
                            onChange={(e) => {
                              const next = [...(draftDef.params || [])];
                              const arr = e.target.value
                                .split(",")
                                .map((v) => v.trim())
                                .filter(Boolean);
                              next[idx] = { ...next[idx], enum: arr.length ? arr : undefined };
                              setDraftDef({ ...draftDef, params: next });
                            }}
                            placeholder="enum: paid,pending,shipped"
                            className={`${inputCls} py-1 font-mono text-[11px]`}
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setDraftDef({
                                ...draftDef,
                                params: (draftDef.params || []).filter((_, i) => i !== idx),
                              })
                            }
                            className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger-fg)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[var(--text-muted)]">{t("studioExt.noParamsHint")}</p>
                  )}
                </Panel>
              )}

              {contractTab === "orchestration" && (
                <div className="grid gap-5 xl:grid-cols-2">
                  <Panel
                    title={t("studioExt.oboTitle")}
                    action={
                      <select
                        value=""
                        onChange={(e) => applyComponentToDraft(components.find((c) => c.id === e.target.value))}
                        className={selectCls}
                      >
                        <option value="">{t("studioExt.applyRowScopeComponent")}</option>
                        {components
                          .filter((c) => c.kind === "row_scope")
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                    }
                  >
                    <div className="space-y-3 text-xs">
                      <label className="flex items-center gap-2 text-[var(--text-primary)]">
                        <input
                          type="checkbox"
                          checked={Boolean(draftDef.api.agentic?.oboEnabled)}
                          onChange={(e) =>
                            setDraftDef({
                              ...draftDef,
                              api: {
                                ...draftDef.api,
                                agentic: {
                                  oboEnabled: e.target.checked,
                                  oboRequired: Boolean(draftDef.api.agentic?.oboRequired && e.target.checked),
                                  rowScope: draftDef.api.agentic?.rowScope,
                                },
                              },
                            })
                          }
                        />
                        {t("studioExt.oboEnabled")}
                      </label>
                      <label className="flex items-center gap-2 text-[var(--text-primary)]">
                        <input
                          type="checkbox"
                          checked={Boolean(draftDef.api.agentic?.oboRequired)}
                          onChange={(e) =>
                            setDraftDef({
                              ...draftDef,
                              api: {
                                ...draftDef.api,
                                agentic: {
                                  oboEnabled: e.target.checked || Boolean(draftDef.api.agentic?.oboEnabled),
                                  oboRequired: e.target.checked,
                                  rowScope: draftDef.api.agentic?.rowScope,
                                },
                              },
                            })
                          }
                        />
                        {t("studioExt.oboRequired")}
                      </label>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                            {t("studioExt.regionColumn")}
                          </label>
                          <input
                            value={draftDef.api.agentic?.rowScope?.regionColumn || ""}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  agentic: {
                                    oboEnabled: Boolean(draftDef.api.agentic?.oboEnabled),
                                    oboRequired: Boolean(draftDef.api.agentic?.oboRequired),
                                    rowScope: {
                                      ...draftDef.api.agentic?.rowScope,
                                      regionColumn: e.target.value || undefined,
                                    },
                                  },
                                },
                              })
                            }
                            placeholder="region"
                            className={`${inputCls} font-mono`}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                            {t("studioExt.deptColumn")}
                          </label>
                          <input
                            value={draftDef.api.agentic?.rowScope?.departmentColumn || ""}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  agentic: {
                                    oboEnabled: Boolean(draftDef.api.agentic?.oboEnabled),
                                    oboRequired: Boolean(draftDef.api.agentic?.oboRequired),
                                    rowScope: {
                                      ...draftDef.api.agentic?.rowScope,
                                      departmentColumn: e.target.value || undefined,
                                    },
                                  },
                                },
                              })
                            }
                            placeholder="department"
                            className={`${inputCls} font-mono`}
                          />
                        </div>
                      </div>
                    </div>
                  </Panel>

                  <Panel
                    title={t("studioExt.limitsTitle")}
                    action={
                      <select
                        value=""
                        onChange={(e) => applyComponentToDraft(components.find((c) => c.id === e.target.value))}
                        className={selectCls}
                      >
                        <option value="">{t("studioExt.applyGuardrailComponent")}</option>
                        {components
                          .filter((c) => c.kind === "guardrail_profile")
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                    }
                  >
                    <div className="space-y-3 text-xs">
                      <div className="grid gap-2 sm:grid-cols-3">
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-muted)]">{t("studioExt.timeoutMs")}</label>
                          <input
                            type="number"
                            value={draftDef.api.limits?.timeoutMs ?? 3000}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: { ...draftDef.api, limits: { ...draftDef.api.limits, timeoutMs: Number(e.target.value) || 3000 } },
                              })
                            }
                            className={`${inputCls} font-mono`}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-muted)]">{t("studioExt.maxRows")}</label>
                          <input
                            type="number"
                            value={draftDef.api.limits?.maxRows ?? 100}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: { ...draftDef.api, limits: { ...draftDef.api.limits, maxRows: Number(e.target.value) || 100 } },
                              })
                            }
                            className={`${inputCls} font-mono`}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-muted)]">{t("studioExt.batchThreshold")}</label>
                          <input
                            type="number"
                            value={draftDef.api.limits?.batchThreshold ?? 0}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  limits: { ...draftDef.api.limits, batchThreshold: Number(e.target.value) || undefined },
                                },
                              })
                            }
                            className={`${inputCls} font-mono`}
                          />
                        </div>
                      </div>

                      <div className="border-t border-[var(--border-subtle)] pt-3">
                        <div className="mb-2 text-[11px] font-semibold text-[var(--text-secondary)]">
                          {t("studioExt.paginationTitle")}
                        </div>
                        <div className="grid gap-2 sm:grid-cols-4">
                          <select
                            value={draftDef.api.pagination?.mode || ""}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  pagination: e.target.value
                                    ? {
                                        mode: e.target.value,
                                        defaultPageSize: draftDef.api.pagination?.defaultPageSize || 20,
                                        maxPageSize: draftDef.api.pagination?.maxPageSize || 100,
                                        orderBy: draftDef.api.pagination?.orderBy || [{ column: "id", direction: "ASC" }],
                                      }
                                    : undefined,
                                },
                              })
                            }
                            className={selectCls}
                          >
                            <option value="">disabled</option>
                            <option value="keyset">keyset</option>
                          </select>
                          <input
                            type="number"
                            disabled={!draftDef.api.pagination}
                            value={draftDef.api.pagination?.defaultPageSize ?? 20}
                            onChange={(e) =>
                              draftDef.api.pagination &&
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  pagination: { ...draftDef.api.pagination, defaultPageSize: Number(e.target.value) || 20 },
                                },
                              })
                            }
                            placeholder={t("studioExt.defaultPageSize")}
                            className={`${inputCls} font-mono`}
                          />
                          <input
                            disabled={!draftDef.api.pagination}
                            value={draftDef.api.pagination?.orderBy?.[0]?.column || "id"}
                            onChange={(e) =>
                              draftDef.api.pagination &&
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  pagination: {
                                    ...draftDef.api.pagination,
                                    orderBy: [{ column: e.target.value || "id", direction: draftDef.api.pagination.orderBy?.[0]?.direction || "ASC" }],
                                  },
                                },
                              })
                            }
                            placeholder={t("studioExt.orderByColumn")}
                            className={`${inputCls} font-mono`}
                          />
                          <select
                            disabled={!draftDef.api.pagination}
                            value={draftDef.api.pagination?.orderBy?.[0]?.direction || "ASC"}
                            onChange={(e) =>
                              draftDef.api.pagination &&
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  pagination: {
                                    ...draftDef.api.pagination,
                                    orderBy: [{ column: draftDef.api.pagination.orderBy?.[0]?.column || "id", direction: e.target.value }],
                                  },
                                },
                              })
                            }
                            className={selectCls}
                          >
                            <option value="ASC">ASC</option>
                            <option value="DESC">DESC</option>
                          </select>
                        </div>
                      </div>

                      <div className="border-t border-[var(--border-subtle)] pt-3">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
                            {t("studioExt.cacheTitle")}
                          </span>
                          <button
                            type="button"
                            disabled={busy || !activeId}
                            onClick={() =>
                              void runAction(async () => {
                                const res = await api.purgeAPICache(activeId);
                                setBanner({ kind: "ok", text: `${t("studioExt.cachePurgedMsg")}: ${res.purged}` });
                              })
                            }
                            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] disabled:opacity-50"
                          >
                            {t("studioExt.purgeCacheBtn")}
                          </button>
                        </div>
                        <label className="mb-2 flex items-center gap-2 text-xs text-[var(--text-primary)]">
                          <input
                            type="checkbox"
                            checked={Boolean(draftDef.api.cache?.enabled)}
                            onChange={(e) =>
                              setDraftDef({
                                ...draftDef,
                                api: {
                                  ...draftDef.api,
                                  cache: e.target.checked
                                    ? {
                                        enabled: true,
                                        ttlSeconds: draftDef.api.cache?.ttlSeconds || 60,
                                        maxEntries: draftDef.api.cache?.maxEntries || 256,
                                      }
                                    : undefined,
                                },
                              })
                            }
                            className="accent-[var(--accent)]"
                          />
                          <span>{t("studioExt.cacheEnabled")}</span>
                        </label>
                        {draftDef.api.cache?.enabled && (
                          <div className="grid gap-3 sm:grid-cols-2">
                            <div>
                              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                                {t("studioExt.cacheTtlSeconds")}
                              </label>
                              <input
                                type="number"
                                min={1}
                                value={draftDef.api.cache?.ttlSeconds ?? 60}
                                onChange={(e) =>
                                  draftDef.api.cache &&
                                  setDraftDef({
                                    ...draftDef,
                                    api: {
                                      ...draftDef.api,
                                      cache: { ...draftDef.api.cache, ttlSeconds: Number(e.target.value) || 60 },
                                    },
                                  })
                                }
                                className={`${inputCls} font-mono`}
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                                {t("studioExt.cacheMaxEntries")}
                              </label>
                              <input
                                type="number"
                                min={1}
                                value={draftDef.api.cache?.maxEntries ?? 256}
                                onChange={(e) =>
                                  draftDef.api.cache &&
                                  setDraftDef({
                                    ...draftDef,
                                    api: {
                                      ...draftDef.api,
                                      cache: { ...draftDef.api.cache, maxEntries: Number(e.target.value) || 256 },
                                    },
                                  })
                                }
                                className={`${inputCls} font-mono`}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="border-t border-[var(--border-subtle)] pt-3">
                        <div className="mb-2 text-[11px] font-semibold text-[var(--text-secondary)]">
                          {t("studioExt.lifecycleTitle")}
                        </div>
                        <div className="space-y-2.5">
                          <label className="flex items-center gap-2 text-xs text-[var(--text-primary)]">
                            <input
                              type="checkbox"
                              checked={Boolean(draftDef.api.deprecated)}
                              onChange={(e) =>
                                setDraftDef({
                                  ...draftDef,
                                  api: { ...draftDef.api, deprecated: e.target.checked || undefined },
                                })
                              }
                              className="accent-[var(--accent)]"
                            />
                            <span>{t("studioExt.deprecatedToggle")}</span>
                          </label>
                          <div>
                            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                              {t("studioExt.sunsetAtLabel")}
                            </label>
                            <input
                              value={draftDef.api.sunsetAt || ""}
                              onChange={(e) =>
                                setDraftDef({
                                  ...draftDef,
                                  api: { ...draftDef.api, sunsetAt: e.target.value || undefined },
                                })
                              }
                              placeholder={t("studioExt.sunsetPlaceholder")}
                              className={`${inputCls} font-mono`}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  </Panel>
                </div>
              )}

              {contractTab === "releases" && (
                <div className="grid gap-5 xl:grid-cols-2">
                  <Panel title={t("studioExt.diffTitle")}>
                    {sqlDiffLines.some((l) => l.type !== "same") ? (
                      <div className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2 font-mono text-[11px]">
                        {sqlDiffLines.map((line, i) => (
                          <div
                            key={i}
                            className={`whitespace-pre-wrap px-2 py-0.5 ${
                              line.type === "add"
                                ? "bg-[var(--success-soft)] text-[var(--success-fg)]"
                                : line.type === "del"
                                ? "bg-[var(--danger-soft)] text-[var(--danger-fg)]"
                                : "text-[var(--text-secondary)]"
                            }`}
                          >
                            {line.type === "add" ? "+ " : line.type === "del" ? "- " : "  "}
                            {line.text}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-[var(--text-muted)]">{t("studioExt.diffMatches")}</p>
                    )}
                  </Panel>

                  <Panel title={t("studio.releasesTitle")}>
                    {releases.length > 0 ? (
                      <div className="space-y-2">
                        {releases.map((rel) => (
                          <div
                            key={`${rel.environment}-${rel.releaseNo}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="tabular-nums font-mono font-semibold text-[var(--text-primary)]">
                                  v{rel.releaseNo}
                                </span>
                                <Badge tone="neutral">{rel.environment}</Badge>
                                <span className="text-[11px] text-[var(--text-muted)]">{rel.createdBy}</span>
                              </div>
                              <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {rel.definitionHash}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <CopyButton
                                value={rel.definitionHash}
                                label={t("common.copy")}
                                copiedLabel={t("common.copied")}
                              />
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  runAction(async () => {
                                    await api.rollbackAPI(activeId, rel.releaseNo, rel.environment);
                                    await qc.invalidateQueries({ queryKey: ["apiDetail", activeId, env] });
                                    await qc.invalidateQueries({ queryKey: ["apis"] });
                                    setBanner({ kind: "ok", text: `Rolled back to v${rel.releaseNo}` });
                                  })
                                }
                                className={`${btnSecondaryCls} px-2 py-1 text-[11px]`}
                              >
                                <RotateCcw className="h-3 w-3" />
                                {t("studio.rollback")}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <EmptyState icon={<Code2 className="h-5 w-5" />} title={t("common.noData")} />
                    )}
                  </Panel>
                </div>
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
