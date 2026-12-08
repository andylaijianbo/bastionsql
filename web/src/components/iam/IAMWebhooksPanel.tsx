import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Send, Trash2, Webhook } from "lucide-react";
import type { WebhookRecord } from "../../api/client";
import { Badge, EmptyState, Panel, btnPrimaryCls, btnSecondaryCls, inputCls } from "../ui";

interface IAMWebhooksPanelProps {
  webhooks: WebhookRecord[];
  name: string;
  url: string;
  events: string;
  secret: string;
  busy: boolean;
  onNameChange: (value: string) => void;
  onUrlChange: (value: string) => void;
  onEventsChange: (value: string) => void;
  onSecretChange: (value: string) => void;
  onSave: (event: FormEvent) => void;
  onTest: (id: string) => void;
  onDelete: (id: string) => void;
}

export default function IAMWebhooksPanel({
  webhooks,
  name,
  url,
  events,
  secret,
  busy,
  onNameChange,
  onUrlChange,
  onEventsChange,
  onSecretChange,
  onSave,
  onTest,
  onDelete,
}: IAMWebhooksPanelProps) {
  const { t } = useTranslation();

  return (
    <div className="grid gap-6 xl:grid-cols-[1.25fr_1fr]">
      <Panel title={t("iam.webhooksListTitle")}>
        {webhooks.length > 0 ? (
          <div className="space-y-2.5">
            {webhooks.map((webhook) => (
              <div
                key={webhook.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text-primary)]">{webhook.name}</span>
                    <Badge tone={webhook.enabled ? "success" : "danger"}>
                      {webhook.enabled ? t("iam.activeBadge") : t("iam.disabledBadge")}
                    </Badge>
                    {webhook.hasSecret && <Badge tone="accent">HMAC-SHA256</Badge>}
                  </div>
                  <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">{webhook.url}</div>
                  <div className="font-mono text-[10px] text-[var(--text-muted)]">
                    {`${webhook.id} | ${(webhook.events || ["*"]).join(", ")}`}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button type="button" disabled={busy} onClick={() => onTest(webhook.id)} className={btnSecondaryCls}>
                    <Send className="h-3 w-3" />
                    {t("iam.testWebhookBtn")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onDelete(webhook.id)}
                    className="inline-flex items-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--danger-fg)]"
                  >
                    <Trash2 className="h-3 w-3" />
                    {t("iam.deleteWebhookBtn")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Webhook className="h-5 w-5" />} title={t("iam.webhookNoHooks")} />
        )}
      </Panel>

      <Panel title={t("iam.webhookCreateTitle")}>
        <form onSubmit={onSave} className="space-y-3">
          <input
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder={t("iam.webhookName")}
            className={inputCls}
            required
          />
          <input
            value={url}
            onChange={(event) => onUrlChange(event.target.value)}
            placeholder={t("iam.webhookUrl")}
            className={`${inputCls} font-mono`}
            required
          />
          <input
            value={events}
            onChange={(event) => onEventsChange(event.target.value)}
            placeholder={t("iam.webhookEvents")}
            className={`${inputCls} font-mono`}
          />
          <input
            type="password"
            value={secret}
            onChange={(event) => onSecretChange(event.target.value)}
            placeholder={t("iam.webhookSecret")}
            className={`${inputCls} font-mono`}
          />
          <button type="submit" disabled={busy} className={btnPrimaryCls}>
            <Plus className="h-3.5 w-3.5" />
            {t("iam.saveWebhookBtn")}
          </button>
        </form>
      </Panel>
    </div>
  );
}
