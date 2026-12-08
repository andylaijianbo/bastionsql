import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { KeyRound, Plus, UserCheck, UserX } from "lucide-react";
import { api, errorMessage, type AccountInfo } from "../../api/client";
import { queryKeys } from "../../api/queryKeys";
import {
  Badge,
  CopyButton,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../ui";

interface IAMUsersPanelProps {
  accounts: AccountInfo[];
  currentAccountId: string;
  onNotice: (notice: { kind: "ok" | "err"; text: string } | null) => void;
}

export default function IAMUsersPanel({ accounts, currentAccountId, onNotice }: IAMUsersPanelProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const [uId, setUId] = useState("");
  const [uName, setUName] = useState("");
  const [uKind, setUKind] = useState("human");
  const [uRoles, setURoles] = useState("author");
  const [uTeam, setUTeam] = useState("");
  const [uDept, setUDept] = useState("");
  const [uRegion, setURegion] = useState("");
  const [uPass, setUPass] = useState("");
  const [busy, setBusy] = useState(false);

  const [tokenAccount, setTokenAccount] = useState<string>("");
  const [tokenLabel, setTokenLabel] = useState("cli-workstation");
  const [issuedToken, setIssuedToken] = useState("");

  const tokensQ = useQuery({
    queryKey: queryKeys.authorTokens(tokenAccount),
    queryFn: () => api.listAuthorTokens(tokenAccount),
    enabled: Boolean(tokenAccount),
  });

  const handleSaveUser = async (e: FormEvent) => {
    e.preventDefault();
    if (!uName.trim()) return;
    onNotice(null);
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
      onNotice({ kind: "ok", text: `Saved account ${saved.id}` });
      await qc.invalidateQueries({ queryKey: queryKeys.accounts });
    } catch (err) {
      onNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleStatus = async (acc: AccountInfo) => {
    onNotice(null);
    setBusy(true);
    try {
      const nextStatus = acc.status === "active" ? "disabled" : "active";
      await api.updateAccountStatus(acc.id, nextStatus);
      await qc.invalidateQueries({ queryKey: queryKeys.accounts });
    } catch (err) {
      onNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleIssueToken = async (e: FormEvent) => {
    e.preventDefault();
    if (!tokenAccount) return;
    onNotice(null);
    setBusy(true);
    try {
      const res = await api.issueAuthorToken(tokenAccount, tokenLabel.trim() || "cli-token", 90);
      setIssuedToken(res.token);
      await qc.invalidateQueries({ queryKey: queryKeys.authorTokens(tokenAccount) });
    } catch (err) {
      onNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    onNotice(null);
    setBusy(true);
    try {
      await api.revokeAuthorToken(id);
      await qc.invalidateQueries({ queryKey: queryKeys.authorTokens(tokenAccount) });
    } catch (err) {
      onNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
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
  );
}
