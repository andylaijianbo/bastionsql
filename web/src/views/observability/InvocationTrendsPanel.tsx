import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { ReleaseEnvironment } from "../../api/client";
import { workbench, type TrendPoint } from "../../api/workbench";
import { queryKeys } from "../../api/queryKeys";
import EnvironmentSelect from "../../components/EnvironmentSelect";
import QueryError from "../../components/QueryError";
import { ActionButton, Panel, inputCls, selectCls } from "../../components/ui";

function failureRate(point: TrendPoint) {
  return point.calls ? `${Number((100 * point.failures / point.calls).toFixed(2))}%` : "—";
}

const filterLabelCls = "inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-xs font-medium text-[var(--text-secondary)]";

export default function InvocationTrendsPanel() {
  const { t } = useTranslation();
  const [env, setEnv] = useState<ReleaseEnvironment>("prod");
  const [days, setDays] = useState(7);
  const [filter, setFilter] = useState({apiId: "", consumerId: ""});
  const [applied, setApplied] = useState(filter);
  const q = useQuery({ queryKey: queryKeys.trends(env, days, applied.apiId, applied.consumerId),
    queryFn: () => workbench.trends(env, days, applied.apiId, applied.consumerId) });
  // Trends are not refreshed by server events (see queryKeys.trends), so
  // applying an unchanged filter refreshes them explicitly.
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const next = {apiId: filter.apiId.trim(), consumerId: filter.consumerId.trim()};
    if (next.apiId === applied.apiId && next.consumerId === applied.consumerId) void q.refetch();
    else setApplied(next);
  };
  const total = q.data?.total;
  const denials = Object.entries(q.data?.denials || {}).sort((a,b) => b[1] - a[1]);
  return <Panel title={t("ops.trends")}>
    <form onSubmit={apply} className="flex flex-wrap items-end gap-3">
      <EnvironmentSelect value={env} onChange={setEnv} />
      <label className={filterLabelCls}>
        {t("ops.window")}
        <select className={selectCls} value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 30].map(n => <option key={n} value={n}>{t("ops.days", { count: n })}</option>)}
        </select>
      </label>
      <label className={filterLabelCls}>
        {t("ops.apiId")}
        <input className={`${inputCls} w-36 py-1.5`} value={filter.apiId} onChange={e => setFilter({...filter, apiId:e.target.value})} />
      </label>
      <label className={filterLabelCls}>
        {t("ops.applicationId")}
        <input className={`${inputCls} w-36 py-1.5`} value={filter.consumerId} onChange={e => setFilter({...filter, consumerId:e.target.value})} />
      </label>
      <ActionButton type="submit" variant="secondary" pending={q.isFetching}>{t("ops.apply")}</ActionButton>
    </form>
    <QueryError queries={[q]} />
    {q.isLoading && <p className="mt-4 text-xs text-[var(--text-secondary)]">{t("common.loading")}</p>}
    {q.data?.incomplete && <p role="status" className="mt-3 text-xs text-[var(--warning-fg)]">{t("ops.flags.incomplete")}</p>}
    {total && <div className="mt-4 space-y-4">
      <dl className="grid grid-cols-3 gap-px overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--border-subtle)]">
        {[
          [t("ops.calls"), String(total.calls)],
          [t("ops.failureRate"), failureRate(total)],
          [t("ops.p95"), total.p95Ms == null ? "—" : `${total.p95Ms} ms`],
        ].map(([label, value]) => (
          <div key={label} className="bg-[var(--bg-surface)] px-3 py-2.5">
            <dt className="text-xs text-[var(--text-secondary)]">{label}</dt>
            <dd className="tabular-nums mt-0.5 text-lg font-semibold text-[var(--text-primary)]">{value}</dd>
          </div>
        ))}
      </dl>
      {total.calls ? (
        <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)]">
              <tr>
                {[t("ops.date"), t("ops.calls"), t("ops.failureRate"), t("ops.p95")].map(h => (
                  <th key={h} className="px-3 py-2 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {q.data?.days.map(p => (
                <tr key={p.day} className="border-t border-[var(--border-subtle)] text-[var(--text-secondary)]">
                  <td className="px-3 py-1.5 font-mono">{p.day}</td>
                  <td className="px-3 py-1.5">{p.calls}</td>
                  <td className="px-3 py-1.5">{failureRate(p)}</td>
                  <td className="px-3 py-1.5">{p.p95Ms == null ? "—" : `${p.p95Ms} ms`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="text-xs text-[var(--text-secondary)]">{t("ops.noCalls")}</p>}
      {!!denials.length && (
        <div className="text-xs">
          <div className="mb-1 font-medium text-[var(--text-secondary)]">{t("ops.denials")}</div>
          <ul className="space-y-0.5 font-mono text-[var(--text-primary)]">
            {denials.map(([reason, count]) => (
              <li key={reason} className="flex justify-between gap-4">
                <span>{reason}</span>
                <span className="tabular-nums text-[var(--text-secondary)]">{count}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>}
  </Panel>;
}
