import { useTranslation } from "react-i18next";
import { Badge } from "../ui";

/** Pass/fail outcome of an acceptance run, smoke call or batch item. */
export default function PassBadge({ passed }: { passed: boolean }) {
  const { t } = useTranslation();
  return <Badge tone={passed ? "success" : "danger"}>{t(passed ? "common.passed" : "common.failed")}</Badge>;
}
