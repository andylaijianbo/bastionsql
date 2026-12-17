import type { Notice } from "../components/ui";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage, grantExpiryNoticeDays, type AccessBindingItem, type PublishedAPIItem, type ReleaseEnvironment } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { useFormatDate } from "../i18n/format";
import { GrantedFields, isActiveBinding } from "../components/BindingFieldScope";
import EnvironmentSelect from "../components/EnvironmentSelect";
import { useCan } from "../components/permissions";
import QueryError from "../components/QueryError";
import StateBadge from "../components/governance/StateBadge";
import { Badge, NoticeBanner, PageHeader, Panel, btnSecondaryCls, inputCls, selectCls } from "../components/ui";

function Grant({ binding, release, activeApp, pending, initiallyExpanded, onSandbox }: {
  binding: AccessBindingItem; release?: PublishedAPIItem; activeApp: boolean; pending: boolean; initiallyExpanded: boolean; onSandbox: () => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const canRenew = useCan("access:request");
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [expiry, setExpiry] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const active = isActiveBinding(binding);
  const expires = binding.expiresAt ? new Date(binding.expiresAt) : null;
  const expiring = active && expires && expires.getTime() - Date.now() <= grantExpiryNoticeDays * 86_400_000;
  const renew = async () => {
    if (!expiry || !release || busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await api.requestRenewal(binding.consumerId, binding.apiId, release.environment, new Date(expiry).toISOString());
      await Promise.all([qc.invalidateQueries({ queryKey: queryKeys.myAppsAll }), qc.invalidateQueries({ queryKey: queryKeys.accessRequests })]);
      setNotice({kind: "ok", text: t("catalog.requestSubmittedNotice")});
    } catch (err) { setNotice({kind: "err", text: errorMessage(err)}); } finally {setBusy(false);}
  };
  return <article className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <button type="button" className="text-left font-semibold" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{release?.name || binding.apiId} · {binding.apiId}</button>
      <Badge tone={!active ? "danger" : expiring ? "warning" : "success"}>{t(!active ? "workbench.expired" : expiring ? "apps.expiring" : "apps.active")}</Badge>
    </div>
    <p>{binding.rateLimitPerMin}/min · {expires ? t("apps.until", { date: fmt(expires) }) : t("apps.noExpiry")}</p>
    {expanded && <>
      {release && <GrantedFields release={release} binding={binding} />}
      {activeApp && active && release && <button type="button" className={btnSecondaryCls} onClick={onSandbox}>{t("catalog.trySandboxBtn")}</button>}
      {canRenew && activeApp && expires && release && !pending && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {e.preventDefault(); void renew();}}>
        <label>{t("apps.newExpiry")}<input required type="datetime-local" value={expiry} onChange={(e) => setExpiry(e.target.value)} className={inputCls} /></label>
        <button type="submit" disabled={busy || !(Date.parse(expiry) > Math.max(Date.now(), expires.getTime()))} className={btnSecondaryCls}>{t("apps.renew")}</button>
      </form>}
      {pending && <Badge tone="warning">{t("apps.pendingRenewal")}</Badge>}
      {notice && <NoticeBanner {...notice} />}
    </>}
  </article>;
}

export default function MyAppsView({ environment, selectedApp, selectedApi, onSelect, onEnvChange, onSandbox }: {
  environment: ReleaseEnvironment; selectedApp?: string; selectedApi?: string; onSelect: (app: string) => void;
  onEnvChange: (env: ReleaseEnvironment) => void; onSandbox: (apiId: string, app: string) => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const apps = useQuery({queryKey: queryKeys.myApps(environment), queryFn: () => api.listMyApps(environment)});
  const catalog = useQuery({queryKey: queryKeys.publishedAPIs(environment), queryFn: () => api.listPublishedAPIs(environment)});
  const items = apps.data?.items || [];
  const selected = selectedApp ? items.find((a) => a.id === selectedApp) : items[0];
  return <div className="space-y-5">
    <PageHeader title={t("apps.title")} actions={<EnvironmentSelect value={environment} onChange={onEnvChange} />} />
    <QueryError queries={[apps, catalog]} />
    {apps.isLoading && <p>{t("common.loading")}</p>}
    {apps.isSuccess && !items.length && <p>{t("apps.empty")}</p>}
    {items.length > 0 && <label className="block text-xs">{t("apps.application")}
      <select className={selectCls} value={selected?.id || ""} onChange={(e) => onSelect(e.target.value)}>
        {!selected && <option value="">{t("apps.application")}</option>}
        {items.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
      </select>
    </label>}
    {selected && <>
      <p className="text-sm">{t("workbench.owner")} · {selected.team || "—"} · {selected.status}</p>
      {!!selected.notices?.length && <Panel title={t("ops.notices")}><ul className="space-y-2 text-sm">
        {selected.notices.map(n => <li key={n.id}><strong>{n.apiId}</strong> · {n.id.startsWith("expiry_")
          ? t("ops.expiryNotice", { date: fmt(n.message, "date") }) : n.message}
          <div className="text-xs text-[var(--text-muted)]">{n.actor} · {fmt(n.createdAt)}</div></li>)}
      </ul></Panel>}
      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title={t("apps.grants", {count:selected.bindings.length})}>
          <div className="space-y-2">{selected.bindings.map((binding) => <Grant key={binding.id} binding={binding}
            initiallyExpanded={selectedApi === binding.apiId} activeApp={selected.status === "active"} release={catalog.data?.items.find((a) => a.id === binding.apiId)}
            pending={selected.requests.some((r) => r.bindingId === binding.id && r.requestedExpiresAt)}
            onSandbox={() => onSandbox(binding.apiId, selected.id)} />)}{!selected.bindings.length && t("common.noData")}</div>
        </Panel>
        <Panel title={t("apps.pending", {count:selected.requests.length})}>
          <ul className="space-y-2 text-xs">{selected.requests.map((r) => <li key={r.id} className="rounded-lg bg-[var(--bg-inset)] p-3">
            <strong>{r.apiId}</strong> · <StateBadge state={r.state} /><p>{r.requestedFields?.join(", ") || t("consumers.defaultFields")} · {r.rateLimitPerMin}/min</p>
            {r.requestedExpiresAt && t("apps.renewUntil", {date: fmt(r.requestedExpiresAt)})}
          </li>)}</ul>{!selected.requests.length && t("common.noData")}
        </Panel>
      </div>
    </>}
  </div>;
}
