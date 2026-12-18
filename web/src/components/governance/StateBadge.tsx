import { useTranslation } from "react-i18next";
import type { AccessRequestState, CandidateState } from "../../api/client";
import { Badge, type BadgeTone } from "../ui";

export default function StateBadge({ state }: { state: CandidateState | AccessRequestState }) {
  const { t } = useTranslation();
  const tone: BadgeTone =
    state === "ACTIVATED"
      ? "success"
      : state === "APPROVED"
      ? "accent"
      : state === "REJECTED"
      ? "danger"
      : "violet";
  return <Badge tone={tone}>{t(`governance.states.${state}`)}</Badge>;
}
