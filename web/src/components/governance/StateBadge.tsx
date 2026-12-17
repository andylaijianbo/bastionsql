import type { AccessRequestState, CandidateState } from "../../api/client";
import { Badge, type BadgeTone } from "../ui";

export default function StateBadge({ state }: { state: CandidateState | AccessRequestState }) {
  const tone: BadgeTone =
    state === "ACTIVATED"
      ? "success"
      : state === "APPROVED"
      ? "accent"
      : state === "REJECTED"
      ? "danger"
      : "violet";
  return <Badge tone={tone}>{state}</Badge>;
}
