import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Key, Play, Plus, Terminal, Users } from "lucide-react";
import { api } from "../api/client";
import {
  Badge,
  CopyButton,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../components/ui";

interface ConsumersViewProps {
  initialApiId?: string;
}

export default function ConsumersView({ initialApiId }: ConsumersViewProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const consQ = useQuery({ queryKey: ["consumers"], queryFn: api.listConsumers });
  const bindQ = useQuery({ queryKey: ["bindings"], queryFn: api.listBindings });
  const apisQ = useQuery({ queryKey: ["apis"], queryFn: api.listAPIs });
  const sysQ = useQuery({ queryKey: ["systemInfo"], queryFn: api.getSystemInfo });
  const dataPlaneBase = (sysQ.data?.dataPlaneUrl || "").replace(/\/+$/, "");

  const consumers = consQ.data?.items || [];
  const bindings = bindQ.data?.items || [];
  const apis = apisQ.data?.items || [];

  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState("agent");
  const [newTeam, setNewTeam] = useState("");
  const [newCidrs, setNewCidrs] = useState("");
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [bindConsumer, setBindConsumer] = useState("");
  const [bindApi, setBindApi] = useState("");
  const [bindFields, setBindFields] = useState("");

  // Live Data Plane Sandbox state
  const [sandboxApiId, setSandboxApiId] = useState("");
  const [sandboxToken, setSandboxToken] = useState("");
  const [tokenTouched, setTokenTouched] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [sandboxOBO, setSandboxOBO] = useState("");
  const [sandboxPath, setSandboxPath] = useState("");
  const [sandboxOutput, setSandboxOutput] = useState<string>("");
  const [sandboxMeta, setSandboxMeta] = useState<{ status: number; ms: number } | null>(null);

  useEffect(() => {
    if (!bindConsumer && consumers.length > 0) {
      setBindConsumer(consumers[0].id);
    }
  }, [consumers, bindConsumer]);

  useEffect(() => {
    if (!bindApi && apis.length > 0) {
      setBindApi(apis[0].id);
    }
    if (!sandboxApiId && apis.length > 0) {
      const preferred =
        (initialApiId ? apis.find((a) => a.id === initialApiId) : undefined) ||
        apis.find((a) => a.definition?.api.path === "/commerce/orders") ||
        apis[0];
      setSandboxApiId(preferred.id);
      const p = preferred.definition?.api.path || `/${preferred.id}`;
      setSandboxPath(`${p}?env=prod${p === "/commerce/orders" ? "&status=paid" : ""}`);
    }
  }, [apis, bindApi, sandboxApiId, initialApiId]);

  useEffect(() => {
    if (!initialApiId || apis.length === 0) return;
    const found = apis.find((a) => a.id === initialApiId);
    if (found?.definition?.api.path) {
      setSandboxApiId(found.id);
      const p = found.definition.api.path;
      setSandboxPath(`${p}?env=prod${p === "/commerce/orders" ? "&status=paid" : ""}`);
    }
  }, [initialApiId, apis]);

  useEffect(() => {
    if (!tokenTouched && !sandboxToken && sysQ.data?.mode === "demo") {
      setSandboxToken("bsql_c_demo_ai_assistant_01");
    }
  }, [sysQ.data?.mode, tokenTouched, sandboxToken]);

  const handleSelectSandboxApi = (apiId: string) => {
    setSandboxApiId(apiId);
    const found = apis.find((a) => a.id === apiId);
    if (found?.definition?.api.path) {
      const p = found.definition.api.path;
      setSandboxPath(`${p}?env=prod${p === "/commerce/orders" ? "&status=paid" : ""}`);
    }
  };

  const handleCreateConsumer = async (e: FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setNotice(null);
    try {
      const allowedCidrs = newCidrs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.createConsumer({
        name: newName.trim(),
        kind: newKind,
        team: newTeam.trim() || undefined,
        allowedCidrs: allowedCidrs.length > 0 ? allowedCidrs : undefined,
      });
      setNewName("");
      setNewTeam("");
      setNewCidrs("");
      await qc.invalidateQueries({ queryKey: ["consumers"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleToggleConsumerStatus = async (id: string, currentStatus: string) => {
    setNotice(null);
    try {
      const nextStatus = currentStatus === "active" ? "disabled" : "active";
      await api.updateConsumerStatus(id, nextStatus);
      await qc.invalidateQueries({ queryKey: ["consumers"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleIssueKey = async (consumerId: string) => {
    setNotice(null);
    try {
      const res = await api.issueCredential(consumerId, "workbench-key");
      setIssuedSecret(res.token);
      await qc.invalidateQueries({ queryKey: ["consumers"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleRevokeKey = async (credentialId: string) => {
    setNotice(null);
    try {
      await api.revokeConsumerCredential(credentialId);
      setNotice({ kind: "ok", text: `${t("consumersExt.revoked")}: ${credentialId}` });
      await qc.invalidateQueries({ queryKey: ["consumers"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleRevokeBinding = async (bindingId: string) => {
    setNotice(null);
    try {
      await api.revokeBinding(bindingId);
      setNotice({ kind: "ok", text: `${t("consumersExt.revoked")}: ${bindingId}` });
      await qc.invalidateQueries({ queryKey: ["bindings"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveBinding = async (e: FormEvent) => {
    e.preventDefault();
    if (!bindConsumer || !bindApi) return;
    setNotice(null);
    try {
      const allowedFields = bindFields
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.upsertBinding({
        consumerId: bindConsumer,
        apiId: bindApi,
        environment: "prod",
        allowedFields,
        rateLimitPerMin: 120,
      });
      setBindFields("");
      await qc.invalidateQueries({ queryKey: ["bindings"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const executeSandboxHTTP = async () => {
    const headers: Record<string, string> = {};
    if (sandboxToken.trim()) {
      headers.Authorization = `Bearer ${sandboxToken.trim()}`;
    }
    if (sandboxOBO.trim()) {
      headers["X-Delegated-User-Token"] = sandboxOBO.trim();
    }
    const rawPath = sandboxPath.trim() || "/";
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const started = performance.now();
    const res = await fetch(`${dataPlaneBase}/svc${path}`, { headers, credentials: "omit" });
    const ms = Math.round(performance.now() - started);
    setSandboxMeta({ status: res.status, ms });
    const txt = await res.text();
    try {
      setSandboxOutput(JSON.stringify(JSON.parse(txt), null, 2));
    } catch {
      setSandboxOutput(txt);
    }
  };

  const executeSandboxMCP = async () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (sandboxToken.trim()) {
      headers.Authorization = `Bearer ${sandboxToken.trim()}`;
    }
    if (sandboxOBO.trim()) {
      headers["X-Delegated-User-Token"] = sandboxOBO.trim();
    }
    const qIdx = sandboxPath.indexOf("?");
    const mcpParams: Record<string, string> = {};
    if (qIdx >= 0) {
      const sp = new URLSearchParams(sandboxPath.slice(qIdx + 1));
      sp.forEach((v, k) => {
        if (k !== "env") {
          mcpParams[k] = v;
        }
      });
    }
    const started = performance.now();
    const res = await fetch(`${dataPlaneBase}/mcp?env=prod`, {
      method: "POST",
      credentials: "omit",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "bastion_invoke_api",
          arguments: { apiId: sandboxApiId || apis[0]?.id || "", params: mcpParams },
        },
      }),
    });
    const ms = Math.round(performance.now() - started);
    setSandboxMeta({ status: res.status, ms });
    const txt = await res.text();
    try {
      setSandboxOutput(JSON.stringify(JSON.parse(txt), null, 2));
    } catch {
      setSandboxOutput(txt);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t("consumers.title")} subtitle={t("consumers.subtitle")} />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {issuedSecret && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--warning-border)] bg-[var(--warning-soft)] p-4 text-xs text-[var(--warning-fg)]">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="font-semibold">{t("consumers.issuedSecretBanner")}</div>
            <code className="block break-all rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 font-mono text-[var(--text-primary)]">
              {issuedSecret}
            </code>
          </div>
          <div className="flex items-center gap-2">
            <CopyButton value={issuedSecret} label={t("common.copy")} copiedLabel={t("common.copied")} />
            <button
              type="button"
              onClick={() => {
                setSandboxToken(issuedSecret);
                setTokenTouched(true);
              }}
              className={btnSecondaryCls}
            >
              {t("consumers.useInSandbox")}
            </button>
          </div>
        </div>
      )}

      <div className="grid gap-6 xl:grid-cols-[1.05fr_1fr]">
        {/* Left: Consumers & Bindings */}
        <div className="space-y-5">
          <Panel title={t("nav.consumers")}>
            <form onSubmit={handleCreateConsumer} className="mb-4 space-y-2">
              <div className="grid gap-2 sm:grid-cols-[1fr_100px_1fr_auto]">
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={t("consumers.consumerNamePlaceholder")}
                  className={inputCls}
                />
                <select value={newKind} onChange={(e) => setNewKind(e.target.value)} className={selectCls}>
                  <option value="agent">agent</option>
                  <option value="service">service</option>
                  <option value="app">app</option>
                </select>
                <input
                  value={newTeam}
                  onChange={(e) => setNewTeam(e.target.value)}
                  placeholder={t("consumers.teamPlaceholder")}
                  className={inputCls}
                />
                <button type="submit" className={btnPrimaryCls}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("consumers.createBtn")}
                </button>
              </div>
              <input
                value={newCidrs}
                onChange={(e) => setNewCidrs(e.target.value)}
                placeholder={t("consumers.cidrsPlaceholder")}
                className={`${inputCls} font-mono text-xs`}
              />
            </form>

            {consumers.length > 0 ? (
              <div className="space-y-2">
                {consumers.map((c) => (
                  <div
                    key={c.id}
                    className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--text-primary)]">{c.name}</span>
                          <Badge tone="neutral">{c.kind}</Badge>
                          {c.team && <Badge tone="accent">{c.team}</Badge>}
                          <Badge tone={c.status === "active" ? "success" : "danger"}>{c.status}</Badge>
                          <Badge tone={c.allowedCidrs?.length ? "accent" : "neutral"}>
                            {c.allowedCidrs?.length
                              ? `${t("consumers.cidrPrefix")}: ${c.allowedCidrs.join(", ")}`
                              : t("consumers.anyIpBadge")}
                          </Badge>
                        </div>
                        <div className="tabular-nums mt-1 font-mono text-[11px] text-[var(--text-muted)]">
                          {`${c.id} | ${c.credentials?.length || 0} ${t("consumers.keysCount")}`}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleToggleConsumerStatus(c.id, c.status)}
                          className={btnSecondaryCls}
                        >
                          {c.status === "active" ? t("consumers.disableBtn") : t("consumers.enableBtn")}
                        </button>
                        <button type="button" onClick={() => void handleIssueKey(c.id)} className={btnSecondaryCls}>
                          <Key className="h-3 w-3" />
                          {t("consumers.issueKeyBtn")}
                        </button>
                      </div>
                    </div>
                    {(c.credentials || []).length > 0 && (
                      <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                        {(c.credentials || []).map((cr) => (
                          <div key={cr.id} className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                            <div className="flex items-center gap-2">
                              <span className="text-[var(--text-secondary)]">{`${cr.prefix}... (${cr.name})`}</span>
                              <Badge tone={cr.revokedAt ? "danger" : "success"}>
                                {cr.revokedAt ? t("consumersExt.revoked") : t("consumersExt.active")}
                              </Badge>
                            </div>
                            {!cr.revokedAt && (
                              <button
                                type="button"
                                onClick={() => void handleRevokeKey(cr.id)}
                                className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--danger-fg)]"
                              >
                                {t("consumersExt.revokeKey")}
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState icon={<Users className="h-5 w-5" />} title={t("common.noData")} />
            )}
          </Panel>

          <Panel title={t("consumers.bindingsTitle")}>
            <form onSubmit={handleSaveBinding} className="mb-4 grid gap-2 sm:grid-cols-3">
              <select value={bindConsumer} onChange={(e) => setBindConsumer(e.target.value)} className={selectCls}>
                {consumers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.id}
                  </option>
                ))}
              </select>
              <select value={bindApi} onChange={(e) => setBindApi(e.target.value)} className={selectCls}>
                {apis.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.id}
                  </option>
                ))}
              </select>
              <button type="submit" className={btnPrimaryCls}>
                {t("common.save")}
              </button>
              <input
                value={bindFields}
                onChange={(e) => setBindFields(e.target.value)}
                placeholder="allowedFields (csv, blank = API default)"
                className={`${inputCls} font-mono sm:col-span-3`}
              />
            </form>

            <div className="max-h-56 space-y-1.5 overflow-y-auto font-mono text-[11px]">
              {bindings.map((b) => (
                <div
                  key={b.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-[var(--text-primary)]">{b.consumerId}</span>
                    <span className="mx-1.5 text-[var(--text-muted)]">-&gt;</span>
                    <span className="text-[var(--accent-fg)]">{b.apiId}</span>
                    <span className="ml-1.5 text-[var(--text-muted)]">({b.environment})</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[var(--text-muted)]">
                      {b.allowedFields?.length ? b.allowedFields.join(", ") : t("consumers.defaultFields")}
                    </span>
                    <Badge tone="neutral">{b.rateLimitPerMin}/min</Badge>
                    {b.revokedAt ? (
                      <Badge tone="danger">{t("consumersExt.revoked")}</Badge>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRevokeBinding(b.id)}
                        className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--danger-fg)]"
                      >
                        {t("consumersExt.revokeBinding")}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Panel>
        </div>

        {/* Right: Live Data Plane Sandbox */}
        <Panel
          title={
            <span className="inline-flex items-center gap-1.5 text-[var(--accent-fg)]">
              <Terminal className="h-3.5 w-3.5" />
              {t("consumers.sandboxTitle")}
            </span>
          }
          action={
            sandboxMeta && (
              <div className="flex items-center gap-1.5">
                <Badge tone={sandboxMeta.status >= 200 && sandboxMeta.status < 300 ? "success" : "danger"}>
                  HTTP {sandboxMeta.status}
                </Badge>
                <Badge tone="neutral" className="tabular-nums">
                  {sandboxMeta.ms} ms
                </Badge>
              </div>
            )
          }
          className="h-fit xl:sticky xl:top-20"
        >
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  {t("consumers.targetApiSelect")}
                </label>
                <select
                  value={sandboxApiId}
                  onChange={(e) => handleSelectSandboxApi(e.target.value)}
                  className={`${selectCls} w-full`}
                >
                  {apis.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name || a.id} ({a.id})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  {t("consumers.apiPathLabel")}
                </label>
                <input
                  value={sandboxPath}
                  onChange={(e) => setSandboxPath(e.target.value)}
                  className={`${inputCls} font-mono`}
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                {t("consumers.tokenLabel")}
              </label>
              <div className="relative">
                <input
                  type={showToken ? "text" : "password"}
                  value={sandboxToken}
                  onChange={(e) => {
                    setSandboxToken(e.target.value);
                    setTokenTouched(true);
                  }}
                  placeholder={t("consumers.tokenPlaceholder")}
                  className={`${inputCls} pr-9 font-mono`}
                />
                <button
                  type="button"
                  onClick={() => setShowToken((v) => !v)}
                  aria-label="Toggle token visibility"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                {t("consumers.oboLabel")}
              </label>
              <input
                value={sandboxOBO}
                onChange={(e) => setSandboxOBO(e.target.value)}
                placeholder={t("consumers.oboPlaceholder")}
                className={`${inputCls} font-mono`}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void executeSandboxHTTP()} className={btnPrimaryCls}>
                  <Play className="h-3.5 w-3.5" />
                  {t("consumers.runHttp")}
                </button>
                <button type="button" onClick={() => void executeSandboxMCP()} className={btnSecondaryCls}>
                  <Play className="h-3.5 w-3.5" />
                  {t("consumers.runMcp")}
                </button>
              </div>
              {sandboxOutput && (
                <CopyButton value={sandboxOutput} label={t("common.copy")} copiedLabel={t("common.copied")} />
              )}
            </div>

            <pre className="h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] leading-relaxed text-[var(--success-fg)]">
              {sandboxOutput || "// Execute HTTP /svc/* or MCP tools/call to inspect response payload"}
            </pre>
          </div>
        </Panel>
      </div>
    </div>
  );
}
