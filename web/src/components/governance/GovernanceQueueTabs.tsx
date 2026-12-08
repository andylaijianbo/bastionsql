import { useTranslation } from "react-i18next";
import { FileCheck2, KeyRound } from "lucide-react";
import type { QueueTab } from "./types";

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

  const tabClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
      active
        ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    }`;

  return (
    <div
      role="tablist"
      aria-label={t("governance.queueTypeLabel")}
      className="flex w-fit flex-wrap gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
    >
      <button
        type="button"
        role="tab"
        aria-selected={queueTab === "candidates"}
        onClick={() => onQueueTabChange("candidates")}
        className={tabClass(queueTab === "candidates")}
      >
        <FileCheck2 className="h-3.5 w-3.5" />
        <span>{t("governance.tabCandidates")}</span>
        <span className="tabular-nums font-mono text-[10px] opacity-80">{candidateCount}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={queueTab === "requests"}
        onClick={() => onQueueTabChange("requests")}
        className={tabClass(queueTab === "requests")}
      >
        <KeyRound className="h-3.5 w-3.5" />
        <span>{t("governance.tabAccessRequests")}</span>
        {pendingAccessCount > 0 && (
          <span className="tabular-nums rounded-full bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--warning-fg)]">
            {pendingAccessCount}
          </span>
        )}
      </button>
    </div>
  );
}
