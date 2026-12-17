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
    <Badge tone="violet">{t("sandbox.mock")}</Badge><p>{t("sandbox.synthetic")}</p>
    <label className="block">{t("sandbox.scenario")}
      <select value={scenario} onChange={(e) => setScenario(e.target.value)} className={selectCls}>
        {["normal", "empty", "quota"].map((s) => <option key={s} value={s}>{t("sandbox." + s)}</option>)}
      </select>
    </label>
    <div className="flex flex-wrap items-center gap-2"><code className="break-all">GET {path}</code>
      <CopyButton value={window.location.origin + path} label={t("sandbox.copyMock")} copiedLabel={t("common.copied")} /></div>
    <QueryError queries={[mock]} />
    {mock.isLoading && <p>{t("common.loading")}</p>}
    {mock.data && <><Badge tone={mock.data.error ? "warning" : "success"}>{t("sandbox.mock")} · HTTP {mock.data.error ? 429 : 200}</Badge>
      <pre className="max-h-72 overflow-auto rounded-lg bg-[var(--bg-inset)] p-3">{JSON.stringify(mock.data, null, 2)}</pre></>}
  </div>;
}
