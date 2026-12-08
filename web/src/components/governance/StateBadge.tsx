import { Badge, type BadgeTone } from "../ui";

export default function StateBadge({ state }: { state: string }) {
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
