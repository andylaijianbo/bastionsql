import type { Notice } from "../components/ui";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage, type ReleaseEnvironment } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { dataPlaneBase } from "../api/releaseRequest";
import EnvironmentSelect from "../components/EnvironmentSelect";
import { consumerReadPermissions, usePermissions } from "../components/permissions";
import BindingsPanel from "../components/consumers/BindingsPanel";
import ConsumerListPanel from "../components/consumers/ConsumerListPanel";
import DataPlaneSandbox from "../components/consumers/DataPlaneSandbox";
import { CopyButton, NoticeBanner, PageHeader, btnSecondaryCls } from "../components/ui";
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
  const apisQ = useQuery({ queryKey: queryKeys.publishedAPIs(env), queryFn: () => api.listPublishedAPIs(env) });
  const sysQ = useQuery({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo });
  // Undefined until system info loads, so the sandbox waits for the real data plane.
  const base = sysQ.data && dataPlaneBase(sysQ.data.dataPlaneUrl);

  const consumers = consQ.data?.items || [];
  const bindings = bindQ.data?.items || [];
  const apis = apisQ.data?.items || [];

  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState("agent");
  const [newTeam, setNewTeam] = useState("");
  const [newCidrs, setNewCidrs] = useState("");
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [sandboxToken, setSandboxToken] = useState("");

  const handleCreateConsumer = async (e: FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setNotice(null);
    try {
      const allowedCidrs = newCidrs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.createConsumer({
        name: newName.trim(),
        kind: newKind,
        team: newTeam.trim() || undefined,
        allowedCidrs: allowedCidrs.length > 0 ? allowedCidrs : undefined,
      });
      setNewName("");
      setNewTeam("");
      setNewCidrs("");
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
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
      setIssuedSecret(res.token);
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleRevokeKey = async (credentialId: string) => {
    setNotice(null);
    try {
      await api.revokeConsumerCredential(credentialId);
      setNotice({ kind: "ok", text: `${t("consumersExt.revoked")}: ${credentialId}` });
      await qc.invalidateQueries({ queryKey: queryKeys.consumers });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleRevokeBinding = async (bindingId: string) => {
    setNotice(null);
    try {
      await api.revokeBinding(bindingId);
      setNotice({ kind: "ok", text: `${t("consumersExt.revoked")}: ${bindingId}` });
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleSaveBinding = async (payload: Parameters<typeof api.upsertBinding>[0]) => {
    setNotice(null);
    try {
      await api.upsertBinding(payload);
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
      setNotice({ kind: "ok", text: t("workbench.grantSaved", { consumer: payload.consumerId, api: payload.apiId, env: payload.environment }) });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageHeader title={t(manage ? "consumers.title" : "interaction.sandboxTask")} subtitle={manage ? t("consumers.subtitle") : undefined} />
        <EnvironmentSelect value={env} onChange={onEnvChange} />
      </div>

      {canRead && <div className="flex flex-wrap gap-2" role="group" aria-label={t("nav.consumers")}>
        {(["manage", "sandbox"] as const).map((value) => <button type="button" key={value}
          aria-pressed={activeTask === value} onClick={() => chooseTask(value)}
          className={`${btnSecondaryCls} aria-pressed:border-[var(--accent-border)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent-fg)]`}>
          {t(value === "sandbox" ? "interaction.sandboxTask" : "interaction.manageTask")}
        </button>)}
      </div>}
      <QueryError queries={manage ? [consQ, bindQ, apisQ, sysQ] : [apisQ, sysQ]} />

      {application && <p className="text-sm">{t("apps.sandboxCredential", { app: application })}</p>}
      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {issuedSecret && manage && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--warning-border)] bg-[var(--warning-soft)] p-4 text-xs text-[var(--warning-fg)]">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="font-semibold">{t("consumers.issuedSecretBanner")}</div>
            <code className="block break-all rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 font-mono text-[var(--text-primary)]">
              {issuedSecret}
            </code>
          </div>
          <div className="flex items-center gap-2">
            <CopyButton value={issuedSecret} label={t("common.copy")} copiedLabel={t("common.copied")} />
            <button type="button" onClick={() => { setSandboxToken(issuedSecret); chooseTask("sandbox"); }} className={btnSecondaryCls}>
              {t("consumers.useInSandbox")}
            </button>
          </div>
        </div>
      )}

      <div className={manage ? "" : "max-w-4xl"}>
        {/* Left: Consumers & Bindings */}
        {canRead && (manage || consQ.data) && <div hidden={!manage} className="min-w-0 space-y-5">
          <ConsumerListPanel
            canManage={canManage}
            consumers={consumers}
            newName={newName}
            newKind={newKind}
            newTeam={newTeam}
            newCidrs={newCidrs}
            onNameChange={setNewName}
            onKindChange={setNewKind}
            onTeamChange={setNewTeam}
            onCidrsChange={setNewCidrs}
            onCreate={handleCreateConsumer}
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
        </div>}

        {/* Right: Live Data Plane Sandbox */}
        <div hidden={manage}>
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
      </div>
    </div>
  );
}
