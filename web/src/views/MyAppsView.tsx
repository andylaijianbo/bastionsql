import { queries } from "../api/queries";
import type { Notice } from "../components/ui";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";
import { api, errorMessage, grantExpiryNoticeDays, type AccessBindingItem, type PublishedAPIItem, type ReleaseEnvironment } from "../api/client";
import { invalidateAreas, queryKeys } from "../api/queryKeys";
import { useFormatDate } from "../i18n/format";
import { isActiveBinding } from "../components/BindingFieldScope";
import GrantedFields from "../components/GrantedFields";
import EnvironmentSelect from "../components/EnvironmentSelect";
import { useCan } from "../components/permissions";
import QueryError from "../components/QueryError";
import { ActionButton, Badge, NoticeBanner, PageHeader, Panel, inputCls, selectCls } from "../components/ui";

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
      await invalidateAreas(qc, "access");
      setNotice({kind: "ok", text: t("catalog.requestSubmittedNotice")});
    } catch (err) { setNotice({kind: "err", text: errorMessage(err)}); } finally {setBusy(false);}
  };
  return <article className="space-y-2 py-3 text-xs first:pt-0 last:pb-0">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <button type="button" className="inline-flex items-center gap-1.5 text-left font-semibold text-[var(--text-primary)]" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronRight aria-hidden="true" className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${expanded ? "rotate-90" : ""}`} />
        {release?.name || binding.apiId}
        {release && <span className="font-mono text-xs font-normal text-[var(--text-muted)]">{binding.apiId}</span>}
      </button>
      <Badge tone={!active ? "danger" : expiring ? "warning" : "success"}>{t(!active ? "workbench.expired" : expiring ? "apps.expiring" : "apps.active")}</Badge>
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-5 text-[var(--text-secondary)]">
      <span className="tabular-nums">{binding.rateLimitPerMin}/min</span>
      <span>{expires ? t("apps.until", { date: fmt(expires) }) : t("apps.noExpiry")}</span>
    </div>
    {expanded && <div className="ml-5 space-y-2 border-t border-[var(--border-subtle)] pt-2">
      {release && <GrantedFields release={release} binding={binding} />}
      {activeApp && active && release && <ActionButton onClick={onSandbox}>{t("catalog.trySandboxBtn")}</ActionButton>}
      {canRenew && activeApp && expires && release && !pending && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {e.preventDefault(); void renew();}}>
        <label className="flex flex-col gap-1 text-[var(--text-secondary)]">{t("apps.newExpiry")}
          <input required type="datetime-local" value={expiry} onChange={(e) => setExpiry(e.target.value)} className={inputCls} />
        </label>
        <ActionButton type="submit" pending={busy} disabled={!(Date.parse(expiry) > Math.max(Date.now(), expires.getTime()))}>{t("apps.renew")}</ActionButton>
      </form>}
      {pending && <Badge tone="warning">{t("apps.pendingRenewal")}</Badge>}
      {notice && <NoticeBanner {...notice} />}
    </div>}
  </article>;
}

export default function MyAppsView({ environment, selectedApp, selectedApi, onSelect, onEnvChange, onSandbox }: {
  environment: ReleaseEnvironment; selectedApp?: string; selectedApi?: string; onSelect: (app: string) => void;
  onEnvChange: (env: ReleaseEnvironment) => void; onSandbox: (apiId: string, app: string) => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const apps = useQuery({queryKey: queryKeys.myApps(environment), queryFn: () => api.listMyApps(environment)});
  const catalog = useQuery(queries.publishedAPIs(environment));
  const items = apps.data?.items || [];
  const selected = selectedApp ? items.find((a) => a.id === selectedApp) : items[0];
  const active = selected?.status === "active";
  const apiName = (id: string) => catalog.data?.items.find((a) => a.id === id)?.name || id;
  return <div className="space-y-6">
    <PageHeader
      title={t("apps.title")}
      actions={<>
        {items.length > 0 && <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">{t("apps.application")}
          <select className={selectCls} value={selected?.id || ""} onChange={(e) => onSelect(e.target.value)}>
            {!selected && <option value="">{t("apps.application")}</option>}
            {items.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
          </select>
        </label>}
        <EnvironmentSelect value={environment} onChange={onEnvChange} />
      </>}
    />
    <QueryError queries={[apps, catalog]} />
    {apps.isLoading && <p className="text-sm text-[var(--text-secondary)]">{t("common.loading")}</p>}
    {apps.isSuccess && !items.length && <p className="text-sm text-[var(--text-secondary)]">{t("apps.empty")}</p>}
    {selected && <>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-mono text-[var(--text-muted)]">{selected.id}</span>
        {selected.team && <Badge tone="accent">{selected.team}</Badge>}
        <Badge tone={active ? "success" : "danger"}>{t(active ? "apps.active" : "apps.disabled")}</Badge>
      </div>
      {!!selected.notices?.length && <Panel title={t("apps.notices")}><ul className="space-y-2 text-sm">
        {selected.notices.map(n => <li key={n.id}><strong>{n.apiId}</strong> · {n.id.startsWith("expiry_")
          ? t("apps.expiryNotice", { date: fmt(n.message, "date") }) : n.message}
          <div className="text-xs text-[var(--text-muted)]">{n.actor} · {fmt(n.createdAt)}</div></li>)}
      </ul></Panel>}
      <Panel title={t("apps.access")}>
        <div className="divide-y divide-[var(--border-subtle)]">
          {selected.bindings.map((binding) => <Grant key={binding.id} binding={binding}
            initiallyExpanded={selectedApi === binding.apiId} activeApp={active} release={catalog.data?.items.find((a) => a.id === binding.apiId)}
            pending={selected.requests.some((r) => r.bindingId === binding.id && r.requestedExpiresAt)}
            onSandbox={() => onSandbox(binding.apiId, selected.id)} />)}
          {selected.requests.map((r) => {
            const name = apiName(r.apiId);
            return <article key={r.id} className="space-y-1 py-3 text-xs first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  <span>{name}</span>
                  {name !== r.apiId && <span className="font-mono text-xs font-normal text-[var(--text-muted)]">{r.apiId}</span>}
                </div>
                <Badge tone={r.state === "APPROVED" ? "success" : r.state === "REJECTED" ? "danger" : "violet"}>
                  {t(r.state === "APPROVED" ? "apps.requestApproved" : r.state === "REJECTED" ? "apps.requestRejected" : "apps.requestPending")}
                </Badge>
              </div>
              <p className="text-[var(--text-secondary)]">{r.requestedFields?.join(", ") || t("consumers.defaultFields")} · {r.rateLimitPerMin}/min</p>
              {r.requestedExpiresAt && <p className="text-[var(--text-secondary)]">{t("apps.renewUntil", {date: fmt(r.requestedExpiresAt)})}</p>}
            </article>;
          })}
        </div>
        {!selected.bindings.length && !selected.requests.length && <p className="text-xs text-[var(--text-muted)]">{t("apps.noAccess")}</p>}
      </Panel>
    </>}
  </div>;
}
