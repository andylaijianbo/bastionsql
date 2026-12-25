import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Plus } from "lucide-react";
import { useFormatDate } from "../../i18n/format";
import type { api, AccessBindingItem, ConsumerItem, PublishedAPIItem, ReleaseEnvironment } from "../../api/client";
import { BindingFieldScope, isActiveBinding } from "../BindingFieldScope";
import { useBindingPreview } from "../../hooks/useBindingPreview";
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
  selectCls,
} from "../ui";
import { useDialogTarget } from "../../hooks/useDialogTarget";

type BindingPayload = Parameters<typeof api.upsertBinding>[0];

interface BindingsPanelProps {
  canManage: boolean;
  consumers: ConsumerItem[];
  apis: PublishedAPIItem[];
  bindings: AccessBindingItem[];
  environment: ReleaseEnvironment;
  initialApiId?: string;
  ready: boolean;
  /** Saves the grant and returns null, or an error message shown in the editor. */
  onSave: (payload: BindingPayload) => Promise<string | null>;
  onRevoke: (bindingId: string) => Promise<void>;
}

function localDateTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function BindingEditor({ consumerId, release, binding, onSave, onClose }: {
  consumerId: string;
  release: PublishedAPIItem;
  binding?: AccessBindingItem;
  onSave: BindingsPanelProps["onSave"];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [fields, setFields] = useState<string[]>(binding?.allowedFields || []);
  const [rate, setRate] = useState(String(binding?.rateLimitPerMin ?? 120));
  const [dailyRequests, setDailyRequests] = useState(String(binding?.dailyRequestQuota || ""));
  const [monthlyRequests, setMonthlyRequests] = useState(String(binding?.monthlyRequestQuota || ""));
  const [maxRows, setMaxRows] = useState(String(binding?.maxRowsPerRequest || ""));
  const [dailyRows, setDailyRows] = useState(String(binding?.dailyRowBudget || ""));
  const [monthlyRows, setMonthlyRows] = useState(String(binding?.monthlyRowBudget || ""));
  const [dailyBytes, setDailyBytes] = useState(String(binding?.dailyByteBudget || ""));
  const [expiry, setExpiry] = useState(localDateTime(binding?.expiresAt));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = useBindingPreview(release, fields);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || !preview.ready) return;
    setSaving(true);
    setError(null);
    try {
      // Preserve sub-minute precision when only the field scope or rate changed.
      const expiresAt = expiry === localDateTime(binding?.expiresAt) ? binding?.expiresAt : expiry ? new Date(expiry).toISOString() : undefined;
      const quotas = {
        dailyRequestQuota: Number(dailyRequests) || 0,
        monthlyRequestQuota: Number(monthlyRequests) || 0,
        maxRowsPerRequest: Number(maxRows) || 0,
        dailyRowBudget: Number(dailyRows) || 0,
        monthlyRowBudget: Number(monthlyRows) || 0,
        dailyByteBudget: Number(dailyBytes) || 0,
      };
      const failure = await onSave({
        consumerId, apiId: release.id, environment: release.environment,
        allowedFields: fields.map((f) => f.trim()).filter(Boolean), rateLimitPerMin: Number(rate),
        ...(Object.values(quotas).some((value) => value > 0) ? quotas : {}),
        expiresAt,
      });
      if (failure) setError(failure);
      else onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <NoticeBanner kind="err" text={error} />}
      <BindingFieldScope fields={release.contract.fields} preview={preview} selected={fields} onChange={setFields} />
      {!release.contract.explicitFields && <label className={`${fieldLabelCls} block`}>{t("consumers.bindingFieldsLabel")}
        <input value={fields.join(",")} onChange={(e) => setFields(e.target.value.split(","))} onBlur={() => setFields(fields.map((s) => s.trim()).filter(Boolean))} className={`${inputCls} mt-1`} />
      </label>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={`${fieldLabelCls} block`}>{t("catalog.rateLimitInput")}
          <input required type="number" min="1" step="1" value={rate} onChange={(e) => setRate(e.target.value)} className={`${inputCls} mt-1 tabular-nums font-mono`} />
        </label>
        <label className={`${fieldLabelCls} block`}>{t("workbench.expires")}
          <input type="datetime-local" value={expiry} onChange={(e) => setExpiry(e.target.value)} className={`${inputCls} mt-1`} />
        </label>
      </div>
      <fieldset className="rounded-lg border border-[var(--border-subtle)] p-3">
        <legend className="px-1 text-xs font-semibold text-[var(--text-secondary)]">{t("consumers.quotaTitle")}</legend>
        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">{t("consumers.quotaHint")}</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          {[
            { label: t("consumers.dailyRequests"), value: dailyRequests, set: setDailyRequests },
            { label: t("consumers.monthlyRequests"), value: monthlyRequests, set: setMonthlyRequests },
            { label: t("consumers.maxRowsPerRequest"), value: maxRows, set: setMaxRows },
            { label: t("consumers.dailyRows"), value: dailyRows, set: setDailyRows },
            { label: t("consumers.monthlyRows"), value: monthlyRows, set: setMonthlyRows },
            { label: t("consumers.dailyBytes"), value: dailyBytes, set: setDailyBytes },
          ].map(({ label, value, set }) => (
            <label key={label} className={`${fieldLabelCls} block`}>
              {label}
              <input
                type="number"
                min="0"
                step="1"
                value={value}
                onChange={(e) => set(e.target.value)}
                placeholder={t("consumers.quotaUnlimited")}
                className={`${inputCls} mt-1 tabular-nums font-mono`}
              />
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-secondary)]">{release.environment} · v{release.activeReleaseNo} · {rate}/min</span>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onClose} className={btnSecondaryCls}>{t("common.cancel")}</button>
          <ActionButton type="submit" variant="primary" pending={saving} disabled={!preview.ready}>{t("common.save")}</ActionButton>
        </div>
      </div>
    </form>
  );
}

function GrantEditor({ consumers, apis, bindings, environment, initialApiId, ready, onSave, onClose }: {
  consumers: ConsumerItem[];
  apis: PublishedAPIItem[];
  bindings: AccessBindingItem[];
  environment: ReleaseEnvironment;
  initialApiId?: string;
  ready: boolean;
  onSave: BindingsPanelProps["onSave"];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [consumerChoice, setConsumerChoice] = useState("");
  const [apiChoice, setApiChoice] = useState(initialApiId || "");
  const activeConsumers = consumers.filter((c) => c.status === "active");
  const consumerId = activeConsumers.find((c) => c.id === consumerChoice)?.id || activeConsumers[0]?.id || "";
  const release = apiChoice ? apis.find((a) => a.id === apiChoice) : apis[0];
  const binding = bindings.find((b) => b.consumerId === consumerId && b.apiId === release?.id && !b.revokedAt);

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={`${fieldLabelCls} block`}>{t("consumers.bindingConsumerLabel")}
          <select value={consumerId} onChange={(e) => setConsumerChoice(e.target.value)} className={`${selectCls} mt-1 w-full`}>
            {activeConsumers.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.id})</option>)}
          </select>
        </label>
        <label className={`${fieldLabelCls} block`}>{t("consumers.bindingApiLabel")}
          <select value={release?.id || ""} onChange={(e) => setApiChoice(e.target.value)} className={`${selectCls} mt-1 w-full`}>
            {!release && <option value="">{t("workbench.chooseRelease")}</option>}
            {apis.map((a) => <option key={a.id} value={a.id}>{a.name || a.id} ({a.id})</option>)}
          </select>
        </label>
      </div>
      {ready && consumerId && release && (
        <BindingEditor key={JSON.stringify([consumerId, release.id, release.activeReleaseNo, binding])}
          consumerId={consumerId} release={release} binding={binding} onSave={onSave} onClose={onClose} />
      )}
      {ready && !activeConsumers.length && <p className="text-xs text-[var(--text-muted)]">{t("consumers.empty")}</p>}
      {ready && !apis.length && <p className="text-xs text-[var(--text-muted)]">{t("workbench.noPublished", { env: environment })}</p>}
      {!(ready && consumerId && release) && (
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className={btnSecondaryCls}>{t("common.cancel")}</button>
        </div>
      )}
    </div>
  );
}

export default function BindingsPanel({ canManage, consumers, apis, bindings, environment, initialApiId, ready, onSave, onRevoke }: BindingsPanelProps) {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const [editorOpen, setEditorOpen] = useState(false);
  const revokeDialog = useDialogTarget<AccessBindingItem>();
  const consumerName = (id: string) => consumers.find((c) => c.id === id)?.name || id;
  const apiName = (id: string) => apis.find((a) => a.id === id)?.name || id;

  return (
    <>
      <Panel
        title={t("consumers.bindingsTitle")}
        action={canManage && (
          <ActionButton onClick={() => setEditorOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            {t("consumers.grantAccessBtn")}
          </ActionButton>
        )}
      >
        {!ready ? (
          <p role="status" className="text-xs text-[var(--text-muted)]">{t("common.loading")}</p>
        ) : bindings.length ? (
          <ul className="space-y-2 text-xs">
            {bindings.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                    <span>{consumerName(b.consumerId)}</span>
                    <span aria-hidden="true" className="text-[var(--text-muted)]">→</span>
                    <span>{apiName(b.apiId)}</span>
                  </div>
                  <p className="text-[var(--text-secondary)]">{b.allowedFields?.join(", ") || t("consumers.defaultFields")} · {b.rateLimitPerMin}/min</p>
                  {b.expiresAt && <time dateTime={b.expiresAt} className="text-[var(--text-muted)]">{fmt(b.expiresAt)}</time>}
                </div>
                {isActiveBinding(b) ? (
                  <div className="flex items-center gap-2">
                    <Badge tone="success">{t("apps.active")}</Badge>
                    {canManage && <button type="button" onClick={() => revokeDialog.show(b)}
                      className="rounded-md px-2 py-0.5 text-xs font-medium text-[var(--danger-fg)] transition hover:bg-[var(--danger-soft)]">
                      {t("consumersExt.revokeBinding")}
                    </button>}
                  </div>
                ) : <Badge tone="warning">{t(b.revokedAt ? "consumersExt.revoked" : "workbench.expired")}</Badge>}
              </li>
            ))}
          </ul>
        ) : <EmptyState icon={<Link2 className="h-5 w-5" />} title={t("consumers.noGrants", { env: environment })} />}
      </Panel>

      <Sheet open={editorOpen} onClose={() => setEditorOpen(false)} title={t("consumers.grantAccessBtn")}>
        <GrantEditor consumers={consumers} apis={apis} bindings={bindings} environment={environment}
          initialApiId={initialApiId} ready={ready} onSave={onSave} onClose={() => setEditorOpen(false)} />
      </Sheet>

      <ConfirmDialog
        open={revokeDialog.open}
        onClose={revokeDialog.close}
        title={t("consumers.revokeBindingTitle")}
        body={revokeDialog.target
          ? t("consumers.revokeBindingBody", { consumer: consumerName(revokeDialog.target.consumerId), api: apiName(revokeDialog.target.apiId) })
          : ""}
        confirmLabel={t("consumersExt.revokeBinding")}
        variant="danger"
        onConfirm={async () => {
          if (revokeDialog.target) await onRevoke(revokeDialog.target.id);
        }}
      />
    </>
  );
}
