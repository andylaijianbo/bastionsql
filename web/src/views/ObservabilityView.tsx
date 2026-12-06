import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Download, ShieldAlert, ShieldCheck } from "lucide-react";
import { api } from "../api/client";

export default function ObservabilityView() {
  const { t } = useTranslation();
  const invQ = useQuery({ queryKey: ["invocations"], queryFn: api.listInvocations });
  const audQ = useQuery({ queryKey: ["audit"], queryFn: api.listAudit });

  const handleExport = async () => {
    const snap = await api.exportSnapshot();
    const blob = new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "bastionsql-snapshot.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  const verified = audQ.data?.verified ?? true;
  const auditItems = audQ.data?.items || [];
  const invItems = invQ.data?.items || [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-white">{t("observability.title")}</h2>
          <p className="mt-1 text-sm text-slate-400">{t("observability.subtitle")}</p>
        </div>
        <div className="flex items-center gap-3">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
              verified
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-rose-500/40 bg-rose-500/10 text-rose-300"
            }`}
          >
            {verified ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
            {verified ? t("observability.chainVerified") : t("observability.chainTampered")}
          </span>
          <button
            type="button"
            onClick={() => void handleExport()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:border-sky-400"
          >
            <Download className="h-3.5 w-3.5" />
            {t("observability.exportSnapshot")}
          </button>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-300">
            {t("observability.invocationsTitle")} ({invItems.length})
          </h3>
          <div className="max-h-96 overflow-y-auto space-y-2 font-mono text-[11px]">
            {invItems.map((inv) => (
              <div key={inv.id} className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
                <div className="flex items-center justify-between">
                  <span className="text-white">{inv.apiId} ({inv.channel})</span>
                  <span className={inv.outcome === "allow" ? "text-emerald-400" : "text-rose-400"}>
                    {inv.outcome} {inv.errorCode ? `· ${inv.errorCode}` : ""}
                  </span>
                </div>
                <div className="mt-1 text-slate-400">
                  rows={inv.rowCount} · {inv.durationMs}ms · trace={inv.traceId}
                </div>
              </div>
            ))}
            {invItems.length === 0 && <p className="text-xs text-slate-500">{t("common.noData")}</p>}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-300">
            {t("observability.auditTitle")} ({auditItems.length})
          </h3>
          <div className="max-h-96 overflow-y-auto space-y-2 font-mono text-[11px]">
            {auditItems.map((ev) => (
              <div key={ev.seq} className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
                <div className="flex items-center justify-between">
                  <span className="text-sky-300">#{ev.seq} {ev.action}</span>
                  <span className="text-slate-400">{ev.actorId}</span>
                </div>
                <div className="mt-0.5 text-slate-300">{ev.resourceType}:{ev.resourceId}</div>
                <div className="mt-0.5 truncate text-[10px] text-slate-500">hmac={ev.eventHash}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
