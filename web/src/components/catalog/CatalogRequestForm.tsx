import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Send, Terminal } from "lucide-react";
import type { PublishedAPIItem, ReleaseEnvironment } from "../../api/client";
import { BindingFieldScope } from "../BindingFieldScope";
import { useBindingPreview } from "../../hooks/useBindingPreview";
import { ActionButton, CopyButton, btnSecondaryCls, fieldLabelCls, inputCls } from "../ui";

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
    <form onSubmit={onSubmit} className="space-y-4">
      <p className="text-xs text-[var(--text-secondary)]">
        {t("catalog.requestSummary", { api: release.name || release.id, env: environment, consumer: consumerId })}
      </p>
      <div>
        <label className={fieldLabelCls}>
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

      <BindingFieldScope fields={release.contract.fields} selected={selectedFields} preview={preview} onChange={onFieldsChange} />

      <div>
        <label className={fieldLabelCls}>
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

      <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2">
        <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
          CLI
        </summary>
        <div className="mt-2 flex items-center gap-2">
          <code className="min-w-0 flex-1 break-all font-mono text-xs text-[var(--text-secondary)]">{cliSnippet}</code>
          <CopyButton value={cliSnippet} />
        </div>
      </details>

      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onCancel} className={btnSecondaryCls}>
          {t("common.cancel")}
        </button>
        <ActionButton type="submit" variant="primary" pending={submitting} disabled={!preview.ready || !consumerId}>
          <Send className="h-3.5 w-3.5" />
          {t("catalog.submitRequestBtn")}
        </ActionButton>
      </div>
    </form>
  );
}
