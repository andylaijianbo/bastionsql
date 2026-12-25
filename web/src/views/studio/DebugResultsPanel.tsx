import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton, Panel, TabButton } from "../../components/ui";
import type { DebugRunResult, ResultView } from "./types";

export interface DebugResultsPanelProps {
  result: DebugRunResult;
  view: ResultView;
  onViewChange: (view: ResultView) => void;
}

export function DebugResultsPanel({ result, view, onViewChange }: DebugResultsPanelProps) {
  const { t } = useTranslation();
  const rowCount = Number(result.meta?.rowCount ?? result.data.length);
  const serialized = useMemo(() => JSON.stringify(result, null, 2), [result]);
  const columns = useMemo(() => Object.keys(result.data[0] || {}), [result.data]);

  return (
    <Panel
      title={t("studio.debugResults")}
      action={
        <div className="flex flex-wrap items-center gap-2">
          <span className="tabular-nums text-xs text-[var(--text-muted)]">
            {t("common.rowCount", { count: rowCount })}
          </span>
          <span className="font-mono text-xs text-[var(--text-muted)]">
            {t("common.trace", { id: String(result.meta?.traceId ?? "-") })}
          </span>
          <div
            role="tablist"
            aria-label={t("studio.debugResults")}
            className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5"
          >
            <TabButton selected={view === "table"} onClick={() => onViewChange("table")} variant="segmented" size="sm">
              {t("studio.viewTable")}
            </TabButton>
            <TabButton selected={view === "json"} onClick={() => onViewChange("json")} variant="segmented" size="sm">
              {t("studio.viewJson")}
            </TabButton>
          </div>
          <CopyButton value={serialized} />
        </div>
      }
      noPad={view === "table"}
    >
      {view === "table" ? (
        <div className="max-h-72 overflow-auto">
          <table className="w-full border-collapse text-left font-mono text-xs">
            <thead className="sticky top-0 bg-[var(--bg-inset)]">
              <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                {columns.map((col) => (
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
                  {columns.map((col) => (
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
        <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-xs text-[var(--success-fg)]">
          {serialized}
        </pre>
      )}
    </Panel>
  );
}
