import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import { inputCls } from "../ui";
import type { FilterState, QueueTab } from "./types";

const FILTER_STATES: FilterState[] = ["ALL", "PROPOSED", "APPROVED", "ACTIVATED", "REJECTED"];

interface GovernanceFilterBarProps {
  queueTab: QueueTab;
  stateFilter: FilterState;
  counts: Record<FilterState, number>;
  search: string;
  onStateFilterChange: (state: FilterState) => void;
  onSearchChange: (value: string) => void;
}

export default function GovernanceFilterBar({
  queueTab,
  stateFilter,
  counts,
  search,
  onStateFilterChange,
  onSearchChange,
}: GovernanceFilterBarProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      {queueTab === "candidates" ? (
        <div
          role="tablist"
          aria-label={t("governance.candidateStateFilter")}
          className="flex flex-wrap gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
        >
          {FILTER_STATES.map((state) => {
            const active = stateFilter === state;
            return (
              <button
                key={state}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onStateFilterChange(state)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{state === "ALL" ? t("common.all") : state}</span>
                <span className="tabular-nums font-mono text-[10px] opacity-75">{counts[state]}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div />
      )}

      <div className="relative w-full sm:w-72">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
        <input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={
            queueTab === "candidates"
              ? t("governance.searchPlaceholder")
              : t("governance.searchAccessPlaceholder")
          }
          className={`${inputCls} pl-8`}
        />
      </div>
    </div>
  );
}
