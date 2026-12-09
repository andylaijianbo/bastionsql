import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import BindingsPanel from "../components/consumers/BindingsPanel";
import ConsumerListPanel from "../components/consumers/ConsumerListPanel";
import DataPlaneSandbox from "../components/consumers/DataPlaneSandbox";
import { CopyButton, NoticeBanner, PageHeader, btnSecondaryCls } from "../components/ui";
import QueryError from "../components/QueryError";

interface ConsumersViewProps {
  initialApiId?: string;
}

export default function ConsumersView({ initialApiId }: ConsumersViewProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const consQ = useQuery({ queryKey: queryKeys.consumers, queryFn: api.listConsumers });
  const bindQ = useQuery({ queryKey: queryKeys.bindings, queryFn: api.listBindings });
  const apisQ = useQuery({ queryKey: queryKeys.apis, queryFn: api.listAPIs });
  const sysQ = useQuery({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo });
  const dataPlaneBase = (sysQ.data?.dataPlaneUrl || "").replace(/\/+$/, "");

  const consumers = consQ.data?.items || [];
  const bindings = bindQ.data?.items || [];
  const apis = apisQ.data?.items || [];

  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState("agent");
  const [newTeam, setNewTeam] = useState("");
  const [newCidrs, setNewCidrs] = useState("");
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [bindConsumer, setBindConsumer] = useState("");
  const [bindApi, setBindApi] = useState("");
  const [bindFields, setBindFields] = useState("");

  const [sandboxToken, setSandboxToken] = useState("");

  useEffect(() => {
    if (!bindConsumer && consumers.length > 0) {
      setBindConsumer(consumers[0].id);
    }
  }, [consumers, bindConsumer]);

  useEffect(() => {
    if (!bindApi && apis.length > 0) {
      setBindApi(apis[0].id);
    }
  }, [apis, bindApi]);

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

  const handleSaveBinding = async (e: FormEvent) => {
    e.preventDefault();
    if (!bindConsumer || !bindApi) return;
    setNotice(null);
    try {
      const allowedFields = bindFields
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.upsertBinding({
        consumerId: bindConsumer,
        apiId: bindApi,
        environment: "prod",
        allowedFields,
        rateLimitPerMin: 120,
      });
      setBindFields("");
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t("consumers.title")} subtitle={t("consumers.subtitle")} />

      <QueryError queries={[consQ, bindQ, apisQ, sysQ]} />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {issuedSecret && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--warning-border)] bg-[var(--warning-soft)] p-4 text-xs text-[var(--warning-fg)]">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="font-semibold">{t("consumers.issuedSecretBanner")}</div>
            <code className="block break-all rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 font-mono text-[var(--text-primary)]">
              {issuedSecret}
            </code>
          </div>
          <div className="flex items-center gap-2">
            <CopyButton value={issuedSecret} label={t("common.copy")} copiedLabel={t("common.copied")} />
            <button type="button" onClick={() => setSandboxToken(issuedSecret)} className={btnSecondaryCls}>
              {t("consumers.useInSandbox")}
            </button>
          </div>
        </div>
      )}

      <div className="grid gap-6 xl:grid-cols-[1.05fr_1fr] xl:items-start">
        {/* Left: Consumers & Bindings */}
        <div className="space-y-5">
          <ConsumerListPanel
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
            consumers={consumers}
            apis={apis}
            bindings={bindings}
            consumerId={bindConsumer}
            apiId={bindApi}
            fields={bindFields}
            onConsumerChange={setBindConsumer}
            onApiChange={setBindApi}
            onFieldsChange={setBindFields}
            onSave={handleSaveBinding}
            onRevoke={handleRevokeBinding}
          />
        </div>

        {/* Right: Live Data Plane Sandbox */}
        <DataPlaneSandbox
          apis={apis}
          dataPlaneBase={dataPlaneBase}
          initialApiId={initialApiId}
          token={sandboxToken}
          systemMode={sysQ.data?.mode}
          onTokenChange={setSandboxToken}
        />
      </div>
    </div>
  );
}
