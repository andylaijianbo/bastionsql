import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Code2, RotateCcw } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../../api/queryKeys";
import { parseUpstreamHeaders, productionTargets } from "../../api/promotion";
import { useCan } from "../../components/permissions";
import QueryError from "../../components/QueryError";
import { api, errorMessage, isPromotionSource, type DatasourceItem, type APIDefinitionPayload, type ReleaseItem } from "../../api/client";
import { Badge, CopyButton, EmptyState, Panel, NoticeBanner, btnPrimaryCls, btnSecondaryCls, inputCls, selectCls } from "../../components/ui";
import DefinitionDiff from "../../components/DefinitionDiff";

export interface ReleasesPanelProps {
  releases: ReleaseItem[];
  draft: APIDefinitionPayload;
  datasources: DatasourceItem[];
  busy: boolean;
  onRollback: (releaseNo: number, environment: string) => void;
}

function PromoteRelease({ release, datasources, onClose }: {
  release: ReleaseItem & { definition: APIDefinitionPayload };
  datasources: DatasourceItem[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const production = useQuery({
    queryKey: queryKeys.apiDetail(release.apiId, "prod"), queryFn: () => api.getAPI(release.apiId, "prod"),
  });
  const [dsId, setDsId] = useState("");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [candidateId, setCandidateId] = useState("");
  const baseline = production.data?.releases?.find((r) => r.environment === "prod");
  const upstream = release.definition.api.kind === "http-upstream";
  const workflow = release.definition.api.kind === "workflow";
  const { valid: headersValid, headers } = upstream ? parseUpstreamHeaders(headersText) : { valid: true, headers: undefined };
  const targetUpstream = upstream ? { ...release.definition.api.upstream, url: url.trim(), headers } : undefined;
  const target = { ...release.definition, api: { ...release.definition.api, dataSource: upstream || workflow ? undefined : dsId, upstream: targetUpstream } };
  const targets = productionTargets(datasources);
  const ready = production.isSuccess && !production.isFetching && (upstream ? url.trim() && headersValid : workflow || targets.some((ds) => ds.id === dsId));
  const submit = async () => {
    if (!ready || busy || candidateId) return;
    setBusy(true);
    setError("");
    try {
      const res = await api.promoteRelease(release.apiId, {
        sourceEnvironment: release.environment, releaseNo: release.releaseNo, baseReleaseNo: baseline?.releaseNo ?? 0,
        targetDataSource: upstream || workflow ? undefined : dsId,
        targetUpstream: upstream ? { url: url.trim(), headers } : undefined,
      });
      setCandidateId(res.candidate.id);
      await qc.invalidateQueries({ queryKey: queryKeys.candidates });
    } catch (err) {
      setError(errorMessage(err));
      await production.refetch();
    } finally { setBusy(false); }
  };
  return <Panel title={t("promotion.title", { env: release.environment, version: release.releaseNo })}>
    <div className="space-y-3">
      <p className="break-all font-mono text-xs">{release.definitionHash}</p>
      <QueryError queries={[production]} />
      {upstream ? <>
        <label className="block text-xs">{t("promotion.upstream")}<input className={inputCls} value={url} onChange={(e) => setUrl(e.target.value)} /></label>
        <label className="block text-xs">{t("promotion.headers")}<input type="password" autoComplete="off" className={inputCls} value={headersText} onChange={(e) => setHeadersText(e.target.value)} /></label>
        {!headersValid && <p role="alert">{t("promotion.invalidHeaders")}</p>}
      </> : workflow ? null : <label className="block text-xs">{t("promotion.datasource")}
        <select className={selectCls} value={dsId} onChange={(e) => setDsId(e.target.value)}>
          <option value="">{t("promotion.chooseDatasource")}</option>
          {targets.map((ds) => <option value={ds.id} key={ds.id}>{ds.name} ({ds.id})</option>)}
        </select>
      </label>}
      {production.isSuccess && <DefinitionDiff baseline={baseline} draft={target} />}
      {error && <NoticeBanner kind="err" text={error} />}
      {candidateId && <NoticeBanner kind="ok" text={t("promotion.submitted", { id: candidateId })} />}
      <div className="flex gap-2">
        {!candidateId && <button type="button" disabled={!ready || busy} onClick={() => void submit()} className={btnPrimaryCls}>{t("promotion.submit")}</button>}
        <button type="button" disabled={busy} onClick={onClose} className={btnSecondaryCls}>{t("common.close")}</button>
      </div>
    </div>
  </Panel>;
}

export function ReleasesPanel({ releases, draft, datasources, busy, onRollback }: ReleasesPanelProps) {
  const { t } = useTranslation();
  const canPropose = useCan("api:propose");
  const [selected, setSelected] = useState<ReleaseItem | null>(null);
  return (
    <div className="grid gap-5 xl:grid-cols-2">
      {selected?.definition ? <PromoteRelease key={selected.definitionHash + selected.releaseNo} release={{...selected, definition: selected.definition}}
        datasources={datasources} onClose={() => setSelected(null)} />
        : <Panel title={t("studioExt.diffTitle")}><DefinitionDiff baseline={releases[0]} draft={draft} /></Panel>}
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
                    <span className="text-xs text-[var(--text-muted)]">{rel.createdBy}</span>
                  </div>
                  <div className="mt-1 truncate font-mono text-xs text-[var(--text-muted)]">
                    {rel.definitionHash}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {canPropose && rel.definition && isPromotionSource(rel.environment) &&
                    <button type="button" className={btnSecondaryCls} disabled={busy} onClick={() => setSelected(rel)}>{t("promotion.open")}</button>}
                  <CopyButton value={rel.definitionHash} label={t("common.copy")} copiedLabel={t("common.copied")} />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRollback(rel.releaseNo, rel.environment)}
                    className={`${btnSecondaryCls} px-2 py-1 text-xs`}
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
