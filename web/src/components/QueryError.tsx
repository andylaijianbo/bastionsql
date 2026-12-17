import { useTranslation } from "react-i18next";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { BastionApiError, errorMessage } from "../api/client";
import { btnSecondaryCls } from "./ui";

interface QueryLike {
  isError: boolean;
  isFetching?: boolean;
  error: unknown;
  refetch: () => unknown;
}

/**
 * Shows the first failed query with its message and trace id, and retries every
 * failed query on demand. Views pass their query results directly.
 */
export default function QueryError({ queries }: { queries: readonly QueryLike[] }) {
  const { t } = useTranslation();
  const failed = queries.find((q) => q.isError);
  if (!failed) return null;

  const retrying = queries.some((q) => q.isError && q.isFetching);
  const traceId = failed.error instanceof BastionApiError ? failed.error.traceId : undefined;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3 text-xs text-[var(--danger-fg)]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span className="break-words">
          {t("common.loadFailed")}: {errorMessage(failed.error)}
        </span>
        {traceId && <span className="font-mono text-xs opacity-80">Trace: {traceId}</span>}
      </div>
      <button
        type="button"
        disabled={retrying}
        onClick={() => {
          for (const query of queries) {
            if (query.isError) void query.refetch();
          }
        }}
        className={btnSecondaryCls}
      >
        <RotateCcw className="h-3.5 w-3.5" />
        {t(retrying ? "interaction.retrying" : "common.retry")}
      </button>
    </div>
  );
}
