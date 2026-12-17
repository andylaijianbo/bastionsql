import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload, ComponentRecord } from "../../api/client";
import { Panel, inputCls, selectCls } from "../../components/ui";

export interface OboPanelProps {
  draftDef: APIDefinitionPayload;
  components: ComponentRecord[];
  onApplyComponent: (comp: ComponentRecord | undefined) => void;
  onDraftChange: (next: APIDefinitionPayload) => void;
}

type AgenticConfig = NonNullable<APIDefinitionPayload["api"]["agentic"]>;

export function OboPanel({ draftDef, components, onApplyComponent, onDraftChange }: OboPanelProps) {
  const { t } = useTranslation();
  const agentic = draftDef.api.agentic;

  const updateAgentic = (next: AgenticConfig) => {
    onDraftChange({ ...draftDef, api: { ...draftDef.api, agentic: next } });
  };

  return (
    <Panel
      title={t("studioExt.oboTitle")}
      action={
        <select
          value=""
          aria-label={t("studioExt.applyRowScopeComponent")}
          onChange={(e) => onApplyComponent(components.find((c) => c.id === e.target.value))}
          className={selectCls}
        >
          <option value="">{t("studioExt.applyRowScopeComponent")}</option>
          {components
            .filter((c) => c.kind === "row_scope")
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      }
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
