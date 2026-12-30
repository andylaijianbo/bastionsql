import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Play } from "lucide-react";
import { errorMessage, errorPayload, type PublishedAPIItem, type ReleaseEnvironment } from "../../api/client";
import { mcpInvokeCall, releaseRef, releaseRequest, sampleParameters } from "../../api/releaseRequest";
import { ActionButton, Badge, CopyButton, Panel, btnSecondaryCls, inputCls, selectCls } from "../ui";

import { traceIdFromResponse } from "../../api/trace";
import { routeHref } from "../app/route";
import { observabilityReadPermissions, usePermissions } from "../permissions";
import SandboxCaseForm, { type RunExample } from "./SandboxCaseForm";
import SandboxMock from "./SandboxMock";
import SandboxParameters from "./SandboxParameters";

interface InvocationStatus {
  ok: boolean;
  code?: number;
  ms: number;
  trace?: string;
  hint?: string;
  summary?: string;
  example?: RunExample;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

interface DataPlaneSandboxProps {
  apis: PublishedAPIItem[];
  loading?: boolean;
  failed?: boolean;
  onSelectApi?: (id: string) => void;
  onDocs?: (id: string) => void;
  environment: ReleaseEnvironment;
  dataPlaneBase?: string;
  initialApiId?: string;
  token: string;
  systemMode?: string;
  application?: string;
  onTokenChange: (value: string) => void;
}

function InvocationForm({ release, dataPlaneBase, token, obo, application }: {
  release: PublishedAPIItem;
  dataPlaneBase?: string;
  token: string;
  obo: string;
  application?: string;
}) {
  const { t } = useTranslation();
  const [input, setInput] = useState(() => JSON.stringify(sampleParameters(release), null, 2));
  const [idemKey, setIdemKey] = useState("");
  const [ticket, setTicket] = useState("");
  const [output, setOutput] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<InvocationStatus | null>(null);
  const [preview, setPreview] = useState<{ channel: "http" | "mcp"; consumer: string; requiresTicket: boolean } | null>(null);
  const revision = useRef(0);
  useLayoutEffect(() => {
    revision.current++;
    setPreview(null);
    setStatus(null);
    setOutput("");
    setIdemKey("");
    setTicket("");
  }, [input, token, obo, dataPlaneBase, application]);
  const { can, canAny } = usePermissions();
  let values: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(input || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) values = parsed as Record<string, unknown>;
  } catch { /* The inline validation message describes invalid input. */ }
  const request = releaseRequest(release, values || {});
  const sqlWrite = release.contract.api.kind === "sql-write";
  const write = sqlWrite || release.contract.sideEffect === "write";
  const ready = Boolean(dataPlaneBase && values && (!application || token.trim()) && !busy);
  const canCommit = Boolean(preview && (!sqlWrite || idemKey.trim()) && (!preview.requiresTicket || ticket.trim()));
  const expectedRelease = releaseRef(release);

  const execute = async (channel: "http" | "mcp", commit = false) => {
    if (!values || !ready || (commit && (!canCommit || preview?.channel !== channel))) return;
    const dryRun = write && !commit;
    const requestRevision = revision.current;
    if (dryRun) setPreview(null);
    setBusy(true);
    setOutput("");
    setStatus(null);
    const headers: Record<string, string> = {};
    if (token.trim()) headers.Authorization = `Bearer ${token.trim()}`;
    if (obo.trim()) headers["X-Delegated-User-Token"] = obo.trim();
    const started = performance.now();
    try {
      let url = `${dataPlaneBase}/svc${request.path}`;
      let { method, body } = request;
      if (channel === "mcp") {
        method = "POST";
        url = `${dataPlaneBase}/mcp?env=${release.environment}`;
        headers.Accept = "application/json, text/event-stream";
        body = JSON.stringify(mcpInvokeCall({ apiId: release.id, params: values, expectedRelease, expectedConsumer: application,
          ...(dryRun ? { mode: "dry-run" } : {}),
          ...(sqlWrite && idemKey ? { idempotencyKey: idemKey } : {}),
          ...(sqlWrite && ticket ? { approvalTicketId: ticket } : {}) }));
      } else {
        headers["X-Bastion-Expected-Release"] = expectedRelease;
        if (application) headers["X-Bastion-Expected-Consumer"] = application;
        if (dryRun) {
          const previewUrl = new URL(url);
          previewUrl.searchParams.set("mode", "dry-run");
          url = previewUrl.toString();
        }
        if (idemKey) headers["Idempotency-Key"] = idemKey;
        if (ticket) headers["X-Approval-Ticket"] = ticket;
      }
      if (body) headers["Content-Type"] = "application/json";
      const response = await fetch(url, { method, headers, body, credentials: "omit" });
      const text = await response.text();
      if (revision.current !== requestRevision) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); setOutput(JSON.stringify(parsed, null, 2)); }
      catch { setOutput(text); }
      const envelope = record(parsed);
      const result = record(envelope.result);
      const tool = channel === "mcp";
      // RFC 9457 top-level members first, then the legacy (or JSON-RPC) error object.
      const error = record(errorPayload(parsed));
      // MCP tool failures carry the structured BASTION_* error in structuredContent.error.
      const remediation = record(record(result.structuredContent).error);
      const validResponse = tool ? !!envelope.result && envelope.jsonrpc === "2.0" : parsed !== undefined || method === "HEAD" || response.status === 204;
      const ok = response.ok && validResponse && !envelope.error && !(tool && result.isError);
      const payload = tool ? record(result.structuredContent) : envelope;
      const meta = record(payload.meta);
      const trace = remediation.traceId || error.traceId || meta.traceId || traceIdFromResponse(response);
      const errorCode = remediation.code || error.code;
      const hint = errorCode === "BASTION_OBO_REQUIRED" ? t("sandbox.oboHint")
        : remediation.remediationHint || error.remediationHint || error.message || (!validResponse ? t("sandbox.invalidResponse") : undefined);
      const declared = new Set((release.contract.params || []).map((p) => p.name));
      const params = Object.fromEntries(Object.entries(values).filter(([key]) => declared.has(key)));
      const serialized = JSON.stringify(params);
      const hasCredential = [token, obo, ticket].some((secret) => secret.trim() && serialized.includes(secret.trim())) ||
        /bsql_[ac]_|bearer |"(?:[^"]*(?:password|secret|token|credential)|authorization|cookie|api[_-]?key)"\s*:/i.test(serialized);
      const fields = Array.isArray(payload.data) ? [...new Set(payload.data.flatMap((row) => Object.keys(record(row))))] : [];
      const example = ok && !hasCredential && meta.api === release.id && meta.environment === release.environment && meta.release === release.activeReleaseNo
        ? { params, fields, environment: release.environment, releaseNo: release.activeReleaseNo, dryRun,
            oboUserId: typeof meta.delegatedUserId === "string" ? meta.delegatedUserId : undefined } : undefined;
      const details = record(meta.metadata);
      let summary: string | undefined;
      if (ok && write) {
        if (dryRun) {
          const verified = details.dryRun === true && meta.release === release.activeReleaseNo &&
            meta.api === release.id && meta.environment === release.environment && typeof meta.consumerId === "string";
          const impact = record(details.impactSummary);
          if (verified && ((sqlWrite && typeof impact.estimatedRows === "number") || (!sqlWrite && details.dispatched === false))) {
            setPreview({ channel, consumer: String(meta.consumerId), requiresTicket: impact.requiresApproval === true });
            summary = sqlWrite ? t("sandbox.estimate", { rows: impact.estimatedRows, threshold: impact.batchThreshold,
              tables: Array.isArray(impact.tables) ? impact.tables.join(", ") : "—",
              approval: t(impact.requiresApproval ? "sandbox.ticketRequired" : "sandbox.ticketOptional") })
              : t("sandbox.notSent", { method: details.method });
          } else {
            setStatus({ ok: false, ms: Math.round(performance.now() - started), hint: t("sandbox.invalidResponse") });
            return;
          }
        } else {
          summary = sqlWrite ? t("sandbox.changed", { rows: details.affectedRows ?? "—" }) : t("sandbox.sent");
          if (!sqlWrite) setPreview(null);
        }
      }
      setStatus({ ok, summary, code: response.status, ms: Math.round(performance.now() - started), trace: typeof trace === "string" ? trace : undefined,
        hint: typeof hint === "string" && !ok ? hint : undefined, example });
    } catch (err) {
      if (revision.current !== requestRevision) return;
      setOutput(errorMessage(err));
      setStatus({ ok: false, ms: Math.round(performance.now() - started) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <label className="block text-xs text-[var(--text-secondary)]">{t("consumers.apiPathLabel")}
        <input readOnly value={request.path} className={`${inputCls} mt-1 font-mono text-[var(--text-primary)]`} />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="neutral">{request.method}</Badge><Badge tone="neutral">{release.environment} · v{release.activeReleaseNo}</Badge>
        {release.contract.sideEffect === "write" && <Badge tone="warning">{t("catalog.writeBadge")}</Badge>}
      </div>
      <SandboxParameters params={release.contract.params || []} values={values} onChange={(v) => setInput(JSON.stringify(v, null, 2))} />
      <details className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs">
        <summary className="cursor-pointer font-medium text-[var(--text-secondary)]">{t("sandbox.jsonEditor")}</summary>
        <label className="mt-2 block text-xs">{t("workbench.paramsJson")}
        <textarea rows={3} value={input} onChange={(e) => setInput(e.target.value)} className={`${inputCls} mt-1 font-mono`} />
        </label>
      </details>
      {!values && <p role="alert" className="text-xs text-[var(--danger-fg)]">{t("studio.invalidJson")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton variant="primary" disabled={!ready} onClick={() => execute("http")}>
          <Play className="h-3.5 w-3.5" />{t(write ? "sandbox.previewHttp" : "consumers.runHttp")}
        </ActionButton>
        <ActionButton disabled={!ready} onClick={() => execute("mcp")}>
          <Play className="h-3.5 w-3.5" />{t(write ? "sandbox.previewMcp" : "consumers.runMcp")}
        </ActionButton>
      </div>
      {status && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge tone={status.ok ? "success" : "danger"}>{status.summary || t(status.ok ? "sandbox.success" : "sandbox.failure")}</Badge>
          <span className="tabular-nums text-[var(--text-secondary)]">{status.code !== undefined && `HTTP ${status.code} · `}{status.ms} ms</span>
          {status.trace && <code className="font-mono text-[var(--text-muted)]">{t("common.trace", { id: status.trace })}</code>}
          {status.trace && canAny(...observabilityReadPermissions) &&
            <a className={btnSecondaryCls} href={routeHref({tab:"observability",trace:status.trace})}>{t("sandbox.viewTrace")}</a>}
          {output && <CopyButton value={output} />}
        </div>
      )}
      {preview && <fieldset disabled={busy} className="space-y-2 rounded-lg border border-[var(--warning-border)] p-3 text-xs">
        <legend className="px-1 font-medium text-[var(--warning-fg)]">{t("sandbox.commitTitle", { api: release.name || release.id, env: release.environment })}</legend>
        <p className="text-[var(--text-secondary)]">{preview.consumer} · {release.environment} · v{release.activeReleaseNo} · {preview.channel.toUpperCase()}</p>
        <pre className="overflow-auto">{input}</pre>
        {sqlWrite && <div className="grid gap-2 sm:grid-cols-2">
          <label>{t("sandbox.headerRequired", { header: "Idempotency-Key" })}<input required value={idemKey} onChange={e => setIdemKey(e.target.value)} className={inputCls} /></label>
          {preview.requiresTicket && <label>{t("sandbox.headerRequired", { header: "X-Approval-Ticket" })}<input value={ticket} onChange={e => setTicket(e.target.value)} className={inputCls} /></label>}
        </div>}
        <ActionButton variant="primary" disabled={!ready || !canCommit} onClick={() => execute(preview.channel, true)}>
          {t("sandbox.commitBtn")}
        </ActionButton>
      </fieldset>}
      {status?.hint && <p role="alert" className="text-xs text-[var(--danger-fg)]">{status.hint}</p>}
      {status?.example && can("api:edit") && <SandboxCaseForm apiId={release.id} example={status.example} />}
      {output && <pre aria-live="polite" className="max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-xs">{output}</pre>}
    </div>
  );
}

export default function DataPlaneSandbox({ apis, environment, dataPlaneBase, initialApiId, token, systemMode, application, onTokenChange, loading, failed, onSelectApi, onDocs }: DataPlaneSandboxProps) {
  const { t } = useTranslation();
  const [mock, setMock] = useState(false);
  const [choice, setChoice] = useState(initialApiId || "");
  const [touched, setTouched] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [obo, setObo] = useState("");
  const selected = onSelectApi ? initialApiId : choice;
  const release = selected ? apis.find((a) => a.id === selected) : apis[0];
  useEffect(() => {
    if (!touched && !token && systemMode === "demo") onTokenChange("bsql_c_demo_ai_assistant_01");
  }, [systemMode, token, touched, onTokenChange]);

  return (
    <Panel title={t(mock ? "sandbox.mock" : "consumers.sandboxTitle")}
      action={release && onDocs && <ActionButton onClick={() => onDocs(release.id)}>
        {t("sandbox.backDocs")}
      </ActionButton>} className="min-w-0">
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs text-[var(--text-secondary)]">{t("consumers.targetApiSelect")}
            <select disabled={!apis.length} value={release?.id || ""} onChange={(e) => (onSelectApi || setChoice)(e.target.value)} className={`${selectCls} mt-1 w-full`}>
              {!release && <option value="">{t("workbench.chooseRelease")}</option>}
              {apis.map((a) => <option key={a.id} value={a.id}>{a.name || a.id} ({a.id})</option>)}
            </select>
          </label>
          <label className="block text-xs text-[var(--text-secondary)]">{t("sandbox.mode")}
            <select className={`${selectCls} mt-1 w-full`} value={mock ? "mock" : "live"} onChange={(e) => setMock(e.target.value === "mock")}>
              <option value="live">{t("sandbox.live")}</option><option value="mock">{t("sandbox.mock")}</option>
            </select>
          </label>
        </div>
        {!mock && <div>
          <label htmlFor="sandbox-credential" className="text-xs text-[var(--text-secondary)]">{t("consumers.tokenLabel")}</label>
          <div className="relative mt-1">
            <input id="sandbox-credential" type={showToken ? "text" : "password"} value={token} onChange={(e) => { setTouched(true); onTokenChange(e.target.value); }} className={`${inputCls} pr-9 font-mono`} />
            <button type="button" onClick={() => setShowToken(!showToken)} aria-label={t("consumers.toggleTokenVisibility")} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]">
              {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>}
        {!mock && release?.contract.api.agentic?.oboEnabled && <label className="block text-xs text-[var(--text-secondary)]">{t("consumers.oboLabel")}
          <input type="password" value={obo} onChange={(e) => setObo(e.target.value)} className={`${inputCls} mt-1 font-mono`} />
        </label>}
        {release
          ? mock ? <SandboxMock key={release.id} release={release} /> : <InvocationForm application={application} key={`${release.id}:${release.environment}:${release.activeReleaseNo}`} release={release} dataPlaneBase={dataPlaneBase} token={token} obo={release.contract.api.agentic?.oboEnabled ? obo : ""} />
          : !failed && <p role="status" className="text-xs text-[var(--text-secondary)]">{t(loading ? "common.loading" : selected ? "directory.unavailable" : "workbench.noPublished", { id: selected, env: environment })}</p>}
      </div>
    </Panel>
  );
}
