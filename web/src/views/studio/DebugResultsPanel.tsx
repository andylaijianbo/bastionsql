import { useTranslation } from "react-i18next";
import { CopyButton, Panel } from "../../components/ui";
import type { DebugRunResult, ResultView } from "./types";

export interface DebugResultsPanelProps {
  result: DebugRunResult;
  view: ResultView;
  onViewChange: (view: ResultView) => void;
}

export function DebugResultsPanel({ result, view, onViewChange }: DebugResultsPanelProps) {
  const { t } = useTranslation();

  return (
    <Panel
      title={t("studio.debugResults")}
      action={
        <div className="flex flex-wrap items-center gap-2">
          <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
            {`rows=${String(result.meta?.rowCount ?? result.data.length)} | trace=${String(result.meta?.traceId ?? "-")}`}
          </span>
          <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => onViewChange("table")}
              className={`rounded px-2 py-0.5 font-medium ${
                view === "table" ? "bg-[var(--bg-surface)] text-[var(--text-primary)]" : "text-[var(--text-muted)]"
              }`}
            >
              {t("studio.viewTable")}
            </button>
            <button
              type="button"
              onClick={() => onViewChange("json")}
              className={`rounded px-2 py-0.5 font-medium ${
                view === "json" ? "bg-[var(--bg-surface)] text-[var(--text-primary)]" : "text-[var(--text-muted)]"
              }`}
            >
              {t("studio.viewJson")}
            </button>
          </div>
          <CopyButton value={JSON.stringify(result, null, 2)} label={t("common.copy")} copiedLabel={t("common.copied")} />
        </div>
      }
      noPad={view === "table"}
    >
      {view === "table" ? (
        <div className="max-h-72 overflow-auto">
          <table className="w-full border-collapse text-left font-mono text-xs">
            <thead className="sticky top-0 bg-[var(--bg-inset)]">
              <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                {Object.keys(result.data[0] || {}).map((col) => (
                  <th key={col} className="px-3 py-2 font-semibold">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.data.map((row, idx) => (
                <tr
                  key={idx}
                  className="border-b border-[var(--border-subtle)]/60 text-[var(--text-primary)] last:border-b-0 hover:bg-[var(--bg-hover)]"
                >
                  {Object.keys(result.data[0] || {}).map((col) => (
                    <td key={col} className="whitespace-nowrap px-3 py-1.5">
                      {String(row[col] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-[11px] text-[var(--success-fg)]">
          {JSON.stringify(result, null, 2)}
        </pre>
      )}
    </Panel>
  );
}
