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
    { id: "fields", label: t("studioExt.tabFields", { count: fieldCount }) },
    { id: "params", label: t("studioExt.tabParams", { count: paramCount }) },
    { id: "orchestration", label: t("studioExt.tabOrchestration") },
    { id: "releases", label: t("studioExt.tabReleases", { count: releaseCount }) },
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
          variant="accentFlat"
        >
          {item.label}
        </TabButton>
      ))}
    </div>
  );
}
