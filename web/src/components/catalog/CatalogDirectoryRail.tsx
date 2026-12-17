import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Search } from "lucide-react";
import type { AccessBindingItem, PublishedAPIItem } from "../../api/client";
import { Badge, MethodBadge, inputCls, selectCls } from "../ui";

export interface CatalogFilters {
  search: string;
  toolset: string;
  kind: string;
  owner: string;
  businessDomain: string;
  boundOnly: boolean;
}

export const emptyCatalogFilters: CatalogFilters = {
  search: "", toolset: "", kind: "", owner: "", businessDomain: "", boundOnly: false,
};

interface CatalogDirectoryRailProps {
  resultsRef: RefObject<HTMLDivElement | null>;
  loading: boolean;
  failed: boolean;
  advanced: boolean;
  onAdvancedChange: (value: boolean) => void;
  onClear: () => void;
  apis: PublishedAPIItem[];
  filters: CatalogFilters;
  onFilterChange: (patch: Partial<CatalogFilters>) => void;
  canReadBindings: boolean;
  bindings?: AccessBindingItem[];
  toolsets: string[];
  owners: string[];
  domains: string[];
  activeId: string;
  onSelect: (id: string) => void;
}

export default function CatalogDirectoryRail({
  resultsRef,
  apis,
  loading,
  failed,
  advanced,
  onAdvancedChange,
  onClear,
  bindings,
  canReadBindings,
  filters,
  onFilterChange,
  toolsets,
  owners,
  domains,
  activeId,
  onSelect,
}: CatalogDirectoryRailProps) {
  const { t } = useTranslation();
  const selectors = [
    { key: "toolset", label: t("catalog.allToolsets"), options: toolsets },
    { key: "kind", label: t("catalog.allKinds"), options: ["sql-read", "sql-write", "http-upstream", "python-transform", "workflow"] },
    { key: "owner", label: t("workbench.allOwners"), options: owners },
    { key: "businessDomain", label: t("workbench.allDomains"), options: domains },
  ] as const;

  const activeFilters = selectors.filter(({ key }) => filters[key]).length + Number(filters.boundOnly);
  const filtered = Boolean(filters.search || activeFilters);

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
          {loading || failed ? "—" : `${apis.length} ${t("catalog.capabilitiesCount")}`}
        </Badge>
      </div>

      <div className="space-y-2.5 border-b border-[var(--border-subtle)] p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={filters.search}
            onChange={(e) => onFilterChange({ search: e.target.value })}
            aria-label={t("catalog.searchPlaceholder")}
            placeholder={t("catalog.searchPlaceholder")}
            className={`${inputCls} py-1.5 pl-8`}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <button type="button" aria-expanded={advanced} aria-controls="catalog-advanced-filters"
            onClick={() => onAdvancedChange(!advanced)} className="inline-flex items-center gap-1 rounded py-1 font-medium text-[var(--text-secondary)]">
            <ChevronDown aria-hidden="true" className={advanced ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
            {t(activeFilters ? "interaction.filtersCount" : "interaction.moreFilters", { count: activeFilters })}
          </button>
          {filtered && <button type="button" onClick={onClear} className="rounded py-1 text-[var(--accent-fg)]">{t("interaction.clearFilters")}</button>}
        </div>
        <div id="catalog-advanced-filters" hidden={!advanced} className="space-y-2">
        <div className="grid grid-cols-2 gap-2">
          {selectors.map(({ key, label, options }) => (options.length > 0 || filters[key]) && (
            <select key={key} aria-label={label} value={filters[key]} className={`${selectCls} min-w-0`}
              onChange={(e) => onFilterChange({ [key]: e.target.value })}>
              <option value="">{label}</option>
              {[...new Set([...options, filters[key]].filter(Boolean))].map((value) => <option key={value}>{value}</option>)}
            </select>
          ))}
        </div>
        {canReadBindings && (
          <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <input type="checkbox" checked={filters.boundOnly} onChange={(e) => onFilterChange({ boundOnly: e.target.checked })} />
            {t("workbench.hasGrants")}
          </label>
        )}
        </div>
      </div>

      <div ref={resultsRef} aria-busy={loading} className="max-h-[68vh] space-y-1.5 overflow-y-auto p-2.5">
        {apis.map((item) => {
          const active = item.id === activeId;
          const boundCount = bindings?.filter((b) => b.apiId === item.id).length;
          return (
            <button
              key={item.id}
              aria-pressed={active}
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
                <span className="tabular-nums shrink-0 font-mono text-xs text-[var(--text-muted)]">
                  v{item.activeReleaseNo}
                </span>
              </div>
              <div className="mt-1 truncate font-mono text-xs text-[var(--text-muted)]">
                /svc{item.contract.api.path}
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <MethodBadge method={item.contract.api.method} />
                  {item.contract.api.toolset && <Badge tone="neutral">{item.contract.api.toolset}</Badge>}
                  {item.contract.api.deprecated && <Badge tone="danger">{t("catalogExt.deprecatedBadge")}</Badge>}
                </div>
                {canReadBindings && boundCount !== undefined && <span className="tabular-nums font-mono text-xs text-[var(--text-muted)]">
                  {t(boundCount ? "apps.active" : "workbench.unbound")}
                </span>}
              </div>
            </button>
          );
        })}
        {!apis.length && !failed && (
          <p role="status" className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
            {t(loading ? "common.loading" : filtered ? "interaction.noFilterResults" : "interaction.noPublishedYet")}
          </p>
        )}
      </div>
    </aside>
  );
}
