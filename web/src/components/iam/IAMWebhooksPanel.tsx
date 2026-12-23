import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Send, Trash2, Webhook } from "lucide-react";
import type { WebhookRecord } from "../../api/client";
import { splitCSV } from "../../text";
import {
  ActionButton,
  Badge,
  ConfirmDialog,
  EmptyState,
  NoticeBanner,
  Panel,
  Sheet,
  btnSecondaryCls,
  fieldLabelCls,
  inputCls,
} from "../ui";

interface IAMWebhooksPanelProps {
  webhooks: WebhookRecord[];
  onSave: (payload: { name: string; url: string; events: string[]; secret?: string }) => Promise<string | null>;
  onTest: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

const defaultEvents = "release.activated,candidate.proposed";

export default function IAMWebhooksPanel({ webhooks, onSave, onTest, onDelete }: IAMWebhooksPanelProps) {
  const { t } = useTranslation();

  const [sheetOpen, setSheetOpen] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState(defaultEvents);
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WebhookRecord | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const openSheet = () => {
    setName("");
    setUrl("");
    setSecret("");
    setError(null);
    setSheetOpen(true);
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !url.trim()) return;
    setError(null);
    setSaving(true);
    try {
      const failure = await onSave({
        name: name.trim(),
        url: url.trim(),
        events: splitCSV(events),
        secret: secret || undefined,
      });
      if (failure) setError(failure);
      else setSheetOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <Panel
        title={t("iam.webhooksListTitle")}
        action={
          <ActionButton variant="primary" onClick={openSheet}>
            <Plus className="h-3.5 w-3.5" />
            {t("iam.webhookCreateTitle")}
          </ActionButton>
        }
      >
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
                  </div>
                  <div className="truncate font-mono text-xs text-[var(--text-secondary)]">{webhook.url}</div>
                  <div className="font-mono text-xs text-[var(--text-muted)]">
                    {`${webhook.id} | ${(webhook.events || ["*"]).join(", ")}`}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <ActionButton variant="secondary" onClick={() => onTest(webhook.id)}>
                    <Send className="h-3 w-3" />
                    {t("iam.testWebhookBtn")}
                  </ActionButton>
                  <ActionButton variant="danger" onClick={() => { setDeleteTarget(webhook); setDeleteOpen(true); }}>
                    <Trash2 className="h-3 w-3" />
                    {t("iam.deleteWebhookBtn")}
                  </ActionButton>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Webhook className="h-5 w-5" />} title={t("iam.webhookNoHooks")} />
        )}
      </Panel>

      <Sheet open={sheetOpen} onClose={() => setSheetOpen(false)} title={t("iam.webhookCreateTitle")}>
        <form onSubmit={handleSave} className="space-y-4">
          {error && <NoticeBanner kind="err" text={error} />}
          <div>
            <label htmlFor="webhook-name" className={fieldLabelCls}>{t("iam.webhookName")}</label>
            <input
              id="webhook-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={inputCls}
              required
            />
          </div>
          <div>
            <label htmlFor="webhook-url" className={fieldLabelCls}>{t("iam.webhookUrl")}</label>
            <input
              id="webhook-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://hooks.example.com/governance"
              className={`${inputCls} font-mono`}
              required
            />
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
              {t("iam.webhookFormatHint")}
            </p>
          </div>
          <div>
            <label htmlFor="webhook-events" className={fieldLabelCls}>{t("iam.webhookEvents")}</label>
            <input
              id="webhook-events"
              value={events}
              onChange={(event) => setEvents(event.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label htmlFor="webhook-secret" className={fieldLabelCls}>{t("iam.webhookSecret")}</label>
            <input
              id="webhook-secret"
              type="password"
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] pt-4">
            <button type="button" onClick={() => setSheetOpen(false)} className={btnSecondaryCls}>
              {t("common.cancel")}
            </button>
            <ActionButton type="submit" variant="primary" pending={saving}>
              {t("common.save")}
            </ActionButton>
          </div>
        </form>
      </Sheet>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t("iam.deleteWebhookTitle", { name: deleteTarget?.name || "" })}
        body={t("iam.deleteWebhookBody")}
        confirmLabel={t("iam.deleteWebhookBtn")}
        variant="danger"
        onConfirm={async () => {
          if (deleteTarget) await onDelete(deleteTarget.id);
        }}
      />
    </div>
  );
}
