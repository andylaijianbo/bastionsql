import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import type { AccessBindingItem, APIListItem } from "../../api/client";
import { Badge, MethodBadge, inputCls, selectCls } from "../ui";

interface CatalogDirectoryRailProps {
  apis: APIListItem[];
  bindings: AccessBindingItem[];
  toolsets: string[];
  activeId: string;
  search: string;
  toolsetFilter: string;
  kindFilter: string;
  onSearchChange: (value: string) => void;
  onToolsetFilterChange: (value: string) => void;
  onKindFilterChange: (value: string) => void;
  onSelect: (id: string) => void;
}

export default function CatalogDirectoryRail({
  apis,
  bindings,
  toolsets,
  activeId,
  search,
  toolsetFilter,
  kindFilter,
  onSearchChange,
  onToolsetFilterChange,
  onKindFilterChange,
  onSelect,
}: CatalogDirectoryRailProps) {
  const { t } = useTranslation();

  return (
    <aside
      style={{ boxShadow: "var(--shadow-card)" }}
      className="flex h-fit flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          {t("nav.catalog")}
        </span>
        <Badge tone="neutral" className="tabular-nums">
          {`${apis.length} ${t("catalog.capabilitiesCount")}`}
        </Badge>
      </div>

      <div className="space-y-2.5 border-b border-[var(--border-subtle)] p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t("catalog.searchPlaceholder")}
            className={`${inputCls} py-1.5 pl-8`}
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <select value={toolsetFilter} onChange={(e) => onToolsetFilterChange(e.target.value)} className={selectCls}>
            <option value="ALL">{t("catalog.allToolsets")}</option>
            {toolsets.map((ts) => (
              <option key={ts} value={ts}>
                {ts}
              </option>
            ))}
          </select>
          <select value={kindFilter} onChange={(e) => onKindFilterChange(e.target.value)} className={selectCls}>
            <option value="ALL">{t("catalog.allKinds")}</option>
            <option value="sql-read">sql-read</option>
            <option value="sql-write">sql-write</option>
            <option value="http-upstream">http-upstream</option>
          </select>
        </div>
      </div>

      <div className="max-h-[68vh] space-y-1.5 overflow-y-auto p-2.5">
        {apis.map((item) => {
          const active = item.id === activeId;
          const boundCount = bindings.filter((b) => b.apiId === item.id).length;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelect(item.id)}
              className={`flex w-full flex-col rounded-lg border px-3 py-2.5 text-left transition ${
                active
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                  : "border-transparent hover:bg-[var(--bg-hover)]"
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
                <span className="tabular-nums shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                  v{item.activeReleaseNo}
                </span>
              </div>
              <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                /svc{item.definition?.api.path || `/${item.id}`}
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <MethodBadge method={item.definition?.api.method || "GET"} />
                  {item.definition?.api.toolset && <Badge tone="neutral">{item.definition.api.toolset}</Badge>}
                  {item.definition?.api.deprecated && <Badge tone="danger">{t("catalogExt.deprecatedBadge")}</Badge>}
                </div>
                <span className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                  {`${boundCount} ${t("catalog.boundConsumers")}`}
                </span>
              </div>
            </button>
          );
        })}
        {apis.length === 0 && (
          <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">{t("common.noData")}</div>
        )}
      </div>
    </aside>
  );
}
