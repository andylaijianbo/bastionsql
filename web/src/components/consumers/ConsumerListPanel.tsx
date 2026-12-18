import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Key, Plus, Users } from "lucide-react";
import type { ConsumerItem } from "../../api/client";
import { Badge, EmptyState, Panel, btnDangerSmCls, btnPrimaryCls, btnSecondaryCls, fieldLabelCls, inputCls, selectCls } from "../ui";

interface ConsumerListPanelProps {
  canManage: boolean;
  consumers: ConsumerItem[];
  newName: string;
  newKind: string;
  newTeam: string;
  newCidrs: string;
  onNameChange: (value: string) => void;
  onKindChange: (value: string) => void;
  onTeamChange: (value: string) => void;
  onCidrsChange: (value: string) => void;
  onCreate: (event: FormEvent) => void;
  onToggleStatus: (id: string, status: string) => void;
  onIssueKey: (id: string) => void;
  onRevokeKey: (credentialId: string) => void;
}

export default function ConsumerListPanel({
  canManage,
  consumers,
  newName,
  newKind,
  newTeam,
  newCidrs,
  onNameChange,
  onKindChange,
  onTeamChange,
  onCidrsChange,
  onCreate,
  onToggleStatus,
  onIssueKey,
  onRevokeKey,
}: ConsumerListPanelProps) {
  const { t } = useTranslation();

  return (
    <Panel title={t("nav.consumers")}>
      {canManage && <form onSubmit={onCreate} className="mb-4 space-y-2.5">
        <div className="grid gap-2 sm:grid-cols-[1fr_110px_1fr_auto] sm:items-end">
          <div>
            <label htmlFor="consumer-name" className={fieldLabelCls}>{t("consumers.nameLabel")}</label>
            <input
              id="consumer-name"
              value={newName}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder={t("consumers.consumerNamePlaceholder")}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="consumer-kind" className={fieldLabelCls}>{t("consumers.kindLabel")}</label>
            <select id="consumer-kind" value={newKind} onChange={(e) => onKindChange(e.target.value)} className={`${selectCls} w-full`}>
              <option value="agent">agent</option>
              <option value="service">service</option>
              <option value="app">app</option>
            </select>
          </div>
          <div>
            <label htmlFor="consumer-team" className={fieldLabelCls}>{t("consumers.teamLabel")}</label>
            <input
              id="consumer-team"
              value={newTeam}
              onChange={(e) => onTeamChange(e.target.value)}
              placeholder="data-platform"
              className={inputCls}
            />
          </div>
          <button type="submit" className={`${btnPrimaryCls} h-[34px]`}>
            <Plus className="h-3.5 w-3.5" />
            {t("consumers.createBtn")}
          </button>
        </div>
        <div>
          <label htmlFor="consumer-cidrs" className={fieldLabelCls}>{t("consumers.cidrsLabel")}</label>
          <input
            id="consumer-cidrs"
            value={newCidrs}
            onChange={(e) => onCidrsChange(e.target.value)}
            placeholder={t("consumers.cidrsPlaceholder")}
            className={`${inputCls} font-mono text-xs`}
          />
        </div>
      </form>}

      {consumers.length > 0 ? (
        <div className="space-y-2">
          {consumers.map((consumer) => (
            <div
              key={consumer.id}
              className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text-primary)]">{consumer.name}</span>
                    <Badge tone="neutral">{consumer.kind}</Badge>
                    {consumer.team && <Badge tone="accent">{consumer.team}</Badge>}
                    <Badge tone={consumer.status === "active" ? "success" : "danger"}>{consumer.status}</Badge>
                    <Badge tone={consumer.allowedCidrs?.length ? "accent" : "neutral"}>
                      {consumer.allowedCidrs?.length
                        ? t("consumers.cidrBadge", { cidrs: consumer.allowedCidrs.join(", ") })
                        : t("consumers.anyIpBadge")}
                    </Badge>
                  </div>
                  <div className="tabular-nums mt-1 font-mono text-xs text-[var(--text-muted)]">
                    {t("consumers.summary", { id: consumer.id, count: consumer.credentials?.length || 0 })}
                  </div>
                </div>
                {canManage && <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onToggleStatus(consumer.id, consumer.status)}
                    className={btnSecondaryCls}
                  >
                    {consumer.status === "active" ? t("consumers.disableBtn") : t("consumers.enableBtn")}
                  </button>
                  <button type="button" onClick={() => onIssueKey(consumer.id)} className={btnSecondaryCls}>
                    <Key className="h-3 w-3" />
                    {t("consumers.issueKeyBtn")}
                  </button>
                </div>}
              </div>
              {(consumer.credentials || []).length > 0 && (
                <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                  {(consumer.credentials || []).map((credential) => (
                    <div
                      key={credential.id}
                      className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-[var(--text-secondary)]">{`${credential.prefix}... (${credential.name})`}</span>
                        <Badge tone={credential.revokedAt ? "danger" : "success"}>
                          {credential.revokedAt ? t("consumersExt.revoked") : t("consumersExt.active")}
                        </Badge>
                      </div>
                      {canManage && !credential.revokedAt && (
                        <button
                          type="button"
                          onClick={() => onRevokeKey(credential.id)}
                          className={btnDangerSmCls}
                        >
                          {t("consumersExt.revokeKey")}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <EmptyState icon={<Users className="h-5 w-5" />} title={t("common.noData")} />
      )}
    </Panel>
  );
}
