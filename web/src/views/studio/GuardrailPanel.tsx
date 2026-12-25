import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload } from "../../api/client";
import { Panel, inputCls, selectCls } from "../../components/ui";
import { splitCSV } from "../../text";
import { CacheLifecycleSections } from "./CacheLifecycleSections";
import type { DraftUpdater } from "./types";

export interface GuardrailPanelProps {
  draftDef: APIDefinitionPayload;
  componentPicker: ReactNode;
  busy: boolean;
  activeId: string;
  onDraftChange: DraftUpdater;
  onPurgeCache: () => unknown;
}

export function GuardrailPanel({
  draftDef,
  componentPicker,
  busy,
  activeId,
  onDraftChange,
  onPurgeCache,
}: GuardrailPanelProps) {
  const { t } = useTranslation();
  const limits = draftDef.api.limits;
  const pagination = draftDef.api.pagination;
  const query = draftDef.api.query;
  const filters = query?.filters ?? [];
  const sort = query?.sort;
  const sortLocked = pagination?.mode === "keyset";
  const sqlWrite = draftDef.api.kind === "sql-write";
  const sqlRead = draftDef.api.kind === "sql-read";

  const commitQuery = (
    nextFilters: NonNullable<typeof query>["filters"],
    nextSort: NonNullable<typeof query>["sort"],
  ) => {
    const kept = nextFilters?.length ? nextFilters : undefined;
    onDraftChange({
      ...draftDef,
      api: {
        ...draftDef.api,
        query: kept || nextSort ? { filters: kept, sort: nextSort } : undefined,
      },
    });
  };
  const patchFilter = (idx: number, patch: Partial<NonNullable<typeof filters>[number]>) =>
    commitQuery(filters.map((f, i) => (i === idx ? { ...f, ...patch } : f)), sort);
  const removeFilter = (idx: number) => commitQuery(filters.filter((_, i) => i !== idx), sort);
  const sortColumnsText = sort ? Object.entries(sort.columns).map(([k, v]) => `${k}=${v}`).join(", ") : "";
  const parseSortColumns = (text: string) => {
    const columns: Record<string, string> = {};
    for (const pair of splitCSV(text)) {
      const [key, ...rest] = pair.split("=");
      const k = key?.trim();
      const v = rest.join("=").trim();
      if (k && v) columns[k] = v;
    }
    return columns;
  };

  return (
    <Panel
      title={t("studioExt.limitsTitle")}
      action={componentPicker}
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
                    query:
                      e.target.value === "keyset" && query?.sort
                        ? { ...query, sort: undefined }
                        : draftDef.api.query,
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

        {sqlRead && <div className="border-t border-[var(--border-subtle)] pt-3">
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="text-xs font-semibold text-[var(--text-secondary)]">
              {t("studioExt.queryTitle")}
            </div>
            <button
              type="button"
              onClick={() =>
                commitQuery(
                  [...filters, { name: "", column: "", type: "STRING", operators: ["eq"] }],
                  sort,
                )
              }
              className="rounded-md border border-dashed border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              + {t("studioExt.queryAddFilter")}
            </button>
          </div>
          <p className="mb-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
            {t("studioExt.queryHint")}
          </p>
          {filters.length === 0 ? (
            <p className="rounded-md border border-dashed border-[var(--border-subtle)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
              {t("studioExt.queryEmpty")}
            </p>
          ) : (
            <div className="space-y-2">
              {filters.map((f, idx) => (
                <div
                  key={idx}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)]/40 p-2"
                >
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
                    <input
                      value={f.name}
                      onChange={(e) => patchFilter(idx, { name: e.target.value })}
                      placeholder={t("studioExt.queryFilterName")}
                      aria-label={t("studioExt.queryFilterName")}
                      className={`${inputCls} font-mono`}
                    />
                    <input
                      value={f.column}
                      onChange={(e) => patchFilter(idx, { column: e.target.value })}
                      placeholder={t("studioExt.queryFilterColumn")}
                      aria-label={t("studioExt.queryFilterColumn")}
                      className={`${inputCls} font-mono`}
                    />
                    <button
                      type="button"
                      onClick={() => removeFilter(idx)}
                      aria-label={t("studioExt.queryRemove")}
                      title={t("studioExt.queryRemove")}
                      className="grid h-8 w-8 place-items-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger-fg)]"
                    >
                      ×
                    </button>
                  </div>
                  <div className="mt-2 grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-2">
                    <select
                      value={f.type || "STRING"}
                      onChange={(e) => patchFilter(idx, { type: e.target.value })}
                      aria-label={t("studioExt.queryFilterType")}
                      className={selectCls}
                    >
                      {["STRING", "TEXT", "INTEGER", "NUMBER", "BOOLEAN", "DATE", "TIMESTAMP", "UUID", "JSON"].map((typ) => (
                        <option key={typ} value={typ}>{typ}</option>
                      ))}
                    </select>
                    <input
                      value={(f.operators || ["eq"]).join(", ")}
                      onChange={(e) =>
                        patchFilter(idx, {
                          operators: splitCSV(e.target.value).map((op) => op.toLowerCase()),
                        })
                      }
                      placeholder={t("studioExt.queryFilterOperators")}
                      aria-label={t("studioExt.queryFilterOperators")}
                      className={`${inputCls} font-mono`}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="mt-3">
            {sort ? (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)]/40 p-2">
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
                  <input
                    value={sort.param || "sort"}
                    disabled={sortLocked}
                    onChange={(e) => commitQuery(filters, { ...sort, param: e.target.value })}
                    placeholder={t("studioExt.querySortParam")}
                    aria-label={t("studioExt.querySortParam")}
                    className={`${inputCls} font-mono`}
                  />
                  <input
                    value={sort.default || ""}
                    disabled={sortLocked}
                    onChange={(e) => commitQuery(filters, { ...sort, default: e.target.value })}
                    placeholder={t("studioExt.querySortDefault")}
                    aria-label={t("studioExt.querySortDefault")}
                    className={`${inputCls} font-mono`}
                  />
                  <button
                    type="button"
                    onClick={() => commitQuery(filters, undefined)}
                    aria-label={t("studioExt.queryRemove")}
                    title={t("studioExt.queryRemove")}
                    className="grid h-8 w-8 place-items-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger-fg)]"
                  >
                    ×
                  </button>
                </div>
                <input
                  value={sortColumnsText}
                  disabled={sortLocked}
                  onChange={(e) => commitQuery(filters, { ...sort, columns: parseSortColumns(e.target.value) })}
                  placeholder="created=created_at, amount=amount"
                  aria-label={t("studioExt.querySortColumns")}
                  className={`${inputCls} mt-2 w-full font-mono`}
                />
                {sortLocked && (
                  <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                    {t("studioExt.querySortKeysetLocked")}
                  </p>
                )}
              </div>
            ) : sortLocked ? (
              <p className="rounded-md border border-dashed border-[var(--border-subtle)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
                {t("studioExt.querySortKeysetLocked")}
              </p>
            ) : (
              <button
                type="button"
                onClick={() => commitQuery(filters, { columns: { created_at: "created_at" }, default: "-created_at" })}
                className="rounded-md border border-dashed border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                + {t("studioExt.queryAddSort")}
              </button>
            )}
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
