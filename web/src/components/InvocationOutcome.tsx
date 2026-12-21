import { useTranslation } from "react-i18next";
import { Badge } from "./ui";

export function normalizeOutcome(outcome: string) {
  return outcome === "denied" ? "deny" : outcome;
}

export default function InvocationOutcome({ outcome }: { outcome: string }) {
  const { t } = useTranslation();
  const key = normalizeOutcome(outcome);
  const tone = key === "allow" ? "success" : key === "deny" ? "warning" : "danger";
  const label = key === "allow" || key === "deny" || key === "error" ? t(`common.outcomes.${key}`) : outcome;
  return <Badge tone={tone}>{label}</Badge>;
}
