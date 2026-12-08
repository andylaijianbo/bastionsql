import type { FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Key, Plus, Users } from "lucide-react";
import type { ConsumerItem } from "../../api/client";
import { Badge, EmptyState, Panel, btnPrimaryCls, btnSecondaryCls, inputCls, selectCls } from "../ui";

interface ConsumerListPanelProps {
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
      <form onSubmit={onCreate} className="mb-4 space-y-2">
        <div className="grid gap-2 sm:grid-cols-[1fr_100px_1fr_auto]">
          <input
            value={newName}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t("consumers.consumerNamePlaceholder")}
            className={inputCls}
          />
          <select value={newKind} onChange={(e) => onKindChange(e.target.value)} className={selectCls}>
            <option value="agent">agent</option>
            <option value="service">service</option>
            <option value="app">app</option>
          </select>
          <input
            value={newTeam}
            onChange={(e) => onTeamChange(e.target.value)}
            placeholder={t("consumers.teamPlaceholder")}
            className={inputCls}
          />
          <button type="submit" className={btnPrimaryCls}>
            <Plus className="h-3.5 w-3.5" />
            {t("consumers.createBtn")}
          </button>
        </div>
        <input
          value={newCidrs}
          onChange={(e) => onCidrsChange(e.target.value)}
          placeholder={t("consumers.cidrsPlaceholder")}
          className={`${inputCls} font-mono text-xs`}
        />
      </form>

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
                        ? `${t("consumers.cidrPrefix")}: ${consumer.allowedCidrs.join(", ")}`
                        : t("consumers.anyIpBadge")}
                    </Badge>
                  </div>
                  <div className="tabular-nums mt-1 font-mono text-[11px] text-[var(--text-muted)]">
                    {`${consumer.id} | ${consumer.credentials?.length || 0} ${t("consumers.keysCount")}`}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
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
                </div>
              </div>
              {(consumer.credentials || []).length > 0 && (
                <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                  {(consumer.credentials || []).map((credential) => (
                    <div
                      key={credential.id}
                      className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-[var(--text-secondary)]">{`${credential.prefix}... (${credential.name})`}</span>
                        <Badge tone={credential.revokedAt ? "danger" : "success"}>
                          {credential.revokedAt ? t("consumersExt.revoked") : t("consumersExt.active")}
                        </Badge>
                      </div>
                      {!credential.revokedAt && (
                        <button
                          type="button"
                          onClick={() => onRevokeKey(credential.id)}
                          className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--danger-fg)]"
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
