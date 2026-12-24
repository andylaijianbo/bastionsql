import { useTranslation } from "react-i18next";
import { releaseEnvironments, type ReleaseEnvironment } from "../api/client";
import { selectCls } from "./ui";

export function EnvironmentOptions({ only = releaseEnvironments }: { only?: readonly ReleaseEnvironment[] }) {
  return <>{only.map((env) => <option key={env} value={env}>{env}</option>)}</>;
}

export default function EnvironmentSelect({ value, onChange }: {
  value: ReleaseEnvironment;
  onChange: (env: ReleaseEnvironment) => void;
}) {
  const { t } = useTranslation();
  return (
    <label className="inline-flex max-w-full items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
      {t("common.environment")}
      <select value={value} onChange={(e) => onChange(e.target.value as ReleaseEnvironment)} className={`${selectCls} max-w-full`}>
        <EnvironmentOptions />
      </select>
    </label>
  );
}
