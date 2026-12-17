import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload } from "../../api/client";
import { inputCls } from "../../components/ui";

export interface CacheLifecycleSectionsProps {
  draftDef: APIDefinitionPayload;
  busy: boolean;
  activeId: string;
  onDraftChange: (next: APIDefinitionPayload) => void;
  onPurgeCache: () => void;
}

export function CacheLifecycleSections({
  draftDef,
  busy,
  activeId,
  onDraftChange,
  onPurgeCache,
}: CacheLifecycleSectionsProps) {
  const { t } = useTranslation();
  const cache = draftDef.api.cache;
  const readOnly = draftDef.api.kind !== "sql-write" && (draftDef.api.kind !== "http-upstream" ||
    ["GET", "HEAD", "OPTIONS"].includes((draftDef.api.upstream?.method || draftDef.api.method).toUpperCase()));

  return (
    <>
      {readOnly && <div className="border-t border-[var(--border-subtle)] pt-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[var(--text-secondary)]">{t("studioExt.cacheTitle")}</span>
          <button
            type="button"
            disabled={busy || !activeId}
            onClick={onPurgeCache}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] disabled:opacity-50"
          >
            {t("studioExt.purgeCacheBtn")}
          </button>
        </div>
        <label className="mb-2 flex items-center gap-2 text-xs text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={Boolean(cache?.enabled)}
            onChange={(e) =>
              onDraftChange({
                ...draftDef,
                api: {
                  ...draftDef.api,
                  cache: e.target.checked
                    ? {
                        enabled: true,
                        ttlSeconds: cache?.ttlSeconds || 60,
                        maxEntries: cache?.maxEntries || 256,
                      }
                    : undefined,
                },
              })
            }
            className="accent-[var(--accent)]"
          />
          <span>{t("studioExt.cacheEnabled")}</span>
        </label>
        {cache?.enabled && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">
                {t("studioExt.cacheTtlSeconds")}
              </label>
              <input
                type="number"
                min={1}
                value={cache?.ttlSeconds ?? 60}
                onChange={(e) =>
                  cache &&
                  onDraftChange({
                    ...draftDef,
                    api: {
                      ...draftDef.api,
                      cache: { ...cache, ttlSeconds: Number(e.target.value) || 60 },
                    },
                  })
                }
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">
                {t("studioExt.cacheMaxEntries")}
              </label>
              <input
                type="number"
                min={1}
                value={cache?.maxEntries ?? 256}
                onChange={(e) =>
                  cache &&
                  onDraftChange({
                    ...draftDef,
                    api: {
                      ...draftDef.api,
                      cache: { ...cache, maxEntries: Number(e.target.value) || 256 },
                    },
                  })
                }
                className={`${inputCls} font-mono`}
              />
            </div>
          </div>
        )}
      </div>}

      <div className="border-t border-[var(--border-subtle)] pt-3">
        <div className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">{t("studioExt.lifecycleTitle")}</div>
        <div className="space-y-2.5">
          <label className="block text-xs text-[var(--text-secondary)]">{t("workbench.businessDomain")}
            <input className={`${inputCls} mt-1`} value={draftDef.api.businessDomain || ""}
              onChange={(e) => onDraftChange({ ...draftDef, api: { ...draftDef.api, businessDomain: e.target.value || undefined } })} />
          </label>
          <label className="flex items-center gap-2 text-xs text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={Boolean(draftDef.api.deprecated)}
              onChange={(e) =>
                onDraftChange({
                  ...draftDef,
                  api: { ...draftDef.api, deprecated: e.target.checked || undefined },
                })
              }
              className="accent-[var(--accent)]"
            />
            <span>{t("studioExt.deprecatedToggle")}</span>
          </label>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">{t("studioExt.sunsetAtLabel")}</label>
            <input
              value={draftDef.api.sunsetAt || ""}
              onChange={(e) =>
                onDraftChange({
                  ...draftDef,
                  api: { ...draftDef.api, sunsetAt: e.target.value || undefined },
                })
              }
              placeholder={t("studioExt.sunsetPlaceholder")}
              className={`${inputCls} font-mono`}
            />
          </div>
        </div>
      </div>
    </>
  );
}
