import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Send, Terminal } from "lucide-react";
import type { PublishedAPIItem, ReleaseEnvironment } from "../../api/client";
import { BindingFieldScope } from "../BindingFieldScope";
import { useBindingPreview } from "../../hooks/useBindingPreview";
import { CopyButton, Panel, btnPrimaryCls, btnSecondaryCls, inputCls } from "../ui";

interface CatalogRequestFormProps {
  release: PublishedAPIItem;
  environment: ReleaseEnvironment;
  consumerId: string;
  rateLimit: number;
  selectedFields: string[];
  reason: string;
  cliSnippet: string;
  submitting: boolean;
  onRateLimitChange: (value: number) => void;
  onFieldsChange: (names: string[]) => void;
  onReasonChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
}

export default function CatalogRequestForm({
  release,
  environment,
  consumerId,
  rateLimit,
  selectedFields,
  reason,
  cliSnippet,
  submitting,
  onRateLimitChange,
  onFieldsChange,
  onReasonChange,
  onSubmit,
  onCancel,
}: CatalogRequestFormProps) {
  const { t } = useTranslation();
  const preview = useBindingPreview(release, selectedFields);

  return (
    <Panel title={t("catalog.requestFormTitle")}>
      <form onSubmit={onSubmit} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t("catalog.consumerSelect")}
            </label>
            <input value={consumerId} aria-label={t("catalog.consumerSelect")} readOnly className={inputCls} />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t("common.environment")}
            </label>
            <input value={environment} disabled className={`${inputCls} font-mono opacity-80`} />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t("catalog.rateLimitInput")}
            </label>
            <input
              aria-label={t("catalog.rateLimitInput")}
              type="number"
              min={1}
              max={10000}
              value={rateLimit}
              onChange={(e) => onRateLimitChange(Number(e.target.value) || 120)}
              className={`${inputCls} tabular-nums font-mono`}
            />
          </div>
        </div>

        <BindingFieldScope fields={release.contract.fields} selected={selectedFields} preview={preview} onChange={onFieldsChange} />

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            {t("catalog.reasonLabel")}
          </label>
          <input
            aria-label={t("catalog.reasonLabel")}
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
            <code className="truncate font-mono text-xs text-[var(--text-secondary)]">{cliSnippet}</code>
            <CopyButton value={cliSnippet} label={t("common.copy")} copiedLabel={t("common.copied")} />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onCancel} className={btnSecondaryCls}>
              {t("common.cancel")}
            </button>
            <button type="submit" disabled={submitting || !preview.ready || !consumerId} className={btnPrimaryCls}>
              <Send className="h-3.5 w-3.5" />
              {t("catalog.submitRequestBtn")}
            </button>
          </div>
        </div>
      </form>
    </Panel>
  );
}
