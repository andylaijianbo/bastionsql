import { useTranslation } from "react-i18next";
import type { AccessBindingItem, PublishedAPIItem } from "../api/client";
import { useBindingPreview } from "../hooks/useBindingPreview";
import { Badge } from "./ui";

/** Fields one grant exposes; loads the preview for that grant when shown. */
export default function GrantedFields({ release, binding }: { release: PublishedAPIItem; binding: AccessBindingItem }) {
  const { t } = useTranslation();
  const preview = useBindingPreview(release, binding.allowedFields || []);
  if (!preview.scope) return <p>{t(preview.error ? "workbench.previewError" : "workbench.previewLoading")}</p>;
  return <div className="flex flex-wrap gap-2">{preview.scope.fields.length
    ? preview.scope.fields.map((f) => <Badge key={f.name} tone={f.permission === "Masked" ? "warning" : "neutral"}>
        {f.name}{f.permission === "Masked" && <> · {t("workbench.maskedField", { mask: f.mask || "" })}</>}
      </Badge>)
    : t(preview.scope.explicitFields ? "workbench.noVisibleFields" : "workbench.dynamicFields")}</div>;
}
