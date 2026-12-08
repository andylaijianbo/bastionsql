import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { AccessBindingItem, APIListItem, ConsumerItem } from "../../api/client";
import { Badge, Panel, btnPrimaryCls, inputCls, selectCls } from "../ui";

interface BindingsPanelProps {
  consumers: ConsumerItem[];
  apis: APIListItem[];
  bindings: AccessBindingItem[];
  consumerId: string;
  apiId: string;
  fields: string;
  onConsumerChange: (value: string) => void;
  onApiChange: (value: string) => void;
  onFieldsChange: (value: string) => void;
  onSave: (event: FormEvent) => void;
  onRevoke: (bindingId: string) => void;
}

export default function BindingsPanel({
  consumers,
  apis,
  bindings,
  consumerId,
  apiId,
  fields,
  onConsumerChange,
  onApiChange,
  onFieldsChange,
  onSave,
  onRevoke,
}: BindingsPanelProps) {
  const { t } = useTranslation();

  return (
    <Panel title={t("consumers.bindingsTitle")}>
      <form onSubmit={onSave} className="mb-4 grid gap-2 sm:grid-cols-3">
        <select value={consumerId} onChange={(e) => onConsumerChange(e.target.value)} className={selectCls}>
          {consumers.map((consumer) => (
            <option key={consumer.id} value={consumer.id}>
              {consumer.id}
            </option>
          ))}
        </select>
        <select value={apiId} onChange={(e) => onApiChange(e.target.value)} className={selectCls}>
          {apis.map((api) => (
            <option key={api.id} value={api.id}>
              {api.id}
            </option>
          ))}
        </select>
        <button type="submit" className={btnPrimaryCls}>
          {t("common.save")}
        </button>
        <input
          value={fields}
          onChange={(e) => onFieldsChange(e.target.value)}
          placeholder="allowedFields (csv, blank = API default)"
          className={`${inputCls} font-mono sm:col-span-3`}
        />
      </form>

      <div className="max-h-56 space-y-1.5 overflow-y-auto font-mono text-[11px]">
        {bindings.map((binding) => (
          <div
            key={binding.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
          >
            <div className="min-w-0">
              <span className="font-semibold text-[var(--text-primary)]">{binding.consumerId}</span>
              <span className="mx-1.5 text-[var(--text-muted)]">-&gt;</span>
              <span className="text-[var(--accent-fg)]">{binding.apiId}</span>
              <span className="ml-1.5 text-[var(--text-muted)]">({binding.environment})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[var(--text-muted)]">
                {binding.allowedFields?.length ? binding.allowedFields.join(", ") : t("consumers.defaultFields")}
              </span>
              <Badge tone="neutral">{binding.rateLimitPerMin}/min</Badge>
              {binding.revokedAt ? (
                <Badge tone="danger">{t("consumersExt.revoked")}</Badge>
              ) : (
                <button
                  type="button"
                  onClick={() => onRevoke(binding.id)}
                  className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--danger-fg)]"
                >
                  {t("consumersExt.revokeBinding")}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </Panel>
  );
}
