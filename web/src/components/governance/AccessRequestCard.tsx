import { useTranslation } from "react-i18next";
import { CheckCircle2, XCircle } from "lucide-react";
import type { AccessRequestItem } from "../../api/client";
import { Badge, inputCls } from "../ui";
import StateBadge from "./StateBadge";

interface AccessRequestCardProps {
  request: AccessRequestItem;
  busy: boolean;
  comment: string;
  onCommentChange: (value: string) => void;
  onApprove: () => void;
  onReject: () => void;
}

export default function AccessRequestCard({
  request,
  busy,
  comment,
  onCommentChange,
  onApprove,
  onReject,
}: AccessRequestCardProps) {
  const { t } = useTranslation();
  const strip =
    request.state === "APPROVED"
      ? "border-l-emerald-500"
      : request.state === "REJECTED"
      ? "border-l-rose-500"
      : "border-l-blue-500";

  return (
    <div
      style={{ boxShadow: "var(--shadow-card)" }}
      className={`space-y-3 rounded-xl border border-l-4 border-[var(--border-subtle)] ${strip} bg-[var(--bg-surface)] p-5`}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{request.consumerId}</span>
            <span className="text-xs text-[var(--text-muted)]">-&gt;</span>
            <span className="font-mono text-sm font-semibold text-[var(--accent-fg)]">{request.apiId}</span>
            <Badge tone="neutral">{request.environment}</Badge>
            <StateBadge state={request.state} />
            <Badge tone="neutral" className="tabular-nums">{`${request.rateLimitPerMin}/min`}</Badge>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--text-secondary)]">
            <span>
              {t("common.id")}: <code className="font-mono text-[var(--text-primary)]">{request.id}</code>
            </span>
            <span>
              {t("governance.requestedBy")}:{" "}
              <strong className="text-[var(--text-primary)]">{request.requestedBy}</strong>
            </span>
            {request.reviewedBy && (
              <span>
                {t("governance.reviewer")}: <strong className="text-[var(--text-primary)]">{request.reviewedBy}</strong>
              </span>
            )}
            {request.bindingId && (
              <span>
                {t("governance.binding")}: <code className="font-mono text-[var(--success-fg)]">{request.bindingId}</code>
              </span>
            )}
          </div>
        </div>

        {request.state === "PENDING" && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onApprove}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {t("governance.approveGrant")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onReject}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-1.5 text-xs font-medium text-[var(--danger-fg)] transition hover:opacity-90 disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              {t("governance.rejectRequest")}
            </button>
          </div>
        )}
      </div>

      {request.state === "PENDING" && (
        <input
          value={comment}
          onChange={(e) => onCommentChange(e.target.value)}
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
            {request.requestedFields?.length ? (
              request.requestedFields.map((field) => (
                <Badge key={field} tone="accent">
                  {field}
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
          <p className="text-[var(--text-primary)]">{request.reason || "-"}</p>
        </div>
      </div>
    </div>
  );
}
