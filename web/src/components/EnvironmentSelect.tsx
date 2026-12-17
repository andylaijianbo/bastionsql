import { useTranslation } from "react-i18next";
import type { ReleaseEnvironment } from "../api/client";
import { selectCls } from "./ui";

export default function EnvironmentSelect({ value, onChange }: {
  value: ReleaseEnvironment;
  onChange: (env: ReleaseEnvironment) => void;
}) {
  const { t } = useTranslation();
  return (
    <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
      {t("common.environment")}
      <select value={value} onChange={(e) => onChange(e.target.value as ReleaseEnvironment)} className={selectCls}>
        <option value="dev">dev</option>
        <option value="test">test</option>
        <option value="prod">prod</option>
      </select>
    </label>
  );
}
