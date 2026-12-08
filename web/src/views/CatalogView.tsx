import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  BookOpen,
  CheckCircle2,
  Code2,
  Download,
  FileJson2,
  KeyRound,
  Lock,
  Play,
  Search,
  Send,
  Shield,
  Terminal,
} from "lucide-react";
import { api, type APIListItem, type FieldDef } from "../api/client";
import type { TabId } from "../App";
import {
  Badge,
  CopyButton,
  EmptyState,
  MethodBadge,
  NoticeBanner,
  PageHeader,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../components/ui";

interface CatalogViewProps {
  onNavigate: (tab: TabId, apiId?: string) => void;
}

type DocTab = "http" | "mcp" | "examples" | "openapi";

export default function CatalogView({ onNavigate }: CatalogViewProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const apisQ = useQuery({ queryKey: ["apis"], queryFn: api.listAPIs });
  const consQ = useQuery({ queryKey: ["consumers"], queryFn: api.listConsumers });
  const bindQ = useQuery({ queryKey: ["bindings"], queryFn: api.listBindings });
  const reqsQ = useQuery({ queryKey: ["accessRequests"], queryFn: () => api.listAccessRequests() });
  const invQ = useQuery({ queryKey: ["invocations"], queryFn: api.listInvocations });
  const sysQ = useQuery({ queryKey: ["systemInfo"], queryFn: api.getSystemInfo });

  const apis = apisQ.data?.items || [];
  const consumers = consQ.data?.items || [];
  const bindings = bindQ.data?.items || [];
  const accessRequests = reqsQ.data?.items || [];

  const [search, setSearch] = useState("");
  const [toolsetFilter, setToolsetFilter] = useState("ALL");
  const [kindFilter, setKindFilter] = useState("ALL");
  const [selectedId, setSelectedId] = useState("");
  const [env, setEnv] = useState<"prod" | "dev" | "test">("prod");
  const [docTab, setDocTab] = useState<DocTab>("http");

  const [showRequestForm, setShowRequestForm] = useState(false);
  const [reqConsumer, setReqConsumer] = useState("");
  const [reqFields, setReqFields] = useState<string[]>([]);
  const [reqRate, setReqRate] = useState(120);
  const [reqReason, setReqReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const activeId = selectedId || apis[0]?.id || "";
  const selectedApi: APIListItem | undefined = apis.find((a) => a.id === activeId) || apis[0];
  const def = selectedApi?.definition;
  const meta = def?.api;

  const openApiQ = useQuery({
    queryKey: ["catalogOpenAPI", activeId, env],
    queryFn: () => api.getCatalogOpenAPI(activeId, env),
    enabled: Boolean(activeId),
  });

  const telemetry = useMemo(() => {
    const items = (invQ.data?.items || []).filter((i) => i.apiId === activeId);
    const total = items.length;
    const allowed = items.filter((i) => i.outcome.toLowerCase() === "allow").length;
    const allowRate = total > 0 ? Math.round((allowed / total) * 100) : 100;
    return { total, allowRate };
  }, [invQ.data?.items, activeId]);

  const cliAccessSnippet = useMemo(
    () =>
      `bastionsql catalog request-access --consumer ${reqConsumer || "demo-orders-reader"} --api ${activeId} --env ${env} --rate ${reqRate || 120}`,
    [reqConsumer, activeId, env, reqRate]
  );

  useEffect(() => {
    if (!reqConsumer && consumers.length > 0) {
      setReqConsumer(consumers[0].id);
    }
  }, [consumers, reqConsumer]);

  useEffect(() => {
    setReqFields([]);
    setNotice(null);
  }, [activeId]);

  const toolsets = useMemo(() => {
    const set = new Set<string>();
    for (const a of apis) {
      const ts = a.definition?.api.toolset;
      if (ts) set.add(ts);
    }
    return Array.from(set).sort();
  }, [apis]);

  const filteredApis = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apis.filter((a) => {
      const ts = a.definition?.api.toolset || "";
      const kd = a.definition?.api.kind || "sql-read";
      if (toolsetFilter !== "ALL" && ts !== toolsetFilter) return false;
      if (kindFilter !== "ALL" && kd !== kindFilter) return false;
      if (!q) return true;
      return (
        a.id.toLowerCase().includes(q) ||
        (a.name || "").toLowerCase().includes(q) ||
        (a.definition?.api.path || "").toLowerCase().includes(q)
      );
    });
  }, [apis, search, toolsetFilter, kindFilter]);

  const apiBindings = useMemo(
    () => bindings.filter((b) => b.apiId === activeId && b.environment === env),
    [bindings, activeId, env]
  );
  const apiRequests = useMemo(
    () => accessRequests.filter((r) => r.apiId === activeId),
    [accessRequests, activeId]
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:4174";
  const dataPlaneBase = (sysQ.data?.dataPlaneUrl || origin).replace(/\/+$/, "");
  const fullSvcUrl = `${dataPlaneBase}/svc${meta?.path || `/${activeId}`}?env=${env}`;
  const toolName = activeId.replace(/[-. /]/g, "_");

  const sampleParamsObj = useMemo(() => {
    const out: Record<string, unknown> = {};
    for (const p of def?.params || []) {
      if (p.example) out[p.name] = p.example;
      else if (p.default !== undefined && p.default !== "") out[p.name] = p.default;
      else if (p.type === "INTEGER" || p.type === "NUMBER") out[p.name] = 1;
      else if (p.type === "BOOLEAN") out[p.name] = true;
      else out[p.name] = `<${p.name}>`;
    }
    return out;
  }, [def?.params]);

  const mcpSchema = useMemo(() => {
    const props: Record<string, unknown> = {};
    const required: string[] = [];
    for (const p of def?.params || []) {
      props[p.name] = {
        type:
          p.type === "INTEGER"
            ? "integer"
            : p.type === "NUMBER" || p.type === "NUMERIC"
            ? "number"
            : p.type === "BOOLEAN"
            ? "boolean"
            : "string",
        ...(p.pattern ? { pattern: p.pattern } : {}),
      };
      if (p.required) required.push(p.name);
    }
    return {
      name: "bastion_invoke_api",
      capabilityToolName: toolName,
      inputSchema: {
        type: "object",
        properties: {
          apiId: { type: "string", const: activeId },
          params: { type: "object", properties: props, ...(required.length ? { required } : {}) },
          fields: { type: "array", items: { type: "string" } },
        },
        required: ["apiId"],
      },
    };
  }, [def?.params, toolName, activeId]);

  const codeSnippets = useMemo(() => {
    const method = (meta?.method || "GET").toUpperCase();
    const oboHdr = meta?.agentic?.oboEnabled ? `\n  -H "X-Delegated-User-Token: $BASTION_USER_OBO_TOKEN" \\` : "";
    const idemHdr = meta?.kind === "sql-write" ? `\n  -H "Idempotency-Key: req-$(uuidgen)" \\` : "";
    const qs =
      method === "GET" && Object.keys(sampleParamsObj).length > 0
        ? `&${new URLSearchParams(Object.entries(sampleParamsObj).map(([k, v]) => [k, String(v)])).toString()}`
        : "";
    const bodyArg =
      method !== "GET"
        ? `\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(sampleParamsObj)}'`
        : "";
    const curl = `curl -X ${method} \\${oboHdr}${idemHdr}\n  -H "Authorization: Bearer $BASTION_CONSUMER_TOKEN" \\\n  "${fullSvcUrl}${qs}"${bodyArg}`;

    const ts = `const res = await fetch("${fullSvcUrl}${qs}", {\n  method: "${method}",\n  headers: {\n    Authorization: \`Bearer \${process.env.BASTION_CONSUMER_TOKEN}\`,${
      meta?.agentic?.oboEnabled ? `\n    "X-Delegated-User-Token": process.env.BASTION_USER_OBO_TOKEN ?? "",` : ""
    }${meta?.kind === "sql-write" ? `\n    "Idempotency-Key": crypto.randomUUID(),` : ""}${
      method !== "GET" ? `\n    "Content-Type": "application/json",` : ""
    }\n  },${method !== "GET" ? `\n  body: JSON.stringify(${JSON.stringify(sampleParamsObj)}),` : ""}\n});\nconst payload = await res.json();`;

    const mcpRpc = JSON.stringify(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "bastion_invoke_api",
          arguments: { apiId: activeId, params: sampleParamsObj },
        },
      },
      null,
      2
    );

    return { curl, ts, mcpRpc };
  }, [meta, fullSvcUrl, sampleParamsObj, activeId]);

  const handleDownloadOpenAPI = () => {
    if (!openApiQ.data) return;
    const blob = new Blob([JSON.stringify(openApiQ.data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeId}-${env}-openapi-3.1.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const toggleFieldSelection = (name: string) => {
    setReqFields((prev) => (prev.includes(name) ? prev.filter((f) => f !== name) : [...prev, name]));
  };

  const handleSubmitAccessRequest = async (e: FormEvent) => {
    e.preventDefault();
    if (!reqConsumer || !activeId) return;
    setSubmitting(true);
    setNotice(null);
    try {
      await api.createAccessRequest({
        consumerId: reqConsumer,
        apiId: activeId,
        environment: env,
        requestedFields: reqFields,
        rateLimitPerMin: reqRate,
        reason: reqReason,
      });
      setReqReason("");
      setReqFields([]);
      setShowRequestForm(false);
      setNotice({ kind: "ok", text: t("catalog.requestSubmittedNotice") });
      await qc.invalidateQueries({ queryKey: ["accessRequests"] });
      await qc.invalidateQueries({ queryKey: ["audit"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t("catalog.title")} subtitle={t("catalog.subtitle")} />

      <div className="grid gap-6 lg:grid-cols-[310px_1fr]">
        {/* Left Directory Rail */}
        <aside
          style={{ boxShadow: "var(--shadow-card)" }}
          className="flex h-fit flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              {t("nav.catalog")}
            </span>
            <Badge tone="neutral" className="tabular-nums">
              {`${filteredApis.length} ${t("catalog.capabilitiesCount")}`}
            </Badge>
          </div>

          <div className="space-y-2.5 border-b border-[var(--border-subtle)] p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("catalog.searchPlaceholder")}
                className={`${inputCls} py-1.5 pl-8`}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select value={toolsetFilter} onChange={(e) => setToolsetFilter(e.target.value)} className={selectCls}>
                <option value="ALL">{t("catalog.allToolsets")}</option>
                {toolsets.map((ts) => (
                  <option key={ts} value={ts}>
                    {ts}
                  </option>
                ))}
              </select>
              <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)} className={selectCls}>
                <option value="ALL">{t("catalog.allKinds")}</option>
                <option value="sql-read">sql-read</option>
                <option value="sql-write">sql-write</option>
                <option value="http-upstream">http-upstream</option>
              </select>
            </div>
          </div>

          <div className="max-h-[68vh] space-y-1.5 overflow-y-auto p-2.5">
            {filteredApis.map((item) => {
              const active = item.id === activeId;
              const boundCount = bindings.filter((b) => b.apiId === item.id).length;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  className={`flex w-full flex-col rounded-lg border px-3 py-2.5 text-left transition ${
                    active
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                      : "border-transparent hover:bg-[var(--bg-hover)]"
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
                  <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                    /svc{item.definition?.api.path || `/${item.id}`}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5">
                      <MethodBadge method={item.definition?.api.method || "GET"} />
                      {item.definition?.api.toolset && <Badge tone="neutral">{item.definition.api.toolset}</Badge>}
                      {item.definition?.api.deprecated && <Badge tone="danger">{t("catalogExt.deprecatedBadge")}</Badge>}
                    </div>
                    <span className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                      {`${boundCount} ${t("catalog.boundConsumers")}`}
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

        {/* Right Contract Docs & Self-Service Request Portal */}
        <div className="min-w-0 space-y-5">
          {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

          {selectedApi && def && meta ? (
            <>
              {/* Hero Contract Card */}
              <div
                style={{ boxShadow: "var(--shadow-card)" }}
                className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold text-[var(--text-primary)]">{meta.name || selectedApi.id}</h2>
                      <Badge tone="neutral">{`v${selectedApi.activeReleaseNo}`}</Badge>
                      {meta.toolset && <Badge tone="accent">{meta.toolset}</Badge>}
                      {meta.agentic?.oboEnabled && <Badge tone="violet">{t("catalog.oboBadge")}</Badge>}
                      {meta.kind === "sql-write" && <Badge tone="warning">{t("catalog.writeBadge")}</Badge>}
                      {meta.pagination?.mode === "keyset" && <Badge tone="neutral">{t("catalog.keysetBadge")}</Badge>}
                      {meta.cache?.enabled && (
                        <Badge tone="accent">{`${t("catalogExt.cachedBadge")} (${meta.cache.ttlSeconds || 60}s)`}</Badge>
                      )}
                      {meta.deprecated && (
                        <Badge tone="danger">
                          {meta.sunsetAt ? `${t("catalogExt.deprecatedBadge")} (${t("catalogExt.sunsetPrefix")}: ${meta.sunsetAt})` : t("catalogExt.deprecatedBadge")}
                        </Badge>
                      )}
                      <Badge tone="success">{`${t("catalogExt.calls24h")}: ${telemetry.total} | ${t("catalogExt.allowRate")}: ${telemetry.allowRate}%`}</Badge>
                    </div>
                    {meta.description && <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{meta.description}</p>}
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
                    <button
                      type="button"
                      onClick={() => setShowRequestForm((v) => !v)}
                      className={btnPrimaryCls}
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      {t("catalog.requestAccessBtn")}
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate("consumers", selectedApi.id)}
                      className={btnSecondaryCls}
                    >
                      <Play className="h-3.5 w-3.5" />
                      {t("catalog.trySandboxBtn")}
                    </button>
                    <button type="button" onClick={handleDownloadOpenAPI} className={btnSecondaryCls}>
                      <Download className="h-3.5 w-3.5" />
                      {t("catalog.downloadOpenApiBtn")}
                    </button>
                  </div>
                </div>

                {/* Endpoint Bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <MethodBadge method={meta.method} />
                    <code className="truncate font-mono text-xs text-[var(--text-primary)]">{fullSvcUrl}</code>
                  </div>
                  <CopyButton value={fullSvcUrl} label={t("common.copy")} copiedLabel={t("common.copied")} />
                </div>
              </div>

              {/* Self-Service Access Request Form Drawer */}
              {showRequestForm && (
                <Panel title={t("catalog.requestFormTitle")}>
                  <form onSubmit={handleSubmitAccessRequest} className="space-y-4">
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                          {t("catalog.consumerSelect")}
                        </label>
                        <select
                          value={reqConsumer}
                          onChange={(e) => setReqConsumer(e.target.value)}
                          className={`${selectCls} w-full`}
                          required
                        >
                          {consumers.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} ({c.id})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                          {t("common.environment")}
                        </label>
                        <input value={env} disabled className={`${inputCls} font-mono opacity-80`} />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                          {t("catalog.rateLimitInput")}
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={10000}
                          value={reqRate}
                          onChange={(e) => setReqRate(Number(e.target.value) || 120)}
                          className={`${inputCls} tabular-nums font-mono`}
                        />
                      </div>
                    </div>

                    {(def.fields || []).length > 0 && (
                      <div>
                        <label className="mb-1.5 block text-[11px] font-medium text-[var(--text-secondary)]">
                          {t("catalog.fieldsScopeLabel")}
                        </label>
                        <div className="flex flex-wrap gap-2">
                          {(def.fields || []).map((f: FieldDef) => {
                            const isDenied = f.permission === "Denied";
                            const checked = reqFields.includes(f.name);
                            return (
                              <label
                                key={f.name}
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs transition ${
                                  isDenied
                                    ? "cursor-not-allowed border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-muted)] opacity-60"
                                    : checked
                                    ? "cursor-pointer border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]"
                                    : "cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  disabled={isDenied}
                                  checked={checked}
                                  onChange={() => toggleFieldSelection(f.name)}
                                  className="accent-[var(--accent)]"
                                />
                                <span>{f.name}</span>
                                {f.permission === "Masked" && <Badge tone="warning">{f.mask || "masked"}</Badge>}
                                {isDenied && <Lock className="h-3 w-3 text-[var(--danger-fg)]" />}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {t("catalog.reasonLabel")}
                      </label>
                      <input
                        value={reqReason}
                        onChange={(e) => setReqReason(e.target.value)}
                        placeholder={t("catalog.reasonPlaceholder")}
                        required
                        className={inputCls}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5">
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
                        <code className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                          {cliAccessSnippet}
                        </code>
                        <CopyButton value={cliAccessSnippet} label={t("common.copy")} copiedLabel={t("common.copied")} />
                      </div>
                      <div className="flex justify-end gap-2">
                        <button type="button" onClick={() => setShowRequestForm(false)} className={btnSecondaryCls}>
                          {t("common.cancel")}
                        </button>
                        <button type="submit" disabled={submitting} className={btnPrimaryCls}>
                          <Send className="h-3.5 w-3.5" />
                          {t("catalog.submitRequestBtn")}
                        </button>
                      </div>
                    </div>
                  </form>
                </Panel>
              )}

              {/* Documentation Surface Tabs */}
              <div
                role="tablist"
                aria-label="Contract documentation channels"
                className="flex flex-wrap gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 w-fit"
              >
                {(
                  [
                    { id: "http", label: t("catalog.tabHttp"), icon: <BookOpen className="h-3.5 w-3.5" /> },
                    { id: "mcp", label: t("catalog.tabMcp"), icon: <Shield className="h-3.5 w-3.5" /> },
                    { id: "examples", label: t("catalog.tabExamples"), icon: <Terminal className="h-3.5 w-3.5" /> },
                    { id: "openapi", label: t("catalog.tabOpenApi"), icon: <FileJson2 className="h-3.5 w-3.5" /> },
                  ] as { id: DocTab; label: string; icon: React.ReactNode }[]
                ).map((item) => {
                  const active = docTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setDocTab(item.id)}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                        active
                          ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              {docTab === "http" && (
                <div className="space-y-5">
                  <Panel title={t("catalog.requiredHeaders")} noPad>
                    <table className="w-full border-collapse text-left text-xs">
                      <tbody>
                        <tr className="border-b border-[var(--border-subtle)]">
                          <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">Authorization</td>
                          <td className="px-4 py-2.5">
                            <Badge tone="danger">Required</Badge>
                          </td>
                          <td className="px-4 py-2.5 text-[var(--text-secondary)]">{t("catalog.headerAuthDesc")}</td>
                        </tr>
                        {meta.agentic?.oboEnabled && (
                          <tr className="border-b border-[var(--border-subtle)]">
                            <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">
                              X-Delegated-User-Token
                            </td>
                            <td className="px-4 py-2.5">
                              <Badge tone={meta.agentic.oboRequired ? "danger" : "warning"}>
                                {meta.agentic.oboRequired ? "Required" : "Optional"}
                              </Badge>
                            </td>
                            <td className="px-4 py-2.5 text-[var(--text-secondary)]">{t("catalog.headerOboDesc")}</td>
                          </tr>
                        )}
                        {meta.kind === "sql-write" && (
                          <tr className="border-b border-[var(--border-subtle)]">
                            <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">Idempotency-Key</td>
                            <td className="px-4 py-2.5">
                              <Badge tone="danger">Required</Badge>
                            </td>
                            <td className="px-4 py-2.5 text-[var(--text-secondary)]">{t("catalog.headerIdemDesc")}</td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </Panel>

                  <div className="grid gap-5 xl:grid-cols-2">
                    <Panel title={t("catalog.paramsContract")} noPad>
                      {(def.params || []).length > 0 ? (
                        <table className="w-full border-collapse text-left font-mono text-xs">
                          <thead>
                            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[11px] text-[var(--text-muted)]">
                              <th className="px-3.5 py-2 font-medium">Name</th>
                              <th className="px-3.5 py-2 font-medium">Type / Source</th>
                              <th className="px-3.5 py-2 font-medium">Rule</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(def.params || []).map((p) => (
                              <tr key={p.name} className="border-b border-[var(--border-subtle)]/60 last:border-b-0">
                                <td className="px-3.5 py-2 font-semibold text-[var(--text-primary)]">{p.name}</td>
                                <td className="px-3.5 py-2 text-[var(--text-secondary)]">
                                  {p.type} / {p.source || "QUERY"}
                                </td>
                                <td className="px-3.5 py-2">
                                  <Badge tone={p.required ? "warning" : "neutral"}>
                                    {p.required
                                      ? "required"
                                      : p.default !== undefined && p.default !== ""
                                      ? `default=${String(p.default)}`
                                      : "optional"}
                                  </Badge>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : (
                        <div className="p-4 text-xs text-[var(--text-muted)]">{t("catalog.noParamsDesc")}</div>
                      )}
                    </Panel>

                    <Panel title={t("catalog.fieldsContract")} noPad>
                      {(def.fields || []).length > 0 ? (
                        <table className="w-full border-collapse text-left font-mono text-xs">
                          <thead>
                            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[11px] text-[var(--text-muted)]">
                              <th className="px-3.5 py-2 font-medium">Field</th>
                              <th className="px-3.5 py-2 font-medium">Type</th>
                              <th className="px-3.5 py-2 font-medium">Policy</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(def.fields || []).map((f) => (
                              <tr key={f.name} className="border-b border-[var(--border-subtle)]/60 last:border-b-0">
                                <td className="px-3.5 py-2 font-semibold text-[var(--text-primary)]">{f.name}</td>
                                <td className="px-3.5 py-2 text-[var(--text-secondary)]">{f.type}</td>
                                <td className="px-3.5 py-2">
                                  <Badge
                                    tone={
                                      f.permission === "Allowed"
                                        ? "success"
                                        : f.permission === "Masked"
                                        ? "warning"
                                        : "danger"
                                    }
                                  >
                                    {f.permission === "Masked" ? `Masked (${f.mask || "redact"})` : f.permission}
                                  </Badge>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : (
                        <div className="p-4 text-xs text-[var(--text-muted)]">{t("catalog.noFieldsDesc")}</div>
                      )}
                    </Panel>
                  </div>
                </div>
              )}

              {docTab === "mcp" && (
                <div className="grid gap-5 xl:grid-cols-2">
                  <Panel
                    title={t("catalog.mcpSchemaTitle")}
                    action={
                      <CopyButton
                        value={JSON.stringify(mcpSchema, null, 2)}
                        label={t("common.copy")}
                        copiedLabel={t("common.copied")}
                      />
                    }
                  >
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-[var(--text-muted)]">{t("catalog.mcpToolName")}:</span>
                      <Badge tone="accent">{toolName}</Badge>
                      <span className="text-[var(--text-muted)]">{t("catalog.mcpEndpoint")}:</span>
                      <code className="font-mono text-[var(--text-primary)]">{`${dataPlaneBase}/mcp`}</code>
                    </div>
                    <pre className="max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] text-[var(--accent-fg)]">
                      {JSON.stringify(mcpSchema, null, 2)}
                    </pre>
                  </Panel>

                  <Panel
                    title={t("catalog.mcpConfigTitle")}
                    action={
                      <CopyButton
                        value={codeSnippets.mcpRpc}
                        label={t("common.copy")}
                        copiedLabel={t("common.copied")}
                      />
                    }
                  >
                    <pre className="max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] text-[var(--success-fg)]">
                      {codeSnippets.mcpRpc}
                    </pre>
                  </Panel>
                </div>
              )}

              {docTab === "examples" && (
                <div className="grid gap-5 xl:grid-cols-2">
                  <Panel
                    title="cURL"
                    action={<CopyButton value={codeSnippets.curl} label={t("common.copy")} copiedLabel={t("common.copied")} />}
                  >
                    <pre className="whitespace-pre-wrap break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] leading-relaxed text-[var(--accent-fg)]">
                      {codeSnippets.curl}
                    </pre>
                  </Panel>
                  <Panel
                    title="TypeScript Fetch"
                    action={<CopyButton value={codeSnippets.ts} label={t("common.copy")} copiedLabel={t("common.copied")} />}
                  >
                    <pre className="whitespace-pre-wrap break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] leading-relaxed text-[var(--success-fg)]">
                      {codeSnippets.ts}
                    </pre>
                  </Panel>
                </div>
              )}

              {docTab === "openapi" && (
                <Panel
                  title={t("catalog.tabOpenApi")}
                  action={
                    openApiQ.data && (
                      <CopyButton
                        value={JSON.stringify(openApiQ.data, null, 2)}
                        label={t("common.copy")}
                        copiedLabel={t("common.copied")}
                      />
                    )
                  }
                >
                  <pre className="max-h-[420px] overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] text-[var(--accent-fg)]">
                    {openApiQ.data ? JSON.stringify(openApiQ.data, null, 2) : t("common.loading")}
                  </pre>
                </Panel>
              )}

              {/* Active Bindings & Recent Access Requests for this API */}
              <div className="grid gap-5 xl:grid-cols-2">
                <Panel title={`${t("catalog.activeBindingsTitle")} (${apiBindings.length})`}>
                  {apiBindings.length > 0 ? (
                    <div className="space-y-2 font-mono text-[11px]">
                      {apiBindings.map((b) => (
                        <div
                          key={b.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
                        >
                          <span className="font-semibold text-[var(--text-primary)]">{b.consumerId}</span>
                          <div className="flex items-center gap-2">
                            <span className="text-[var(--text-muted)]">
                              {b.allowedFields?.length ? b.allowedFields.join(", ") : "default fields"}
                            </span>
                            <Badge tone="neutral">{`${b.rateLimitPerMin}/min`}</Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[var(--text-muted)]">{t("common.noData")}</p>
                  )}
                </Panel>

                <Panel title={`${t("catalog.recentRequestsTitle")} (${apiRequests.length})`}>
                  {apiRequests.length > 0 ? (
                    <div className="space-y-2 text-xs">
                      {apiRequests.map((r) => (
                        <div
                          key={r.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 font-mono">
                              <span className="font-semibold text-[var(--text-primary)]">{r.consumerId}</span>
                              <span className="text-[var(--text-muted)]">{r.environment}</span>
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">{r.reason}</div>
                          </div>
                          <Badge
                            tone={r.state === "APPROVED" ? "success" : r.state === "REJECTED" ? "danger" : "violet"}
                          >
                            {r.state === "APPROVED" && <CheckCircle2 className="h-3 w-3" />}
                            {r.state}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[var(--text-muted)]">{t("common.noData")}</p>
                  )}
                </Panel>
              </div>
            </>
          ) : (
            <EmptyState icon={<Code2 className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </div>
      </div>
    </div>
  );
}
