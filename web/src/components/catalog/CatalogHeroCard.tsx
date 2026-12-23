import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Download, KeyRound, Play } from "lucide-react";
import type { APIExecutionMeta, PublishedAPIItem, ReleaseEnvironment } from "../../api/client";
import { Card, CardContent } from "../ui/card";
import { Badge, CopyButton, MethodBadge, btnPrimaryCls, btnSecondaryCls } from "../ui";

interface CatalogHeroCardProps {
  selectedApi: PublishedAPIItem;
  meta: APIExecutionMeta;
  telemetry: { total: number; allowRate: number | null } | null;
  accessLabel?: string;
  grantAction?: string;
  onGrantAction: () => void;
  environment: ReleaseEnvironment;
  fullSvcUrl: string;
  canRequest: boolean;
  canRun: boolean;
  canDownload: boolean;
  onRequestAccess: () => void;
  onOpenSandbox: () => void;
  sandboxButtonRef: RefObject<HTMLButtonElement | null>;
  onDownloadOpenAPI: () => void;
}

export default function CatalogHeroCard({
  selectedApi,
  meta,
  telemetry,
  accessLabel, grantAction, onGrantAction,
  environment,
  fullSvcUrl,
  canRequest,
  canRun,
  canDownload,
  onRequestAccess,
  onOpenSandbox,
  sandboxButtonRef,
  onDownloadOpenAPI,
}: CatalogHeroCardProps) {
  const { t } = useTranslation();

  return (
    <Card className="gap-0 py-0 shadow-[var(--shadow-card)]">
      <CardContent className="space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">{meta.name || selectedApi.id}</h2>
            <Badge tone="accent">{environment} · v{selectedApi.activeReleaseNo}</Badge>
            {accessLabel && <Badge tone={canRun ? "success" : "neutral"}>{accessLabel}</Badge>}
            {meta.toolset && <Badge tone="accent">{meta.toolset}</Badge>}
            {meta.agentic?.oboEnabled && <Badge tone="violet">{t("catalog.oboBadge")}</Badge>}
            {selectedApi.contract.sideEffect === "write" && <Badge tone="warning">{t("catalog.writeBadge")}</Badge>}
            {meta.deprecated && (
              <Badge tone="danger">
                {meta.sunsetAt
                  ? t("catalogExt.deprecatedBadgeSunset", { prefix: t("catalogExt.sunsetPrefix"), date: meta.sunsetAt })
                  : t("catalogExt.deprecatedBadge")}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--text-secondary)]">
            {meta.businessDomain && <span>{t("workbench.businessDomain")} · {meta.businessDomain}</span>}
            {(selectedApi.ownerTeam || selectedApi.ownerId) && <span>
              {t("workbench.owner")} · {[selectedApi.ownerTeam, selectedApi.ownerId].filter(Boolean).join(" / ")}
            </span>}
            {meta.pagination?.mode === "keyset" && <span>{t("catalog.keysetBadge")}</span>}
            {meta.cache?.enabled && (
              <span>{t("catalogExt.cachedBadgeTtl", { ttl: meta.cache.ttlSeconds || 60 })}</span>
            )}
            {telemetry && <span>{telemetry.total
              ? t("workbench.callSample", { count: telemetry.total, rate: telemetry.allowRate })
              : t("workbench.noCalls")}</span>}
          </div>
          {meta.description && <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{meta.description}</p>}
        </div>

        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {canRequest && (
            <button type="button" onClick={onRequestAccess} className={btnPrimaryCls}>
              <KeyRound className="h-3.5 w-3.5" />
              {t("catalog.requestAccessBtn")}
            </button>
          )}
          {grantAction && <button type="button" onClick={onGrantAction} className={btnSecondaryCls}>{grantAction}</button>}
          {canRun && <button ref={sandboxButtonRef} type="button" onClick={onOpenSandbox} className={btnSecondaryCls}>
            <Play className="h-3.5 w-3.5" />
            {t("catalog.trySandboxBtn")}
          </button>}
          <button type="button" disabled={!canDownload} onClick={onDownloadOpenAPI} className={btnSecondaryCls}>
            <Download className="h-3.5 w-3.5" />
            {t("catalog.downloadOpenApiBtn")}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <MethodBadge method={meta.method} />
          <code className="truncate font-mono text-xs text-[var(--text-primary)]">{fullSvcUrl}</code>
        </div>
        <CopyButton value={fullSvcUrl} />
      </div>
      </CardContent>
    </Card>
  );
}
