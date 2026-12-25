import { queries } from "../api/queries";
import type { Notice } from "../components/ui";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { api, errorMessage, type ReleaseEnvironment } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { dataPlaneBase } from "../api/releaseRequest";
import { useFormatDate } from "../i18n/format";
import EnvironmentSelect from "../components/EnvironmentSelect";
import { consumerReadPermissions, usePermissions } from "../components/permissions";
import BindingsPanel from "../components/consumers/BindingsPanel";
import ConsumerListPanel from "../components/consumers/ConsumerListPanel";
import CreateConsumerSheet, { type CreateConsumerInput } from "../components/consumers/CreateConsumerSheet";
import DataPlaneSandbox from "../components/consumers/DataPlaneSandbox";
import { ActionButton, CopyButton, NoticeBanner, PageHeader, Sheet } from "../components/ui";
import QueryError from "../components/QueryError";

interface ConsumersViewProps {
  initialApiId?: string;
  task?: "sandbox" | "manage";
  onTaskChange?: (task: "sandbox" | "manage") => void;
  onSelectApi?: (apiId: string) => void;
  onDocs?: (apiId: string) => void;
  application?: string;
  env: ReleaseEnvironment;
  onEnvChange: (env: ReleaseEnvironment) => void;
}

export default function ConsumersView({ initialApiId, env, onEnvChange, application, task, onTaskChange, onSelectApi, onDocs }: ConsumersViewProps) {
  const { t } = useTranslation();
  const fmtDate = useFormatDate();
  const qc = useQueryClient();

  const { can, canAny } = usePermissions();
  const canManage = can("consumer:manage");
  const canRead = !application && canAny(...consumerReadPermissions);
  const [localTask, setLocalTask] = useState<"sandbox" | "manage">(() => initialApiId ? "sandbox" : "manage");
  const activeTask = !canRead ? "sandbox" : onTaskChange ? task || (initialApiId ? "sandbox" : "manage") : localTask;
  const chooseTask = onTaskChange || setLocalTask;
  const manage = activeTask === "manage";
  const consQ = useQuery({ queryKey: queryKeys.consumers, queryFn: api.listConsumers, enabled: canRead && manage });
  const bindQ = useQuery({ queryKey: queryKeys.bindings, queryFn: api.listBindings, enabled: canRead && manage });
  const apisQ = useQuery(queries.publishedAPIs(env));
  const sysQ = useQuery(queries.systemInfo());
  // Undefined until system info loads, so the sandbox waits for the real data plane.
  const base = sysQ.data && dataPlaneBase(sysQ.data.dataPlaneUrl);

  const consumers = consQ.data?.items || [];
  const bindings = bindQ.data?.items || [];
  const apis = apisQ.data?.items || [];

  const [createOpen, setCreateOpen] = useState(false);
  const [issued, setIssued] = useState<{ consumer: string; token: string; expiresAt?: string } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [sandboxToken, setSandboxToken] = useState("");

  const handleCreateConsumer = async (input: CreateConsumerInput): Promise<string | null> => {
    setNotice(null);
    try {
      await api.createConsumer(input);
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
      setNotice({ kind: "ok", text: t("consumers.created", { name: input.name }) });
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  };

  const handleToggleConsumerStatus = async (id: string, currentStatus: string) => {
    setNotice(null);
    try {
      const nextStatus = currentStatus === "active" ? "disabled" : "active";
      await api.updateConsumerStatus(id, nextStatus);
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleIssueKey = async (consumerId: string) => {
    setNotice(null);
    try {
      const res = await api.issueCredential(consumerId, "workbench-key");
      setIssued({ consumer: consumers.find((c) => c.id === consumerId)?.name || consumerId, token: res.token, expiresAt: res.expiresAt });
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleRevokeKey = async (credentialId: string) => {
    setNotice(null);
    try {
      await api.revokeConsumerCredential(credentialId);
      setNotice({ kind: "ok", text: t("notices.revoked", { id: credentialId }) });
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleRevokeBinding = async (bindingId: string) => {
    setNotice(null);
    try {
      await api.revokeBinding(bindingId);
      setNotice({ kind: "ok", text: t("notices.revoked", { id: bindingId }) });
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleSaveBinding = async (payload: Parameters<typeof api.upsertBinding>[0]): Promise<string | null> => {
    setNotice(null);
    try {
      await api.upsertBinding(payload);
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
      setNotice({ kind: "ok", text: t("workbench.grantSaved", { consumer: payload.consumerId, api: payload.apiId, env: payload.environment }) });
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  };

  return (
    <>
      <div className="space-y-6">
        <PageHeader
          title={t(manage ? "consumers.title" : "consumers.tryTab")}
          actions={
            <>
              {canRead && (
                <div role="group" aria-label={t("consumers.viewToggle")} className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5">
                  {(["manage", "sandbox"] as const).map((value) => (
                    <button key={value} type="button" aria-pressed={activeTask === value} onClick={() => chooseTask(value)}
                      className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                        activeTask === value
                          ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}>
                      {t(value === "manage" ? "consumers.manageTab" : "consumers.tryTab")}
                    </button>
                  ))}
                </div>
              )}
              <EnvironmentSelect value={env} onChange={onEnvChange} />
              {manage && canManage && (
                <ActionButton variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("consumers.createBtn")}
                </ActionButton>
              )}
            </>
          }
        />

        {application && <p className="text-sm text-[var(--text-secondary)]">{t("apps.sandboxCredential", { app: application })}</p>}
        <QueryError queries={manage ? [consQ, bindQ, apisQ, sysQ] : [apisQ, sysQ]} />
        {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

        {manage ? (
          <div className="space-y-5">
            <ConsumerListPanel
              canManage={canManage}
              consumers={consumers}
              loading={consQ.isLoading}
              onToggleStatus={handleToggleConsumerStatus}
              onIssueKey={handleIssueKey}
              onRevokeKey={handleRevokeKey}
            />
            <BindingsPanel
              canManage={canManage}
              consumers={consumers}
              apis={apis}
              key={env}
              environment={env}
              initialApiId={initialApiId}
              bindings={bindings.filter((b) => b.environment === env)}
              ready={Boolean(bindQ.data && consQ.data && apisQ.data)}
              onSave={handleSaveBinding}
              onRevoke={handleRevokeBinding}
            />
          </div>
        ) : (
          <div className="max-w-4xl">
            <DataPlaneSandbox
              onDocs={onDocs}
              apis={apis}
              loading={apisQ.isLoading}
              failed={apisQ.isError && !apisQ.data}
              onSelectApi={onSelectApi}
              dataPlaneBase={base}
              initialApiId={initialApiId}
              key={env}
              environment={env}
              token={sandboxToken}
              application={application}
              systemMode={application ? undefined : sysQ.data?.mode}
              onTokenChange={setSandboxToken}
            />
          </div>
        )}
      </div>

      {canRead && <CreateConsumerSheet open={createOpen} onClose={() => setCreateOpen(false)} onCreate={handleCreateConsumer} />}

      <Sheet open={issued !== null} onClose={() => setIssued(null)} title={t("consumers.issuedKeyTitle")}>
        {issued && (
          <div className="space-y-4">
            <p className="text-sm text-[var(--warning-fg)]">{t("consumers.issuedSecretBanner")}</p>
            <div className="text-xs text-[var(--text-muted)]">{issued.consumer}</div>
            <code className="block break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]">{issued.token}</code>
            {issued.expiresAt && (
              <div className="font-mono text-xs text-[var(--text-muted)]">
                {t("consumersExt.keyExpires", { date: fmtDate(issued.expiresAt, "date") })}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton value={issued.token} />
              <ActionButton variant="primary" onClick={() => { setSandboxToken(issued.token); setIssued(null); chooseTask("sandbox"); }}>
                {t("consumers.useInSandbox")}
              </ActionButton>
            </div>
          </div>
        )}
      </Sheet>
    </>
  );
}
