import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Play, Rocket, ShieldAlert, XCircle } from "lucide-react";
import { api } from "../api/client";

export default function GovernanceView() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const candsQ = useQuery({ queryKey: ["candidates"], queryFn: () => api.listCandidates() });
  const [commentById, setCommentById] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const act = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    setNotice(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["candidates"] });
      await qc.invalidateQueries({ queryKey: ["apis"] });
      await qc.invalidateQueries({ queryKey: ["audit"] });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const candidates = candsQ.data?.items || [];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">{t("governance.title")}</h2>
        <p className="mt-1 text-sm text-slate-400">{t("governance.subtitle")}</p>
      </div>

      {notice && (
        <div
          className={`rounded-lg border px-4 py-2.5 text-xs ${
            notice.kind === "ok"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
              : "border-rose-500/40 bg-rose-500/10 text-rose-300"
          }`}
        >
          {notice.text}
        </div>
      )}

      <div className="space-y-4">
        {candidates.map((cand) => {
          const busy = busyId === cand.id;
          const acc = cand.risk?.acceptance;
          return (
            <div key={cand.id} className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono text-sm font-semibold text-white">{cand.apiId}</span>
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-xs text-slate-300">{cand.environment}</span>
                    <StateBadge state={cand.state} />
                    <span className="rounded bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-300">
                      {cand.risk?.riskLevel || "LOW"}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-4 text-xs text-slate-400">
                    <span>ID: <code className="text-slate-300">{cand.id}</code></span>
                    <span>{t("governance.proposedBy")}: <strong className="text-slate-200">{cand.proposedBy}</strong> ({cand.proposedVia})</span>
                    <span>{t("governance.requiredRole")}: <strong className="text-slate-200">{cand.risk?.requiredRole || "reviewer"}</strong></span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act(cand.id, async () => {
                      await api.runAcceptance(cand.id);
                      setNotice({ kind: "ok", text: `Acceptance re-executed for ${cand.id}` });
                    })}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:border-sky-400"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {t("governance.rerunAcceptance")}
                  </button>

                  {cand.state === "PROPOSED" && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => act(cand.id, async () => {
                          await api.approveCandidate(cand.id, commentById[cand.id] || "");
                          setNotice({ kind: "ok", text: `Approved ${cand.id}` });
                        })}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-emerald-400"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {t("governance.approve")}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => act(cand.id, async () => {
                          await api.rejectCandidate(cand.id, commentById[cand.id] || "Needs revision");
                          setNotice({ kind: "ok", text: `Requested changes on ${cand.id}` });
                        })}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {t("governance.reject")}
                      </button>
                    </>
                  )}

                  {cand.state === "APPROVED" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => act(cand.id, async () => {
                        await api.activateCandidate(cand.id);
                        setNotice({ kind: "ok", text: `Activated release for ${cand.apiId}` });
                      })}
                      className="inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-sky-400"
                    >
                      <Rocket className="h-3.5 w-3.5" />
                      {t("governance.activate")}
                    </button>
                  )}
                </div>
              </div>

              {cand.state === "PROPOSED" && (
                <input
                  value={commentById[cand.id] || ""}
                  onChange={(e) => setCommentById({ ...commentById, [cand.id]: e.target.value })}
                  placeholder={t("governance.decisionComment")}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 outline-none focus:border-sky-500"
                />
              )}

              <div className="grid gap-4 md:grid-cols-2">
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-300">
                    <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
                    {t("governance.impactDiff")}
                  </div>
                  <ul className="space-y-1 text-xs text-slate-400">
                    {(cand.risk?.reasons || ["Baseline candidate"]).map((r, i) => (
                      <li key={i}>• {r}</li>
                    ))}
                  </ul>
                  {cand.risk?.ruleHits && cand.risk.ruleHits.length > 0 && (
                    <div className="mt-2 flex gap-1.5">
                      {cand.risk.ruleHits.map((rule) => (
                        <span key={rule} className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                          {rule}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                  <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-300">
                    <span>{t("governance.acceptanceTitle")}</span>
                    {acc && (
                      <span className={acc.passed ? "text-emerald-400" : "text-rose-400"}>
                        {acc.passed ? "PASS" : "FAIL"}
                      </span>
                    )}
                  </div>
                  {acc?.cases?.length ? (
                    <div className="space-y-1 text-xs">
                      {acc.cases.map((c) => (
                        <div key={c.name} className="flex items-center justify-between font-mono text-[11px]">
                          <span className="text-slate-300">{c.name}</span>
                          <span className={c.passed ? "text-emerald-400" : "text-rose-400"}>
                            HTTP:{c.httpOk ? "OK" : "ERR"} · MCP:{c.mcpOk ? "OK" : "ERR"}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">{t("common.noData")}</p>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {candidates.length === 0 && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-8 text-center text-sm text-slate-400">
            {t("common.noData")}
          </div>
        )}
      </div>
    </div>
  );
}

function StateBadge({ state }: { state: string }) {
  const cls =
    state === "ACTIVATED"
      ? "bg-emerald-500/15 text-emerald-300"
      : state === "APPROVED"
      ? "bg-sky-500/15 text-sky-300"
      : state === "REJECTED"
      ? "bg-rose-500/15 text-rose-300"
      : "bg-violet-500/15 text-violet-300";
  return <span className={`rounded px-2 py-0.5 font-mono text-[11px] font-medium ${cls}`}>{state}</span>;
}
