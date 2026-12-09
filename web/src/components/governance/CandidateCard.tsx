import { useTranslation } from "react-i18next";
import { CheckCircle2, Play, Rocket, ShieldAlert, XCircle } from "lucide-react";
import type { CandidateItem } from "../../api/client";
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
  const acceptance = candidate.risk?.acceptance;
  const acceptanceCases = acceptance?.cases ?? [];
  const failingCases = acceptanceCases.filter((testCase) => !testCase.passed || !testCase.httpOk || !testCase.mcpOk);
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
          <button type="button" disabled={busy} onClick={onRerunAcceptance} className={btnSecondaryCls}>
            <Play className="h-3.5 w-3.5" />
            {t("governance.rerunAcceptance")}
          </button>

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

          {candidate.state === "APPROVED" && (
            <button type="button" disabled={busy} onClick={onActivate} className={btnPrimaryCls}>
              <Rocket className="h-3.5 w-3.5" />
              {t("governance.activate")}
            </button>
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
                ? t("governance.acceptanceUnexplained")
                : t("governance.acceptanceFailedHint")}
            </p>
          )}
          {acceptanceCases.length ? (
            <div className="space-y-1.5 text-xs">
              {acceptanceCases.map((testCase) => {
                const caseFailed = !testCase.passed || !testCase.httpOk || !testCase.mcpOk;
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
                        <Badge tone={testCase.httpOk ? "success" : "danger"}>
                          HTTP {testCase.httpOk ? "OK" : "ERR"}
                        </Badge>
                        <Badge tone={testCase.mcpOk ? "success" : "danger"}>MCP {testCase.mcpOk ? "OK" : "ERR"}</Badge>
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
    </div>
  );
}
