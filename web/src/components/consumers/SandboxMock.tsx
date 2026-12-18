import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, type PublishedAPIItem } from "../../api/client";
import { queryKeys } from "../../api/queryKeys";
import QueryError from "../QueryError";
import { Badge, CopyButton, selectCls } from "../ui";

export default function SandboxMock({ release }: { release: PublishedAPIItem }) {
  const { t } = useTranslation();
  const [scenario, setScenario] = useState("normal");
  const query = new URLSearchParams({ apiId: release.id, env: release.environment, version: String(release.activeReleaseNo), scenario });
  const path = `/api/v1/catalog/mock?${query}`;
  const mock = useQuery({queryKey: queryKeys.mock(path), queryFn: () => api.catalogMock(path)});
  return <div className="space-y-3 text-xs">
    <p className="text-[var(--text-secondary)]">{t("sandbox.synthetic")}</p>
    <div className="flex flex-wrap items-end justify-between gap-2">
      <label className="flex flex-col gap-1 text-xs text-[var(--text-secondary)]">{t("sandbox.scenario")}
        <select value={scenario} onChange={(e) => setScenario(e.target.value)} className={selectCls}>
          {["normal", "empty", "quota"].map((s) => <option key={s} value={s}>{t("sandbox." + s)}</option>)}
        </select>
      </label>
      <CopyButton value={window.location.origin + path} label={t("sandbox.copyMock")} />
    </div>
    <code className="block break-all font-mono text-[var(--text-secondary)]">GET {path}</code>
    <QueryError queries={[mock]} />
    {mock.isLoading && <p className="text-[var(--text-secondary)]">{t("common.loading")}</p>}
    {mock.data && <>
      <Badge tone={mock.data.error ? "warning" : "success"}>{`HTTP ${mock.data.error ? 429 : 200}`}</Badge>
      <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono">{JSON.stringify(mock.data, null, 2)}</pre>
    </>}
  </div>;
}
