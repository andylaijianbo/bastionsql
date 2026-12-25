import { splitCSV } from "../../text";
import type { Notice } from "../../components/ui";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { KeyRound, Plus, UserCheck, UserX } from "lucide-react";
import { api, errorMessage, type AccountInfo } from "../../api/client";
import { queryKeys } from "../../api/queryKeys";
import { useFormatDate } from "../../i18n/format";
import { useDialogTarget } from "../../hooks/useDialogTarget";
import {
  ActionButton,
  Badge,
  ConfirmDialog,
  CopyButton,
  NoticeBanner,
  Panel,
  Sheet,
  btnSecondaryCls,
  fieldLabelCls,
  inputCls,
  selectCls,
} from "../../components/ui";

interface IAMUsersPanelProps {
  accounts: AccountInfo[];
  currentAccountId: string;
  onNotice: (notice: Notice | null) => void;
}

export default function IAMUsersPanel({ accounts, currentAccountId, onNotice }: IAMUsersPanelProps) {
  const { t } = useTranslation();
  const fmtDate = useFormatDate();
  const qc = useQueryClient();

  // Account form, opened on demand from "Add user" or a row's "Edit".
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AccountInfo | null>(null);
  const [uId, setUId] = useState("");
  const [uName, setUName] = useState("");
  const [uKind, setUKind] = useState("human");
  const [uRoles, setURoles] = useState("author");
  const [uTeam, setUTeam] = useState("");
  const [uDept, setUDept] = useState("");
  const [uRegion, setURegion] = useState("");
  const [uPass, setUPass] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const disableDialog = useDialogTarget<AccountInfo>();

  // Tokens sheet for one account.
  const [tokenAccount, setTokenAccount] = useState<AccountInfo | null>(null);
  const [tokensOpen, setTokensOpen] = useState(false);
  const [tokenLabel, setTokenLabel] = useState("cli-workstation");
  const [issuedToken, setIssuedToken] = useState("");
  const [issuing, setIssuing] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);

  const tokensQ = useQuery({
    queryKey: queryKeys.authorTokens(tokenAccount?.id || ""),
    queryFn: () => api.listAuthorTokens(tokenAccount?.id || ""),
    enabled: tokensOpen && Boolean(tokenAccount),
  });
  const tokens = tokensQ.data?.items || [];

  const openCreate = () => {
    setEditing(null);
    setUId("");
    setUName("");
    setUKind("human");
    setURoles("author");
    setUTeam("");
    setUDept("");
    setURegion("");
    setUPass("");
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (acc: AccountInfo) => {
    setEditing(acc);
    setUId(acc.id);
    setUName(acc.name);
    setUKind(acc.kind || "human");
    setURoles((acc.roles || []).join(", "));
    setUTeam(acc.team || "");
    setUDept(acc.department || "");
    setURegion(acc.region || "");
    setUPass("");
    setFormError(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setFormError(null);
  };

  const handleSaveUser = async (e: FormEvent) => {
    e.preventDefault();
    if (!uName.trim()) return;
    setFormError(null);
    setSaving(true);
    try {
      const rolesList = splitCSV(uRoles);
      const saved = await api.upsertAccount({
        id: editing ? editing.id : uId.trim() || undefined,
        name: uName.trim(),
        kind: uKind,
        roles: rolesList.length ? rolesList : ["viewer"],
        team: uTeam.trim() || undefined,
        department: uDept.trim() || undefined,
        region: uRegion.trim() || undefined,
        password: uPass || undefined,
      });
      setFormOpen(false);
      onNotice({ kind: "ok", text: t("notices.accountSaved", { id: saved.id }) });
      await qc.invalidateQueries({ queryKey: queryKeys.accounts });
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async (acc: AccountInfo) => {
    onNotice(null);
    try {
      const nextStatus = acc.status === "active" ? "disabled" : "active";
      await api.updateAccountStatus(acc.id, nextStatus);
      await qc.invalidateQueries({ queryKey: queryKeys.accounts });
    } catch (err) {
      onNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const openTokens = (acc: AccountInfo) => {
    setTokenAccount(acc);
    setIssuedToken("");
    setTokenError(null);
    setTokensOpen(true);
  };

  const handleIssueToken = async (e: FormEvent) => {
    e.preventDefault();
    if (!tokenAccount) return;
    setTokenError(null);
    setIssuing(true);
    try {
      const res = await api.issueAuthorToken(tokenAccount.id, tokenLabel.trim() || "cli-token", 7);
      setIssuedToken(res.token);
      await qc.invalidateQueries({ queryKey: queryKeys.authorTokens(tokenAccount.id) });
    } catch (err) {
      setTokenError(errorMessage(err));
    } finally {
      setIssuing(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    if (!tokenAccount) return;
    setTokenError(null);
    try {
      await api.revokeAuthorToken(id);
      await qc.invalidateQueries({ queryKey: queryKeys.authorTokens(tokenAccount.id) });
    } catch (err) {
      setTokenError(errorMessage(err));
    }
  };

  return (
    <>
      <Panel
        title={t("iam.usersListTitle", { count: accounts.length })}
        action={
          <ActionButton variant="primary" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            {t("iam.addUserBtn")}
          </ActionButton>
        }
        noPad
      >
        <Table className="text-xs">
          <TableHeader>
            <TableRow className="border-border bg-muted/40 hover:bg-muted/40">
              <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t("iam.userId")}</TableHead>
              <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t("iam.userRoles")}</TableHead>
              <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t("iam.department")} / {t("iam.region")}</TableHead>
              <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t("common.status")}</TableHead>
              <TableHead className="h-9 px-4 text-right text-xs font-medium text-muted-foreground">{t("common.actions")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {accounts.map((acc) => {
              const isSelf = acc.id === currentAccountId;
              const active = acc.status === "active";
              return (
                <TableRow key={acc.id} className="border-border/70 hover:bg-muted/40">
                  <TableCell className="px-4 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 font-mono text-xs font-semibold text-primary">
                        {acc.id.slice(0, 2).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="font-mono font-semibold text-foreground">{acc.id}</div>
                        <div className="text-xs text-muted-foreground">{acc.name}</div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="px-4 py-2.5">
                    <div className="flex flex-wrap gap-1">
                      {(acc.roles || []).map((rl) => (
                        <Badge key={rl} tone="accent">{rl}</Badge>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="px-4 py-2.5 font-mono text-xs text-muted-foreground">
                    {[acc.department || "—", acc.region || "—"].join(" / ")}
                  </TableCell>
                  <TableCell className="px-4 py-2.5">
                    <Badge tone={active ? "success" : "danger"} className="whitespace-nowrap">
                      {active ? t("iam.activeBadge") : t("iam.disabledBadge")}
                    </Badge>
                  </TableCell>
                  <TableCell className="px-4 py-2.5">
                    <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                      <ActionButton variant="secondary" onClick={() => openTokens(acc)}>
                        <KeyRound className="h-3 w-3" />
                        {t("iam.tokensBtn")}
                      </ActionButton>
                      <ActionButton variant="secondary" onClick={() => openEdit(acc)}>
                        {t("iam.editBtn")}
                      </ActionButton>
                      {active ? (
                        <ActionButton
                          variant="secondary"
                          disabled={isSelf}
                          title={isSelf ? t("iam.selfDisableGuard") : undefined}
                          onClick={() => disableDialog.show(acc)}
                        >
                          <UserX className="h-3 w-3" />
                          {t("iam.disableBtn")}
                        </ActionButton>
                      ) : (
                        <ActionButton variant="secondary" onClick={() => handleToggleStatus(acc)}>
                          <UserCheck className="h-3 w-3" />
                          {t("iam.enableBtn")}
                        </ActionButton>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Panel>

      <Sheet
        open={formOpen}
        onClose={closeForm}
        title={editing ? t("iam.editUserTitle") : t("iam.createUserTitle")}
      >
        <form onSubmit={handleSaveUser} className="space-y-4">
          {formError && <NoticeBanner kind="err" text={formError} />}
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="iam-user-id" className={fieldLabelCls}>{t("iam.userId")}</label>
              <input
                id="iam-user-id"
                value={uId}
                onChange={(e) => setUId(e.target.value)}
                placeholder="eng-1"
                readOnly={editing !== null}
                className={`${inputCls} font-mono read-only:opacity-60`}
              />
            </div>
            <div>
              <label htmlFor="iam-user-name" className={fieldLabelCls}>{t("iam.userName")}</label>
              <input id="iam-user-name" value={uName} onChange={(e) => setUName(e.target.value)} placeholder="Alice Chen" required className={inputCls} />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="iam-user-kind" className={fieldLabelCls}>{t("iam.userKind")}</label>
              <select id="iam-user-kind" value={uKind} onChange={(e) => setUKind(e.target.value)} className={`${selectCls} w-full`}>
                <option value="human">human</option>
                <option value="service">service</option>
              </select>
            </div>
            <div>
              <label htmlFor="iam-user-roles" className={fieldLabelCls}>{t("iam.userRoles")}</label>
              <input id="iam-user-roles" value={uRoles} onChange={(e) => setURoles(e.target.value)} placeholder="author, reviewer" className={`${inputCls} font-mono`} />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="iam-user-team" className={fieldLabelCls}>{t("iam.team")}</label>
              <input id="iam-user-team" value={uTeam} onChange={(e) => setUTeam(e.target.value)} placeholder="platform" className={inputCls} />
            </div>
            <div>
              <label htmlFor="iam-user-dept" className={fieldLabelCls}>{t("iam.department")}</label>
              <input id="iam-user-dept" value={uDept} onChange={(e) => setUDept(e.target.value)} placeholder="engineering" className={inputCls} />
            </div>
            <div>
              <label htmlFor="iam-user-region" className={fieldLabelCls}>{t("iam.region")}</label>
              <input id="iam-user-region" value={uRegion} onChange={(e) => setURegion(e.target.value)} placeholder="cn-east" className={inputCls} />
            </div>
          </div>
          <div>
            <label htmlFor="iam-user-password" className={fieldLabelCls}>{t("iam.passwordOptional")}</label>
            <input id="iam-user-password" type="password" autoComplete="new-password" value={uPass} onChange={(e) => setUPass(e.target.value)} className={inputCls} />
          </div>
          <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] pt-4">
            <button type="button" onClick={closeForm} className={btnSecondaryCls}>
              {t("common.cancel")}
            </button>
            <ActionButton type="submit" variant="primary" pending={saving}>
              {t("common.save")}
            </ActionButton>
          </div>
        </form>
      </Sheet>

      <Sheet
        open={tokensOpen}
        onClose={() => setTokensOpen(false)}
        title={t("iam.tokensDrawerFor", { account: tokenAccount?.id ?? "" })}
      >
        {tokenAccount && (
          <div className="space-y-4">
            {issuedToken && (
              <div className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3 text-xs">
                <div className="font-medium text-[var(--warning-fg)]">{t("iam.issuedTokenBanner")}</div>
                <div className="mt-2 flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]">
                  <span className="truncate">{issuedToken}</span>
                  <CopyButton value={issuedToken} />
                </div>
              </div>
            )}
            {tokenError && <NoticeBanner kind="err" text={tokenError} />}

            <form onSubmit={handleIssueToken} className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <label htmlFor="iam-token-label" className={fieldLabelCls}>{t("iam.tokenLabel")}</label>
                <input
                  id="iam-token-label"
                  value={tokenLabel}
                  onChange={(e) => setTokenLabel(e.target.value)}
                  placeholder={t("iam.tokenLabelPlaceholder")}
                  className={inputCls}
                />
              </div>
              <ActionButton type="submit" variant="primary" className="shrink-0" pending={issuing}>
                <KeyRound className="h-3.5 w-3.5" />
                {t("iam.issueTokenBtn")}
              </ActionButton>
            </form>
            <p className="-mt-2 text-xs text-[var(--text-muted)]">{t("iam.tokenTTLHint")}</p>

            <div className="space-y-2">
              {tokens.map((tok) => {
                const expired = !!tok.expiresAt && new Date(tok.expiresAt).getTime() <= Date.now();
                const inactive = !!tok.revokedAt || expired;
                return (
                  <div
                    key={tok.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{tok.name}</span>
                        <Badge tone={tok.revokedAt ? "danger" : expired ? "warning" : "success"}>
                          {tok.revokedAt
                            ? t("iam.revokedBadge")
                            : expired
                              ? t("iam.expiredBadge")
                              : t("iam.activeBadge")}
                        </Badge>
                      </div>
                      <div className="mt-0.5 font-mono text-xs text-[var(--text-muted)]">
                        {tok.prefix}… | {tok.id}
                        {tok.expiresAt && (
                          <>
                            {" | "}
                            {t("iam.tokenExpires", { date: fmtDate(tok.expiresAt, "date") })}
                          </>
                        )}
                      </div>
                    </div>
                    {!inactive && (
                      <ActionButton variant="danger" className="shrink-0" onClick={() => handleRevokeToken(tok.id)}>
                        {t("iam.revokeBtn")}
                      </ActionButton>
                    )}
                  </div>
                );
              })}
              {!tokensQ.isLoading && tokens.length === 0 && (
                <p className="py-3 text-center text-xs text-[var(--text-muted)]">{t("iam.noTokens")}</p>
              )}
            </div>
          </div>
        )}
      </Sheet>

      <ConfirmDialog
        open={disableDialog.open}
        onClose={disableDialog.close}
        title={t("iam.disableTitle", { name: disableDialog.target?.name || disableDialog.target?.id || "" })}
        body={t("iam.disableBody")}
        confirmLabel={t("iam.disableBtn")}
        variant="danger"
        onConfirm={async () => {
          if (disableDialog.target) await handleToggleStatus(disableDialog.target);
        }}
      />
    </>
  );
}
