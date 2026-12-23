import type { Notice } from "../components/ui";
import { Fragment, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Activity, ChevronRight, Download, Search, ShieldAlert, ShieldCheck, Upload } from "lucide-react";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { formatDate } from "../i18n/format";
import { observabilityReadPermissions, usePermissions } from "../components/permissions";
import {
  ActionButton,
  Badge,
  CopyButton,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  inputCls,
  selectCls,
} from "../components/ui";
import InvocationOutcome, { normalizeOutcome } from "../components/InvocationOutcome";
import InvocationTrendsPanel from "./observability/InvocationTrendsPanel";
import ConsumerUsagePanel from "./observability/ConsumerUsagePanel";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table";
import QueryError from "../components/QueryError";

export default function ObservabilityView({ trace, onTraceChange }: { trace?: string; onTraceChange?: (id?: string) => void } = {}) {
  const { t, i18n } = useTranslation();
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
  async function reconcile() {
    const result = await reconciliation.refetch();
    if (result.isSuccess) {
      // A slower ordinary check must not overwrite this full verification.
      await qc.cancelQueries({ queryKey: queryKeys.audit, exact: true });
      qc.setQueryData(queryKeys.audit, result.data);
    }
  }
  const [outcomeFilter, setOutcomeFilter] = useState("ALL");
  const [channelFilter, setChannelFilter] = useState("ALL");
  const [search, setSearch] = useState("");
  const [snapBusy, setSnapBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [expandedInv, setExpandedInv] = useState<string | null>(null);
  const [expandedAudit, setExpandedAudit] = useState<number | null>(null);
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
      <Panel
        title={exact
          ? t("diagnostics.results", { trace: exact, count: filteredInv.length })
          : t("observability.invocationsTitle", { count: filteredInv.length })}
        noPad
      >
        {filteredInv.length > 0 ? (
          <div className="max-h-[440px] overflow-auto">
            <Table className="text-xs">
              <TableHeader className="sticky top-0 z-10 bg-muted/70 backdrop-blur [&_tr]:border-border">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-8 px-3 text-xs font-medium text-muted-foreground"><span className="sr-only">{t("observability.details")}</span></TableHead>
                  <TableHead className="px-2 text-xs font-medium text-muted-foreground">{t("observability.colEndpoint")}</TableHead>
                  <TableHead className="px-3 text-xs font-medium text-muted-foreground">{t("observability.colOutcome")}</TableHead>
                  <TableHead className="px-3 text-xs font-medium text-muted-foreground">{t("observability.colMetrics")}</TableHead>
                  <TableHead className="px-3 text-xs font-medium text-muted-foreground">{t("observability.colTrace")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredInv.map((inv) => {
                  const open = expandedInv === inv.id;
                  return (
                    <Fragment key={inv.id}>
                      <TableRow className="border-border/70 hover:bg-muted/40">
                        <TableCell className="py-2 pl-3 pr-0 align-baseline">
                          <button
                            type="button"
                            aria-expanded={open}
                            aria-label={t("observability.detailFor", { id: inv.apiId })}
                            onClick={() => setExpandedInv(open ? null : inv.id)}
                            className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
                          </button>
                        </TableCell>
                        <TableCell className="px-2 py-2">
                          <div className="font-semibold text-foreground">{inv.apiId}</div>
                          <div className="text-muted-foreground">{inv.channel}</div>
                        </TableCell>
                        <TableCell className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <InvocationOutcome outcome={inv.outcome} />
                            {inv.errorCode && <span className="font-mono text-muted-foreground">{inv.errorCode}</span>}
                          </div>
                        </TableCell>
                        <TableCell className="px-3 py-2 text-muted-foreground">
                          <div className="flex items-baseline gap-1.5 whitespace-nowrap tabular-nums">
                            <span>{t("common.rowCount", { count: inv.rowCount })}</span>
                            <span className="text-muted-foreground/70">·</span>
                            <span>{inv.durationMs} ms</span>
                          </div>
                        </TableCell>
                        <TableCell className="px-3 py-2">
                          <div className="flex items-center gap-1.5">
                            <span className="max-w-[110px] truncate font-mono text-muted-foreground" title={inv.traceId}>{inv.traceId}</span>
                            <CopyButton value={inv.traceId} />
                          </div>
                        </TableCell>
                      </TableRow>
                      {open && (
                        <TableRow className="border-border/70 bg-muted/30 hover:bg-muted/30">
                          <TableCell />
                          <TableCell colSpan={4} className="px-3 pb-3 pt-1">
                            <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
                              <Detail label={t("observability.colTime")} value={formatDate(inv.createdAt, i18n.language)} />
                              <Detail label={t("observability.channel")} value={inv.channel} />
                              <Detail label={t("common.environment")} value={`${inv.environment} · v${inv.releaseNo}`} />
                              <Detail label={t("observability.consumer")} value={inv.consumerId || "—"} />
                            </dl>
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div className="p-4">
            <EmptyState icon={<Activity className="h-5 w-5" />} title={t(exact && traceQ.isLoading ? "common.loading" : exact ? "diagnostics.noTrace" : "common.noData")} />
          </div>
        )}
      </Panel>

      {/* Audit ledger */}
      <Panel
        title={t("observability.auditTitle", { count: auditItems.length })}
        action={canRead && (
          <ActionButton variant="secondary" pending={reconciliation.isFetching} onClick={() => void reconcile()}>
            {t("ops.reconcile")}
          </ActionButton>
        )}
        noPad
      >
        {canRead && reconciliation.isSuccess && (
          <div role="status" className="space-y-1.5 border-b border-[var(--border-subtle)] px-4 py-3 text-xs text-[var(--text-secondary)]">
            <div className="flex flex-wrap items-center gap-2">
              <span>{t("observability.fullCheck")}</span>
              <Badge tone={reconciliation.data.verified ? "success" : "danger"}>
                {t(reconciliation.data.verified ? "observability.chainVerified" : "observability.chainTampered")}
              </Badge>
              <span>{formatDate(reconciliation.data.verifiedAt, i18n.language)}</span>
            </div>
            {!reconciliation.data.verified && reconciliation.data.verifyError && (
              <p role="alert" className="break-words text-[var(--danger-fg)]">{reconciliation.data.verifyError}</p>
            )}
            <div>{t("ops.auditGaps", { count: reconciliation.data.missingGovernanceAudit.length })}</div>
            {reconciliation.data.missingGovernanceAudit.length > 0 && (
              <ul className="list-inside list-disc space-y-0.5 font-mono text-[var(--text-primary)]">
                {reconciliation.data.missingGovernanceAudit.map((row) => (
                  <li key={row.action + row.resource}>{row.action} · {row.resource}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {canRead && <QueryError queries={[reconciliation]} />}
        {auditItems.length > 0 ? (
          <div className="max-h-[440px] divide-y divide-[var(--border-subtle)] overflow-y-auto">
            {auditItems.map((ev) => {
              const open = expandedAudit === ev.seq;
              return (
                <div key={ev.seq}>
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setExpandedAudit(open ? null : ev.seq)}
                    className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--bg-hover)]"
                  >
                    <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${open ? "rotate-90" : ""}`} />
                    <span className="min-w-0 flex-1 truncate font-mono font-semibold text-[var(--text-primary)]">{ev.action}</span>
                    <span className="w-24 shrink-0 truncate text-right text-[var(--text-secondary)] sm:w-36" title={ev.actorId}>{ev.actorId}</span>
                    <span className="shrink-0 whitespace-nowrap tabular-nums text-[var(--text-muted)]">
                      {formatDate(ev.createdAt, i18n.language, "short")}
                    </span>
                  </button>
                  {open && (
                    <div className="border-t border-[var(--border-subtle)]/60 bg-[var(--bg-inset)] py-3 pl-10 pr-4">
                      <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
                        <Detail label={t("observability.seq")} value={`#${ev.seq}`} />
                        <Detail label={t("observability.resource")} value={`${ev.resourceType}:${ev.resourceId}`} />
                        <Detail label={t("observability.actor")} value={ev.actorId} />
                        <Detail label={t("observability.eventId")} value={ev.eventId} />
                        <Detail label={t("observability.colTime")} value={formatDate(ev.createdAt, i18n.language)} />
                        {ev.summary && <Detail label={t("observability.summary")} value={ev.summary} mono={false} />}
                        <div className="min-w-0 sm:col-span-2">
                          <dt className="text-[var(--text-muted)]">{t("observability.eventHash")}</dt>
                          <dd className="mt-0.5 flex items-center gap-2 font-mono text-[var(--text-primary)]">
                            <span className="min-w-0 flex-1 break-all">{ev.eventHash}</span>
                            <CopyButton value={ev.eventHash} />
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="p-4">
            <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title={t("common.noData")} />
          </div>
        )}
      </Panel>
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

function Detail({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[var(--text-muted)]">{label}</dt>
      <dd className={`mt-0.5 break-all text-[var(--text-primary)] ${mono ? "font-mono" : ""}`}>{value}</dd>
    </div>
  );
}
