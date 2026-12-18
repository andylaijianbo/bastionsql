import { useTranslation } from "react-i18next";
import { FileCheck2, KeyRound } from "lucide-react";
import type { QueueTab } from "./types";
import { TabButton } from "../ui";

interface GovernanceQueueTabsProps {
  queueTab: QueueTab;
  candidateCount: number;
  pendingAccessCount: number;
  onQueueTabChange: (tab: QueueTab) => void;
}

export default function GovernanceQueueTabs({
  queueTab,
  candidateCount,
  pendingAccessCount,
  onQueueTabChange,
}: GovernanceQueueTabsProps) {
  const { t } = useTranslation();

  return (
    <div
      role="tablist"
      aria-label={t("governance.queueTypeLabel")}
      className="flex w-fit flex-wrap gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
    >
      <TabButton
        selected={queueTab === "candidates"}
        onClick={() => onQueueTabChange("candidates")}
      >
        <FileCheck2 className="h-3.5 w-3.5" />
        <span>{t("governance.tabCandidates")}</span>
        <span className="tabular-nums font-mono text-xs opacity-80">{candidateCount}</span>
      </TabButton>
      <TabButton
        selected={queueTab === "requests"}
        onClick={() => onQueueTabChange("requests")}
      >
        <KeyRound className="h-3.5 w-3.5" />
        <span>{t("governance.tabAccessRequests")}</span>
        {pendingAccessCount > 0 && (
          <span className="tabular-nums rounded-full bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-xs font-semibold text-[var(--warning-fg)]">
            {pendingAccessCount}
          </span>
        )}
      </TabButton>
    </div>
  );
}
