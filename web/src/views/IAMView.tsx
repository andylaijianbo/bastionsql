import type { Notice } from "../components/ui";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import IAMMatrixPanel from "../components/iam/IAMMatrixPanel";
import IAMPolicyPanel from "../components/iam/IAMPolicyPanel";
import IAMUsersPanel from "../components/iam/IAMUsersPanel";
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

  // Custom role CRUD state
  const [rId, setRId] = useState("");
  const [rName, setRName] = useState("");
  const [rDesc, setRDesc] = useState("");
  const [rPerms, setRPerms] = useState<string[]>(["api:read"]);

  // Outbound webhook CRUD state
  const [whName, setWhName] = useState("");
  const [whUrl, setWhUrl] = useState("");
  const [whEvents, setWhEvents] = useState("release.activated,candidate.proposed");
  const [whSecret, setWhSecret] = useState("");
  const [busy, setBusy] = useState(false);

  const handleCreateRole = async (e: FormEvent) => {
    e.preventDefault();
    if (!rId.trim() || !rName.trim() || rPerms.length === 0) return;
    setNotice(null);
    setBusy(true);
    try {
      await api.upsertRole({
        id: rId.trim().toLowerCase(),
        name: rName.trim(),
        description: rDesc.trim() || undefined,
        permissions: rPerms,
      });
      setRId("");
      setRName("");
      setRDesc("");
      await qc.invalidateQueries({ queryKey: queryKeys.roles });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRole = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      await api.deleteRole(id);
      await qc.invalidateQueries({ queryKey: queryKeys.roles });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveWebhook = async (e: FormEvent) => {
    e.preventDefault();
    if (!whName.trim() || !whUrl.trim()) return;
    setNotice(null);
    setBusy(true);
    try {
      const events = whEvents
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await api.upsertWebhook({
        name: whName.trim(),
        url: whUrl.trim(),
        events: events.length ? events : ["*"],
        secret: whSecret || undefined,
        enabled: true,
      });
      setWhName("");
      setWhUrl("");
      setWhSecret("");
      setNotice({ kind: "ok", text: `Saved webhook ${saved.id}` });
      await qc.invalidateQueries({ queryKey: queryKeys.webhooks });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleTestWebhook = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      const res = await api.testWebhook(id);
      setNotice({ kind: "ok", text: `${t("iam.webhookTestedOk")} (${id}, HTTP ${res.status})` });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      await api.deleteWebhook(id);
      await qc.invalidateQueries({ queryKey: queryKeys.webhooks });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <QueryError queries={[accountsQ, rolesQ, policyQ, webhooksQ]} />

      <PageHeader
        title={t("iam.title")}
        subtitle={t("iam.subtitle")}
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
                className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                  tab === item.id
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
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
          roleId={rId}
          roleName={rName}
          roleDescription={rDesc}
          rolePermissions={rPerms}
          busy={busy}
          onRoleIdChange={setRId}
          onRoleNameChange={setRName}
          onRoleDescriptionChange={setRDesc}
          onRolePermissionsChange={setRPerms}
          onCreateRole={handleCreateRole}
          onDeleteRole={handleDeleteRole}
        />
      )}

      {tab === "webhooks" && (
        <IAMWebhooksPanel
          webhooks={webhooksQ.data?.items || []}
          name={whName}
          url={whUrl}
          events={whEvents}
          secret={whSecret}
          busy={busy}
          onNameChange={setWhName}
          onUrlChange={setWhUrl}
          onEventsChange={setWhEvents}
          onSecretChange={setWhSecret}
          onSave={handleSaveWebhook}
          onTest={handleTestWebhook}
          onDelete={handleDeleteWebhook}
        />
      )}

      {tab === "policy" && <IAMPolicyPanel policy={policy} />}
    </div>
  );
}
