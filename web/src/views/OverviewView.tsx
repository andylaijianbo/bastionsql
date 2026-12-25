import { queries } from "../api/queries";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import { api, type ReleaseEnvironment } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { formatDate } from "../i18n/format";
import type { TabId } from "../components/app/route";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Badge, MethodBadge, PageHeader, Panel } from "../components/ui";
import InvocationOutcome from "../components/InvocationOutcome";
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
  const reviewer = canAny("api:approve", "api:activate");
  const author = can("api:edit");

  const apisQ = useQuery(queries.publishedAPIs("prod"));
  const candsQ = useQuery({ ...queries.candidates(), enabled: reviewer });
  const appsQ = useQuery({ queryKey: queryKeys.myApps("prod"), queryFn: () => api.listMyApps("prod"), enabled: canReadConsumers });
  const draftsQ = useQuery({ ...queries.apis(), enabled: author });
  const invQ = useQuery({ queryKey: queryKeys.invocations, queryFn: api.listInvocations, enabled: canReadCalls });
  const audQ = useQuery({ queryKey: queryKeys.audit, queryFn: api.listAudit, enabled: canReadCalls });

  const apis = apisQ.data?.items || [];
  const candidates = candsQ.data?.items || [];
  const applications = appsQ.data?.items || [];
  const requests = applications.flatMap((app) => app.requests);
  const drafts = useMemo(() => (draftsQ.data?.items || []).filter(
    (a) =>
      a.draftUpdatedBy === accountId &&
      a.draftDefinition &&
      JSON.stringify(a.draftDefinition) !== JSON.stringify(a.definition)
  ), [draftsQ.data?.items, accountId]);
  const pendingApprovals = candidates.filter((c) => c.state === "PROPOSED").length;
  const awaitingActivation = candidates.filter((c) => c.state === "APPROVED").length;
  const invocations = (invQ.data?.items || []).slice(0, 6);
  const audit = audQ.data;

  const stats: Array<{ key: string; label: string; value: string; active: boolean; onClick: () => void }> = [];
  if (reviewer) {
    stats.push({
      key: "proposed",
      label: t("overview.pendingApprovals"),
      value: candsQ.data ? String(pendingApprovals) : "—",
      active: pendingApprovals > 0,
      onClick: () => onNavigate("governance"),
    });
    stats.push({
      key: "approved",
      label: t("overview.awaitingActivation"),
      value: candsQ.data ? String(awaitingActivation) : "—",
      active: awaitingActivation > 0,
      onClick: () => onNavigate("governance"),
    });
  }
  if (canReadConsumers) {
    stats.push({
      key: "requests",
      label: t("overview.pendingAccess"),
      value: appsQ.data ? String(requests.length) : "—",
      active: requests.length > 0,
      onClick: () => onNavigate("my-apps", requests[0]?.apiId, "prod", requests[0]?.consumerId),
    });
  }
  if (author) {
    stats.push({
      key: "drafts",
      label: t("overview.unfinishedDrafts"),
      value: draftsQ.data ? String(drafts.length) : "—",
      active: drafts.length > 0,
      onClick: () => onNavigate("studio", drafts[0]?.id),
    });
  }
  if (canReadConsumers) {
    stats.push({
      key: "apps",
      label: t("overview.myApplications"),
      value: appsQ.data ? String(applications.length) : "—",
      active: applications.length > 0,
      onClick: () => onNavigate("my-apps", undefined, "prod"),
    });
  }

  return (
    <div className="space-y-6">
      <QueryError queries={[apisQ, candsQ, appsQ, draftsQ, invQ, audQ]} />

      <PageHeader
        title={t("overview.title")}
        actions={
          canReadCalls && audit ? (
            <button
              type="button"
              onClick={() => onNavigate("observability")}
              className="inline-flex items-center gap-2 rounded-md text-xs text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${audit.verified ? "bg-[var(--success-fg)]" : "bg-[var(--danger-fg)]"}`}
              />
              <span>{t(audit.verified ? "overview.auditVerified" : "overview.auditFailed")}</span>
              {audit.verifiedAt && (
                <span className="tabular-nums text-[var(--text-muted)]">
                  {formatDate(audit.verifiedAt, i18n.language, "short")}
                </span>
              )}
            </button>
          ) : undefined
        }
      />

      {stats.length > 0 && (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
          {stats.map((stat) => (
            <Card key={stat.key} className="gap-0 py-0">
              <button type="button" onClick={stat.onClick} className="group min-w-0 text-left">
                <CardHeader className="gap-1 px-4 pb-0 pt-4">
                  <CardTitle className="text-xs font-medium text-muted-foreground transition-colors group-hover:text-foreground">
                    {stat.label}
                  </CardTitle>
                </CardHeader>
                <CardContent className="px-4 pb-4 pt-1">
                  <span
                    className={`tabular-nums block text-2xl font-bold tracking-tight transition-colors group-hover:text-primary ${
                      stat.active ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {stat.value}
                  </span>
                </CardContent>
              </button>
            </Card>
          ))}
        </div>
      )}

      <div className={canReadCalls ? "grid gap-6 xl:grid-cols-[1.35fr_1fr]" : ""}>
        <Panel
          title={t("overview.activeApisTitle", { count: apis.length })}
          action={
            <PanelLink
              label={t(apiTab === "studio" ? "overview.openInStudio" : "overview.openCatalog")}
              onClick={() => onNavigate(apiTab, undefined, "prod")}
            />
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
                        v{item.activeReleaseNo}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="px-4 py-6 text-xs text-[var(--text-muted)]">
              {t(apisQ.isPending ? "common.loading" : "overview.noApis")}
            </p>
          )}
        </Panel>

        {canReadCalls && (
          <Panel
            title={t("overview.recentActivityTitle")}
            action={<PanelLink label={t("overview.allCalls")} onClick={() => onNavigate("observability")} />}
          >
            {invocations.length > 0 ? (
              <ul className="divide-y divide-[var(--border-subtle)]">
                {invocations.map((inv) => (
                  <li key={inv.id} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono text-xs font-medium text-[var(--text-primary)]">{inv.apiId}</span>
                        <span className="text-xs text-[var(--text-muted)]">{inv.channel}</span>
                      </div>
                      <div className="tabular-nums mt-0.5 truncate text-xs text-[var(--text-muted)]">
                        {t("common.rowCount", { count: inv.rowCount })} · {inv.durationMs} ms ·{" "}
                        {formatDate(inv.createdAt, i18n.language, "short")}
                      </div>
                    </div>
                    <InvocationOutcome outcome={inv.outcome} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">
                {t(invQ.isPending ? "common.loading" : "overview.noActivity")}
              </p>
            )}
          </Panel>
        )}
      </div>
    </div>
  );
}

function PanelLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-fg)] hover:underline"
    >
      <span>{label}</span>
      <ArrowRight className="h-3.5 w-3.5" />
    </button>
  );
}
