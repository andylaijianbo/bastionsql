import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import type { APIDefinitionPayload, ComponentRecord, FieldDef } from "../../api/client";
import { Badge, Panel, btnSecondaryCls, selectCls } from "../../components/ui";

export interface FieldsPanelProps {
  draftDef: APIDefinitionPayload;
  components: ComponentRecord[];
  newFieldName: string;
  onNewFieldNameChange: (name: string) => void;
  onAddField: () => void;
  onFieldChange: (idx: number, patch: Partial<FieldDef>) => void;
  onRemoveField: (idx: number) => void;
  onApplyComponent: (comp: ComponentRecord | undefined) => void;
}

export function FieldsPanel({
  draftDef,
  components,
  newFieldName,
  onNewFieldNameChange,
  onAddField,
  onFieldChange,
  onRemoveField,
  onApplyComponent,
}: FieldsPanelProps) {
  const { t } = useTranslation();
  const fields = draftDef.fields || [];

  return (
    <Panel
      title={t("studio.fieldsTitle")}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value=""
            onChange={(e) => onApplyComponent(components.find((c) => c.id === e.target.value))}
            className={selectCls}
            aria-label={t("studioExt.applyMaskComponent")}
          >
            <option value="">{t("studioExt.applyMaskComponent")}</option>
            {components
              .filter((c) => c.kind === "mask_profile")
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </select>
          <input
            value={newFieldName}
            onChange={(e) => onNewFieldNameChange(e.target.value)}
            placeholder={t("studio.fieldNamePlaceholder")}
            className="w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
          />
          <button type="button" onClick={onAddField} className={`${btnSecondaryCls} px-2 py-1 text-[11px]`}>
            <Plus className="h-3 w-3" />
            {t("studio.addFieldBtn")}
          </button>
        </div>
      }
    >
      {fields.length > 0 ? (
        <div className="space-y-2">
          {fields.map((f, idx) => (
            <div
              key={f.name}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs"
            >
              <div className="flex items-center gap-2">
                <span className="font-mono font-medium text-[var(--text-primary)]">{f.name}</span>
                <Badge tone="neutral">{f.type || "STRING"}</Badge>
              </div>
              <div className="flex items-center gap-2">
                {f.permission === "Masked" && (
                  <select
                    value={f.mask || "redact"}
                    onChange={(e) => onFieldChange(idx, { mask: e.target.value })}
                    aria-label={t("studio.maskTypePlaceholder")}
                    className={selectCls}
                  >
                    <option value="email">email</option>
                    <option value="phone">phone</option>
                    <option value="partial">partial</option>
                    <option value="hash">hash</option>
                    <option value="redact">redact</option>
                  </select>
                )}
                <select
                  value={f.permission}
                  onChange={(e) => onFieldChange(idx, { permission: e.target.value as FieldDef["permission"] })}
                  className={selectCls}
                >
                  <option value="Allowed">Allowed</option>
                  <option value="Masked">Masked</option>
                  <option value="Denied">Denied</option>
                </select>
                <button
                  type="button"
                  title={t("studioExt.removeField")}
                  onClick={() => onRemoveField(idx)}
                  className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger-fg)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-[var(--text-muted)]">{t("studio.noFieldsHint")}</p>
      )}
    </Panel>
  );
}
