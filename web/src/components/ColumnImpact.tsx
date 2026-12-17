import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { ReleaseEnvironment } from "../api/client";
import { workbench } from "../api/workbench";
import { queryKeys } from "../api/queryKeys";
import { routeHash } from "./app/route";
import QueryError from "./QueryError";
import { btnSecondaryCls, selectCls } from "./ui";

export default function ColumnImpact({ dsId, env, schema, table, columns }: {
  dsId: string; env: ReleaseEnvironment; schema: string; table: string; columns: string[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState("");
  const q = useQuery({ queryKey: queryKeys.downstream(dsId, schema, table, column),
    queryFn: () => workbench.downstream(dsId, schema, table, column), enabled: open });
  return <div className="border-t border-[var(--border-subtle)] p-2 text-xs">
    <button type="button" className={btnSecondaryCls} aria-expanded={open} onClick={() => setOpen(!open)}>{t("ops.downstream")}</button>
    {open && <div className="mt-3 space-y-2">
      <label>{t("ops.column")}<select className={selectCls} value={column} onChange={e => setColumn(e.target.value)}>
        <option value="">{t("ops.entireTable")}</option>{columns.map(c => <option key={c}>{c}</option>)}</select></label>
      <QueryError queries={[q]} />{q.isLoading && t("common.loading")}
      {q.data && (!q.data.items?.length ? <p>{t("ops.noDownstream")}</p> : <ul className="space-y-2">
        {q.data.items.map(a => <li className="rounded-md bg-[var(--bg-surface)] p-2" key={a.apiId}>
          <a className="font-semibold text-[var(--accent-fg)] underline" href={routeHash({tab:"catalog", env, apiId:a.apiId, version:String(a.releaseNo)})}>{a.apiId} · {env} v{a.releaseNo}</a>
          <p>{t("ops.match." + a.match)} {a.via} · {t("workbench.owner")} {a.team || "—"} / {a.owner || "—"}</p>
          <p>{t("ops.applications")} · {a.applications?.map(app => [app.id,app.team].filter(Boolean).join(" / ")).join(", ") || "—"}</p>
        </li>)}</ul>)}
    </div>}
  </div>;
}
