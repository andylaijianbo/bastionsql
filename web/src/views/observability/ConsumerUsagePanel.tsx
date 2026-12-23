import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Download, TriangleAlert } from "lucide-react";
import type { ReleaseEnvironment } from "../../api/client";
import { workbench } from "../../api/workbench";
import { queryKeys } from "../../api/queryKeys";
import EnvironmentSelect from "../../components/EnvironmentSelect";
import QueryError from "../../components/QueryError";
import { btnSecondaryCls, selectCls } from "../../components/ui";
import { useFormatDate } from "../../i18n/format";

function formatCount(n: number) {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatBytes(n: number) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function severityTone(severity: string) {
  return severity === "critical"
    ? "border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger-fg)]"
    : "border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning-fg)]";
}

export default function ConsumerUsagePanel() {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const [env, setEnv] = useState<ReleaseEnvironment>("prod");
  const [days, setDays] = useState(7);
  const [focus, setFocus] = useState(() => new URLSearchParams(window.location.search).get("consumer") || "");
  const q = useQuery({
    queryKey: queryKeys.consumerUsage(env, days),
    queryFn: () => workbench.usageConsumers(env, days),
  });
  const items = useMemo(
    () => (q.data?.items || []).filter((item) => !focus || item.consumerId === focus),
    [q.data, focus],
  );
  const anomalies = useMemo(
    () => (q.data?.anomalies || []).filter((a) => !focus || a.consumerId === focus),
    [q.data, focus],
  );
  const csvHref = workbench.usageConsumersCsvUrl(env, days);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <EnvironmentSelect value={env} onChange={setEnv} />
          <label className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-xs font-medium text-[var(--text-secondary)]">
            {t("ops.window")}
            <select className={selectCls} value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 30].map((n) => (
                <option key={n} value={n}>{t("ops.days", { count: n })}</option>
              ))}
            </select>
          </label>
          {focus && (
            <button
              type="button"
              onClick={() => setFocus("")}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              {t("ops.filteredConsumer", { id: focus })} · {t("ops.clearFilter")}
            </button>
          )}
        </div>
        <a href={csvHref} download className={`${btnSecondaryCls} inline-flex items-center gap-1.5 text-xs`}>
          <Download className="h-3.5 w-3.5" />
          {t("ops.exportCsv")}
        </a>
      </div>

      <QueryError queries={[q]} />

      {q.isLoading && <p className="text-xs text-[var(--text-secondary)]">{t("common.loading")}</p>}

      {q.isSuccess && anomalies.length > 0 && (
        <div className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3">
          <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-[var(--warning-fg)]">
            <TriangleAlert className="h-3.5 w-3.5" />
            {t("ops.anomalies")}
          </div>
          <ul className="space-y-1.5">
            {anomalies.map((a) => (
              <li key={`${a.consumerId}:${a.rule}`} className="flex flex-wrap items-center gap-2 text-xs">
                <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${severityTone(a.severity)}`}>
                  {a.severity}
                </span>
                <span className="font-mono text-[var(--text-primary)]">{a.consumerId}</span>
                <span className="text-[var(--text-secondary)]">{a.rule.replace(/_/g, " ")}: {a.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {q.isSuccess && items.length === 0 && (
        <p className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-6 text-center text-xs text-[var(--text-secondary)]">
          {t("ops.usageNoCalls")}
        </p>
      )}

      {items.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead className="bg-[var(--bg-inset)] text-[var(--text-muted)]">
              <tr>
                {[
                  t("ops.consumer"),
                  t("ops.calls"),
                  t("ops.nonAllowRate"),
                  t("ops.p95"),
                  t("ops.rows"),
                  t("ops.bytes"),
                  t("ops.channels"),
                  t("ops.denials"),
                  t("ops.lastSeen"),
                ].map((h) => (
                  <th key={h} className="whitespace-nowrap px-3 py-2 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const rate = item.requests > 0 ? item.errorRate * 100 : null;
                const denials = Object.entries(item.denials || {}).sort((a, b) => b[1] - a[1]);
                const channels = Object.entries(item.channels || {}).sort((a, b) => b[1] - a[1]);
                return (
                  <tr key={item.consumerId} className="border-t border-[var(--border-subtle)] align-top text-[var(--text-secondary)]">
                    <td className="px-3 py-2">
                      <div className="font-medium text-[var(--text-primary)]">{item.consumerName || item.consumerId}</div>
                      <div className="font-mono text-[10px] text-[var(--text-muted)]">
                        {item.consumerId}{item.team ? ` · ${item.team}` : ""}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-[var(--text-primary)]">{item.requests}</td>
                    <td className="px-3 py-2">
                      {rate === null ? (
                        "—"
                      ) : (
                        <span className={rate >= 20 ? "font-semibold text-[var(--danger-fg)]" : ""}>
                          {rate.toFixed(1)}%
                        </span>
                      )}
                      {item.denied > 0 && (
                        <div className="text-[10px] text-[var(--text-muted)]">
                          {t("ops.deniedCalls", { count: item.denied })}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">{item.p95Ms == null ? "—" : `${item.p95Ms} ms`}</td>
                    <td className="px-3 py-2">{formatCount(item.rows)}</td>
                    <td className="px-3 py-2">{formatBytes(item.bytes)}</td>
                    <td className="px-3 py-2">
                      {channels.length === 0 ? "—" : channels.map(([ch, n]) => (
                        <div key={ch} className="whitespace-nowrap font-mono text-[11px]">{ch} {n}</div>
                      ))}
                    </td>
                    <td className="px-3 py-2">
                      {denials.length === 0 ? "—" : denials.slice(0, 2).map(([code, n]) => (
                        <div key={code} className="whitespace-nowrap font-mono text-[10px]" title={code}>
                          {code} × {n}
                        </div>
                      ))}
                      {denials.length > 2 && (
                        <div className="text-[10px] text-[var(--text-muted)]">+{denials.length - 2}</div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-[11px] text-[var(--text-muted)]">
                      {fmt(item.lastSeen)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
