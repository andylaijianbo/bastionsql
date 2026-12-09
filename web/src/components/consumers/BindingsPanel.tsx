import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link2 } from "lucide-react";
import type { AccessBindingItem, APIListItem, ConsumerItem } from "../../api/client";
import { Badge, EmptyState, Panel, btnDangerSmCls, btnPrimaryCls, fieldLabelCls, inputCls, selectCls } from "../ui";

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
      <form onSubmit={onSave} className="mb-4 space-y-2.5">
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <label htmlFor="binding-consumer" className={fieldLabelCls}>{t("consumers.bindingConsumerLabel")}</label>
            <select id="binding-consumer" value={consumerId} onChange={(e) => onConsumerChange(e.target.value)} className={`${selectCls} w-full`}>
              {consumers.map((consumer) => (
                <option key={consumer.id} value={consumer.id}>
                  {consumer.id}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="binding-api" className={fieldLabelCls}>{t("consumers.bindingApiLabel")}</label>
            <select id="binding-api" value={apiId} onChange={(e) => onApiChange(e.target.value)} className={`${selectCls} w-full`}>
              {apis.map((api) => (
                <option key={api.id} value={api.id}>
                  {api.id}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
          <div>
            <label htmlFor="binding-fields" className={fieldLabelCls}>{t("consumers.bindingFieldsLabel")}</label>
            <input
              id="binding-fields"
              value={fields}
              onChange={(e) => onFieldsChange(e.target.value)}
              placeholder={t("consumers.allowedFieldsPlaceholder")}
              className={`${inputCls} font-mono`}
            />
          </div>
          <button type="submit" className={`${btnPrimaryCls} h-[34px]`}>
            {t("common.save")}
          </button>
        </div>
      </form>

      {bindings.length > 0 ? (
        <div className="max-h-56 space-y-1.5 overflow-y-auto font-mono text-xs">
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
                  className={btnDangerSmCls}
                >
                  {t("consumersExt.revokeBinding")}
                </button>
              )}
            </div>
          </div>
          ))}
        </div>
      ) : (
        <EmptyState icon={<Link2 className="h-5 w-5" />} title={t("common.noData")} />
      )}
    </Panel>
  );
}
