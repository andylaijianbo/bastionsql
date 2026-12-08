import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CheckCircle2, FileCheck2, KeyRound, Play, Rocket, Search, ShieldAlert, XCircle } from "lucide-react";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import {
  Badge,
  EmptyState,
  NoticeBanner,
  PageHeader,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  type BadgeTone,
} from "../components/ui";

type FilterState = "ALL" | "PROPOSED" | "APPROVED" | "ACTIVATED" | "REJECTED";
type QueueTab = "candidates" | "requests";

export default function GovernanceView() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const candsQ = useQuery({ queryKey: queryKeys.candidates, queryFn: () => api.listCandidates() });
  const reqsQ = useQuery({ queryKey: queryKeys.accessRequests, queryFn: () => api.listAccessRequests() });
  const [queueTab, setQueueTab] = useState<QueueTab>("candidates");
  const [commentById, setCommentById] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<FilterState>("ALL");
  const [search, setSearch] = useState("");

  const act = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    setNotice(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: queryKeys.candidates });
      await qc.invalidateQueries({ queryKey: queryKeys.accessRequests });
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      await qc.invalidateQueries({ queryKey: queryKeys.audit });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  };

  const candidates = candsQ.data?.items || [];
  const accessRequests = reqsQ.data?.items || [];
  const pendingAccessCount = accessRequests.filter((r) => r.state === "PENDING").length;

  const filteredAccess = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return accessRequests;
    return accessRequests.filter(
      (r) =>
        r.consumerId.toLowerCase().includes(q) ||
        r.apiId.toLowerCase().includes(q) ||
        r.requestedBy.toLowerCase().includes(q)
    );
  }, [accessRequests, search]);

  const counts = useMemo(() => {
    const map: Record<FilterState, number> = {
      ALL: candidates.length,
      PROPOSED: 0,
      APPROVED: 0,
      ACTIVATED: 0,
      REJECTED: 0,
    };
    for (const c of candidates) {
      if (c.state === "PROPOSED" || c.state === "APPROVED" || c.state === "ACTIVATED" || c.state === "REJECTED") {
        map[c.state]++;
      }
    }
    return map;
  }, [candidates]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return candidates.filter((c) => {
      if (stateFilter !== "ALL" && c.state !== stateFilter) return false;
      if (!q) return true;
      return (
        c.apiId.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q) ||
        c.proposedBy.toLowerCase().includes(q)
      );
    });
  }, [candidates, stateFilter, search]);

  return (
    <div className="space-y-6">
      <PageHeader title={t("governance.title")} subtitle={t("governance.subtitle")} />

      {/* Queue Switcher */}
      <div
        role="tablist"
        aria-label="Governance queue type"
        className="flex w-fit flex-wrap gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={queueTab === "candidates"}
          onClick={() => setQueueTab("candidates")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            queueTab === "candidates"
              ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <FileCheck2 className="h-3.5 w-3.5" />
          <span>{t("governance.tabCandidates")}</span>
          <span className="tabular-nums font-mono text-[10px] opacity-80">{candidates.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={queueTab === "requests"}
          onClick={() => setQueueTab("requests")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            queueTab === "requests"
              ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <KeyRound className="h-3.5 w-3.5" />
          <span>{t("governance.tabAccessRequests")}</span>
          {pendingAccessCount > 0 && (
            <span className="tabular-nums rounded-full bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--warning-fg)]">
              {pendingAccessCount}
            </span>
          )}
        </button>
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {queueTab === "candidates" ? (
          <div
            role="tablist"
            aria-label="Candidate state filter"
            className="flex flex-wrap gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
          >
          {(["ALL", "PROPOSED", "APPROVED", "ACTIVATED", "REJECTED"] as FilterState[]).map((st) => {
            const active = stateFilter === st;
            return (
              <button
                key={st}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setStateFilter(st)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{st === "ALL" ? t("common.all") : st}</span>
                <span className="tabular-nums font-mono text-[10px] opacity-75">{counts[st]}</span>
              </button>
            );
          })}
          </div>
        ) : (
          <div />
        )}

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={
              queueTab === "candidates"
                ? t("governance.searchPlaceholder")
                : t("governance.searchAccessPlaceholder")
            }
            className={`${inputCls} pl-8`}
          />
        </div>
      </div>

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {queueTab === "candidates" ? (
      <div className="space-y-4">
        {filtered.map((cand) => {
          const busy = busyId === cand.id;
          const acc = cand.risk?.acceptance;
          const risk = (cand.risk?.riskLevel || "LOW").toUpperCase();
          const accentStrip =
            risk === "HIGH"
              ? "border-l-rose-500"
              : risk === "MEDIUM"
              ? "border-l-amber-500"
              : "border-l-sky-500";
          const riskTone: BadgeTone = risk === "HIGH" ? "danger" : risk === "MEDIUM" ? "warning" : "accent";

          return (
            <div
              key={cand.id}
              style={{ boxShadow: "var(--shadow-card)" }}
              className={`space-y-4 rounded-xl border border-l-4 border-[var(--border-subtle)] ${accentStrip} bg-[var(--bg-surface)] p-5`}
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{cand.apiId}</span>
                    <Badge tone="neutral">{cand.environment}</Badge>
                    <StateBadge state={cand.state} />
                    <Badge tone={riskTone}>{risk}</Badge>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--text-secondary)]">
                    <span>
                      ID: <code className="font-mono text-[var(--text-primary)]">{cand.id}</code>
                    </span>
                    <span>
                      {t("governance.proposedBy")}:{" "}
                      <strong className="text-[var(--text-primary)]">{cand.proposedBy}</strong> ({cand.proposedVia})
                    </span>
                    <span>
                      {t("governance.requiredRole")}:{" "}
                      <strong className="text-[var(--text-primary)]">{cand.risk?.requiredRole || "reviewer"}</strong>
                    </span>
                    <span className="tabular-nums">
                      {t("governance.baseRelease")}:{" "}
                      <code className="font-mono text-[var(--text-primary)]">v{cand.baseReleaseNo}</code>
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      act(cand.id, async () => {
                        await api.runAcceptance(cand.id);
                        setNotice({ kind: "ok", text: `Acceptance re-executed for ${cand.id}` });
                      })
                    }
                    className={btnSecondaryCls}
                  >
                    <Play className="h-3.5 w-3.5" />
                    {t("governance.rerunAcceptance")}
                  </button>

                  {cand.state === "PROPOSED" && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          act(cand.id, async () => {
                            await api.approveCandidate(cand.id, commentById[cand.id] || "");
                            setNotice({ kind: "ok", text: `Approved ${cand.id}` });
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {t("governance.approve")}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          act(cand.id, async () => {
                            await api.rejectCandidate(cand.id, commentById[cand.id] || "Needs revision");
                            setNotice({ kind: "ok", text: `Requested changes on ${cand.id}` });
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-1.5 text-xs font-medium text-[var(--danger-fg)] transition hover:opacity-90 disabled:opacity-50"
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
                      onClick={() =>
                        act(cand.id, async () => {
                          await api.activateCandidate(cand.id);
                          setNotice({ kind: "ok", text: `Activated release for ${cand.apiId}` });
                        })
                      }
                      className={btnPrimaryCls}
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
                  className={inputCls}
                />
              )}

              <div className="grid gap-4 md:grid-cols-2">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5">
                  <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                    <span className="flex items-center gap-1.5">
                      <ShieldAlert className="h-3.5 w-3.5 text-[var(--warning-fg)]" />
                      {t("governance.impactDiff")}
                    </span>
                    {cand.risk?.diff?.sqlChanged && <Badge tone="warning">{t("governance.sqlChanged")}</Badge>}
                  </div>
                  <ul className="space-y-1 text-xs text-[var(--text-secondary)]">
                    {cand.risk?.reasons?.length ? (
                      cand.risk.reasons.map((reason, i) => (
                        <li key={`${reason.code}-${i}`} className="flex items-start gap-2">
                          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--text-muted)]" />
                          <span>
                            {t(`governance.riskReasons.${reason.code}`, {
                              ...reason.params,
                              defaultValue: reason.text || reason.code,
                            })}
                          </span>
                        </li>
                      ))
                    ) : (
                      <li className="flex items-start gap-2">
                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--text-muted)]" />
                        <span>{t("governance.baselineCandidate")}</span>
                      </li>
                    )}
                  </ul>
                  {cand.risk?.ruleHits && cand.risk.ruleHits.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-[var(--text-muted)]">{t("governance.ruleHits")}:</span>
                      {cand.risk.ruleHits.map((rule) => (
                        <Badge key={rule} tone="accent">
                          {rule}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5">
                  <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                    <span>{t("governance.acceptanceTitle")}</span>
                    {acc && <Badge tone={acc.passed ? "success" : "danger"}>{acc.passed ? "PASS" : "FAIL"}</Badge>}
                  </div>
                  {acc?.cases?.length ? (
                    <div className="space-y-1.5 text-xs">
                      {acc.cases.map((c) => (
                        <div
                          key={c.name}
                          className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px]"
                        >
                          <span className="truncate text-[var(--text-primary)]">{c.name}</span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Badge tone={c.httpOk ? "success" : "danger"}>HTTP {c.httpOk ? "OK" : "ERR"}</Badge>
                            <Badge tone={c.mcpOk ? "success" : "danger"}>MCP {c.mcpOk ? "OK" : "ERR"}</Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[var(--text-muted)]">{t("common.noData")}</p>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {filtered.length === 0 && <EmptyState icon={<FileCheck2 className="h-5 w-5" />} title={t("common.noData")} />}
      </div>
      ) : (
        <div className="space-y-4">
          {filteredAccess.map((req) => {
            const busy = busyId === req.id;
            const strip =
              req.state === "APPROVED"
                ? "border-l-emerald-500"
                : req.state === "REJECTED"
                ? "border-l-rose-500"
                : "border-l-blue-500";
            return (
              <div
                key={req.id}
                style={{ boxShadow: "var(--shadow-card)" }}
                className={`space-y-3 rounded-xl border border-l-4 border-[var(--border-subtle)] ${strip} bg-[var(--bg-surface)] p-5`}
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{req.consumerId}</span>
                      <span className="text-xs text-[var(--text-muted)]">-&gt;</span>
                      <span className="font-mono text-sm font-semibold text-[var(--accent-fg)]">{req.apiId}</span>
                      <Badge tone="neutral">{req.environment}</Badge>
                      <StateBadge state={req.state} />
                      <Badge tone="neutral" className="tabular-nums">{`${req.rateLimitPerMin}/min`}</Badge>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--text-secondary)]">
                      <span>
                        ID: <code className="font-mono text-[var(--text-primary)]">{req.id}</code>
                      </span>
                      <span>
                        {t("governance.requestedBy")}:{" "}
                        <strong className="text-[var(--text-primary)]">{req.requestedBy}</strong>
                      </span>
                      {req.reviewedBy && (
                        <span>
                          Reviewer: <strong className="text-[var(--text-primary)]">{req.reviewedBy}</strong>
                        </span>
                      )}
                      {req.bindingId && (
                        <span>
                          Binding: <code className="font-mono text-[var(--success-fg)]">{req.bindingId}</code>
                        </span>
                      )}
                    </div>
                  </div>

                  {req.state === "PENDING" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          act(req.id, async () => {
                            await api.approveAccessRequest(req.id, commentById[req.id] || "");
                            setNotice({ kind: "ok", text: `Approved & granted binding for ${req.consumerId} -> ${req.apiId}` });
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {t("governance.approveGrant")}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          act(req.id, async () => {
                            await api.rejectAccessRequest(req.id, commentById[req.id] || "Access denied");
                            setNotice({ kind: "ok", text: `Rejected access request ${req.id}` });
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-1.5 text-xs font-medium text-[var(--danger-fg)] transition hover:opacity-90 disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {t("governance.rejectRequest")}
                      </button>
                    </div>
                  )}
                </div>

                {req.state === "PENDING" && (
                  <input
                    value={commentById[req.id] || ""}
                    onChange={(e) => setCommentById({ ...commentById, [req.id]: e.target.value })}
                    placeholder={t("governance.decisionComment")}
                    className={inputCls}
                  />
                )}

                <div className="grid gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 text-xs md:grid-cols-2">
                  <div>
                    <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {t("governance.requestedFields")}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {req.requestedFields?.length ? (
                        req.requestedFields.map((f) => (
                          <Badge key={f} tone="accent">
                            {f}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-[var(--text-secondary)]">{t("consumers.defaultFields")}</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {t("governance.justification")}
                    </div>
                    <p className="text-[var(--text-primary)]">{req.reason || "-"}</p>
                  </div>
                </div>
              </div>
            );
          })}
          {filteredAccess.length === 0 && (
            <EmptyState icon={<KeyRound className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </div>
      )}
    </div>
  );
}

function StateBadge({ state }: { state: string }) {
  const tone: BadgeTone =
    state === "ACTIVATED"
      ? "success"
      : state === "APPROVED"
      ? "accent"
      : state === "REJECTED"
      ? "danger"
      : "violet";
  return <Badge tone={tone}>{state}</Badge>;
}
