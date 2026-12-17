import { useTranslation } from "react-i18next";
import { TabButton } from "../../components/ui";
import type { ContractTab } from "./types";

export interface ContractTabsProps {
  active: ContractTab;
  fieldCount: number;
  paramCount: number;
  releaseCount: number;
  onChange: (tab: ContractTab) => void;
}

export function ContractTabs({ active, fieldCount, paramCount, releaseCount, onChange }: ContractTabsProps) {
  const { t } = useTranslation();

  const tabs = [
    { id: "fields", label: `${t("studioExt.tabFields")} (${fieldCount})` },
    { id: "params", label: `${t("studioExt.tabParams")} (${paramCount})` },
    { id: "orchestration", label: t("studioExt.tabOrchestration") },
    { id: "releases", label: `${t("studioExt.tabReleases")} (${releaseCount})` },
  ] as const;

  return (
    <div
      role="tablist"
      aria-label={t("studio.contractSectionsLabel")}
      className="flex w-fit flex-wrap gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
    >
      {tabs.map((item) => (
        <TabButton
          key={item.id}
          selected={active === item.id}
          onClick={() => onChange(item.id)}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            active === item.id
              ? "bg-[var(--accent-soft)] text-[var(--accent-fg)]"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          {item.label}
        </TabButton>
      ))}
    </div>
  );
}
