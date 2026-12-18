import { useTranslation } from "react-i18next";
import { TabButton } from "../ui";
import type { GovernanceTab } from "./types";

interface GovernanceTabsProps {
  tab: GovernanceTab;
  candidateCount: number;
  pendingAccessCount: number;
  canReviewBatches: boolean;
  canReviewGrants: boolean;
  onTabChange: (tab: GovernanceTab) => void;
}

const tabLayout = "inline-flex items-center gap-1.5";

export default function GovernanceTabs({
  tab,
  candidateCount,
  pendingAccessCount,
  canReviewBatches,
  canReviewGrants,
  onTabChange,
}: GovernanceTabsProps) {
  const { t } = useTranslation();
  return (
    <div
      role="tablist"
      aria-label={t("governance.tabsLabel")}
      className="inline-flex flex-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1"
    >
      <TabButton
        variant="segmented"
        size="smWide"
        className={tabLayout}
        selected={tab === "candidates"}
        onClick={() => onTabChange("candidates")}
      >
        <span>{t("governance.tabCandidates")}</span>
        <span className="tabular-nums font-mono text-xs opacity-70">{candidateCount}</span>
      </TabButton>
      <TabButton
        variant="segmented"
        size="smWide"
        className={tabLayout}
        selected={tab === "requests"}
        onClick={() => onTabChange("requests")}
      >
        <span>{t("governance.tabAccessRequests")}</span>
        {pendingAccessCount > 0 && (
          <span className="tabular-nums rounded-full bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-xs font-semibold text-[var(--warning-fg)]">
            {pendingAccessCount}
          </span>
        )}
      </TabButton>
      {canReviewBatches && (
        <TabButton
          variant="segmented"
          size="smWide"
          selected={tab === "batches"}
          onClick={() => onTabChange("batches")}
        >
          {t("governance.tabBatches")}
        </TabButton>
      )}
      {canReviewGrants && (
        <TabButton
          variant="segmented"
          size="smWide"
          selected={tab === "reviews"}
          onClick={() => onTabChange("reviews")}
        >
          {t("governance.tabReviews")}
        </TabButton>
      )}
    </div>
  );
}
