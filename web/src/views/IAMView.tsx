import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, KeyRound, Plus, Send, ShieldCheck, Trash2, UserCheck, UserX, Webhook } from "lucide-react";
import { api, type AccountInfo } from "../api/client";
import { useCan } from "../components/permissions";
import {
  Badge,
  CopyButton,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../components/ui";

export default function IAMView({ currentAccountId }: { currentAccountId: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const canManageIAM = useCan("iam:manage");

  const [tab, setTab] = useState<"users" | "matrix" | "webhooks" | "policy">("users");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const accountsQ = useQuery({ queryKey: ["accounts"], queryFn: api.listAccounts, enabled: canManageIAM });
  const rolesQ = useQuery({ queryKey: ["roles"], queryFn: api.listRoles });
  const policyQ = useQuery({ queryKey: ["policy"], queryFn: api.getPolicy });
  const webhooksQ = useQuery({ queryKey: ["webhooks"], queryFn: api.listWebhooks, enabled: canManageIAM });

  const accounts = accountsQ.data?.items || [];
  const rolesData = rolesQ.data;
  const allRoles = [...(rolesData?.builtin || []), ...(rolesData?.custom || [])];
  const permissions = rolesData?.permissions || [];
  const policy = policyQ.data?.policy;

  // User CRUD state
  const [uId, setUId] = useState("");
  const [uName, setUName] = useState("");
  const [uKind, setUKind] = useState("human");
  const [uRoles, setURoles] = useState("author");
  const [uTeam, setUTeam] = useState("");
  const [uDept, setUDept] = useState("");
  const [uRegion, setURegion] = useState("");
  const [uPass, setUPass] = useState("");
  const [busy, setBusy] = useState(false);

  // Author token drawer state
  const [tokenAccount, setTokenAccount] = useState<string>("");
  const [tokenLabel, setTokenLabel] = useState("cli-workstation");
  const [issuedToken, setIssuedToken] = useState("");

  const tokensQ = useQuery({
    queryKey: ["authorTokens", tokenAccount],
    queryFn: () => api.listAuthorTokens(tokenAccount),
    enabled: Boolean(tokenAccount),
  });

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

  const handleSaveUser = async (e: FormEvent) => {
    e.preventDefault();
    if (!uName.trim()) return;
    setNotice(null);
    setBusy(true);
    try {
      const rolesList = uRoles
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await api.upsertAccount({
        id: uId.trim() || undefined,
        name: uName.trim(),
        kind: uKind,
        roles: rolesList.length ? rolesList : ["viewer"],
        team: uTeam.trim() || undefined,
        department: uDept.trim() || undefined,
        region: uRegion.trim() || undefined,
        password: uPass || undefined,
      });
      setUId("");
      setUName("");
      setUPass("");
      setNotice({ kind: "ok", text: `Saved account ${saved.id}` });
      await qc.invalidateQueries({ queryKey: ["accounts"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleStatus = async (acc: AccountInfo) => {
    setNotice(null);
    setBusy(true);
    try {
      const nextStatus = acc.status === "active" ? "disabled" : "active";
      await api.updateAccountStatus(acc.id, nextStatus);
      await qc.invalidateQueries({ queryKey: ["accounts"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleIssueToken = async (e: FormEvent) => {
    e.preventDefault();
    if (!tokenAccount) return;
    setNotice(null);
    setBusy(true);
    try {
      const res = await api.issueAuthorToken(tokenAccount, tokenLabel.trim() || "cli-token", 90);
      setIssuedToken(res.token);
      await qc.invalidateQueries({ queryKey: ["authorTokens", tokenAccount] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      await api.revokeAuthorToken(id);
      await qc.invalidateQueries({ queryKey: ["authorTokens", tokenAccount] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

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
      await qc.invalidateQueries({ queryKey: ["roles"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRole = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      await api.deleteRole(id);
      await qc.invalidateQueries({ queryKey: ["roles"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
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
      await qc.invalidateQueries({ queryKey: ["webhooks"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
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
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      await api.deleteWebhook(id);
      await qc.invalidateQueries({ queryKey: ["webhooks"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t("iam.title")}
        subtitle={t("iam.subtitle")}
        actions={
          <div role="tablist" className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1">
            {(
              [
                { id: "users", label: t("iam.tabUsers") },
                { id: "matrix", label: t("iam.tabMatrix") },
                { id: "webhooks", label: t("iam.tabWebhooks") },
                { id: "policy", label: t("iam.tabPolicy") },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                  tab === item.id
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        }
      />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {tab === "users" && (
        <div className="grid gap-6 xl:grid-cols-[1.55fr_1fr]">
          <Panel title={`${t("iam.tabUsers")} (${accounts.length})`} noPad>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                    <th className="px-4 py-2.5 font-semibold">{t("iam.userId")}</th>
                    <th className="px-4 py-2.5 font-semibold">{t("iam.userRoles")}</th>
                    <th className="px-4 py-2.5 font-semibold">{t("iam.department")} / {t("iam.region")}</th>
                    <th className="px-4 py-2.5 font-semibold">{t("common.status")}</th>
                    <th className="px-4 py-2.5 text-right font-semibold">{t("common.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((acc) => {
                    const isSelf = acc.id === currentAccountId;
                    return (
                      <tr key={acc.id} className="border-b border-[var(--border-subtle)]/70 last:border-b-0 hover:bg-[var(--bg-hover)]">
                        <td className="px-4 py-2.5">
                          <div className="font-mono font-semibold text-[var(--text-primary)]">{acc.id}</div>
                          <div className="text-[11px] text-[var(--text-muted)]">{acc.name}</div>
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex flex-wrap gap-1">
                            {(acc.roles || []).map((rl) => (
                              <Badge key={rl} tone="accent">{rl}</Badge>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                          {[acc.department || "-", acc.region || "-"].join(" / ")}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge tone={acc.status === "active" ? "success" : "danger"} className="whitespace-nowrap">
                            {acc.status === "active" ? t("iam.activeBadge") : t("iam.disabledBadge")}
                          </Badge>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => {
                                setTokenAccount(acc.id);
                                setIssuedToken("");
                              }}
                              className={`${btnSecondaryCls} whitespace-nowrap px-2.5 py-1 text-[11px]`}
                            >
                              <KeyRound className="h-3 w-3 shrink-0" />
                              {t("iam.tokensBtn")}
                            </button>
                            <button
                              type="button"
                              disabled={busy || (isSelf && acc.status === "active")}
                              title={isSelf ? t("iam.selfDisableGuard") : undefined}
                              onClick={() => void handleToggleStatus(acc)}
                              className={`${btnSecondaryCls} whitespace-nowrap px-2.5 py-1 text-[11px]`}
                            >
                              {acc.status === "active" ? <UserX className="h-3 w-3 shrink-0" /> : <UserCheck className="h-3 w-3 shrink-0" />}
                              {acc.status === "active" ? t("iam.disableBtn") : t("iam.enableBtn")}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>

          <div className="space-y-5">
            <Panel title={t("iam.createUserTitle")}>
              <form onSubmit={handleSaveUser} className="space-y-2.5">
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <input value={uId} onChange={(e) => setUId(e.target.value)} placeholder={`${t("iam.userId")} (eng-1)`} className={`${inputCls} font-mono`} />
                  <input value={uName} onChange={(e) => setUName(e.target.value)} placeholder={t("iam.userName")} required className={inputCls} />
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <select value={uKind} onChange={(e) => setUKind(e.target.value)} className={selectCls}>
                    <option value="human">human</option>
                    <option value="service">service</option>
                  </select>
                  <input value={uRoles} onChange={(e) => setURoles(e.target.value)} placeholder="author, reviewer" className={`${inputCls} font-mono`} />
                </div>
                <div className="grid gap-2.5 sm:grid-cols-3">
                  <input value={uTeam} onChange={(e) => setUTeam(e.target.value)} placeholder={t("iam.team")} className={inputCls} />
                  <input value={uDept} onChange={(e) => setUDept(e.target.value)} placeholder={t("iam.department")} className={inputCls} />
                  <input value={uRegion} onChange={(e) => setURegion(e.target.value)} placeholder={t("iam.region")} className={inputCls} />
                </div>
                <input type="password" value={uPass} onChange={(e) => setUPass(e.target.value)} placeholder={t("iam.passwordOptional")} className={inputCls} />
                <button type="submit" disabled={busy} className={btnPrimaryCls}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("iam.saveUserBtn")}
                </button>
              </form>
            </Panel>

            {tokenAccount && (
              <Panel title={`${t("iam.tokensDrawerTitle")} - ${tokenAccount}`}>
                {issuedToken && (
                  <div className="mb-3 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3 text-xs">
                    <div className="font-medium text-[var(--warning-fg)]">{t("iam.issuedTokenBanner")}</div>
                    <div className="mt-2 flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)]">
                      <span className="truncate">{issuedToken}</span>
                      <CopyButton value={issuedToken} label={t("common.copy")} copiedLabel={t("common.copied")} />
                    </div>
                  </div>
                )}

                <form onSubmit={handleIssueToken} className="mb-3 flex gap-2">
                  <input
                    value={tokenLabel}
                    onChange={(e) => setTokenLabel(e.target.value)}
                    placeholder={t("iam.tokenLabelPlaceholder")}
                    className={inputCls}
                  />
                  <button type="submit" disabled={busy} className={`${btnPrimaryCls} shrink-0`}>
                    <KeyRound className="h-3.5 w-3.5" />
                    {t("iam.issueTokenBtn")}
                  </button>
                </form>

                <div className="max-h-48 space-y-1.5 overflow-y-auto font-mono text-[11px]">
                  {(tokensQ.data?.items || []).map((tok) => (
                    <div
                      key={tok.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-[var(--text-primary)]">{tok.name}</span>
                          <Badge tone={tok.revokedAt ? "danger" : "success"}>
                            {tok.revokedAt ? t("iam.revokedBadge") : t("iam.activeBadge")}
                          </Badge>
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                          {`${tok.prefix}... | ${tok.id}`}
                        </div>
                      </div>
                      {!tok.revokedAt && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRevokeToken(tok.id)}
                          className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--danger-fg)]"
                        >
                          {t("iam.revokeBtn")}
                        </button>
                      )}
                    </div>
                  ))}
                  {(tokensQ.data?.items || []).length === 0 && (
                    <div className="py-3 text-center text-xs text-[var(--text-muted)]">{t("common.noData")}</div>
                  )}
                </div>
              </Panel>
            )}
          </div>
        </div>
      )}

      {tab === "matrix" && (
        <div className="grid gap-6 xl:grid-cols-[1.5fr_1fr]">
          <Panel
            title={t("iam.matrixTitle")}
            action={<Badge tone="success">{t("iam.matrixRuntimeNote")}</Badge>}
            noPad
          >
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[11px] text-[var(--text-muted)]">
                    <th className="px-3.5 py-2.5 font-semibold">Permission</th>
                    {allRoles.map((rl) => (
                      <th key={rl.id} className="px-3 py-2.5 text-center font-mono font-semibold text-[var(--text-primary)]">
                        <div>{rl.id}</div>
                        <div className="mt-0.5 text-[10px] font-normal text-[var(--text-muted)]">
                          {rl.createdBy === "system" ? t("iam.builtinTag") : t("iam.customTag")}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {permissions.map((perm) => (
                    <tr key={perm.key} className="border-b border-[var(--border-subtle)]/70 last:border-b-0 hover:bg-[var(--bg-hover)]">
                      <td className="px-3.5 py-2.5">
                        <div className="font-mono font-semibold text-[var(--text-primary)]">{perm.key}</div>
                        <div className="text-[11px] text-[var(--text-muted)]">{perm.label}</div>
                      </td>
                      {allRoles.map((rl) => {
                        const granted = rl.permissions.includes(perm.key);
                        return (
                          <td key={rl.id} className="px-3 py-2.5 text-center">
                            {granted ? (
                              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--success-soft)] text-[var(--success-fg)]">
                                <Check className="h-3 w-3" />
                              </span>
                            ) : (
                              <span className="text-[var(--text-muted)]">-</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <div className="space-y-5">
            <Panel title={t("iam.createRoleTitle")}>
              <form onSubmit={handleCreateRole} className="space-y-3">
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <input value={rId} onChange={(e) => setRId(e.target.value)} placeholder="data-steward" required className={`${inputCls} font-mono`} />
                  <input value={rName} onChange={(e) => setRName(e.target.value)} placeholder={t("iam.roleName")} required className={inputCls} />
                </div>
                <input value={rDesc} onChange={(e) => setRDesc(e.target.value)} placeholder={t("iam.roleDesc")} className={inputCls} />
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">{t("iam.rolePerms")}</div>
                  <div className="grid max-h-48 gap-1.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
                    {permissions.map((perm) => {
                      const checked = rPerms.includes(perm.key);
                      return (
                        <label key={perm.key} className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setRPerms((prev) =>
                                prev.includes(perm.key) ? prev.filter((k) => k !== perm.key) : [...prev, perm.key]
                              )
                            }
                          />
                          <span className="font-mono text-[11px]">{perm.key}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
                <button type="submit" disabled={busy} className={btnPrimaryCls}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("iam.saveRoleBtn")}
                </button>
              </form>
            </Panel>

            {(rolesData?.custom || []).length > 0 && (
              <Panel title={`${t("iam.customTag")} (${rolesData?.custom?.length || 0})`}>
                <div className="space-y-2">
                  {(rolesData?.custom || []).map((cr) => (
                    <div key={cr.id} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-mono font-semibold text-[var(--text-primary)]">{cr.id}</div>
                        <div className="truncate text-[11px] text-[var(--text-muted)]">{cr.permissions.join(", ")}</div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteRole(cr.id)}
                        className="inline-flex items-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-1 text-[11px] text-[var(--danger-fg)]"
                      >
                        <Trash2 className="h-3 w-3" />
                        {t("iam.deleteRoleBtn")}
                      </button>
                    </div>
                  ))}
                </div>
              </Panel>
            )}
          </div>
        </div>
      )}

      {tab === "webhooks" && (
        <div className="grid gap-6 xl:grid-cols-[1.25fr_1fr]">
          <Panel title={t("iam.webhooksListTitle")}>
            {(webhooksQ.data?.items || []).length > 0 ? (
              <div className="space-y-2.5">
                {(webhooksQ.data?.items || []).map((wh) => (
                  <div
                    key={wh.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[var(--text-primary)]">{wh.name}</span>
                        <Badge tone={wh.enabled ? "success" : "danger"}>
                          {wh.enabled ? t("iam.activeBadge") : t("iam.disabledBadge")}
                        </Badge>
                        {wh.hasSecret && <Badge tone="accent">HMAC-SHA256</Badge>}
                      </div>
                      <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">{wh.url}</div>
                      <div className="font-mono text-[10px] text-[var(--text-muted)]">
                        {`${wh.id} | ${(wh.events || ["*"]).join(", ")}`}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button type="button" disabled={busy} onClick={() => void handleTestWebhook(wh.id)} className={btnSecondaryCls}>
                        <Send className="h-3 w-3" />
                        {t("iam.testWebhookBtn")}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteWebhook(wh.id)}
                        className="inline-flex items-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--danger-fg)]"
                      >
                        <Trash2 className="h-3 w-3" />
                        {t("iam.deleteWebhookBtn")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState icon={<Webhook className="h-5 w-5" />} title={t("iam.webhookNoHooks")} />
            )}
          </Panel>

          <Panel title={t("iam.webhookCreateTitle")}>
            <form onSubmit={handleSaveWebhook} className="space-y-3">
              <input
                value={whName}
                onChange={(e) => setWhName(e.target.value)}
                placeholder={t("iam.webhookName")}
                className={inputCls}
                required
              />
              <input
                value={whUrl}
                onChange={(e) => setWhUrl(e.target.value)}
                placeholder={t("iam.webhookUrl")}
                className={`${inputCls} font-mono`}
                required
              />
              <input
                value={whEvents}
                onChange={(e) => setWhEvents(e.target.value)}
                placeholder={t("iam.webhookEvents")}
                className={`${inputCls} font-mono`}
              />
              <input
                type="password"
                value={whSecret}
                onChange={(e) => setWhSecret(e.target.value)}
                placeholder={t("iam.webhookSecret")}
                className={`${inputCls} font-mono`}
              />
              <button type="submit" disabled={busy} className={btnPrimaryCls}>
                <Plus className="h-3.5 w-3.5" />
                {t("iam.saveWebhookBtn")}
              </button>
            </form>
          </Panel>
        </div>
      )}

      {tab === "policy" && (
        <div className="space-y-5">
          {policy ? (
            <>
              <Panel title={t("iam.policyMetaTitle")}>
                <div className="grid gap-4 sm:grid-cols-4">
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3">
                    <div className="text-[11px] text-[var(--text-muted)]">ADR Reference</div>
                    <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)]">ADR-{policy.adr}</div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3">
                    <div className="text-[11px] text-[var(--text-muted)]">Version</div>
                    <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)]">v{policy.version}</div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3">
                    <div className="text-[11px] text-[var(--text-muted)]">Source</div>
                    <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)]">{policy.source || "embedded"}</div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3">
                    <div className="text-[11px] text-[var(--text-muted)]">SHA-256 Hash</div>
                    <div className="mt-1 truncate font-mono text-xs text-[var(--accent-fg)]">{policy.hash}</div>
                  </div>
                </div>
              </Panel>

              <Panel title={`${t("iam.policyRulesTitle")} (${policy.rules?.length || 0})`} noPad>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                        <th className="px-4 py-2.5 font-semibold">{t("iam.ruleId")}</th>
                        <th className="px-4 py-2.5 font-semibold">{t("iam.appliesTo")}</th>
                        <th className="px-4 py-2.5 font-semibold">{t("iam.outcome")}</th>
                        <th className="px-4 py-2.5 font-semibold">{t("iam.requiredRole")}</th>
                        <th className="px-4 py-2.5 font-semibold">{t("iam.requiredCount")}</th>
                        <th className="px-4 py-2.5 font-semibold">{t("iam.environments")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(policy.rules || []).map((rule) => (
                        <tr key={rule.id} className="border-b border-[var(--border-subtle)]/70 last:border-b-0">
                          <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">{rule.id}</td>
                          <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">{rule.appliesTo || rule.id}</td>
                          <td className="px-4 py-2.5">
                            <Badge tone={rule.outcome === "Block" ? "danger" : rule.outcome === "Approval" ? "warning" : "accent"}>
                              {rule.outcome}
                            </Badge>
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[var(--text-primary)]">{rule.requiredRole || "-"}</td>
                          <td className="tabular-nums px-4 py-2.5 font-mono text-[var(--text-secondary)]">{rule.requiredCount || 1}</td>
                          <td className="px-4 py-2.5 font-mono text-[11px] text-[var(--text-muted)]">
                            {rule.environments?.length ? rule.environments.join(", ") : "dev, test, prod"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            </>
          ) : (
            <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </div>
      )}
    </div>
  );
}
