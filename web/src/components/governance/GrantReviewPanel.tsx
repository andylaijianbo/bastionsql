import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { errorMessage, type ReleaseEnvironment } from "../../api/client";
import { workbench } from "../../api/workbench";
import { queryKeys } from "../../api/queryKeys";
import EnvironmentSelect from "../EnvironmentSelect";
import QueryError from "../QueryError";
import { useCan } from "../permissions";
import { NoticeBanner, Panel, btnDangerCls, btnSecondaryCls, inputCls, selectCls } from "../ui";

const flags = ["expiring", "inactive", "sensitive"] as const;
type Flag = typeof flags[number];
export default function GrantReviewPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const canManage = useCan("consumer:manage");
  const [env, setEnv] = useState<ReleaseEnvironment>("prod");
  const [flag, setFlag] = useState<Flag | "">("");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{kind:"ok" | "err"; text:string} | null>(null);
  const q = useQuery({queryKey: queryKeys.grants(env), queryFn: () => workbench.grants(env)});
  const visible = (q.data?.items || []).filter(a => !flag || a.flags.includes(flag));
  const count = Object.keys(selected).length;
  const reset = () => {setSelected({}); setConfirm(false); setNotice(null);};
  const submit = async (decision: string) => {
    if (!canManage || busy || !count || (decision !== "retain" && !note.trim())) return;
    if (decision === "revoke" && !confirm) {setConfirm(true); return;}
    setBusy(true);
    setNotice(null);
    try {
      const grants = Object.entries(selected).map(([id, fingerprint]) => ({id, fingerprint}));
      const result = await workbench.review({environment:env, decision, note, grants});
      reset(); setNote("");
      setNotice({kind:"ok", text:t("ops.reviewed", {count: result.reviewed})});
      await Promise.all([queryKeys.bindings, queryKeys.myAppsAll, queryKeys.audit, queryKeys.accessRequests].map(queryKey => qc.invalidateQueries({queryKey})));
    } catch (err) {setNotice({kind:"err",text:errorMessage(err)}); setSelected({}); setConfirm(false);}
    finally {await q.refetch(); setBusy(false);}
  };
  return <Panel title={t("ops.reviews")}>
    <fieldset disabled={busy} className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <EnvironmentSelect value={env} onChange={value => {reset(); setEnv(value);}} />
        <label>{t("ops.reviewFilter")}<select className={selectCls} value={flag} onChange={e => {reset(); setFlag(e.target.value as Flag | "");}}>
          <option value="">{t("ops.allGrants")}</option>{flags.map(f => <option key={f} value={f}>{t("ops.flags." + f)}</option>)}</select></label>
      </div>
      <QueryError queries={[q]} />{q.isLoading && t("common.loading")}
      {q.isSuccess && !visible.length && <p>{t("ops.noGrants")}</p>}
      {canManage && visible.length > 0 && <label className="flex items-center gap-2"><input type="checkbox" checked={visible.slice(0,100).every(a => selected[a.binding.id])}
        onChange={e => {setConfirm(false); setSelected(e.target.checked ? Object.fromEntries(visible.slice(0,100).map(a => [a.binding.id,a.fingerprint])) : {});}}/>{t("ops.selectGrants")}</label>}
      {visible.map(a => <div key={a.binding.id} className="rounded-lg border border-[var(--border-subtle)] p-3">
        <label className="flex items-center gap-2 font-semibold">
          {canManage && <input type="checkbox" checked={!!selected[a.binding.id]} disabled={!selected[a.binding.id] && count >= 100}
            onChange={e => {setConfirm(false); const next = {...selected}; if (e.target.checked) next[a.binding.id] = a.fingerprint; else delete next[a.binding.id]; setSelected(next);}}/>}
          {a.binding.consumerId} → {a.binding.apiId}</label>
        <p>{a.team || "—"} · {a.binding.allowedFields?.join(", ") || t("consumers.defaultFields")} · {a.binding.rateLimitPerMin}/min</p>
        <p>{t("ops.lastUse")} · {a.lastUsed ? new Date(a.lastUsed).toLocaleString() : "—"} · {t("ops.expires")} · {a.binding.expiresAt ? new Date(a.binding.expiresAt).toLocaleString() : "—"}</p>
        {!!a.flags.length && <p className="text-[var(--warning-fg)]">{a.flags.map(f => t("ops.flags." + f)).join(" · ")} {a.sensitiveFields?.join(", ")}</p>}
        {a.review && <p>{t("ops.decisions." + a.review.decision)} · {a.review.actor} · {new Date(a.review.createdAt).toLocaleString()} · {a.review.note}
          {a.review.fingerprint !== a.fingerprint && " · " + t("ops.changed")}</p>}
      </div>)}
      {canManage && !!count && <div className="space-y-2">
        <label>{t("ops.reviewNote")}<input className={inputCls} value={note} onChange={e => {setNote(e.target.value); setConfirm(false);}} /></label>
        {confirm && <p role="alert">{t("ops.confirmRevoke", {count})}</p>}
        <div className="flex flex-wrap gap-2">{(["retain","remind","revoke"] as const).map(decision =>
          <button type="button" key={decision} className={decision === "revoke" ? btnDangerCls : btnSecondaryCls} disabled={decision !== "retain" && !note.trim()}
            onClick={() => void submit(decision)}>{confirm && decision === "revoke" ? t("ops.revokeNow", {count}) : t("ops.decisions." + decision)}</button>)}</div>
      </div>}
    </fieldset>
    {notice && <NoticeBanner {...notice} />}
  </Panel>;
}
