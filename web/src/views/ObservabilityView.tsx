import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Activity, Download, Search, ShieldAlert, ShieldCheck, Upload } from "lucide-react";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { observabilityReadPermissions, usePermissions } from "../components/permissions";
import {
  Badge,
  CopyButton,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../components/ui";
import InvocationTrendsPanel from "../components/InvocationTrendsPanel";
import QueryError from "../components/QueryError";

export default function ObservabilityView({ trace, onTraceChange }: { trace?: string; onTraceChange?: (id?: string) => void } = {}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { can, canAny } = usePermissions();
  const canManageIAM = can("iam:manage");
  const canRead = canAny(...observabilityReadPermissions);
  const [showTrends, setShowTrends] = useState(false);
  const [lookup, setLookup] = useState(trace || "");
  const [localTrace, setLocalTrace] = useState("");
  const exact = trace ?? localTrace;
  const changeTrace = (id: string) => { setLookup(id); if (onTraceChange) onTraceChange(id || undefined); else setLocalTrace(id); };
  const traceQ = useQuery({queryKey:queryKeys.traceInvocations(exact), queryFn:() => api.findInvocations(exact), enabled:canRead && !!exact});
  const invQ = useQuery({ queryKey: queryKeys.invocations, queryFn: api.listInvocations, enabled: canRead });
  const audQ = useQuery({ queryKey: queryKeys.audit, queryFn: api.listAudit, enabled: canRead });

  const reconciliation = useQuery({ queryKey: queryKeys.auditReconciliation, queryFn: api.reconcileAudit, enabled: false });
  const [outcomeFilter, setOutcomeFilter] = useState("ALL");
  const [channelFilter, setChannelFilter] = useState("ALL");
  const [search, setSearch] = useState("");
  const [snapBusy, setSnapBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleExport = async () => {
    setNotice(null);
    setSnapBusy(true);
    try {
      const snap = await api.exportSnapshot();
      const blob = new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "bastionsql-snapshot.json";
      a.click();
      URL.revokeObjectURL(url);
      setNotice({ kind: "ok", text: t("observability.exportSuccess") });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setSnapBusy(false);
    }
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setNotice(null);
    setSnapBusy(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      await api.importSnapshot(parsed);
      await qc.invalidateQueries();
      setNotice({ kind: "ok", text: t("observability.importSuccess") });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setSnapBusy(false);
    }
  };

  const verified = audQ.data?.verified === true;
  const auditItems = audQ.data?.items || [];
  const invItems = invQ.data?.items || [];

  const stats = useMemo(() => {
    const total = invItems.length;
    const allowed = invItems.filter((i) => i.outcome === "allow").length;
    const allowRate = total > 0 ? Math.round((allowed / total) * 100) : null;
    const avgMs = total > 0 ? Math.round(invItems.reduce((acc, i) => acc + (i.durationMs || 0), 0) / total) : 0;
    return { total, allowRate, avgMs };
  }, [invItems]);

  const filteredInv = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (exact) return traceQ.data?.items || [];
    return invItems.filter((inv) => {
      const outcome = inv.outcome === "denied" ? "deny" : inv.outcome;
      if (outcomeFilter !== "ALL" && outcome !== outcomeFilter) return false;
      if (channelFilter !== "ALL" && inv.channel !== channelFilter) return false;
      if (!q) return true;
      return inv.apiId.toLowerCase().includes(q) || inv.traceId.toLowerCase().includes(q);
    });
  }, [invItems, outcomeFilter, channelFilter, search, traceQ.data, exact]);

  return (
    <div className="space-y-6">
      <QueryError queries={[invQ, audQ, traceQ]} />

      <PageHeader
        title={t("observability.title")}
        subtitle={t("observability.subtitle")}
        actions={
          <>
            {audQ.isSuccess && <Badge tone={verified ? "success" : "danger"} className="px-3 py-1.5 text-xs">
              {verified ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
              {verified ? t("observability.chainVerified") : t("observability.chainTampered")}
            </Badge>}
            {canManageIAM && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => void handleImportFile(e)}
                />
                <button
                  type="button"
                  disabled={snapBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className={btnSecondaryCls}
                >
                  <Upload className="h-3.5 w-3.5" />
                  {t("observability.importSnapshot")}
                </button>
                <button
                  type="button"
                  disabled={snapBusy}
                  onClick={() => void handleExport()}
                  className={btnSecondaryCls}
                >
                  <Download className="h-3.5 w-3.5" />
                  {t("observability.exportSnapshot")}
                </button>
              </>
            )}
          </>
        }
      />

      {canRead && <div className="space-y-3"><button type="button" aria-expanded={showTrends} className={btnSecondaryCls} onClick={() => setShowTrends(!showTrends)}>{t("ops.trends")}</button>
        {showTrends && <InvocationTrendsPanel />}
      </div>}
      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {/* Telemetry Summary Strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label={t("observability.totalCalls")} value={String(stats.total)} />
        <StatTile label={t("observability.allowRate")} value={stats.allowRate === null ? t("workbench.noCalls") : `${stats.allowRate}%`} />
        <StatTile label={t("observability.avgLatency")} value={`${stats.avgMs} ms`} />
        <StatTile label={t("observability.auditEntries")} value={String(auditItems.length)} />
      </div>

      {canRead && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (lookup.trim()) changeTrace(lookup.trim()); }}>
        <label className="text-xs">{t("diagnostics.trace")}<input value={lookup} onChange={(e) => setLookup(e.target.value)} className={inputCls} /></label>
        <button type="submit" disabled={!lookup.trim()} className={btnSecondaryCls}>{t("diagnostics.find")}</button>
        {exact && <button type="button" className={btnSecondaryCls} onClick={() => changeTrace("")}>{t("diagnostics.recent")}</button>}
      </form>}
      {/* Filter Bar */}
      {!exact && <div className="flex flex-wrap items-center gap-3">
        <select value={outcomeFilter} onChange={(e) => setOutcomeFilter(e.target.value)} className={selectCls}>
          <option value="ALL">{t("observability.outcomeAll")}</option>
          <option value="allow">allow</option>
          <option value="deny">deny</option>
          <option value="error">error</option>
        </select>
        <select value={channelFilter} onChange={(e) => setChannelFilter(e.target.value)} className={selectCls}>
          <option value="ALL">{t("observability.channelAll")}</option>
          <option value="http">http</option>
          <option value="mcp">mcp</option>
        </select>
        <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("observability.searchInvocations")}
            className={`${inputCls} pl-8`}
          />
        </div>
      </div>}

      <div className="grid gap-6 xl:grid-cols-2">
        {/* Invocations Table */}
        <Panel title={`${exact ? t("diagnostics.results", {trace:exact}) : t("observability.invocationsTitle")} (${filteredInv.length})`} noPad>
          {filteredInv.length > 0 ? (
            <div className="max-h-[440px] overflow-auto">
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-[var(--bg-inset)]">
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                    <th className="px-3.5 py-2.5 font-medium">{t("observability.colEndpoint")}</th>
                    <th className="px-3.5 py-2.5 font-medium">{t("observability.colOutcome")}</th>
                    <th className="px-3.5 py-2.5 font-medium">{t("observability.colMetrics")}</th>
                    <th className="px-3.5 py-2.5 font-medium">{t("observability.colTrace")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredInv.map((inv) => (
                    <tr
                      key={inv.id}
                      className="border-b border-[var(--border-subtle)]/60 last:border-b-0 hover:bg-[var(--bg-hover)]"
                    >
                      <td className="px-3.5 py-2">
                        <div className="font-semibold text-[var(--text-primary)]">{inv.apiId}</div>
                        <div className="text-xs text-[var(--text-muted)]">{`${inv.channel} | ${inv.environment} v${inv.releaseNo}`}{inv.consumerId && ` · ${inv.consumerId}`}</div>
                      </td>
                      <td className="px-3.5 py-2">
                        <Badge tone={inv.outcome === "allow" ? "success" : "danger"}>
                          {inv.errorCode ? `${inv.outcome} (${inv.errorCode})` : inv.outcome}
                        </Badge>
                      </td>
                      <td className="tabular-nums px-3.5 py-2 text-[var(--text-secondary)]">
                        {`${inv.rowCount} rows | ${inv.durationMs}ms`}
                      </td>
                      <td className="px-3.5 py-2">
                        <div className="flex items-center gap-1.5">
                          <span className="max-w-[110px] truncate text-[var(--text-muted)]">{inv.traceId}</span>
                          <CopyButton value={inv.traceId} label={t("common.copy")} copiedLabel={t("common.copied")} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-4">
              <EmptyState icon={<Activity className="h-5 w-5" />} title={t(exact && traceQ.isLoading ? "common.loading" : exact ? "diagnostics.noTrace" : "common.noData")} />
            </div>
          )}
        </Panel>

        {/* Audit Hash Chain Ledger */}
        <Panel title={`${t("observability.auditTitle")} (${auditItems.length})`}>
          {canRead && <div className="mb-3 space-y-2 text-xs">
            <button type="button" className={btnSecondaryCls} disabled={reconciliation.isFetching} onClick={() => void reconciliation.refetch()}>{t("ops.reconcile")}</button>
            <QueryError queries={[reconciliation]} />
            {reconciliation.isSuccess && <div role="status">
              {t("ops.auditGaps", { count: reconciliation.data.missingGovernanceAudit.length })} · {new Date(reconciliation.data.verifiedAt).toLocaleString(i18n.language)}
              <ul>{reconciliation.data.missingGovernanceAudit.map(row => <li key={row.action + row.resource}>{row.action} · {row.resource}</li>)}</ul>
            </div>}
          </div>}
          {auditItems.length > 0 ? (
            <div className="max-h-[416px] space-y-2.5 overflow-y-auto pr-1 font-mono text-xs">
              {auditItems.map((ev) => (
                <div
                  key={ev.seq}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge tone="accent">{`#${ev.seq}`}</Badge>
                      <span className="font-semibold text-[var(--text-primary)]">{ev.action}</span>
                    </div>
                    <div className="whitespace-nowrap text-right">
                      <div className="text-[var(--text-secondary)]">{ev.actorId}</div>
                      <div className="tabular-nums text-xs text-[var(--text-muted)]">
                        {formatAuditTime(ev.createdAt, i18n.language)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-1.5 text-[var(--text-secondary)]">
                    {`${ev.resourceType}:${ev.resourceId}`}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-[var(--text-muted)]">{`hmac=${ev.eventHash}`}</span>
                    <CopyButton value={ev.eventHash} label={t("common.copy")} copiedLabel={t("common.copied")} />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </Panel>
      </div>
    </div>
  );
}

function formatAuditTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function StatTile({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{ boxShadow: "var(--shadow-card)" }}
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
    >
      <div className="text-xs font-medium text-[var(--text-secondary)]">{label}</div>
      <div className="tabular-nums mt-1.5 text-2xl font-semibold tracking-tight text-[var(--text-primary)]">{value}</div>
    </div>
  );
}
