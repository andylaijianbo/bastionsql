import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Code2 } from "lucide-react";
import { api, errorMessage, type APIListItem } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import type { TabId } from "../App";
import CatalogActivityPanels from "../components/catalog/CatalogActivityPanels";
import CatalogDirectoryRail from "../components/catalog/CatalogDirectoryRail";
import CatalogDocumentation, { type DocTab } from "../components/catalog/CatalogDocumentation";
import CatalogHeroCard from "../components/catalog/CatalogHeroCard";
import CatalogRequestForm from "../components/catalog/CatalogRequestForm";
import { EmptyState, NoticeBanner, PageHeader } from "../components/ui";
import QueryError from "../components/QueryError";

interface CatalogViewProps {
  onNavigate: (tab: TabId, apiId?: string) => void;
}

export default function CatalogView({ onNavigate }: CatalogViewProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const apisQ = useQuery({ queryKey: queryKeys.apis, queryFn: api.listAPIs });
  const consQ = useQuery({ queryKey: queryKeys.consumers, queryFn: api.listConsumers });
  const bindQ = useQuery({ queryKey: queryKeys.bindings, queryFn: api.listBindings });
  const reqsQ = useQuery({ queryKey: queryKeys.accessRequests, queryFn: () => api.listAccessRequests() });
  const invQ = useQuery({ queryKey: queryKeys.invocations, queryFn: api.listInvocations });
  const sysQ = useQuery({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo });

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
    queryKey: queryKeys.catalogOpenAPI(activeId, env),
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
      await qc.invalidateQueries({ queryKey: queryKeys.accessRequests });
      await qc.invalidateQueries({ queryKey: queryKeys.audit });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t("catalog.title")} subtitle={t("catalog.subtitle")} />

      <QueryError queries={[apisQ, consQ, bindQ, reqsQ, invQ, sysQ, openApiQ]} />

      <div className="grid gap-6 lg:grid-cols-[310px_1fr] lg:items-start">
        <CatalogDirectoryRail
          apis={filteredApis}
          bindings={bindings}
          toolsets={toolsets}
          activeId={activeId}
          search={search}
          toolsetFilter={toolsetFilter}
          kindFilter={kindFilter}
          onSearchChange={setSearch}
          onToolsetFilterChange={setToolsetFilter}
          onKindFilterChange={setKindFilter}
          onSelect={setSelectedId}
        />

        <div className="min-w-0 space-y-5">
          {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

          {selectedApi && def && meta ? (
            <>
              <CatalogHeroCard
                selectedApi={selectedApi}
                meta={meta}
                telemetry={telemetry}
                environment={env}
                fullSvcUrl={fullSvcUrl}
                onEnvironmentChange={setEnv}
                onToggleRequestForm={() => setShowRequestForm((v) => !v)}
                onOpenSandbox={() => onNavigate("consumers", selectedApi.id)}
                onDownloadOpenAPI={handleDownloadOpenAPI}
              />

              {showRequestForm && (
                <CatalogRequestForm
                  consumers={consumers}
                  fields={def.fields || []}
                  environment={env}
                  consumerId={reqConsumer}
                  rateLimit={reqRate}
                  selectedFields={reqFields}
                  reason={reqReason}
                  cliSnippet={cliAccessSnippet}
                  submitting={submitting}
                  onConsumerChange={setReqConsumer}
                  onRateLimitChange={setReqRate}
                  onToggleField={toggleFieldSelection}
                  onReasonChange={setReqReason}
                  onSubmit={handleSubmitAccessRequest}
                  onCancel={() => setShowRequestForm(false)}
                />
              )}

              <CatalogDocumentation
                docTab={docTab}
                meta={meta}
                definition={def}
                mcpSchema={mcpSchema}
                toolName={toolName}
                dataPlaneBase={dataPlaneBase}
                codeSnippets={codeSnippets}
                openApiData={openApiQ.data}
                onDocTabChange={setDocTab}
              />

              <CatalogActivityPanels bindings={apiBindings} requests={apiRequests} />
            </>
          ) : (
            <EmptyState icon={<Code2 className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </div>
      </div>
    </div>
  );
}
