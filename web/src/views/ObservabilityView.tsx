import type { Notice } from "../components/ui";
import { downloadJson } from "../lib/download";
import { useCallback, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Download, Search, ShieldAlert, ShieldCheck, Upload } from "lucide-react";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { observabilityReadPermissions, usePermissions } from "../components/permissions";
import {
  ActionButton,
  Badge,
  NoticeBanner,
  PageHeader,
  inputCls,
  selectCls,
} from "../components/ui";
import { normalizeOutcome } from "../components/InvocationOutcome";
import InvocationTrendsPanel from "./observability/InvocationTrendsPanel";
import ConsumerUsagePanel from "./observability/ConsumerUsagePanel";
import InvocationsTable from "./observability/InvocationsTable";
import AuditLedgerPanel from "./observability/AuditLedgerPanel";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import QueryError from "../components/QueryError";

export default function ObservabilityView({ trace, onTraceChange }: { trace?: string; onTraceChange?: (id?: string) => void } = {}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { can, canAny } = usePermissions();
  const canManageIAM = can("iam:manage");
  const canRead = canAny(...observabilityReadPermissions);
  const [showTrends, setShowTrends] = useState(false);
  const [showUsage, setShowUsage] = useState(() => new URLSearchParams(window.location.search).has("consumer"));
  const [lookup, setLookup] = useState(trace || "");
  const [localTrace, setLocalTrace] = useState("");
  const exact = trace ?? localTrace;
  const changeTrace = (id: string) => { setLookup(id); if (onTraceChange) onTraceChange(id || undefined); else setLocalTrace(id); };
  const traceQ = useQuery({queryKey:queryKeys.traceInvocations(exact), queryFn:() => api.findInvocations(exact), enabled:canRead && !!exact});
  const invQ = useQuery({ queryKey: queryKeys.invocations, queryFn: api.listInvocations, enabled: canRead });
  const audQ = useQuery({ queryKey: queryKeys.audit, queryFn: api.listAudit, enabled: canRead });

  const reconciliation = useQuery({ queryKey: queryKeys.auditReconciliation, queryFn: api.reconcileAudit, enabled: false });
  const { refetch: refetchReconciliation } = reconciliation;
  const reconcile = useCallback(async () => {
    const result = await refetchReconciliation();
    if (result.isSuccess) {
      // A slower ordinary check must not overwrite this full verification.
      await qc.cancelQueries({ queryKey: queryKeys.audit, exact: true });
      qc.setQueryData(queryKeys.audit, result.data);
    }
  }, [qc, refetchReconciliation]);
  const [outcomeFilter, setOutcomeFilter] = useState("ALL");
  const [channelFilter, setChannelFilter] = useState("ALL");
  const [search, setSearch] = useState("");
  const [snapBusy, setSnapBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleExport = async () => {
    setNotice(null);
    setSnapBusy(true);
    try {
      const snap = await api.exportSnapshot();
      downloadJson("bastionsql-snapshot.json", snap);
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
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] });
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
      const outcome = normalizeOutcome(inv.outcome);
      if (outcomeFilter !== "ALL" && outcome !== outcomeFilter) return false;
      if (channelFilter !== "ALL" && inv.channel !== channelFilter) return false;
      if (!q) return true;
      return inv.apiId.toLowerCase().includes(q) || inv.traceId.toLowerCase().includes(q);
    });
  }, [invItems, outcomeFilter, channelFilter, search, traceQ.data, exact]);

  const submitTrace = (e: FormEvent) => {
    e.preventDefault();
    if (lookup.trim()) changeTrace(lookup.trim());
  };

  return (
    <div className="space-y-6">
      <QueryError queries={[invQ, audQ, traceQ]} />

      <PageHeader
        title={t("observability.title")}
        actions={
          <>
            {audQ.isSuccess && !reconciliation.isFetching && !reconciliation.isError && (
              <Badge tone={verified ? "success" : "danger"}>
                {verified ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
                {verified ? t("observability.chainVerified") : t("observability.chainTampered")}
              </Badge>
            )}
            {canManageIAM && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => void handleImportFile(e)}
                />
                <ActionButton
                  variant="secondary"
                  pending={snapBusy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="h-3.5 w-3.5" />
                  {t("observability.importSnapshot")}
                </ActionButton>
                <ActionButton variant="secondary" onClick={() => handleExport()}>
                  <Download className="h-3.5 w-3.5" />
                  {t("observability.exportSnapshot")}
                </ActionButton>
              </>
            )}
          </>
        }
      />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {/* Telemetry summary */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatTile label={t("observability.totalCalls")} value={String(stats.total)} />
        <StatTile label={t("observability.allowRate")} value={stats.allowRate === null ? "—" : `${stats.allowRate}%`} />
        <StatTile label={t("observability.avgLatency")} value={stats.total > 0 ? `${stats.avgMs} ms` : "—"} />
        <StatTile label={t("observability.auditEntries")} value={String(auditItems.length)} />
      </div>

      {canRead && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {exact ? (
                <ActionButton variant="secondary" onClick={() => changeTrace("")}>
                  {t("diagnostics.recent")}
                </ActionButton>
              ) : (
                <>
                  <select
                    aria-label={t("observability.colOutcome")}
                    value={outcomeFilter}
                    onChange={(e) => setOutcomeFilter(e.target.value)}
                    className={selectCls}
                  >
                    <option value="ALL">{t("observability.outcomeAll")}</option>
                    <option value="allow">{t("common.outcomes.allow")}</option>
                    <option value="deny">{t("common.outcomes.deny")}</option>
                    <option value="error">{t("common.outcomes.error")}</option>
                  </select>
                  <select
                    aria-label={t("observability.channel")}
                    value={channelFilter}
                    onChange={(e) => setChannelFilter(e.target.value)}
                    className={selectCls}
                  >
                    <option value="ALL">{t("observability.channelAll")}</option>
                    <option value="http">http</option>
                    <option value="mcp">mcp</option>
                  </select>
                  <div className="relative w-48">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      aria-label={t("observability.searchInvocations")}
                      placeholder={t("observability.searchInvocations")}
                      className={`${inputCls} py-1.5 pl-8`}
                    />
                  </div>
                </>
              )}
              <form onSubmit={submitTrace} className="flex items-center gap-2">
                <input
                  value={lookup}
                  onChange={(e) => setLookup(e.target.value)}
                  aria-label={t("diagnostics.trace")}
                  placeholder={t("diagnostics.trace")}
                  className={`${inputCls} w-44 py-1.5 font-mono`}
                />
                <ActionButton type="submit" variant="secondary" className="shrink-0 whitespace-nowrap" disabled={!lookup.trim()}>
                  {t("diagnostics.find")}
                </ActionButton>
              </form>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <ActionButton
                variant="secondary"
                className="whitespace-nowrap"
                aria-expanded={showUsage}
                onClick={() => setShowUsage((open) => !open)}
              >
                {t("ops.usage")}
              </ActionButton>
              <ActionButton
                variant="secondary"
                className="whitespace-nowrap"
                aria-expanded={showTrends}
                onClick={() => setShowTrends((open) => !open)}
              >
                {t("ops.trends")}
              </ActionButton>
            </div>
          </div>
          {showUsage && <ConsumerUsagePanel />}
          {showTrends && <InvocationTrendsPanel />}
        </div>
      )}

      {/* Invocations */}
      <InvocationsTable items={filteredInv} exact={exact} isLoading={traceQ.isLoading} />

      {/* Audit ledger */}
      <AuditLedgerPanel
        items={auditItems}
        canRead={canRead}
        reconciliation={reconciliation}
        onReconcile={() => void reconcile()}
      />
    </div>
  );
}

function StatTile({ label, value }: { label: string; value: string }) {
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="gap-1 px-4 pb-0 pt-4">
        <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent className="px-4 pb-4 pt-1">
        <div className="tabular-nums text-xl font-bold tracking-tight text-foreground">{value}</div>
      </CardContent>
    </Card>
  );
}
