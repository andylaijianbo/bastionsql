import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Code2, RotateCcw } from "lucide-react";
import type { ReleaseItem } from "../../api/client";
import { Badge, CopyButton, EmptyState, Panel, btnSecondaryCls } from "../../components/ui";

export interface ReleasesPanelProps {
  releases: ReleaseItem[];
  draftSql: string;
  busy: boolean;
  onRollback: (releaseNo: number, environment: string) => void;
}

type DiffLineType = "same" | "del" | "add";

interface DiffLine {
  type: DiffLineType;
  text: string;
}

function diffLineClass(type: DiffLineType): string {
  switch (type) {
    case "add":
      return "bg-[var(--success-soft)] text-[var(--success-fg)]";
    case "del":
      return "bg-[var(--danger-soft)] text-[var(--danger-fg)]";
    default:
      return "text-[var(--text-secondary)]";
  }
}

function diffLinePrefix(type: DiffLineType): string {
  switch (type) {
    case "add":
      return "+ ";
    case "del":
      return "- ";
    default:
      return "  ";
  }
}

function buildSqlDiff(baseSql: string, currentSql: string): DiffLine[] {
  const baseLines = baseSql.split("\n");
  const currentLines = currentSql.split("\n");
  const maxLen = Math.max(baseLines.length, currentLines.length);
  const out: DiffLine[] = [];
  for (let i = 0; i < maxLen; i++) {
    const a = baseLines[i];
    const b = currentLines[i];
    if (a === b && a !== undefined) {
      out.push({ type: "same", text: a });
    } else {
      if (a !== undefined && a !== "") out.push({ type: "del", text: a });
      if (b !== undefined && b !== "") out.push({ type: "add", text: b });
    }
  }
  return out;
}

export function ReleasesPanel({ releases, draftSql, busy, onRollback }: ReleasesPanelProps) {
  const { t } = useTranslation();

  const sqlDiffLines = useMemo(
    () => buildSqlDiff(releases[0]?.definition?.sql || "", draftSql),
    [releases, draftSql]
  );

  return (
    <div className="grid gap-5 xl:grid-cols-2">
      <Panel title={t("studioExt.diffTitle")}>
        {sqlDiffLines.some((l) => l.type !== "same") ? (
          <div className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2 font-mono text-[11px]">
            {sqlDiffLines.map((line, i) => (
              <div key={i} className={`whitespace-pre-wrap px-2 py-0.5 ${diffLineClass(line.type)}`}>
                {diffLinePrefix(line.type)}
                {line.text}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-muted)]">{t("studioExt.diffMatches")}</p>
        )}
      </Panel>

      <Panel title={t("studio.releasesTitle")}>
        {releases.length > 0 ? (
          <div className="space-y-2">
            {releases.map((rel) => (
              <div
                key={`${rel.environment}-${rel.releaseNo}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="tabular-nums font-mono font-semibold text-[var(--text-primary)]">
                      v{rel.releaseNo}
                    </span>
                    <Badge tone="neutral">{rel.environment}</Badge>
                    <span className="text-[11px] text-[var(--text-muted)]">{rel.createdBy}</span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                    {rel.definitionHash}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <CopyButton value={rel.definitionHash} label={t("common.copy")} copiedLabel={t("common.copied")} />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRollback(rel.releaseNo, rel.environment)}
                    className={`${btnSecondaryCls} px-2 py-1 text-[11px]`}
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t("studio.rollback")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<Code2 className="h-5 w-5" />} title={t("common.noData")} />
        )}
      </Panel>
    </div>
  );
}
