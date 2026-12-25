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
import { NoticeBanner, PageHeader } from "../components/ui";
import { cn } from "../lib/utils";
import QueryError from "../components/QueryError";

export default function IAMView({ currentAccountId }: { currentAccountId: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const canManageIAM = useCan("iam:manage");

  const [tab, setTab] = useState<"users" | "matrix" | "webhooks" | "policy">("users");
  const [notice, setNotice] = useState<Notice | null>(null);

  const accountsQ = useQuery({ queryKey: queryKeys.accounts, queryFn: api.listAccounts, enabled: canManageIAM });
  const rolesQ = useQuery({ queryKey: queryKeys.roles, queryFn: api.listRoles });
  const policyQ = useQuery({ queryKey: queryKeys.policy, queryFn: api.getPolicy, enabled: tab === "policy" });
  const webhooksQ = useQuery({ queryKey: queryKeys.webhooks, queryFn: api.listWebhooks, enabled: canManageIAM && tab === "webhooks" });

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
          <div role="tablist" aria-label={t("iam.title")} className="inline-flex flex-wrap items-center rounded-lg border border-border bg-muted/60 p-1">
            {(
              [
                { id: "users", label: t("iam.tabUsers") },
                { id: "matrix", label: t("iam.tabMatrix") },
                { id: "webhooks", label: t("iam.tabWebhooks") },
                { id: "policy", label: t("iam.tabPolicy") },
              ] as const
            ).map((item) => {
              const selected = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "inline-flex h-7 items-center justify-center rounded-md px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    selected
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              );
            })}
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
