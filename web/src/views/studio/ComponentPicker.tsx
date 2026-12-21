import { useTranslation } from "react-i18next";
import type { ComponentKind, ComponentRecord } from "../../api/client";
import { selectCls } from "../../components/ui";

const labels = {
  mask_profile: "studioExt.applyMaskComponent",
  param_schema: "studioExt.applyParamComponent",
  row_scope: "studioExt.applyRowScopeComponent",
  guardrail_profile: "studioExt.applyGuardrailComponent",
} as const satisfies Record<ComponentKind, string>;

interface ComponentPickerProps {
  kind: ComponentKind;
  components: ComponentRecord[];
  onApply: (component: ComponentRecord) => void;
}

export function ComponentPicker({ kind, components, onApply }: ComponentPickerProps) {
  const { t } = useTranslation();
  const label = t(labels[kind]);
  const options = components.filter((item) => item.kind === kind);
  return (
    <select
      value=""
      aria-label={label}
      className={kind === "mask_profile" ? `${selectCls} max-w-[200px]` : selectCls}
      onChange={(event) => {
        const selected = options.find((item) => item.id === event.target.value);
        if (selected) onApply(selected);
      }}
    >
      <option value="">{label}</option>
      {options.map((item) => (
        <option key={item.id} value={item.id}>{item.name}</option>
      ))}
    </select>
  );
}
