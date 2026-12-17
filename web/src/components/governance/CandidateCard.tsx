import { useTranslation } from "react-i18next";
import { CheckCircle2, Play, Rocket, ShieldAlert, XCircle } from "lucide-react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type CandidateItem, type WorkflowDependency } from "../../api/client";
import { routeHash } from "../app/route";
import { queryKeys } from "../../api/queryKeys";
import { useCan } from "../permissions";
import QueryError from "../QueryError";
import { DefinitionDiff } from "../../views/studio/ReleasesPanel";
import { Badge, btnDangerCls, btnPrimaryCls, btnSecondaryCls, btnSuccessCls, inputCls, type BadgeTone } from "../ui";
import StateBadge from "./StateBadge";

interface CandidateCardProps {
  candidate: CandidateItem;
  busy: boolean;
  comment: string;
  onCommentChange: (value: string) => void;
  onRerunAcceptance: () => void;
  onApprove: () => void;
  onReject: () => void;
  onActivate: () => void;
}

function formatAcceptanceTime(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function CandidateCard({
  candidate,
  busy,
  comment,
  onCommentChange,
  onRerunAcceptance,
  onApprove,
  onReject,
  onActivate,
}: CandidateCardProps) {
  const { t, i18n } = useTranslation();
  const canInspect = useCan("api:approve");
  const canRerun = useCan("api:edit") && ["PROPOSED", "APPROVED"].includes(candidate.state);
  const [expanded, setExpanded] = useState(false);
  const impact = useQuery({ queryKey: queryKeys.candidateImpact(candidate.id), queryFn: () => api.getCandidateImpact(candidate.id), enabled: canInspect && expanded });
  const base = useQuery({ queryKey: queryKeys.apiDetail(candidate.apiId, candidate.environment), queryFn: () => api.getAPI(candidate.apiId, candidate.environment),
    enabled: canInspect && expanded && !!candidate.definition && candidate.baseReleaseNo > 0 });
  const source = candidate.risk?.source;
  const changedBindings = impact.data?.bindings.filter((binding) => binding.changes.length > 0) ?? [];
  const acceptance = candidate.risk?.acceptance;
  const acceptanceCases = acceptance?.cases ?? [];
  const failingCases = acceptanceCases.filter((testCase) => !testCase.passed);
  const acceptanceUnexplained = Boolean(acceptance && !acceptance.passed && failingCases.length === 0);
  const acceptanceTime = formatAcceptanceTime(acceptance?.executedAt, i18n.language);
  const risk = (candidate.risk?.riskLevel || "LOW").toUpperCase();
  let accentStrip = "border-l-[var(--accent-fg)]";
  let riskTone: BadgeTone = "accent";
  if (risk === "HIGH") {
    accentStrip = "border-l-[var(--danger-fg)]";
    riskTone = "danger";
  } else if (risk === "MEDIUM") {
    accentStrip = "border-l-[var(--warning-fg)]";
    riskTone = "warning";
  }

  return (
    <div
      style={{ boxShadow: "var(--shadow-card)" }}
      className={`space-y-4 rounded-xl border border-l-4 border-[var(--border-subtle)] ${accentStrip} bg-[var(--bg-surface)] p-5`}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{candidate.apiId}</span>
            <Badge tone="neutral">{candidate.environment}</Badge>
            <StateBadge state={candidate.state} />
            {candidate.risk?.batchId && <Badge tone="accent">{t("ops.batch")} · {candidate.risk.batchId}</Badge>}
            <Badge tone={riskTone}>{risk}</Badge>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--text-secondary)]">
            <span>
              {t("common.id")}: <code className="font-mono text-[var(--text-primary)]">{candidate.id}</code>
            </span>
            <span>
              {t("governance.proposedBy")}:{" "}
              <strong className="text-[var(--text-primary)]">{candidate.proposedBy}</strong> ({candidate.proposedVia})
            </span>
            <span>
              {t("governance.requiredRole")}:{" "}
              <strong className="text-[var(--text-primary)]">{candidate.risk?.requiredRole || "reviewer"}</strong>
            </span>
            <span className="tabular-nums">
              {t("governance.baseRelease")}:{" "}
              <code className="font-mono text-[var(--text-primary)]">v{candidate.baseReleaseNo}</code>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canRerun && <button type="button" disabled={busy} onClick={onRerunAcceptance} className={btnSecondaryCls}>
            <Play className="h-3.5 w-3.5" />
            {t("governance.rerunAcceptance")}
          </button>}

          {candidate.state === "PROPOSED" && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={onApprove}
                className={btnSuccessCls}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t("governance.approve")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onReject}
                className={btnDangerCls}
              >
                <XCircle className="h-3.5 w-3.5" />
                {t("governance.reject")}
              </button>
            </>
          )}

          {candidate.state === "APPROVED" && !candidate.risk?.batchId && (
            <button type="button" disabled={busy} onClick={onActivate} className={btnPrimaryCls}>
              <Rocket className="h-3.5 w-3.5" />
              {t("governance.activate")}
            </button>
          )}
        </div>
      </div>

      {source && <p className="break-all text-xs">{t("promotion.source")} · {source.environment} v{source.releaseNo} → {candidate.environment}
        {source.targetDataSource && <> · {source.dataSource} → {source.targetDataSource}</>}<br/><code>{source.definitionHash}</code></p>}
      {canInspect && <div className="space-y-2 text-xs"><button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className={btnSecondaryCls}>{t("promotion.impact")}</button>
        {expanded && <div className="space-y-3 rounded-lg bg-[var(--bg-inset)] p-3">
          <QueryError queries={[impact, base]} />
          {impact.isLoading && <p>{t("common.loading")}</p>}
          {candidate.definition && (base.isSuccess || !candidate.baseReleaseNo) && <DefinitionDiff
            baseline={base.data?.releases?.find((r) => r.releaseNo === candidate.baseReleaseNo && r.environment === candidate.environment)} draft={candidate.definition} />}
          {impact.data && <>
            {(impact.data.compatibility.length > 0 || impact.data.permissions.length > 0) && <>
              <h4 className="font-semibold">{t("promotion.contractChanges")}</h4>
              <ul>{[...impact.data.compatibility, ...impact.data.permissions].map((change) =>
                <li key={change.code + change.subject}>{change.channel} · {change.code} · {change.subject}</li>)}</ul>
            </>}
            <h4 className="font-semibold">{t("promotion.bindings")}</h4>
            {changedBindings.length ? <ul>{changedBindings.map((b) => <li key={b.bindingId}>
              <code>{b.consumerId} · {b.bindingId}</code>
              {b.changes.map((c, i) => <div className="pl-3" key={i}>{c.channel} · {c.code} · {c.subject}</div>)}
            </li>)}</ul> : <p>{t("common.noData")}</p>}
            <h4 className="font-semibold">{t("promotion.observed")}</h4>
            <p>{impact.data.observedConsumers.join(", ") || t("common.noData")}</p>
            {candidate.state === "ACTIVATED" && <section className="space-y-2">
              <h4 className="font-semibold">{t("governance.applicationSmoke")}</h4>
              {!impact.data.applicationSmoke?.length && <p>{t("governance.smokeNotRun")}</p>}
              {impact.data.applicationSmoke?.map((report, i) => <article key={report.http.traceId + i} className="space-y-1">
                <strong>{report.consumerId} · {report.environment} · v{report.releaseNo}</strong>{" "}
                <Badge tone={report.passed ? "success" : "danger"}>{report.passed ? "PASS" : "FAIL"}</Badge>
                <p>{t("governance.expectedFields")} · {report.expectedFields.join(", ")}</p>
                {(["http", "mcp"] as const).map(channel => {
                  const call = report[channel];
                  return <p key={channel} className="break-all">
                    <a className="underline" href={routeHash({ tab: "observability", trace: call.traceId })}>
                      {channel.toUpperCase()} Trace · {call.traceId}
                    </a>{" "}{call.passed ? "PASS" : "FAIL"} · {call.errorCode || call.fields?.join(", ") || "—"}
                  </p>;
                })}
              </article>)}
            </section>}
          </>}
        </div>}
      </div>}
      {candidate.state === "PROPOSED" && (
        <input
          value={comment}
          onChange={(e) => onCommentChange(e.target.value)}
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
            {candidate.risk?.diff?.sqlChanged && <Badge tone="warning">{t("governance.sqlChanged")}</Badge>}
          </div>
          <ul className="space-y-1 text-xs text-[var(--text-secondary)]">
            {candidate.risk?.reasons?.length ? (
              candidate.risk.reasons.map((reason, index) => (
                <li key={`${reason.code}-${index}`} className="flex items-start gap-2">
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
          {candidate.risk?.ruleHits && candidate.risk.ruleHits.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[var(--text-muted)]">{t("governance.ruleHits")}:</span>
              {candidate.risk.ruleHits.map((rule) => (
                <Badge key={rule} tone="accent">
                  {rule}
                </Badge>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <span>{t("governance.acceptanceTitle")}</span>
            <span className="flex items-center gap-2">
              {acceptanceTime && (
                <span className="text-xs font-normal text-[var(--text-muted)]">
                  {t("governance.acceptanceRunAt", { time: acceptanceTime })}
                </span>
              )}
              {acceptance && (
                <Badge tone={acceptance.passed ? "success" : "danger"}>{acceptance.passed ? "PASS" : "FAIL"}</Badge>
              )}
            </span>
          </div>
          {acceptance && !acceptance.passed && (
            <p className="mb-2 text-xs leading-relaxed text-[var(--danger-fg)]">
              {acceptanceUnexplained
                ? acceptance.error || t("governance.acceptanceUnexplained")
                : t("governance.acceptanceFailedHint")}
            </p>
          )}
          {acceptanceCases.length ? (
            <div className="space-y-1.5 text-xs">
              {acceptanceCases.map((testCase) => {
                const caseFailed = !testCase.passed;
                const httpPassed = testCase.httpPassed ?? testCase.httpOk;
                const mcpPassed = testCase.mcpPassed ?? testCase.mcpOk;
                const failureDetail = testCase.error
                  || (testCase.passed ? `HTTP ${testCase.httpStatus}` : t("governance.acceptanceCaseFailed"));
                return (
                  <div
                    key={testCase.name}
                    className={`rounded-md border px-2.5 py-1.5 font-mono text-xs ${
                      caseFailed
                        ? "border-[var(--danger-border)] bg-[var(--danger-soft)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[var(--text-primary)]">{testCase.name}</span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Badge tone={httpPassed ? "success" : "danger"}>
                          HTTP {httpPassed ? "OK" : "ERR"}
                        </Badge>
                        <Badge tone={mcpPassed ? "success" : "danger"}>MCP {mcpPassed ? "OK" : "ERR"}</Badge>
                      </div>
                    </div>
                    {caseFailed && (
                      <div className="mt-1 truncate text-xs text-[var(--danger-fg)]" title={testCase.error || failureDetail}>
                        {failureDetail}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">{t("common.noData")}</p>
          )}
        </div>
      </div>
      {acceptance?.dependencies?.length ? <DependencyList items={acceptance.dependencies} /> : null}
      {!!candidate.risk?.affectedWorkflows?.length && <section className="space-y-2 text-xs">
        <h4 className="font-semibold">{t("governance.affectedWorkflows")}</h4>
        {candidate.risk.affectedWorkflows.map(parent => <article key={parent.apiId} className="space-y-1 rounded-lg border p-3">
          <strong>{parent.apiId} · v{parent.releaseNo}</strong>{" "}
          <Badge tone={parent.acceptance.passed ? "success" : "danger"}>{parent.acceptance.passed ? "PASS" : "FAIL"}</Badge>
          <code className="block break-all">{parent.definitionHash}</code>
          {parent.changes.map(change => <p key={[change.stepId, change.code, change.subject].join("/")}>
            {change.stepId} · {change.code} · {change.subject}
          </p>)}
          <p>{t(parent.caseSource === "candidate" ? "governance.frozenCases" : "governance.legacyCases")}</p>
          {parent.acceptance.error && <p>{parent.acceptance.error}</p>}
          {parent.acceptance.cases.filter(c => !c.passed).map((c, i) => <p key={i} className="break-words">{c.name} · {c.error}</p>)}
          {!!parent.acceptance.dependencies?.length && <DependencyList items={parent.acceptance.dependencies} />}
        </article>)}
      </section>}
    </div>
  );
}

function DependencyList({ items }: { items: WorkflowDependency[] }) {
  const { t } = useTranslation();
  return <section className="space-y-1 text-xs">
    <h4 className="font-semibold">{t("governance.checkedDependencies")}</h4>
    <ul>{items.map(dep => <li key={dep.stepId} className="break-all">
      {dep.stepId} → {dep.apiId} · v{dep.releaseNo} · <code>{dep.definitionHash}</code>
    </li>)}</ul>
  </section>;
}
