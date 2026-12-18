import { useTranslation } from "react-i18next";
import { CheckCircle2, FileCheck2, Link2 } from "lucide-react";
import type { AccessBindingItem, AccessRequestItem } from "../../api/client";
import { Badge, EmptyState, Panel } from "../ui";

interface CatalogActivityPanelsProps {
  bindings: AccessBindingItem[];
  requests: AccessRequestItem[];
}

export default function CatalogActivityPanels({ bindings, requests }: CatalogActivityPanelsProps) {
  const { t } = useTranslation();

  return (
    <div className="grid gap-5 xl:grid-cols-2">
      <Panel title={t("catalog.activeBindingsTitle", { count: bindings.length })}>
        {bindings.length > 0 ? (
          <div className="space-y-2 font-mono text-xs">
            {bindings.map((binding) => (
              <div
                key={binding.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
              >
                <span className="font-semibold text-[var(--text-primary)]">{binding.consumerId}</span>
                <div className="flex items-center gap-2">
                  <span className="text-[var(--text-muted)]">
                    {binding.allowedFields?.length
                      ? binding.allowedFields.join(", ")
                      : t("consumers.defaultFields")}
                  </span>
                  <Badge tone="neutral">{`${binding.rateLimitPerMin}/min`}</Badge>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Link2 className="h-5 w-5" />} title={t("common.noData")} />
        )}
      </Panel>

      <Panel title={t("catalog.recentRequestsTitle", { count: requests.length })}>
        {requests.length > 0 ? (
          <div className="space-y-2 text-xs">
            {requests.map((request) => (
              <div
                key={request.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 font-mono">
                    <span className="font-semibold text-[var(--text-primary)]">{request.consumerId}</span>
                    <span className="text-[var(--text-muted)]">{request.environment}</span>
                  </div>
                  <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">{request.reason}</div>
                </div>
                <Badge
                  tone={
                    request.state === "APPROVED" ? "success" : request.state === "REJECTED" ? "danger" : "violet"
                  }
                >
                  {request.state === "APPROVED" && <CheckCircle2 className="h-3 w-3" />}
                  {request.state}
                </Badge>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<FileCheck2 className="h-5 w-5" />} title={t("common.noData")} />
        )}
      </Panel>
    </div>
  );
}
