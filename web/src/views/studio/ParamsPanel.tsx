import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import type { APIDefinitionPayload, ComponentRecord, ParamDef } from "../../api/client";
import { Panel, btnSecondaryCls, inputCls, selectCls } from "../../components/ui";

export interface ParamsPanelProps {
  draftDef: APIDefinitionPayload;
  components: ComponentRecord[];
  newParamName: string;
  onNewParamNameChange: (name: string) => void;
  onAddParam: () => void;
  onParamChange: (idx: number, patch: Partial<ParamDef>) => void;
  onRemoveParam: (idx: number) => void;
  onApplyComponent: (comp: ComponentRecord | undefined) => void;
}

export function ParamsPanel({
  draftDef,
  components,
  newParamName,
  onNewParamNameChange,
  onAddParam,
  onParamChange,
  onRemoveParam,
  onApplyComponent,
}: ParamsPanelProps) {
  const { t } = useTranslation();
  const params = draftDef.params || [];
  const duplicate = params.some((param) => param.name.toLowerCase() === newParamName.trim().toLowerCase());

  return (
    <Panel
      title={t("studioExt.tabParams")}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value=""
            onChange={(e) => onApplyComponent(components.find((c) => c.id === e.target.value))}
            className={selectCls}
            aria-label={t("studioExt.applyParamComponent")}
          >
            <option value="">{t("studioExt.applyParamComponent")}</option>
            {components
              .filter((c) => c.kind === "param_schema")
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </select>
          <input
            value={newParamName} aria-label={t("studioExt.paramNamePlaceholder")}
            aria-invalid={duplicate || undefined} aria-describedby={duplicate ? "duplicate-param" : undefined}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onAddParam(); } }}
            onChange={(e) => onNewParamNameChange(e.target.value)}
            placeholder={t("studioExt.paramNamePlaceholder")}
            className="w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
          />
          <button type="button" disabled={!newParamName.trim() || duplicate} onClick={onAddParam} className={`${btnSecondaryCls} px-2 py-1 text-xs`}>
            <Plus className="h-3 w-3" />
            {t("studioExt.addParamBtn")}
          </button>
          {duplicate && <span id="duplicate-param" className="text-xs text-[var(--danger-fg)]">{t("interaction.duplicate")}</span>}
        </div>
      }
    >
      {params.length > 0 ? (
        <div className="space-y-2">
          {params.map((p, idx) => (
            <div
              key={p.name}
              className="grid gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 text-xs grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))]"
            >
              <span className="self-center break-all font-mono font-semibold text-[var(--text-primary)]">:{p.name}</span>
              <select
                aria-label={t("interaction.paramType", { name: p.name })} value={p.type}
                onChange={(e) => onParamChange(idx, { type: e.target.value })}
                className={selectCls}
              >
                {["STRING", "INTEGER", "NUMBER", "BOOLEAN", "DATE", "TIMESTAMP", "UUID", "JSON"].map((tp) => (
                  <option key={tp} value={tp}>
                    {tp}
                  </option>
                ))}
              </select>
              <select
                aria-label={t("interaction.paramSource", { name: p.name })} value={p.source || "QUERY"}
                onChange={(e) => onParamChange(idx, { source: e.target.value })}
                className={selectCls}
              >
                {["QUERY", "PATH", "BODY", "HEADER"].map((sr) => (
                  <option key={sr} value={sr}>
                    {sr}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={Boolean(p.required)}
                  onChange={(e) => onParamChange(idx, { required: e.target.checked })}
                />
                {t("interaction.requiredParam")}
              </label>
              <input
                aria-label={t("interaction.paramEnum", { name: p.name })} value={(p.enum || []).join(",")}
                onChange={(e) => {
                  const arr = e.target.value
                    .split(",")
                    .map((v) => v.trim())
                    .filter(Boolean);
                  onParamChange(idx, { enum: arr.length ? arr : undefined });
                }}
                placeholder="enum: paid,pending,shipped"
                className={`${inputCls} py-1 font-mono text-xs`}
              />
              <button
                type="button"
                aria-label={t("interaction.removeParam", { name: p.name })} onClick={() => onRemoveParam(idx)}
                className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger-fg)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-[var(--text-muted)]">{t("studioExt.noParamsHint")}</p>
      )}
    </Panel>
  );
}
