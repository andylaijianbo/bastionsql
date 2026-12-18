import { useTranslation } from "react-i18next";
import { Plus, Table2, Trash2 } from "lucide-react";
import type { APIDefinitionPayload, ComponentRecord, FieldDef } from "../../api/client";
import { Badge, EmptyState, Panel, btnSecondaryCls, selectCls } from "../../components/ui";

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
  const duplicate = fields.some((field) => field.name.toLowerCase() === newFieldName.trim().toLowerCase());

  return (
    <Panel
      title={t("studio.fieldsTitle")}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value=""
            onChange={(e) => onApplyComponent(components.find((c) => c.id === e.target.value))}
            className={`${selectCls} max-w-[200px]`}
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
            aria-invalid={duplicate || undefined} aria-describedby={duplicate ? "duplicate-field" : undefined}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onAddField(); } }}
            onChange={(e) => onNewFieldNameChange(e.target.value)}
            placeholder={t("studio.fieldNamePlaceholder")}
            aria-label={t("studioExt.newFieldName")}
            className="w-36 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button type="button" disabled={!newFieldName.trim() || duplicate} onClick={onAddField} className={`${btnSecondaryCls} px-2.5`}>
            <Plus className="h-3 w-3" />
            {t("studio.addFieldBtn")}
          </button>
          {duplicate && <span id="duplicate-field" className="text-xs text-[var(--danger-fg)]">{t("interaction.duplicate")}</span>}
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
                <span className="break-all font-mono font-medium text-[var(--text-primary)]">{f.name}</span>
                <Badge tone="neutral">{f.type || "STRING"}</Badge>
              </div>
              <div className="flex items-center gap-2">
                {f.permission === "Masked" && (
                  <select
                    value={f.mask || "redact"}
                    onChange={(e) => onFieldChange(idx, { mask: e.target.value })}
                    aria-label={t("studioExt.maskRuleFor", { name: f.name })}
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
                  aria-label={t("studioExt.fieldPermissionFor", { name: f.name })}
                  className={selectCls}
                >
                  <option value="Allowed">Allowed</option>
                  <option value="Masked">Masked</option>
                  <option value="Denied">Denied</option>
                </select>
                <button
                  type="button"
                  title={t("studioExt.removeField")}
                  aria-label={t("studioExt.removeFieldNamed", { name: f.name })}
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
        <EmptyState
          icon={<Table2 className="h-5 w-5" />}
          title={t("common.noData")}
          description={t("studio.noFieldsHint")}
        />
      )}
    </Panel>
  );
}
