import { useTranslation } from "react-i18next";
import { Download, KeyRound, Play } from "lucide-react";
import type { APIDefinitionPayload, APIListItem } from "../../api/client";
import { Badge, CopyButton, MethodBadge, btnPrimaryCls, btnSecondaryCls, selectCls } from "../ui";

type CatalogApiMeta = APIDefinitionPayload["api"];

interface CatalogHeroCardProps {
  selectedApi: APIListItem;
  meta: CatalogApiMeta;
  telemetry: { total: number; allowRate: number };
  environment: "prod" | "dev" | "test";
  fullSvcUrl: string;
  onEnvironmentChange: (env: "prod" | "dev" | "test") => void;
  onToggleRequestForm: () => void;
  onOpenSandbox: () => void;
  onDownloadOpenAPI: () => void;
}

export default function CatalogHeroCard({
  selectedApi,
  meta,
  telemetry,
  environment,
  fullSvcUrl,
  onEnvironmentChange,
  onToggleRequestForm,
  onOpenSandbox,
  onDownloadOpenAPI,
}: CatalogHeroCardProps) {
  const { t } = useTranslation();

  return (
    <div
      style={{ boxShadow: "var(--shadow-card)" }}
      className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">{meta.name || selectedApi.id}</h2>
            <Badge tone="neutral">{`v${selectedApi.activeReleaseNo}`}</Badge>
            {meta.toolset && <Badge tone="accent">{meta.toolset}</Badge>}
            {meta.agentic?.oboEnabled && <Badge tone="violet">{t("catalog.oboBadge")}</Badge>}
            {meta.kind === "sql-write" && <Badge tone="warning">{t("catalog.writeBadge")}</Badge>}
            {meta.pagination?.mode === "keyset" && <Badge tone="neutral">{t("catalog.keysetBadge")}</Badge>}
            {meta.cache?.enabled && (
              <Badge tone="accent">{`${t("catalogExt.cachedBadge")} (${meta.cache.ttlSeconds || 60}s)`}</Badge>
            )}
            {meta.deprecated && (
              <Badge tone="danger">
                {meta.sunsetAt
                  ? `${t("catalogExt.deprecatedBadge")} (${t("catalogExt.sunsetPrefix")}: ${meta.sunsetAt})`
                  : t("catalogExt.deprecatedBadge")}
              </Badge>
            )}
            <Badge tone="success">{`${t("catalogExt.calls24h")}: ${telemetry.total} | ${t("catalogExt.allowRate")}: ${telemetry.allowRate}%`}</Badge>
          </div>
          {meta.description && <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{meta.description}</p>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={environment}
            onChange={(e) => onEnvironmentChange(e.target.value as "prod" | "dev" | "test")}
            aria-label={t("common.environment")}
            className={selectCls}
          >
            <option value="prod">prod</option>
            <option value="dev">dev</option>
            <option value="test">test</option>
          </select>
          <button type="button" onClick={onToggleRequestForm} className={btnPrimaryCls}>
            <KeyRound className="h-3.5 w-3.5" />
            {t("catalog.requestAccessBtn")}
          </button>
          <button type="button" onClick={onOpenSandbox} className={btnSecondaryCls}>
            <Play className="h-3.5 w-3.5" />
            {t("catalog.trySandboxBtn")}
          </button>
          <button type="button" onClick={onDownloadOpenAPI} className={btnSecondaryCls}>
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
        <CopyButton value={fullSvcUrl} label={t("common.copy")} copiedLabel={t("common.copied")} />
      </div>
    </div>
  );
}
