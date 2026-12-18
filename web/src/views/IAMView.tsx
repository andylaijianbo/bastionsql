import type { Notice } from "../components/ui";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import IAMMatrixPanel from "../components/iam/IAMMatrixPanel";
import IAMPolicyPanel from "../components/iam/IAMPolicyPanel";
import IAMUsersPanel from "./iam/IAMUsersPanel";
import IAMWebhooksPanel from "../components/iam/IAMWebhooksPanel";
import { useCan } from "../components/permissions";
import { NoticeBanner, PageHeader, TabButton } from "../components/ui";
import QueryError from "../components/QueryError";

export default function IAMView({ currentAccountId }: { currentAccountId: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const canManageIAM = useCan("iam:manage");

  const [tab, setTab] = useState<"users" | "matrix" | "webhooks" | "policy">("users");
  const [notice, setNotice] = useState<Notice | null>(null);

  const accountsQ = useQuery({ queryKey: queryKeys.accounts, queryFn: api.listAccounts, enabled: canManageIAM });
  const rolesQ = useQuery({ queryKey: queryKeys.roles, queryFn: api.listRoles });
  const policyQ = useQuery({ queryKey: queryKeys.policy, queryFn: api.getPolicy });
  const webhooksQ = useQuery({ queryKey: queryKeys.webhooks, queryFn: api.listWebhooks, enabled: canManageIAM });

  const accounts = accountsQ.data?.items || [];
  const rolesData = rolesQ.data;
  const allRoles = [...(rolesData?.builtin || []), ...(rolesData?.custom || [])];
  const permissions = rolesData?.permissions || [];
  const policy = policyQ.data?.policy;

  // Form failures return to the sheet that submitted them; page-level notices
  // cover actions taken outside a sheet.
  const handleCreateRole = async (payload: {
    id: string;
    name: string;
    description?: string;
    permissions: string[];
  }): Promise<string | null> => {
    setNotice(null);
    try {
      await api.upsertRole(payload);
      await qc.invalidateQueries({ queryKey: queryKeys.roles });
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  };

  const handleDeleteRole = async (id: string) => {
    setNotice(null);
    try {
      await api.deleteRole(id);
      await qc.invalidateQueries({ queryKey: queryKeys.roles });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleSaveWebhook = async (payload: {
    name: string;
    url: string;
    events: string[];
    secret?: string;
  }): Promise<string | null> => {
    setNotice(null);
    try {
      const saved = await api.upsertWebhook({
        name: payload.name,
        url: payload.url,
        events: payload.events.length ? payload.events : ["*"],
        secret: payload.secret,
        enabled: true,
      });
      setNotice({ kind: "ok", text: t("notices.webhookSaved", { id: saved.id }) });
      await qc.invalidateQueries({ queryKey: queryKeys.webhooks });
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  };

  const handleTestWebhook = async (id: string) => {
    setNotice(null);
    try {
      const res = await api.testWebhook(id);
      setNotice({ kind: "ok", text: t("notices.webhookTested", { id, status: res.status }) });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    setNotice(null);
    try {
      await api.deleteWebhook(id);
      await qc.invalidateQueries({ queryKey: queryKeys.webhooks });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  return (
    <div className="space-y-6">
      <QueryError queries={[accountsQ, rolesQ, policyQ, webhooksQ]} />

      <PageHeader
        title={t("iam.title")}
        actions={
          <div role="tablist" aria-label={t("iam.title")} className="inline-flex flex-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1">
            {(
              [
                { id: "users", label: t("iam.tabUsers") },
                { id: "matrix", label: t("iam.tabMatrix") },
                { id: "webhooks", label: t("iam.tabWebhooks") },
                { id: "policy", label: t("iam.tabPolicy") },
              ] as const
            ).map((item) => (
              <TabButton
                key={item.id}
                selected={tab === item.id}
                onClick={() => setTab(item.id)}
                variant="segmented"
                size="smWide"
              >
                {item.label}
              </TabButton>
            ))}
          </div>
        }
      />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {tab === "users" && (
        <IAMUsersPanel accounts={accounts} currentAccountId={currentAccountId} onNotice={setNotice} />
      )}

      {tab === "matrix" && (
        <IAMMatrixPanel
          roles={allRoles}
          permissions={permissions}
          onCreateRole={handleCreateRole}
          onDeleteRole={handleDeleteRole}
        />
      )}

      {tab === "webhooks" && (
        <IAMWebhooksPanel
          webhooks={webhooksQ.data?.items || []}
          onSave={handleSaveWebhook}
          onTest={handleTestWebhook}
          onDelete={handleDeleteWebhook}
        />
      )}

      {tab === "policy" && <IAMPolicyPanel policy={policy} />}
    </div>
  );
}
