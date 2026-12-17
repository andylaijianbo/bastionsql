import { useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage, promotionSourceEnvironments, type ReleaseEnvironment } from "../../api/client";
import { EnvironmentOptions } from "../EnvironmentSelect";
import { workbench, type BatchRequest, type ReleaseBatch } from "../../api/workbench";
import { useFormatDate } from "../../i18n/format";
import { queryKeys } from "../../api/queryKeys";
import QueryError from "../QueryError";
import { usePermissions } from "../permissions";
import { Panel, NoticeBanner, btnPrimaryCls, btnSecondaryCls, inputCls, selectCls } from "../ui";
import PassBadge from "./PassBadge";
import StateBadge from "./StateBadge";

interface Selection {apiId: string; releaseNo: number; baseReleaseNo: number; url: string; headers: string}

function parseHeaders(value: string): Record<string,string> | undefined {
  if (!value.trim()) return {};
  try {
    const result = JSON.parse(value);
    if (result && typeof result === "object" && !Array.isArray(result) && Object.values(result).every(v => typeof v === "string")) return result;
  } catch { /* An incomplete header object cannot be submitted. */ }
}

function BatchForm({ previous, onCreated }: {previous: ReleaseBatch[]; onCreated: () => Promise<void>}) {
  const { t } = useTranslation();
  const [source, setSource] = useState<ReleaseEnvironment>("dev");
  const [name, setName] = useState("");
  const [selection, setSelection] = useState<Selection[]>([]);
  const [mappings, setMappings] = useState<Record<string,string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lastRequest = useRef({signature:"", id:""});
  const catalog = useQuery({queryKey:queryKeys.publishedAPIs(source), queryFn:() => api.listPublishedAPIs(source)});
  const prod = useQuery({queryKey:queryKeys.publishedAPIs("prod"), queryFn:() => api.listPublishedAPIs("prod")});
  const data = useQuery({queryKey:queryKeys.datasources, queryFn:api.listDatasources});
  const details = useQueries({queries: selection.map(a => ({queryKey:queryKeys.apiDetail(a.apiId,source), queryFn:() => api.getAPI(a.apiId, source)}))});
  const targets = (data.data?.items || []).filter(d => d.environment === "prod" && !d.dialect.startsWith("http"));
  const releases = details.map(detail => detail.data?.releases?.filter(r => r.environment === source) || []);
  const definitions = selection.map((row,i) => releases[i].find(r => r.releaseNo === row.releaseNo)?.definition);
  const srcIds = [...new Set(definitions.flatMap(d => d?.api.dataSource ? [d.api.dataSource] : []))];
  const baseOf = (id:string) => prod.data?.items.find(a => a.id === id)?.activeReleaseNo ?? 0;
  const ready = prod.isSuccess && !prod.isFetching && name.trim() && selection.length >= 2 &&
    selection.every((a,i) => {
      const meta = definitions[i]?.api;
      if (!meta || a.baseReleaseNo !== baseOf(a.apiId)) return false;
      if (meta.kind === "workflow") return true;
      if (meta.kind === "http-upstream") return !!a.url.trim() && !!parseHeaders(a.headers);
      return targets.some(d => d.id === mappings[meta.dataSource || ""]);
    });
  const change = (id:string, patch:Partial<Selection>) => setSelection(rows => rows.map(a => a.apiId === id ? {...a,...patch} : a));
  const submit = async () => {
    if (!ready || busy) return;
    const items = selection.map((a,i) => ({
      apiId: a.apiId, sourceEnvironment:source, releaseNo:a.releaseNo, baseReleaseNo:a.baseReleaseNo,
      targetUpstream: definitions[i]?.api.kind === "http-upstream" ? {url:a.url.trim(), headers:parseHeaders(a.headers)} : undefined,
    }));
    const body = {name:name.trim(), items, datasourceMappings:Object.fromEntries(srcIds.map(id => [id, mappings[id]]))};
    const signature = JSON.stringify(body);
    if (lastRequest.current.signature !== signature) lastRequest.current = {signature, id: "batch_" + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8,"0")).join("")};
    const request: BatchRequest = {...body, id:lastRequest.current.id};
    setBusy(true); setError("");
    try {await workbench.createBatch(request); await onCreated();}
    catch (err) {setError(errorMessage(err)); await prod.refetch();}
    finally {setBusy(false);}
  };
  return <fieldset disabled={busy} className="space-y-3 rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
    <div className="flex flex-wrap items-end gap-3"><label>{t("ops.batchName")}<input className={inputCls} value={name} maxLength={160} onChange={e => setName(e.target.value)} /></label>
      <label>{t("ops.sourceEnv")}<select className={selectCls} value={source} onChange={e => {setSelection([]); setMappings({}); setSource(e.target.value as ReleaseEnvironment);}}>
        <EnvironmentOptions only={promotionSourceEnvironments} /></select></label></div>
    <QueryError queries={[catalog, prod, data, ...details]} />
    <p>{t("ops.chooseAPIs")}</p>
    <div className="flex flex-wrap gap-3">{catalog.data?.items.map(a => <label key={a.id} className="flex gap-1.5">
      <input type="checkbox" disabled={!prod.isSuccess || prod.isFetching || (!selection.some(row => row.apiId === a.id) && selection.length >= 50)} checked={selection.some(row => row.apiId === a.id)}
        onChange={e => setSelection(e.target.checked ? [...selection,{apiId:a.id,releaseNo:a.activeReleaseNo,baseReleaseNo:baseOf(a.id),url:"",headers:""}] : selection.filter(row => row.apiId !== a.id))} />{a.id}</label>)}</div>
    {selection.map((a,i) => <div key={a.apiId} className="space-y-2 rounded bg-[var(--bg-inset)] p-2">
      <div className="flex flex-wrap items-center gap-2"><strong>{a.apiId}</strong>
        <label>{source}<select className={selectCls} value={a.releaseNo} onChange={e => change(a.apiId,{releaseNo:Number(e.target.value)})}>
          {releases[i].map(r => <option key={r.releaseNo} value={r.releaseNo}>v{r.releaseNo}</option>)}</select></label>
        <span>→ prod · {a.baseReleaseNo ? "v" + a.baseReleaseNo : t("ops.firstRelease")}</span>
        {prod.isSuccess && a.baseReleaseNo !== baseOf(a.apiId) && <button type="button" className={btnSecondaryCls} onClick={() => change(a.apiId,{baseReleaseNo:baseOf(a.apiId)})}>{t("ops.useBaseline", {version:baseOf(a.apiId)})}</button>}
      </div>
      {definitions[i]?.api.kind === "http-upstream" && <div className="grid gap-2 sm:grid-cols-2">
        <label>{t("promotion.upstream")}<input className={inputCls} value={a.url} onChange={e => change(a.apiId,{url:e.target.value})} /></label>
        <label>{t("promotion.headers")}<input type="password" autoComplete="off" className={inputCls} value={a.headers} onChange={e => change(a.apiId,{headers:e.target.value})} /></label>
        {!parseHeaders(a.headers) && <p role="alert">{t("promotion.invalidHeaders")}</p>}
      </div>}
    </div>)}
    {!!srcIds.length && <div className="space-y-2">
      {!!previous.length && <label>{t("ops.reuseMapping")}<select className={selectCls} value="" onChange={e => {
        const batch = previous.find(b => b.id === e.target.value);
        if (batch) setMappings(Object.fromEntries(batch.items.filter(i => i.sourceDataSource && i.targetDataSource).map(i => [i.sourceDataSource!,i.targetDataSource!])));
      }}><option value="">—</option>{previous.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}
      {srcIds.map(id => <label key={id} className="block">{id} → prod <select className={selectCls} value={mappings[id] || ""} onChange={e => setMappings({...mappings,[id]:e.target.value})}>
        <option value="">{t("promotion.chooseDatasource")}</option>{targets.map(d => <option key={d.id} value={d.id}>{d.name} ({d.id})</option>)}</select></label>)}
    </div>}
    {error && <NoticeBanner kind="err" text={error} />}
    <button type="button" disabled={!ready || busy} className={btnPrimaryCls} onClick={() => void submit()}>{t("ops.submitBatch")}</button>
  </fieldset>;
}

export default function ReleaseBatchesPanel({onReview}: {onReview:(id:string) => void}) {
  const { t } = useTranslation();
  const fmt = useFormatDate();
  const { can } = usePermissions();
  const qc = useQueryClient();
  const q = useQuery({queryKey:queryKeys.batches, queryFn:workbench.batches});
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{kind:"ok" | "err";text:string} | null>(null);
  const refresh = async () => {
    await Promise.all([queryKeys.batches,queryKeys.candidates,queryKeys.apis,queryKeys.apiDetailAll,queryKeys.audit].map(queryKey => qc.invalidateQueries({queryKey})));
  };
  const activate = async (b:ReleaseBatch) => {
    setBusy(b.id); setNotice(null);
    try {await workbench.activateBatch(b.id); setNotice({kind:"ok", text:t("ops.activated", {name:b.name})});}
    catch (err) {setNotice({kind:"err",text:errorMessage(err)});}
    finally {await refresh(); setBusy("");}
  };
  return <Panel title={t("ops.batches")}>
    <div className="space-y-3"><QueryError queries={[q]} />
      {can("api:propose") && <button type="button" className={btnSecondaryCls} onClick={() => setCreating(!creating)}>{t(creating ? "common.cancel" : "ops.newBatch")}</button>}
      {creating && <BatchForm previous={q.data?.items || []} onCreated={async () => {await refresh(); setCreating(false); setNotice({kind:"ok",text:t("ops.batchSubmitted")});}} />}
      {notice && <NoticeBanner {...notice} />}
      {q.isSuccess && !q.data.items?.length && <p className="text-xs">{t("ops.noBatches")}</p>}
      {q.data?.items?.map(b => <section key={b.id} className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
        <h3 className="font-semibold">{b.name} · {t("ops.batchProgress",{ready:b.items.filter(i => i.state === "APPROVED" || i.state === "ACTIVATED").length, count:b.items.length})}</h3>
        <p>{b.creator} · {fmt(b.createdAt)}</p>
        {b.items.map(i => <div key={i.candidateId} className="rounded bg-[var(--bg-inset)] p-2">
          <button type="button" className="font-mono text-[var(--accent-fg)] underline" onClick={() => onReview(i.candidateId)}>{i.apiId}</button> · {i.sourceEnvironment} v{i.releaseNo} → prod v{i.baseReleaseNo+1} · <StateBadge state={i.state} />
          <PassBadge passed={i.passed} />
          {i.sourceDataSource && <p>{i.sourceDataSource} → {i.targetDataSource}</p>}
          {i.failure && <p className="text-[var(--danger-fg)]">{i.failure}</p>}
        </div>)}
        {can("api:activate") && b.items.every(i => i.state === "APPROVED" && i.passed) &&
          <button type="button" disabled={!!busy} className={btnPrimaryCls} onClick={() => void activate(b)}>{t("ops.activateBatch")}</button>}
      </section>)}
    </div>
  </Panel>;
}
