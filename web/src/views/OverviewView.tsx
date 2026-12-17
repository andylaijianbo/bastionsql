import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Activity, ArrowRight, Cpu, Database, FileCheck2, ShieldCheck, Users } from "lucide-react";
import { api, type ReleaseEnvironment } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { formatDate } from "../i18n/format";
import type { TabId } from "../App";
import { Badge, CopyButton, EmptyState, MethodBadge, Panel } from "../components/ui";
import QueryError from "../components/QueryError";
import { consumerReadPermissions, observabilityReadPermissions, usePermissions } from "../components/permissions";

interface OverviewViewProps {
  accountId: string;
  onNavigate: (tab: TabId, apiId?: string, env?: ReleaseEnvironment, app?: string) => void;
}

export default function OverviewView({ accountId, onNavigate }: OverviewViewProps) {
  const { t, i18n } = useTranslation();
  const { can, canAny } = usePermissions();
  const canReadConsumers = canAny(...consumerReadPermissions);
  const canReadCalls = canAny(...observabilityReadPermissions);
  const apiTab = canAny("api:edit", "api:approve", "api:activate") ? "studio" : "catalog";
  const sysQ = useQuery({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo });
  const apisQ = useQuery({ queryKey: queryKeys.publishedAPIs("prod"), queryFn: () => api.listPublishedAPIs("prod") });
  const reviewer = canAny("api:approve", "api:activate");
  const author = can("api:edit");
  const candsQ = useQuery({ queryKey: queryKeys.candidates, queryFn: () => api.listCandidates(), enabled: reviewer });
  const appsQ = useQuery({ queryKey: queryKeys.myApps("prod"), queryFn: () => api.listMyApps("prod"), enabled: canReadConsumers });
  const draftsQ = useQuery({ queryKey: queryKeys.apis, queryFn: api.listAPIs, enabled: author });
  const invQ = useQuery({ queryKey: queryKeys.invocations, queryFn: api.listInvocations, enabled: canReadCalls });
  const audQ = useQuery({ queryKey: queryKeys.audit, queryFn: api.listAudit, enabled: canReadCalls });

  const sys = sysQ.data;
  const apis = apisQ.data?.items || [];
  const candidates = candsQ.data?.items || [];
  const applications = appsQ.data?.items || [];
  const requests = applications.flatMap((app) => app.requests);
  const drafts = (draftsQ.data?.items || []).filter((a) => a.draftUpdatedBy === accountId && a.draftDefinition &&
    JSON.stringify(a.draftDefinition) !== JSON.stringify(a.definition));
  const unknown = t("ops.unavailable");
  const auditVerified = audQ.data?.verified;
  const invocations = (invQ.data?.items || []).slice(0, 6);

  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:4174";
  const dataPlaneBase = (sys?.dataPlaneUrl || origin).replace(/\/+$/, "");
  const samplePath = apis.find((a) => a.contract.api.method === "GET" && a.contract.sideEffect === "read")?.contract.api.path;
  const policyHash = sys?.approvalPolicyHash;

  return (
    <div className="space-y-6">
      <QueryError queries={[sysQ, apisQ, candsQ, appsQ, draftsQ, invQ, audQ]} />

      <div>
        <h1 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">{t("overview.title")}</h1>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">{t("overview.subtitle")}</p>
      </div>

      {/* Primary KPI Strip */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {canReadConsumers && <KpiCard icon={<Users className="h-4 w-4" />} label={t("apps.title")}
          value={appsQ.data ? String(applications.length) : unknown} meta="prod" onClick={() => onNavigate("my-apps", undefined, "prod")} />}
        {canReadConsumers && <KpiCard icon={<FileCheck2 className="h-4 w-4" />} label={t("apps.pendingAccess")}
          value={appsQ.data ? String(requests.length) : unknown} meta="prod"
          onClick={() => onNavigate("my-apps", requests[0]?.apiId, "prod", requests[0]?.consumerId)} />}
        {author && <KpiCard icon={<FileCheck2 className="h-4 w-4" />} label={t("apps.draftTasks")}
          value={draftsQ.data ? String(drafts.length) : unknown} meta={drafts[0]?.name || ""}
          onClick={() => onNavigate("studio", drafts[0]?.id)} />}
        {reviewer && (["PROPOSED", "APPROVED"] as const).map((state) => <KpiCard key={state}
          icon={<FileCheck2 className="h-4 w-4" />} label={t(state === "PROPOSED" ? "overview.pendingCard" : "apps.approvedTasks")}
          value={candsQ.data ? String(candidates.filter((c) => c.state === state).length) : unknown} meta={state}
          onClick={() => onNavigate("governance")} />)}
        <KpiCard icon={<Activity className="h-4 w-4 text-[var(--accent-fg)]" />} label={t("overview.apisCard")}
          value={apisQ.data ? String(apis.length) : unknown} meta="prod · HTTP / MCP" onClick={() => onNavigate(apiTab, undefined, "prod")} />
        {canReadCalls && <KpiCard
          icon={<ShieldCheck className="h-4 w-4 text-[var(--success-fg)]" />}
          label={t("overview.auditCard")}
          value={auditVerified === undefined ? unknown : t(auditVerified ? "ops.verified" : "ops.verifyFailed")}
          meta={audQ.data?.verifiedAt ? formatDate(audQ.data.verifiedAt, i18n.language) : unknown}
          onClick={() => onNavigate("observability")}
        />}
      </div>

      {/* Runtime & Security Posture Bar */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <div
          style={{ boxShadow: "var(--shadow-card)" }}
          className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--accent-fg)]" />
              <span>{t("overview.policyCard")}</span>
            </div>
            <div className="mt-1.5 text-base font-semibold text-[var(--text-primary)]">
              {sys?.approvalPolicyAdr ? `ADR-${sys.approvalPolicyAdr} v${sys.approvalPolicyVersion || "—"}` : unknown}
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-[var(--text-muted)]">{policyHash || unknown}</div>
          </div>
          {policyHash && <CopyButton value={policyHash} label={t("common.copy")} copiedLabel={t("common.copied")} />}
        </div>

        <div
          style={{ boxShadow: "var(--shadow-card)" }}
          className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <Database className="h-4 w-4 shrink-0 text-[var(--success-fg)]" />
              <span>{t("overview.storeCard")}</span>
            </div>
            <div className="mt-1.5 text-base font-semibold text-[var(--text-primary)]">
              {sys?.storeDialect?.toUpperCase() || unknown}
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-[var(--text-muted)]">
              {`schema=${sys?.schemaVersion || "—"} | role=${sys?.role || "—"}`}
            </div>
          </div>
          <Badge tone="neutral">{sys?.mode || unknown}</Badge>
        </div>

        <div
          style={{ boxShadow: "var(--shadow-card)" }}
          className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 md:col-span-2 xl:col-span-1"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <Cpu className="h-4 w-4 shrink-0 text-[var(--violet-fg)]" />
              <span>{t("overview.wasmCard")}</span>
            </div>
            <div className="tabular-nums mt-1.5 text-base font-semibold text-[var(--text-primary)]">
              {sys?.wasmWarmupMs != null ? `${sys.wasmWarmupMs} ms` : unknown}
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-[var(--text-muted)]">
              pg_query WASM + TiDB MySQL AST
            </div>
          </div>
          <Badge tone="violet">AST Guard</Badge>
        </div>
      </div>

      {/* Operational Split: Active APIs & Recent Feed */}
      <div className={canReadCalls ? "grid gap-6 xl:grid-cols-[1.35fr_1fr]" : ""}>
        <Panel
          title={t("overview.activeApisTitle")}
          action={
            <button
              type="button"
              onClick={() => onNavigate(apiTab, undefined, "prod")}
              className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-fg)] hover:underline"
            >
              <span>{t(apiTab === "studio" ? "overview.openInStudio" : "nav.catalog")}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          }
          noPad
        >
          {apis.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-xs uppercase tracking-wider text-[var(--text-muted)]">
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">{t("common.api")}</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">{t("common.endpoint")}</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">{t("common.kind")}</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium">{t("common.release")}</th>
                  </tr>
                </thead>
                <tbody>
                  {apis.slice(0, 6).map((item) => (
                    <tr
                      key={item.id}
                      tabIndex={0}
                      onClick={() => onNavigate(apiTab, item.id, item.environment)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onNavigate(apiTab, item.id, item.environment);
                        }
                      }}
                      className="cursor-pointer border-b border-[var(--border-subtle)]/70 transition last:border-b-0 hover:bg-[var(--bg-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
                    >
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-[var(--text-primary)]">{item.name || item.id}</div>
                        <div className="font-mono text-xs text-[var(--text-muted)]">{item.id}</div>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2 font-mono text-xs text-[var(--text-secondary)]">
                          <MethodBadge method={item.contract.api.method} />
                          <span className="truncate">/svc{item.contract.api.path}</span>
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge tone="neutral" className="whitespace-nowrap">
                          {item.contract.api.kind}
                        </Badge>
                      </td>
                      <td className="tabular-nums px-4 py-2.5 text-right font-mono font-semibold text-[var(--text-primary)]">
                        {item.environment} · v{item.activeReleaseNo}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-4">
              <EmptyState icon={<Activity className="h-5 w-5" />} title={t("common.noData")} />
            </div>
          )}
        </Panel>

        {canReadCalls && <Panel
          title={t("overview.recentFeedTitle")}
          action={
            <button
              type="button"
              onClick={() => onNavigate("observability")}
              className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-fg)] hover:underline"
            >
              <span>{t("nav.observability")}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          }
        >
          {invocations.length > 0 ? (
            <div className="space-y-2.5">
              {invocations.map((inv) => (
                <div
                  key={inv.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono font-medium text-[var(--text-primary)]">{inv.apiId}</span>
                      <Badge tone="neutral">{inv.channel}</Badge>
                    </div>
                    <div className="tabular-nums mt-0.5 font-mono text-xs text-[var(--text-muted)]">
                      {`rows=${inv.rowCount} | ${inv.durationMs}ms`}
                    </div>
                  </div>
                  <Badge tone={inv.outcome === "allow" ? "success" : "danger"}>{inv.outcome}</Badge>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState icon={<Activity className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </Panel>}
      </div>

      {/* Gateway Integration Reference */}
      <div>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {t("overview.integrationTitle")}
        </h2>
        <div className="grid gap-4 xl:grid-cols-3">
          {samplePath && <SnippetCard
            title={t("overview.quickHttpTitle")}
            copyLabel={t("common.copy")}
            copiedLabel={t("common.copied")}
            code={`curl -H "Authorization: Bearer $BASTION_CONSUMER_TOKEN" \\\n  "${dataPlaneBase}/svc${samplePath}?env=prod"`}
          />}
          <SnippetCard
            title={t("overview.quickMcpTitle")}
            copyLabel={t("common.copy")}
            copiedLabel={t("common.copied")}
            code={`POST ${dataPlaneBase}/mcp\nAuthorization: Bearer $BASTION_CONSUMER_TOKEN\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}`}
          />
          <SnippetCard
            title={t("overview.authorMcpTitle")}
            copyLabel={t("common.copy")}
            copiedLabel={t("common.copied")}
            code={`POST ${origin}/mcp-author\nAuthorization: Bearer $BASTION_AUTHOR_TOKEN\n# Exposes 6 safe authoring tools only`}
          />
        </div>
      </div>
    </div>
  );
}

function KpiCard({
  icon,
  label,
  value,
  meta,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  meta: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{ boxShadow: "var(--shadow-card)" }}
      className="group rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left transition hover:border-[var(--accent-border)]"
    >
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-[var(--text-secondary)]">{label}</span>
        {icon}
      </div>
      <div className="tabular-nums mt-2.5 text-2xl font-semibold tracking-tight text-[var(--text-primary)]">{value}</div>
      <div className="mt-1 truncate font-mono text-xs text-[var(--text-muted)] group-hover:text-[var(--text-secondary)]">
        {meta}
      </div>
    </button>
  );
}

function SnippetCard({
  title,
  code,
  copyLabel,
  copiedLabel,
}: {
  title: string;
  code: string;
  copyLabel: string;
  copiedLabel: string;
}) {
  return (
    <Panel
      title={title}
      action={<CopyButton value={code} label={copyLabel} copiedLabel={copiedLabel} />}
      className="flex flex-col"
    >
      <pre className="overflow-x-auto whitespace-pre rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-xs leading-relaxed text-[var(--accent-fg)]">
        {code}
      </pre>
    </Panel>
  );
}
