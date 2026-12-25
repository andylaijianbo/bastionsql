import { useTranslation } from "react-i18next";
import { Key, Users } from "lucide-react";
import type { ConsumerItem } from "../../api/client";
import { ActionButton, Badge, ConfirmDialog, EmptyState, Panel } from "../ui";
import { useDialogTarget } from "../../hooks/useDialogTarget";
import { useFormatDate } from "../../i18n/format";

type ConsumerCredential = NonNullable<ConsumerItem["credentials"]>[number];

interface ConsumerListPanelProps {
  canManage: boolean;
  consumers: ConsumerItem[];
  loading?: boolean;
  onToggleStatus: (id: string, status: string) => Promise<void>;
  onIssueKey: (id: string) => Promise<void>;
  onRevokeKey: (credentialId: string) => Promise<void>;
}

export default function ConsumerListPanel({
  canManage,
  consumers,
  loading,
  onToggleStatus,
  onIssueKey,
  onRevokeKey,
}: ConsumerListPanelProps) {
  const { t } = useTranslation();
  const fmtDate = useFormatDate();
  const disableDialog = useDialogTarget<ConsumerItem>();
  const revokeDialog = useDialogTarget<ConsumerCredential>();

  return (
    <>
      <Panel>
        {loading ? (
          <p role="status" className="text-xs text-[var(--text-muted)]">{t("common.loading")}</p>
        ) : consumers.length > 0 ? (
          <div className="space-y-2">
            {consumers.map((consumer) => (
              <div
                key={consumer.id}
                className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-3 text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-[var(--text-primary)]">{consumer.name}</span>
                      <Badge tone="neutral">{consumer.kind}</Badge>
                      {consumer.team && <Badge tone="accent">{consumer.team}</Badge>}
                      <Badge tone={consumer.status === "active" ? "success" : "danger"}>{consumer.status}</Badge>
                      <Badge tone={consumer.allowedCidrs?.length ? "accent" : "neutral"}>
                        {consumer.allowedCidrs?.length
                          ? t("consumers.cidrBadge", { cidrs: consumer.allowedCidrs.join(", ") })
                          : t("consumers.anyIpBadge")}
                      </Badge>
                    </div>
                    <div className="tabular-nums mt-1.5 flex items-center gap-1.5 font-mono text-xs text-[var(--text-muted)]">
                      <span>{consumer.id}</span>
                      <span aria-hidden="true">·</span>
                      <span>{t("consumers.keyCount", { count: consumer.credentials?.length || 0 })}</span>
                    </div>
                  </div>
                  {canManage && <div className="flex flex-wrap items-center gap-1.5">
                    {consumer.status === "active" ? (
                      <ActionButton onClick={() => disableDialog.show(consumer)}>{t("consumers.disableBtn")}</ActionButton>
                    ) : (
                      <ActionButton onClick={() => onToggleStatus(consumer.id, consumer.status)}>{t("consumers.enableBtn")}</ActionButton>
                    )}
                    <ActionButton onClick={() => onIssueKey(consumer.id)}>
                      <Key className="h-3 w-3" />
                      {t("consumers.issueKeyBtn")}
                    </ActionButton>
                  </div>}
                </div>
                {(consumer.credentials || []).length > 0 && (
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                    {(consumer.credentials || []).map((credential) => {
                      const expired = !!credential.expiresAt && new Date(credential.expiresAt).getTime() <= Date.now();
                      const inactive = !!credential.revokedAt || expired;
                      return (
                        <div
                          key={credential.id}
                          className="flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="font-medium text-[var(--text-primary)]">{credential.name}</span>
                            <span className="font-mono text-[var(--text-muted)]">{credential.prefix}…</span>
                            <Badge tone={credential.revokedAt ? "danger" : expired ? "warning" : "success"}>
                              {credential.revokedAt
                                ? t("consumersExt.revoked")
                                : expired
                                  ? t("consumersExt.expired")
                                  : t("consumersExt.active")}
                            </Badge>
                            {credential.expiresAt && (
                              <span className="font-mono text-xs text-[var(--text-muted)]">
                                {t("consumersExt.keyExpires", { date: fmtDate(credential.expiresAt, "date") })}
                              </span>
                            )}
                          </div>
                          {canManage && !inactive && (
                            <button
                              type="button"
                              onClick={() => revokeDialog.show(credential)}
                              className="rounded-md px-2 py-0.5 text-xs font-medium text-[var(--danger-fg)] transition hover:bg-[var(--danger-soft)]"
                            >
                              {t("consumersExt.revokeKey")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Users className="h-5 w-5" />} title={t("consumers.empty")} />
        )}
        {canManage && (
          <p className="mt-3 text-xs text-[var(--text-muted)]">{t("consumersExt.keyTTLHint")}</p>
        )}
      </Panel>

      <ConfirmDialog
        open={disableDialog.open}
        onClose={disableDialog.close}
        title={t("consumers.disableTitle", { name: disableDialog.target?.name ?? "" })}
        body={t("consumers.disableBody")}
        confirmLabel={t("consumers.disableBtn")}
        variant="danger"
        onConfirm={async () => {
          if (disableDialog.target) await onToggleStatus(disableDialog.target.id, disableDialog.target.status);
        }}
      />

      <ConfirmDialog
        open={revokeDialog.open}
        onClose={revokeDialog.close}
        title={t("consumers.revokeKeyTitle", { name: revokeDialog.target?.name ?? "" })}
        body={t("consumers.revokeKeyBody")}
        confirmLabel={t("consumersExt.revokeKey")}
        variant="danger"
        onConfirm={async () => {
          if (revokeDialog.target) await onRevokeKey(revokeDialog.target.id);
        }}
      />
    </>
  );
}
