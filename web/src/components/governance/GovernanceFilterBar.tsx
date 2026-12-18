import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import { inputCls, selectCls } from "../ui";
import { candidateStates } from "../../api/client";
import type { FilterState, QueueTab } from "./types";

const FILTER_STATES: FilterState[] = ["ALL", ...candidateStates];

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
  const searchPlaceholder =
    queueTab === "candidates"
      ? t("governance.searchPlaceholder")
      : t("governance.searchAccessPlaceholder");

  return (
    <div className="flex flex-wrap items-center gap-2">
      {queueTab === "candidates" && (
        <select
          aria-label={t("governance.candidateStateFilter")}
          value={stateFilter}
          onChange={(e) => onStateFilterChange(e.target.value as FilterState)}
          className={selectCls}
        >
          {FILTER_STATES.map((state) => {
            const label = state === "ALL" ? t("governance.allStates") : t(`governance.states.${state}`);
            return (
              <option key={state} value={state}>
                {t("governance.counted", { label, count: counts[state] })}
              </option>
            );
          })}
        </select>
      )}

      <div className="relative w-full sm:w-64">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
        <input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className={`${inputCls} pl-8`}
        />
      </div>
    </div>
  );
}
