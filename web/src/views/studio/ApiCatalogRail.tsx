import { Plus, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { APIListItem } from "../../api/client";
import { MethodBadge, inputCls } from "../../components/ui";

export interface ApiCatalogRailProps {
  apis: APIListItem[];
  activeId: string;
  filter: string;
  emptyMessage: string;
  onFilterChange: (value: string) => void;
  onSelect: (id: string) => void;
  onNewDraft: () => void;
}

export function ApiCatalogRail({ apis, activeId, filter, emptyMessage, onFilterChange, onSelect, onNewDraft }: ApiCatalogRailProps) {
  const { t } = useTranslation();

  return (
    <aside
      style={{ boxShadow: "var(--shadow-card)" }}
      className="flex h-fit flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          {t("studio.catalogTitle")}
        </span>
        <button
          type="button"
          onClick={onNewDraft}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
        >
          <Plus className="h-3 w-3" />
          {t("studio.newApiBtn")}
        </button>
      </div>

      <div className="border-b border-[var(--border-subtle)] p-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={filter}
            aria-label={t("studio.searchApis")}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder={t("studio.searchApis")}
            className={`${inputCls} py-1.5 pl-8`}
          />
        </div>
      </div>

      <div className="max-h-[68vh] space-y-1 overflow-y-auto p-2">
        {apis.map((item) => {
          const active = item.id === activeId;
          return (
            <button
              key={item.id}
              aria-pressed={active}
              type="button"
              onClick={() => onSelect(item.id)}
              className={`flex w-full flex-col rounded-lg px-3 py-2.5 text-left transition ${
                active
                  ? "bg-[var(--accent-soft)] ring-1 ring-inset ring-[var(--accent-border)]"
                  : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`truncate text-xs font-semibold ${
                    active ? "text-[var(--accent-fg)]" : "text-[var(--text-primary)]"
                  }`}
                >
                  {item.name || item.id}
                </span>
                <span className="tabular-nums shrink-0 font-mono text-xs text-[var(--text-muted)]">
                  v{item.activeReleaseNo}
                </span>
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <MethodBadge method={item.definition?.api.method || "GET"} />
                <span className="truncate font-mono text-xs text-[var(--text-muted)]">
                  {item.definition?.api.kind || "sql-read"}
                </span>
              </div>
            </button>
          );
        })}
        {apis.length === 0 && (
          <p role="status" className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">{emptyMessage}</p>
        )}
      </div>
    </aside>
  );
}
