import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type CandidateItem, type WorkflowDependency } from "../../api/client";
import { routeHash } from "../app/route";
import { queryKeys } from "../../api/queryKeys";
import { useCan } from "../permissions";
import QueryError from "../QueryError";
import DefinitionDiff from "../DefinitionDiff";
import { ActionButton, ConfirmDialog, inputCls } from "../ui";
import { formatDate } from "../../i18n/format";
import PassBadge from "./PassBadge";
import StateBadge from "./StateBadge";
import { acceptanceFailureText } from "./acceptanceText";

interface CandidateCardProps {
  candidate: CandidateItem;
  busy: boolean;
  comment: string;
  onCommentChange: (value: string) => void;
  onRerunAcceptance: () => unknown;
  onApprove: () => unknown;
  onReject: () => unknown;
  onActivate: () => unknown;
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
  const [confirmApprove, setConfirmApprove] = useState(false);
  const impact = useQuery({
    queryKey: queryKeys.candidateImpact(candidate.id),
    queryFn: () => api.getCandidateImpact(candidate.id),
    enabled: canInspect && expanded,
  });
  const base = useQuery({
    queryKey: queryKeys.apiDetail(candidate.apiId, candidate.environment),
    queryFn: () => api.getAPI(candidate.apiId, candidate.environment),
    enabled: canInspect && expanded && !!candidate.definition && candidate.baseReleaseNo > 0,
  });

  const source = candidate.risk?.source;
  const changedBindings = impact.data?.bindings.filter((binding) => binding.changes.length > 0) ?? [];
  const acceptance = candidate.risk?.acceptance;
  const acceptanceCases = acceptance?.cases ?? [];
  const failingCases = acceptanceCases.filter((testCase) => !testCase.passed);
  const acceptanceFailed = Boolean(acceptance && !acceptance.passed);
  const acceptanceUnexplained = acceptanceFailed && failingCases.length === 0;
  const acceptanceTime = formatDate(acceptance?.executedAt, i18n.language, "short");

  const riskLevel = (candidate.risk?.riskLevel || "LOW").toUpperCase();
  const riskKey = riskLevel === "HIGH" || riskLevel === "MEDIUM" ? riskLevel : "LOW";

  const meta = [
    candidate.environment,
    candidate.baseReleaseNo > 0
      ? t("governance.metaBase", { version: candidate.baseReleaseNo })
      : t("governance.metaFirstRelease"),
    t("governance.metaRisk", { level: t(`governance.riskLevels.${riskKey}`) }),
    t("governance.metaRequiredRole", { role: candidate.risk?.requiredRole || "reviewer" }),
    t("governance.metaProposedBy", { by: candidate.proposedBy, via: candidate.proposedVia }),
    candidate.risk?.batchId ? t("governance.metaBatch", { id: candidate.risk.batchId }) : "",
    t("governance.metaId", { id: candidate.id }),
  ]
    .filter(Boolean)
    .join(" · ");

  const requestApprove = () => {
    if (acceptanceFailed) {
      setConfirmApprove(true);
      return;
    }
    return onApprove();
  };

  return (
    <article className="shadow-[var(--shadow-card)] space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{candidate.apiId}</span>
            <StateBadge state={candidate.state} />
          </div>
          <p className="mt-1.5 text-[var(--text-muted)]">{meta}</p>
          {source && (
            <p className="mt-1 text-[var(--text-muted)]">
              {t("governance.metaSource", {
                env: source.environment,
                release: source.releaseNo,
                target: candidate.environment,
              })}
              {source.targetDataSource && ` · ${source.dataSource} → ${source.targetDataSource}`}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canInspect && (
            <ActionButton variant="secondary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <ChevronDown
                aria-hidden="true"
                className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-180" : ""}`}
              />
              {t("governance.reviewImpact")}
            </ActionButton>
          )}
          {canRerun && (
            <ActionButton variant="secondary" pending={busy} onClick={onRerunAcceptance}>
              {t("governance.rerunAcceptance")}
            </ActionButton>
          )}
          {candidate.state === "PROPOSED" && (
            <>
              <ActionButton variant="secondary" pending={busy} onClick={onReject}>
                {t("governance.reject")}
              </ActionButton>
              <ActionButton variant="primary" pending={busy} onClick={requestApprove}>
                {t("governance.approve")}
              </ActionButton>
            </>
          )}
          {candidate.state === "APPROVED" && !candidate.risk?.batchId && (
            <ActionButton variant="primary" pending={busy} onClick={onActivate}>
              {t("governance.activate")}
            </ActionButton>
          )}
        </div>
      </div>

      {candidate.state === "PROPOSED" && (
        <input
          value={comment}
          onChange={(e) => onCommentChange(e.target.value)}
          placeholder={t("governance.decisionComment")}
          className={inputCls}
        />
      )}

      {canInspect && expanded && (
        <section className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
          <QueryError queries={[impact, base]} />
          {impact.isLoading && <p className="text-[var(--text-muted)]">{t("common.loading")}</p>}
          {candidate.definition && (base.isSuccess || !candidate.baseReleaseNo) && (
            <DefinitionDiff
              baseline={base.data?.releases?.find(
                (r) => r.releaseNo === candidate.baseReleaseNo && r.environment === candidate.environment
              )}
              draft={candidate.definition}
            />
          )}
          {impact.data && (
            <>
              {(impact.data.compatibility.length > 0 || impact.data.permissions.length > 0) && (
                <div className="space-y-1">
                  <h4 className="font-semibold text-[var(--text-primary)]">{t("governance.contractChangesTitle")}</h4>
                  <ul className="space-y-0.5 text-[var(--text-secondary)]">
                    {[...impact.data.compatibility, ...impact.data.permissions].map((change) => (
                      <li key={change.code + change.subject}>
                        {`${change.channel} · ${change.code} · ${change.subject}`}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="space-y-1">
                <h4 className="font-semibold text-[var(--text-primary)]">{t("governance.bindingsTitle")}</h4>
                {changedBindings.length ? (
                  <ul className="space-y-1 text-[var(--text-secondary)]">
                    {changedBindings.map((b) => (
                      <li key={b.bindingId}>
                        <code>{`${b.consumerId} · ${b.bindingId}`}</code>
                        {b.changes.map((c, i) => (
                          <div className="pl-3" key={i}>{`${c.channel} · ${c.code} · ${c.subject}`}</div>
                        ))}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[var(--text-muted)]">{t("common.noData")}</p>
                )}
              </div>
              <div className="space-y-1">
                <h4 className="font-semibold text-[var(--text-primary)]">{t("governance.observedTitle")}</h4>
                {impact.data.incomplete && <p role="status" className="text-[var(--warning-fg)]">{t("ops.flags.incomplete")}</p>}
                <p className="text-[var(--text-secondary)]">{impact.data.observedConsumers.join(", ") || t("common.noData")}</p>
              </div>
              {candidate.state === "ACTIVATED" && (
                <section className="space-y-2">
                  <h4 className="font-semibold text-[var(--text-primary)]">{t("governance.applicationSmoke")}</h4>
                  {!impact.data.applicationSmoke?.length && <p className="text-[var(--text-muted)]">{t("governance.smokeNotRun")}</p>}
                  {impact.data.applicationSmoke?.map((report, i) => (
                    <article key={report.http.traceId + i} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="text-[var(--text-primary)]">
                          {`${report.consumerId} · ${report.environment} · v${report.releaseNo}`}
                        </strong>
                        <PassBadge passed={report.passed} />
                      </div>
                      <p className="text-[var(--text-secondary)]">{t("governance.expectedFields")} · {report.expectedFields.join(", ")}</p>
                      {(["http", "mcp"] as const).map((channel) => {
                        const call = report[channel];
                        return (
                          <p key={channel} className="break-all text-[var(--text-secondary)]">
                            <a className="underline" href={routeHash({ tab: "observability", trace: call.traceId })}>
                              {channel.toUpperCase()} {t("common.trace", { id: call.traceId })}
                            </a>{" "}
                            <PassBadge passed={call.passed} /> · {call.errorCode || call.fields?.join(", ") || "—"}
                          </p>
                        );
                      })}
                    </article>
                  ))}
                </section>
              )}
            </>
          )}
        </section>
      )}

      <div className="grid gap-x-8 gap-y-4 border-t border-[var(--border-subtle)] pt-4 md:grid-cols-2">
        <section className="min-w-0 space-y-2">
          <h3 className="font-semibold text-[var(--text-primary)]">{t("governance.impactDiff")}</h3>
          <ul className="space-y-1 text-[var(--text-secondary)]">
            {candidate.risk?.reasons?.length ? (
              candidate.risk.reasons.map((reason, index) => (
                <li key={`${reason.code}-${index}`} className="flex items-start gap-2">
                  <span aria-hidden="true" className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--text-muted)]" />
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
                <span aria-hidden="true" className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--text-muted)]" />
                <span>{t("governance.baselineCandidate")}</span>
              </li>
            )}
          </ul>
          {candidate.risk?.ruleHits && candidate.risk.ruleHits.length > 0 && (
            <p className="text-[var(--text-muted)]">
              {t("governance.ruleHits")}:{" "}
              <span className="font-mono text-[var(--text-secondary)]">{candidate.risk.ruleHits.join(", ")}</span>
            </p>
          )}
        </section>

        <section className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="font-semibold text-[var(--text-primary)]">{t("governance.acceptanceTitle")}</h3>
            {acceptance && <PassBadge passed={acceptance.passed} />}
            {acceptanceTime && (
              <span className="text-[var(--text-muted)]">{t("governance.acceptanceRunAt", { time: acceptanceTime })}</span>
            )}
          </div>
          {acceptanceUnexplained && (
            <p className="break-words text-[var(--danger-fg)]" title={acceptance?.error || undefined}>
              {acceptance?.error ? acceptanceFailureText(acceptance.error, t) : t("governance.acceptanceUnexplained")}
            </p>
          )}
          {acceptanceCases.length > 0 ? (
            <ul className="space-y-2">
              {acceptanceCases.map((testCase) => {
                const caseFailed = !testCase.passed;
                const httpPassed = testCase.httpPassed ?? testCase.httpOk;
                const mcpPassed = testCase.mcpPassed ?? testCase.mcpOk;
                const failureText = testCase.error
                  ? acceptanceFailureText(testCase.error, t)
                  : t("governance.acceptanceCaseFailed");
                return (
                  <li key={testCase.name} className="space-y-0.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <span className="truncate font-mono text-[var(--text-primary)]">{testCase.name}</span>
                      <span className="shrink-0 text-[var(--text-muted)]">
                        {t(httpPassed ? "governance.channelOk" : "governance.channelFailed", { channel: "HTTP" })}
                        {" · "}
                        {t(mcpPassed ? "governance.channelOk" : "governance.channelFailed", { channel: "MCP" })}
                      </span>
                    </div>
                    {caseFailed && (
                      <p className="break-words text-[var(--danger-fg)]" title={testCase.error || undefined}>
                        {failureText}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            !acceptance && <p className="text-[var(--text-muted)]">{t("governance.acceptanceNotRun")}</p>
          )}
        </section>
      </div>

      {acceptance?.dependencies?.length ? <DependencyList items={acceptance.dependencies} /> : null}

      {!!candidate.risk?.affectedWorkflows?.length && (
        <section className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
          <h3 className="font-semibold text-[var(--text-primary)]">{t("governance.affectedWorkflows")}</h3>
          <ul className="space-y-3">
            {candidate.risk.affectedWorkflows.map((parent) => (
              <li key={parent.apiId} className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="font-mono text-[var(--text-primary)]">{`${parent.apiId} · v${parent.releaseNo}`}</strong>
                  <PassBadge passed={parent.acceptance.passed} />
                </div>
                <code className="block break-all text-[var(--text-muted)]">{parent.definitionHash}</code>
                {parent.changes.map((change) => (
                  <p key={[change.stepId, change.code, change.subject].join("/")} className="text-[var(--text-secondary)]">
                    {`${change.stepId} · ${change.code} · ${change.subject}`}
                  </p>
                ))}
                <p className="text-[var(--text-muted)]">
                  {t(parent.caseSource === "candidate" ? "governance.frozenCases" : "governance.legacyCases")}
                </p>
                {parent.acceptance.error && (
                  <p className="break-words text-[var(--danger-fg)]" title={parent.acceptance.error}>
                    {acceptanceFailureText(parent.acceptance.error, t)}
                  </p>
                )}
                {parent.acceptance.cases
                  .filter((c) => !c.passed)
                  .map((c, i) => (
                    <p key={i} className="break-words text-[var(--danger-fg)]" title={c.error || undefined}>
                      {c.name} · {c.error ? acceptanceFailureText(c.error, t) : t("governance.acceptanceCaseFailed")}
                    </p>
                  ))}
                {!!parent.acceptance.dependencies?.length && <DependencyList items={parent.acceptance.dependencies} />}
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={confirmApprove}
        onClose={() => setConfirmApprove(false)}
        title={t("governance.acceptanceFailedTitle")}
        body={t("governance.acceptanceFailedConfirm")}
        confirmLabel={t("governance.approveAnyway")}
        variant="danger"
        onConfirm={onApprove}
      />
    </article>
  );
}

function DependencyList({ items }: { items: WorkflowDependency[] }) {
  const { t } = useTranslation();
  return (
    <section className="space-y-1">
      <h4 className="font-semibold text-[var(--text-primary)]">{t("governance.checkedDependencies")}</h4>
      <ul className="space-y-0.5 text-[var(--text-secondary)]">
        {items.map((dep) => (
          <li key={dep.stepId} className="break-all">
            {`${dep.stepId} → ${dep.apiId} · v${dep.releaseNo} · `}
            <code className="text-[var(--text-muted)]">{dep.definitionHash}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}
