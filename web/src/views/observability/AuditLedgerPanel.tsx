import { memo, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronRight, ShieldCheck } from "lucide-react";
import type { AuditEventItem } from "../../api/client";
import { formatDate } from "../../i18n/format";
import { ActionButton, Badge, CopyButton, EmptyState, Panel } from "../../components/ui";
import QueryError from "../../components/QueryError";
import { DetailField } from "./DetailField";

export interface AuditReconciliationResult {
  verified: boolean;
  verifiedAt: string;
  count: number;
  items: AuditEventItem[];
  verifyError?: string;
  missingGovernanceAudit: { action: string; resource: string }[];
}

interface AuditLedgerPanelProps {
  items: AuditEventItem[];
  canRead: boolean;
  reconciliation: UseQueryResult<AuditReconciliationResult, Error>;
  onReconcile: () => void;
}

const AuditLedgerPanel = memo(function AuditLedgerPanel({
  items,
  canRead,
  reconciliation,
  onReconcile,
}: AuditLedgerPanelProps) {
  const { t, i18n } = useTranslation();
  const [expandedAudit, setExpandedAudit] = useState<number | null>(null);

  return (
    <Panel
      title={t("observability.auditTitle", { count: items.length })}
      action={canRead && (
        <ActionButton variant="secondary" pending={reconciliation.isFetching} onClick={onReconcile}>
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
      {items.length > 0 ? (
        <div className="max-h-[440px] divide-y divide-[var(--border-subtle)] overflow-y-auto">
          {items.map((ev) => {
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
                      <DetailField label={t("observability.seq")} value={`#${ev.seq}`} />
                      <DetailField label={t("observability.resource")} value={`${ev.resourceType}:${ev.resourceId}`} />
                      <DetailField label={t("observability.actor")} value={ev.actorId} />
                      <DetailField label={t("observability.eventId")} value={ev.eventId} />
                      <DetailField label={t("observability.colTime")} value={formatDate(ev.createdAt, i18n.language)} />
                      {ev.summary && <DetailField label={t("observability.summary")} value={ev.summary} mono={false} />}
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
  );
});

export default AuditLedgerPanel;
