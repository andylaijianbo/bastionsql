import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import type { AccessRequestItem } from "../../api/client";
import { useFormatDate } from "../../i18n/format";
import { ActionButton, inputCls } from "../ui";
import StateBadge from "./StateBadge";

interface AccessRequestCardProps {
  request: AccessRequestItem;
  busy: boolean;
  comment: string;
  onCommentChange: (value: string) => void;
  onApprove: () => unknown;
  onReject: () => unknown;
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
  const fmt = useFormatDate();
  const meta = [
    request.environment,
    `${request.rateLimitPerMin}/min`,
    t("governance.metaId", { id: request.id }),
    t("governance.metaRequestedBy", { by: request.requestedBy }),
    request.requestedExpiresAt ? t("governance.renewsUntil", { date: fmt(request.requestedExpiresAt, "date") }) : "",
    request.reviewedBy ? t("governance.metaReviewedBy", { by: request.reviewedBy }) : "",
    request.bindingId ? t("governance.metaBinding", { id: request.bindingId }) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <article className="shadow-[var(--shadow-card)] space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{request.consumerId}</span>
            <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">{request.apiId}</span>
            <StateBadge state={request.state} />
          </div>
          <p className="mt-1.5 text-[var(--text-muted)]">{meta}</p>
        </div>

        {request.state === "PENDING" && (
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton variant="secondary" pending={busy} onClick={onReject}>
              {t("governance.rejectRequest")}
            </ActionButton>
            <ActionButton variant="primary" pending={busy} onClick={onApprove}>
              {t("governance.approveGrant")}
            </ActionButton>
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

      <div className="grid gap-x-8 gap-y-3 border-t border-[var(--border-subtle)] pt-4 md:grid-cols-2">
        <div>
          <h3 className="mb-1 font-semibold text-[var(--text-primary)]">{t("governance.requestedFields")}</h3>
          <p className="break-words font-mono text-[var(--text-secondary)]">
            {request.requestedFields?.length ? request.requestedFields.join(", ") : t("governance.defaultFields")}
          </p>
        </div>
        <div>
          <h3 className="mb-1 font-semibold text-[var(--text-primary)]">{t("governance.justification")}</h3>
          <p className="break-words text-[var(--text-primary)]">{request.reason || "—"}</p>
        </div>
      </div>
    </article>
  );
}
