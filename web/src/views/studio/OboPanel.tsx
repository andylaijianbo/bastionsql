import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload } from "../../api/client";
import { Panel, inputCls } from "../../components/ui";
import type { DraftUpdater } from "./types";

export interface OboPanelProps {
  draftDef: APIDefinitionPayload;
  componentPicker: ReactNode;
  onDraftChange: DraftUpdater;
}

type AgenticConfig = NonNullable<APIDefinitionPayload["api"]["agentic"]>;

export function OboPanel({ draftDef, componentPicker, onDraftChange }: OboPanelProps) {
  const { t } = useTranslation();
  const agentic = draftDef.api.agentic;

  const updateAgentic = (next: AgenticConfig) => {
    onDraftChange({ ...draftDef, api: { ...draftDef.api, agentic: next } });
  };

  return (
    <Panel
      title={t("studioExt.oboTitle")}
      action={componentPicker}
    >
      <div className="space-y-3 text-xs">
        <label className="flex items-center gap-2 text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={Boolean(agentic?.oboEnabled)}
            onChange={(e) =>
              updateAgentic({
                oboEnabled: e.target.checked,
                oboRequired: Boolean(agentic?.oboRequired && e.target.checked),
                rowScope: agentic?.rowScope,
              })
            }
          />
          {t("studioExt.oboEnabled")}
        </label>
        <label className="flex items-center gap-2 text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={Boolean(agentic?.oboRequired)}
            onChange={(e) =>
              updateAgentic({
                oboEnabled: e.target.checked || Boolean(agentic?.oboEnabled),
                oboRequired: e.target.checked,
                rowScope: agentic?.rowScope,
              })
            }
          />
          {t("studioExt.oboRequired")}
        </label>
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">{t("studioExt.regionColumn")}</label>
            <input
              value={agentic?.rowScope?.regionColumn || ""}
              onChange={(e) =>
                updateAgentic({
                  oboEnabled: Boolean(agentic?.oboEnabled),
                  oboRequired: Boolean(agentic?.oboRequired),
                  rowScope: {
                    ...agentic?.rowScope,
                    regionColumn: e.target.value || undefined,
                  },
                })
              }
              placeholder="region"
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">{t("studioExt.deptColumn")}</label>
            <input
              value={agentic?.rowScope?.departmentColumn || ""}
              onChange={(e) =>
                updateAgentic({
                  oboEnabled: Boolean(agentic?.oboEnabled),
                  oboRequired: Boolean(agentic?.oboRequired),
                  rowScope: {
                    ...agentic?.rowScope,
                    departmentColumn: e.target.value || undefined,
                  },
                })
              }
              placeholder="department"
              className={`${inputCls} font-mono`}
            />
          </div>
        </div>
      </div>
    </Panel>
  );
}
