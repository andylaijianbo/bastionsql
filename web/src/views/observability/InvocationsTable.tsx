import { Fragment, memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Activity, ChevronRight } from "lucide-react";
import type { InvocationItem } from "../../api/client";
import { formatDate } from "../../i18n/format";
import { CopyButton, EmptyState, Panel } from "../../components/ui";
import InvocationOutcome from "../../components/InvocationOutcome";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table";
import { DetailField } from "./DetailField";

interface InvocationsTableProps {
  items: InvocationItem[];
  exact: string;
  isLoading: boolean;
}

const InvocationsTable = memo(function InvocationsTable({ items, exact, isLoading }: InvocationsTableProps) {
  const { t, i18n } = useTranslation();
  const [expandedInv, setExpandedInv] = useState<string | null>(null);

  return (
    <Panel
      title={exact
        ? t("diagnostics.results", { trace: exact, count: items.length })
        : t("observability.invocationsTitle", { count: items.length })}
      noPad
    >
      {items.length > 0 ? (
        <div className="max-h-[440px] overflow-auto">
          <Table className="text-xs">
            <TableHeader className="sticky top-0 z-10 bg-muted/70 backdrop-blur [&_tr]:border-border">
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-8 px-3 text-xs font-medium text-muted-foreground"><span className="sr-only">{t("observability.details")}</span></TableHead>
                <TableHead className="px-2 text-xs font-medium text-muted-foreground">{t("observability.colEndpoint")}</TableHead>
                <TableHead className="px-3 text-xs font-medium text-muted-foreground">{t("observability.colOutcome")}</TableHead>
                <TableHead className="px-3 text-xs font-medium text-muted-foreground">{t("observability.colMetrics")}</TableHead>
                <TableHead className="px-3 text-xs font-medium text-muted-foreground">{t("observability.colTrace")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((inv) => {
                const open = expandedInv === inv.id;
                return (
                  <Fragment key={inv.id}>
                    <TableRow className="border-border/70 hover:bg-muted/40">
                      <TableCell className="py-2 pl-3 pr-0 align-baseline">
                        <button
                          type="button"
                          aria-expanded={open}
                          aria-label={t("observability.detailFor", { id: inv.apiId })}
                          onClick={() => setExpandedInv(open ? null : inv.id)}
                          className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
                        </button>
                      </TableCell>
                      <TableCell className="px-2 py-2">
                        <div className="font-semibold text-foreground">{inv.apiId}</div>
                        <div className="text-muted-foreground">{inv.channel}</div>
                      </TableCell>
                      <TableCell className="px-3 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <InvocationOutcome outcome={inv.outcome} />
                          {inv.errorCode && <span className="font-mono text-muted-foreground">{inv.errorCode}</span>}
                        </div>
                      </TableCell>
                      <TableCell className="px-3 py-2 text-muted-foreground">
                        <div className="flex items-baseline gap-1.5 whitespace-nowrap tabular-nums">
                          <span>{t("common.rowCount", { count: inv.rowCount })}</span>
                          <span className="text-muted-foreground/70">·</span>
                          <span>{inv.durationMs} ms</span>
                        </div>
                      </TableCell>
                      <TableCell className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <span className="max-w-[110px] truncate font-mono text-muted-foreground" title={inv.traceId}>{inv.traceId}</span>
                          <CopyButton value={inv.traceId} />
                        </div>
                      </TableCell>
                    </TableRow>
                    {open && (
                      <TableRow className="border-border/70 bg-muted/30 hover:bg-muted/30">
                        <TableCell />
                        <TableCell colSpan={4} className="px-3 pb-3 pt-1">
                          <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
                            <DetailField label={t("observability.colTime")} value={formatDate(inv.createdAt, i18n.language)} />
                            <DetailField label={t("observability.channel")} value={inv.channel} />
                            <DetailField label={t("common.environment")} value={`${inv.environment} · v${inv.releaseNo}`} />
                            <DetailField label={t("observability.consumer")} value={inv.consumerId || "—"} />
                          </dl>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="p-4">
          <EmptyState icon={<Activity className="h-5 w-5" />} title={t(exact && isLoading ? "common.loading" : exact ? "diagnostics.noTrace" : "common.noData")} />
        </div>
      )}
    </Panel>
  );
});

export default InvocationsTable;
