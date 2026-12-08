import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload } from "../../api/client";
import SqlEditor from "../../components/SqlEditor";
import { Badge, Panel, inputCls } from "../../components/ui";
import type { ThemeMode } from "../../theme";

export interface SqlPanelProps {
  draftDef: APIDefinitionPayload;
  theme: ThemeMode;
  dialect: string;
  paramsInput: string;
  onSqlChange: (sql: string) => void;
  onParamsInputChange: (value: string) => void;
  jsonValid: boolean;
}

export function SqlPanel({
  draftDef,
  theme,
  dialect,
  paramsInput,
  onSqlChange,
  onParamsInputChange,
  jsonValid,
}: SqlPanelProps) {
  const { t } = useTranslation();

  return (
    <Panel
      title={t("studio.sqlLabel")}
      action={
        <div className="flex items-center gap-2">
          <Badge tone="neutral">{dialect}</Badge>
          <Badge tone="accent">{draftDef.api.dataSource || "unassigned"}</Badge>
        </div>
      }
    >
      <div className="space-y-3">
        <SqlEditor
          value={draftDef.sql || ""}
          onChange={onSqlChange}
          dialect={dialect}
          theme={theme}
        />
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={paramsInput}
            onChange={(e) => onParamsInputChange(e.target.value)}
            placeholder={t("studio.debugPlaceholderParams")}
            className={`${inputCls} flex-1 font-mono`}
          />
          <Badge tone={jsonValid ? "success" : "danger"}>
            {jsonValid ? t("studio.validJson") : t("studio.invalidJson")}
          </Badge>
        </div>
      </div>
    </Panel>
  );
}
