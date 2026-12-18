import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload, ComponentRecord } from "../../api/client";
import { Panel, inputCls, selectCls } from "../../components/ui";
import { CacheLifecycleSections } from "./CacheLifecycleSections";

export interface GuardrailPanelProps {
  draftDef: APIDefinitionPayload;
  components: ComponentRecord[];
  busy: boolean;
  activeId: string;
  onApplyComponent: (comp: ComponentRecord | undefined) => void;
  onDraftChange: (next: APIDefinitionPayload) => void;
  onPurgeCache: () => unknown;
}

export function GuardrailPanel({
  draftDef,
  components,
  busy,
  activeId,
  onApplyComponent,
  onDraftChange,
  onPurgeCache,
}: GuardrailPanelProps) {
  const { t } = useTranslation();
  const limits = draftDef.api.limits;
  const pagination = draftDef.api.pagination;
  const sqlWrite = draftDef.api.kind === "sql-write";
  const sqlRead = draftDef.api.kind === "sql-read";

  return (
    <Panel
      title={t("studioExt.limitsTitle")}
      action={
        <select
          value=""
          aria-label={t("studioExt.applyGuardrailComponent")}
          onChange={(e) => onApplyComponent(components.find((c) => c.id === e.target.value))}
          className={selectCls}
        >
          <option value="">{t("studioExt.applyGuardrailComponent")}</option>
          {components
            .filter((c) => c.kind === "guardrail_profile")
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      }
    >
      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">{t("studioExt.timeoutMs")}</label>
            <input
              type="number"
              aria-label={t("studioExt.timeoutMs")}
              value={limits?.timeoutMs ?? 3000}
              onChange={(e) =>
                onDraftChange({
                  ...draftDef,
                  api: { ...draftDef.api, limits: { ...limits, timeoutMs: Number(e.target.value) || 3000 } },
                })
              }
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">{t("studioExt.maxRows")}</label>
            <input
              type="number"
              aria-label={t("studioExt.maxRows")}
              value={limits?.maxRows ?? 100}
              onChange={(e) =>
                onDraftChange({
                  ...draftDef,
                  api: { ...draftDef.api, limits: { ...limits, maxRows: Number(e.target.value) || 100 } },
                })
              }
              className={`${inputCls} font-mono`}
            />
          </div>
          {sqlWrite && <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {t("studioExt.batchThreshold")}
            </label>
            <input
              type="number"
              aria-label={t("studioExt.batchThreshold")}
              value={limits?.batchThreshold ?? 0}
              onChange={(e) =>
                onDraftChange({
                  ...draftDef,
                  api: {
                    ...draftDef.api,
                    limits: { ...limits, batchThreshold: Number(e.target.value) || undefined },
                  },
                })
              }
              className={`${inputCls} font-mono`}
            />
          </div>}
        </div>

        {sqlRead && <div className="border-t border-[var(--border-subtle)] pt-3">
          <div className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">
            {t("studioExt.paginationTitle")}
          </div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2 [&>input]:min-w-0 [&>select]:w-full">
            <select
              aria-label={t("studioExt.paginationTitle")}
              value={pagination?.mode || ""}
              onChange={(e) =>
                onDraftChange({
                  ...draftDef,
                  api: {
                    ...draftDef.api,
                    pagination: e.target.value
                      ? {
                          mode: e.target.value,
                          defaultPageSize: pagination?.defaultPageSize || 20,
                          maxPageSize: pagination?.maxPageSize || 100,
                          orderBy: pagination?.orderBy || [{ column: "id", direction: "ASC" }],
                        }
                      : undefined,
                  },
                })
              }
              className={selectCls}
            >
              <option value="">disabled</option>
              <option value="keyset">keyset</option>
            </select>
            <input
              type="number"
              disabled={!pagination}
              value={pagination?.defaultPageSize ?? 20}
              onChange={(e) =>
                pagination &&
                onDraftChange({
                  ...draftDef,
                  api: {
                    ...draftDef.api,
                    pagination: { ...pagination, defaultPageSize: Number(e.target.value) || 20 },
                  },
                })
              }
              placeholder={t("studioExt.defaultPageSize")}
              className={`${inputCls} font-mono`}
            />
            <input
              disabled={!pagination}
              value={pagination?.orderBy?.[0]?.column || "id"}
              onChange={(e) =>
                pagination &&
                onDraftChange({
                  ...draftDef,
                  api: {
                    ...draftDef.api,
                    pagination: {
                      ...pagination,
                      orderBy: [{ column: e.target.value || "id", direction: pagination.orderBy?.[0]?.direction || "ASC" }],
                    },
                  },
                })
              }
              placeholder={t("studioExt.orderByColumn")}
              className={`${inputCls} font-mono`}
            />
            <select
              disabled={!pagination}
              value={pagination?.orderBy?.[0]?.direction || "ASC"}
              onChange={(e) =>
                pagination &&
                onDraftChange({
                  ...draftDef,
                  api: {
                    ...draftDef.api,
                    pagination: {
                      ...pagination,
                      orderBy: [{ column: pagination.orderBy?.[0]?.column || "id", direction: e.target.value }],
                    },
                  },
                })
              }
              className={selectCls}
            >
              <option value="ASC">ASC</option>
              <option value="DESC">DESC</option>
            </select>
          </div>
        </div>}

        <CacheLifecycleSections
          draftDef={draftDef}
          busy={busy}
          activeId={activeId}
          onDraftChange={onDraftChange}
          onPurgeCache={onPurgeCache}
        />
      </div>
    </Panel>
  );
}
