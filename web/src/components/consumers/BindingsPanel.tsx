import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link2 } from "lucide-react";
import { useFormatDate } from "../../i18n/format";
import type { api, AccessBindingItem, ConsumerItem, PublishedAPIItem, ReleaseEnvironment } from "../../api/client";
import { BindingFieldScope, isActiveBinding } from "../BindingFieldScope";
import { useBindingPreview } from "../../hooks/useBindingPreview";
import { Badge, EmptyState, Panel, btnDangerSmCls, btnPrimaryCls, fieldLabelCls, inputCls, selectCls } from "../ui";

type BindingPayload = Parameters<typeof api.upsertBinding>[0];

interface BindingsPanelProps {
  canManage: boolean;
  consumers: ConsumerItem[];
  apis: PublishedAPIItem[];
  bindings: AccessBindingItem[];
  environment: ReleaseEnvironment;
  initialApiId?: string;
  ready: boolean;
  onSave: (payload: BindingPayload) => Promise<void>;
  onRevoke: (bindingId: string) => void;
}

function localDateTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function BindingEditor({ consumerId, release, binding, onSave }: {
  consumerId: string;
  release: PublishedAPIItem;
  binding?: AccessBindingItem;
  onSave: BindingsPanelProps["onSave"];
}) {
  const { t } = useTranslation();
  const [fields, setFields] = useState<string[]>(binding?.allowedFields || []);
  const [rate, setRate] = useState(String(binding?.rateLimitPerMin ?? 120));
  const [expiry, setExpiry] = useState(localDateTime(binding?.expiresAt));
  const [saving, setSaving] = useState(false);
  const preview = useBindingPreview(release, fields);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || !preview.ready) return;
    setSaving(true);
    try {
      // Preserve sub-minute precision when only the field scope or rate changed.
      const expiresAt = expiry === localDateTime(binding?.expiresAt) ? binding?.expiresAt : expiry ? new Date(expiry).toISOString() : undefined;
      await onSave({ consumerId, apiId: release.id, environment: release.environment, allowedFields: fields.map((f) => f.trim()).filter(Boolean), rateLimitPerMin: Number(rate), expiresAt });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <BindingFieldScope fields={release.contract.fields} preview={preview} selected={fields} onChange={setFields} />
      {!release.contract.explicitFields && <label className={fieldLabelCls}>{t("consumers.bindingFieldsLabel")}
        <input value={fields.join(",")} onChange={(e) => setFields(e.target.value.split(","))} onBlur={() => setFields(fields.map((s) => s.trim()).filter(Boolean))} className={inputCls} />
      </label>}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className={fieldLabelCls}>{t("catalog.rateLimitInput")}
          <input required type="number" min="1" step="1" value={rate} onChange={(e) => setRate(e.target.value)} className={inputCls} />
        </label>
        <label className={fieldLabelCls}>{t("workbench.expires")}
          <input type="datetime-local" value={expiry} onChange={(e) => setExpiry(e.target.value)} className={inputCls} />
        </label>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-secondary)]">{release.environment} · v{release.activeReleaseNo} · {rate}/min</span>
        <button type="submit" disabled={saving || !preview.ready} className={btnPrimaryCls}>{t("common.save")}</button>
      </div>
    </form>
  );
}

export default function BindingsPanel({ canManage, consumers, apis, bindings, environment, initialApiId, ready, onSave, onRevoke }: BindingsPanelProps) {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const [consumerChoice, setConsumerChoice] = useState("");
  const [apiChoice, setApiChoice] = useState(initialApiId || "");
  const activeConsumers = consumers.filter((c) => c.status === "active");
  const consumerId = activeConsumers.find((c) => c.id === consumerChoice)?.id || activeConsumers[0]?.id || "";
  const release = apiChoice ? apis.find((a) => a.id === apiChoice) : apis[0];
  const binding = bindings.find((b) => b.consumerId === consumerId && b.apiId === release?.id && !b.revokedAt);
  return (
    <Panel title={t("consumers.bindingsTitle")}>
      {canManage && <div className="mb-4 space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={fieldLabelCls}>{t("consumers.bindingConsumerLabel")}
            <select value={consumerId} onChange={(e) => setConsumerChoice(e.target.value)} className={selectCls}>
              {activeConsumers.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.id})</option>)}
            </select>
          </label>
          <label className={fieldLabelCls}>{t("consumers.bindingApiLabel")}
            <select value={release?.id || ""} onChange={(e) => setApiChoice(e.target.value)} className={selectCls}>
              {!release && <option value="">{t("workbench.chooseRelease")}</option>}
              {apis.map((a) => <option key={a.id} value={a.id}>{a.name || a.id} ({a.id})</option>)}
            </select>
          </label>
        </div>
        {ready && consumerId && release && (
          <BindingEditor key={JSON.stringify([consumerId, release.id, release.activeReleaseNo, binding])}
            consumerId={consumerId} release={release} binding={binding} onSave={onSave} />
        )}
        {ready && !apis.length && <p className="text-xs">{t("workbench.noPublished", { env: environment })}</p>}
      </div>}
      {bindings.length ? (
        <ul className="max-h-64 space-y-2 overflow-auto text-xs">
          {bindings.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] p-2.5">
              <div className="min-w-0 break-words">
                <span className="font-semibold">{b.consumerId}</span> → {b.apiId} · {b.environment}
                <p className="mt-1 text-[var(--text-secondary)]">{b.allowedFields?.join(", ") || t("consumers.defaultFields")} · {b.rateLimitPerMin}/min</p>
                {b.expiresAt && <time dateTime={b.expiresAt}>{fmt(b.expiresAt)}</time>}
              </div>
              {isActiveBinding(b) ? (
                <div className="flex items-center gap-2">
                  <Badge tone="success">{t("workbench.active")}</Badge>
                  {canManage && <button type="button" onClick={() => onRevoke(b.id)} className={btnDangerSmCls}>
                    {t("consumersExt.revokeBinding")}
                  </button>}
                </div>
              ) : <Badge tone="warning">{t(b.revokedAt ? "consumersExt.revoked" : "workbench.expired")}</Badge>}
            </li>
          ))}
        </ul>
      ) : <EmptyState icon={<Link2 className="h-5 w-5" />} title={t("common.noData")} />}
    </Panel>
  );
}
