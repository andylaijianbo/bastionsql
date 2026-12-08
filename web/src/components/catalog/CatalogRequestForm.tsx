import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Lock, Send, Terminal } from "lucide-react";
import type { ConsumerItem, FieldDef } from "../../api/client";
import { Badge, CopyButton, Panel, btnPrimaryCls, btnSecondaryCls, inputCls, selectCls } from "../ui";

interface CatalogRequestFormProps {
  consumers: ConsumerItem[];
  fields: FieldDef[];
  environment: "prod" | "dev" | "test";
  consumerId: string;
  rateLimit: number;
  selectedFields: string[];
  reason: string;
  cliSnippet: string;
  submitting: boolean;
  onConsumerChange: (value: string) => void;
  onRateLimitChange: (value: number) => void;
  onToggleField: (name: string) => void;
  onReasonChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
}

export default function CatalogRequestForm({
  consumers,
  fields,
  environment,
  consumerId,
  rateLimit,
  selectedFields,
  reason,
  cliSnippet,
  submitting,
  onConsumerChange,
  onRateLimitChange,
  onToggleField,
  onReasonChange,
  onSubmit,
  onCancel,
}: CatalogRequestFormProps) {
  const { t } = useTranslation();

  return (
    <Panel title={t("catalog.requestFormTitle")}>
      <form onSubmit={onSubmit} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("catalog.consumerSelect")}
            </label>
            <select
              value={consumerId}
              onChange={(e) => onConsumerChange(e.target.value)}
              className={`${selectCls} w-full`}
              required
            >
              {consumers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.id})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("common.environment")}
            </label>
            <input value={environment} disabled className={`${inputCls} font-mono opacity-80`} />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("catalog.rateLimitInput")}
            </label>
            <input
              type="number"
              min={1}
              max={10000}
              value={rateLimit}
              onChange={(e) => onRateLimitChange(Number(e.target.value) || 120)}
              className={`${inputCls} tabular-nums font-mono`}
            />
          </div>
        </div>

        {fields.length > 0 && (
          <div>
            <label className="mb-1.5 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("catalog.fieldsScopeLabel")}
            </label>
            <div className="flex flex-wrap gap-2">
              {fields.map((field) => {
                const isDenied = field.permission === "Denied";
                const checked = selectedFields.includes(field.name);
                return (
                  <label
                    key={field.name}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs transition ${
                      isDenied
                        ? "cursor-not-allowed border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-muted)] opacity-60"
                        : checked
                        ? "cursor-pointer border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]"
                        : "cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      disabled={isDenied}
                      checked={checked}
                      onChange={() => onToggleField(field.name)}
                      className="accent-[var(--accent)]"
                    />
                    <span>{field.name}</span>
                    {field.permission === "Masked" && <Badge tone="warning">{field.mask || "masked"}</Badge>}
                    {isDenied && <Lock className="h-3 w-3 text-[var(--danger-fg)]" />}
                  </label>
                );
              })}
            </div>
          </div>
        )}

        <div>
          <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("catalog.reasonLabel")}
          </label>
          <input
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder={t("catalog.reasonPlaceholder")}
            required
            className={inputCls}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
            <code className="truncate font-mono text-[11px] text-[var(--text-secondary)]">{cliSnippet}</code>
            <CopyButton value={cliSnippet} label={t("common.copy")} copiedLabel={t("common.copied")} />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onCancel} className={btnSecondaryCls}>
              {t("common.cancel")}
            </button>
            <button type="submit" disabled={submitting} className={btnPrimaryCls}>
              <Send className="h-3.5 w-3.5" />
              {t("catalog.submitRequestBtn")}
            </button>
          </div>
        </div>
      </form>
    </Panel>
  );
}
