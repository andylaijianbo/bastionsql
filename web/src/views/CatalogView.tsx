import { queries } from "../api/queries";
import { downloadJson } from "../lib/download";
import type { Notice } from "../components/ui";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Code2, List } from "lucide-react";
import { api, errorMessage, type ReleaseEnvironment } from "../api/client";
import { dataPlaneBase, sampleParameters } from "../api/releaseRequest";
import { capabilityToolName, invokeSchema, invokeSnippets, shellArg } from "../components/catalog/snippets";
import { invalidateAreas, queryKeys } from "../api/queryKeys";
import { consumerReadPermissions, observabilityReadPermissions, usePermissions } from "../components/permissions";
import { isActiveBinding } from "../components/BindingFieldScope";
import GrantedFields from "../components/GrantedFields";
import EnvironmentSelect from "../components/EnvironmentSelect";
import type { TabId } from "../components/app/route";
import CatalogActivityPanels from "../components/catalog/CatalogActivityPanels";
import CatalogDirectoryRail, { emptyCatalogFilters, type CatalogFilters } from "../components/catalog/CatalogDirectoryRail";
import CatalogDocumentation, { type DocTab } from "../components/catalog/CatalogDocumentation";
import CatalogHeroCard from "../components/catalog/CatalogHeroCard";
import CatalogRequestForm from "../components/catalog/CatalogRequestForm";
import { EmptyState, NoticeBanner, PageHeader, Sheet, selectCls, btnSecondaryCls } from "../components/ui";
import type { CatalogPreferences } from "../components/catalog/types";
import QueryError from "../components/QueryError";


interface CatalogViewProps {
  preferences?: Map<ReleaseEnvironment, CatalogPreferences>;
  selectedId: string;
  onSelect: (id: string, automatic?: boolean) => void;
  version?: string;
  onVersionChange?: (version?: string) => void;
  env: ReleaseEnvironment;
  selectedApp?: string;
  onAppChange: (app: string, automatic?: boolean) => void;
  onEnvChange: (env: ReleaseEnvironment, app?: string) => void;
  onNavigate: (tab: TabId, apiId?: string, environment?: ReleaseEnvironment, app?: string) => void;
}

function directoryOptions(values: (string | undefined)[]) {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort();
}

export default function CatalogView({ preferences, selectedApp, onAppChange, onNavigate, env, onEnvChange, selectedId, onSelect, version = "", onVersionChange }: CatalogViewProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const { can, canAny } = usePermissions();
  const canReadAccess = canAny(...consumerReadPermissions);
  const canReadCalls = canAny(...observabilityReadPermissions);
  const apisQ = useQuery(queries.publishedAPIs(env));
  const appsQ = useQuery({ queryKey: queryKeys.myApps(env), queryFn: () => api.listMyApps(env), enabled: canReadAccess });
  const invQ = useQuery({ queryKey: queryKeys.invocations, queryFn: api.listInvocations, enabled: canReadCalls });
  const sysQ = useQuery(queries.systemInfo());

  const apis = apisQ.data?.items || [];
  const applications = (appsQ.data?.items || []).filter((app) => app.status === "active");
  const application = selectedApp ? applications.find((item) => item.id === selectedApp) : applications[0];
  const reqConsumer = application?.id || "";
  const bindings = application?.bindings.filter(isActiveBinding) || [];

  const saved = preferences?.get(env);
  const [filters, setFilters] = useState<CatalogFilters>(() => saved?.filters || emptyCatalogFilters);
  const [advanced, setAdvanced] = useState(() => saved?.advanced ?? false);
  const [docTab, setDocTab] = useState<DocTab>(() => saved?.docTab || "http");
  const returnPosition = useRef(saved?.sandboxOrigin);
  const [listOpen, setListOpen] = useState(() => {
    const previous = saved?.sandboxOrigin;
    return previous?.apiId === selectedId && previous.version === version ? previous.listOpen : !selectedId;
  });
  const listToggle = useRef<HTMLButtonElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const sandboxButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    preferences?.set(env, { filters, advanced, docTab });
  }, [preferences, env, filters, advanced, docTab]);

  const [requestOpen, setRequestOpen] = useState(false);
  const [reqFields, setReqFields] = useState<string[]>([]);
  const [reqRate, setReqRate] = useState(120);
  const [reqReason, setReqReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const q = filters.search.trim().toLowerCase();
  const directoryLoading = apisQ.isLoading || (filters.boundOnly && appsQ.isLoading);
  const directoryFailed = (apisQ.isError && !apisQ.data) || (filters.boundOnly && appsQ.isError && !appsQ.data);
  const filteredApis = useMemo(() => apis.filter((a) => {
    const meta = a.contract.api;
    if (filters.toolset && meta.toolset !== filters.toolset) return false;
    if (filters.kind && meta.kind !== filters.kind) return false;
    if (filters.businessDomain && meta.businessDomain !== filters.businessDomain) return false;
    if (filters.owner && a.ownerTeam !== filters.owner && a.ownerId !== filters.owner) return false;
    if (filters.boundOnly && !bindings.some((b) => b.apiId === a.id)) return false;
    return [a.id, meta.name, meta.path, meta.toolset, meta.businessDomain, a.ownerTeam, a.ownerId].some((v) => v?.toLowerCase().includes(q));
  }), [apis, filters.toolset, filters.kind, filters.businessDomain, filters.owner, filters.boundOnly, bindings, q]);
  const active = selectedId ? apis.find((a) => a.id === selectedId) : filteredApis[0];
  const activeId = selectedId || active?.id || "";
  const versionsQ = useQuery({ queryKey: queryKeys.catalogVersions(activeId, env), queryFn: () => api.catalogVersions(activeId, env),
    enabled: Boolean(activeId && onVersionChange) });
  const pinnedQ = useQuery({ queryKey: queryKeys.catalogVersion(activeId, env, version), queryFn: () => api.catalogVersion(activeId, env, version),
    enabled: Boolean(activeId && version), staleTime: Infinity });
  const selectedApi = useMemo(
    () => !version ? active : pinnedQ.data && { ...active, ...pinnedQ.data, activeReleaseNo: pinnedQ.data.releaseNo },
    [version, active, pinnedQ.data]
  );
  const historical = Boolean(version && selectedApi && selectedApi.activeReleaseNo !== active?.activeReleaseNo);
  const def = selectedApi?.contract;
  const meta = def?.api;
  const selectedApiId = selectedApi?.id;

  useLayoutEffect(() => {
    const position = returnPosition.current;
    const button = sandboxButton.current;
    if (!position || !button || !selectedApiId || apisQ.isLoading) return;
    returnPosition.current = undefined;
    if (position.apiId !== selectedApiId || position.version !== version) return;
    if (resultsRef.current) resultsRef.current.scrollTop = position.listScroll;
    button.focus({ preventScroll: true });
    const offset = button.getBoundingClientRect().top - position.buttonTop;
    if (offset) window.scrollBy(0, offset);
  }, [selectedApiId, version, apisQ.isLoading, application]);

  const openSandbox = () => {
    if (!selectedApiId || !sandboxButton.current) return;
    preferences?.set(env, {
      filters, advanced, docTab,
      sandboxOrigin: {
        apiId: selectedApiId, version, listOpen,
        buttonTop: sandboxButton.current.getBoundingClientRect().top,
        listScroll: resultsRef.current?.scrollTop || 0,
      },
    });
    onNavigate("consumers", selectedApiId, env, reqConsumer);
  };

  useEffect(() => {
    if (activeId && !selectedId) onSelect(activeId, true);
    else if (reqConsumer && !selectedApp) onAppChange(reqConsumer, true);
  }, [activeId, selectedId, onSelect, reqConsumer, selectedApp, onAppChange]);

  const openApiQ = useQuery({
    queryKey: queryKeys.catalogOpenAPI(activeId, env, version),
    queryFn: () => api.getCatalogOpenAPI(activeId, env, version),
    enabled: Boolean(selectedApi) && docTab === "openapi",
  });

  const telemetry = useMemo(() => {
    const items = (invQ.data?.items || []).filter((i) => i.apiId === activeId && i.environment === env);
    const total = items.length;
    const allowed = items.filter((i) => i.outcome.toLowerCase() === "allow").length;
    return canReadCalls && invQ.data ? { total, allowRate: total ? Math.round((allowed / total) * 100) : null } : null;
  }, [invQ.data, activeId, env, canReadCalls]);

  const cliAccessSnippet = [
    "bastionsql catalog request-access", "--consumer", shellArg(reqConsumer), "--api", shellArg(activeId),
    "--env", env, "--rate", reqRate,
    ...(reqFields.length ? ["--fields", shellArg(reqFields.join(","))] : []),
    ...(reqReason ? ["--reason", shellArg(reqReason)] : []),
  ].join(" ");

  useEffect(() => {
    setReqFields([]);
    setReqReason("");
    setRequestOpen(false);
    setRequestError(null);
    setNotice(null);
  }, [activeId, env, reqConsumer]);

  const openRequest = () => {
    setNotice(null);
    setRequestError(null);
    setRequestOpen(true);
  };

  const closeRequest = () => {
    setRequestOpen(false);
    setRequestError(null);
  };

  const grant = application?.bindings.find((b) => b.apiId === activeId);
  const granted = Boolean(grant && isActiveBinding(grant));
  const pending = application?.requests.some((r) => r.apiId === activeId && r.state === "PENDING");
  const canRequest = Boolean(!historical && application && !grant && !pending && can("access:request"));
  const manage = can("consumer:manage");
  const accessLabel = !application ? undefined : t(granted ? "catalog.accessActive" : pending ? "catalog.accessPending" : grant ? "catalog.accessExpired" : "catalog.accessNone");

  const base = dataPlaneBase(sysQ.data?.dataPlaneUrl);
  const fullSvcUrl = `${base}/svc${meta?.path || `/${activeId}`}?env=${env}`;
  const toolName = capabilityToolName(activeId);

  const sampleParamsObj = useMemo(() => selectedApi ? sampleParameters(selectedApi) : {}, [selectedApi]);
  const mcpSchema = useMemo(() => invokeSchema(activeId, selectedApi), [activeId, selectedApi]);
  const codeSnippets = useMemo(() => invokeSnippets(activeId, selectedApi, base, sampleParamsObj), [activeId, selectedApi, base, sampleParamsObj]);

  const exportUrl = (format: "postman" | "bruno") => {
    const q = new URLSearchParams({ format, env });
    if (activeId) q.set("apiId", activeId);
    if (version) q.set("version", version);
    return `/api/v1/catalog/export?${q.toString()}`;
  };

  const handleDownloadOpenAPI = async () => {
    try {
      const data = openApiQ.data ?? (await qc.fetchQuery({
        queryKey: queryKeys.catalogOpenAPI(activeId, env, version),
        queryFn: () => api.getCatalogOpenAPI(activeId, env, version),
      }));
      downloadJson(`${activeId}-${env}${version ? "-v" + version : ""}-openapi-3.1.json`, data);
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleSubmitAccessRequest = async (e: FormEvent) => {
    e.preventDefault();
    if (!canRequest || !selectedApi || submitting) return;
    setSubmitting(true);
    setRequestError(null);
    try {
      await api.createAccessRequest({
        consumerId: reqConsumer,
        apiId: activeId,
        environment: env,
        requestedFields: reqFields,
        rateLimitPerMin: reqRate,
        reason: reqReason,
      });
      setReqReason("");
      setReqFields([]);
      setRequestOpen(false);
      setNotice({ kind: "ok", text: t("catalog.requestSubmittedNotice") });
      await invalidateAreas(qc, "access", "activity");
    } catch (err) {
      setRequestError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="space-y-6">
        <PageHeader
          title={t("catalog.title")}
          actions={
            <>
              {canReadAccess && <label className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">{t("apps.application")}
                <select className={`${selectCls} max-w-full`} value={reqConsumer} onChange={(e) => onAppChange(e.target.value)} disabled={!applications.length}>
                  {!application && <option value="">{t(appsQ.isLoading ? "common.loading" : applications.length ? "apps.application" : "apps.empty")}</option>}
                  {applications.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
                </select>
              </label>}
              <EnvironmentSelect value={env} onChange={(next) => onEnvChange(next, reqConsumer || selectedApp)} />
            </>
          }
        />
  
        <QueryError queries={[apisQ, sysQ, openApiQ, versionsQ, pinnedQ, ...(canReadAccess ? [appsQ] : []), ...(canReadCalls ? [invQ] : [])]} />
  
        <div className="grid gap-6 lg:grid-cols-[minmax(15rem,19rem)_minmax(0,1fr)] lg:items-start">
          <div className="min-w-0">
            <div className="lg:hidden">
              <button ref={listToggle} type="button" aria-controls="catalog-api-list" aria-expanded={listOpen}
                className={btnSecondaryCls} onClick={() => setListOpen(!listOpen)}>
                <List aria-hidden="true" className="h-4 w-4" />
                {t(listOpen ? "workbench.collapseRail" : "workbench.expandRail")}
              </button>
            </div>
            <div id="catalog-api-list" className={listOpen ? "mt-2 lg:mt-0" : "hidden lg:block"}>
              <CatalogDirectoryRail
                resultsRef={resultsRef}
                apis={filteredApis}
                loading={directoryLoading}
                failed={directoryFailed}
                advanced={advanced}
                onAdvancedChange={setAdvanced}
                onClear={() => { setFilters(emptyCatalogFilters); onSelect("", true); }}
                bindings={application ? bindings : undefined}
                toolsets={directoryOptions(apis.map((a) => a.contract.api.toolset))}
                domains={directoryOptions(apis.map((a) => a.contract.api.businessDomain))}
                owners={directoryOptions(apis.flatMap((a) => [a.ownerTeam, a.ownerId]))}
                activeId={activeId}
                filters={filters}
                onFilterChange={(patch) => { setFilters((current) => ({ ...current, ...patch })); onSelect("", true); }}
                canReadBindings={canReadAccess}
                onSelect={(id) => {
                  if (listToggle.current?.getClientRects().length) {
                    setListOpen(false);
                    listToggle.current.focus();
                  }
                  onSelect(id);
                }}
              />
            </div>
          </div>
  
          <div className="min-w-0 space-y-5">
            {onVersionChange && (active || version) && <label className="inline-flex max-w-full flex-wrap items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">{t("directory.version")}
              <select className={`${selectCls} max-w-full`} value={version} onChange={(e) => onVersionChange(e.target.value || undefined)}>
                <option value="">{t("directory.current")}</option>
                {[...new Set([...(versionsQ.data?.versions || []).map(String), ...(version ? [version] : [])])].map((v) => <option key={v} value={v}>v{v}</option>)}
              </select>
            </label>}
            {historical && <p className="text-xs text-[var(--warning-fg)]">{t("directory.historical")}</p>}
            {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}
  
            {selectedApi && def && meta ? (
              <>
                <CatalogHeroCard
                  selectedApi={selectedApi}
                  meta={meta}
                  telemetry={telemetry}
                  accessLabel={accessLabel}
                  grantAction={historical ? undefined : pending ? t("apps.progress") : grant && !granted && can("access:request") ? t("apps.renew") : undefined}
                  onGrantAction={() => onNavigate("my-apps", activeId, env, reqConsumer)}
                  environment={env}
                  fullSvcUrl={fullSvcUrl}
                  canRequest={canRequest}
                  canRun={!historical && granted}
                  canDownload={Boolean(openApiQ.data)}
                  onRequestAccess={openRequest}
                  sandboxButtonRef={sandboxButton}
                  onOpenSandbox={openSandbox}
                  onDownloadOpenAPI={handleDownloadOpenAPI}
                />
  
                {granted && grant && !historical && <section aria-live="polite" className="space-y-1 text-xs">
                  <h3 className="font-semibold">{t("apps.visibleFields", { app: application?.name })}</h3>
                  <GrantedFields release={selectedApi} binding={grant} />
                </section>}
  
                <CatalogDocumentation
                  docTab={docTab}
                  meta={meta}
                  definition={def}
                  mcpSchema={mcpSchema}
                  toolName={toolName}
                  mcpUrl={`${base}/mcp?env=${env}`}
                  codeSnippets={codeSnippets}
                  openApiData={openApiQ.data}
                  openApiFailed={openApiQ.isError}
                  postmanUrl={exportUrl("postman")}
                  brunoUrl={exportUrl("bruno")}
                  onDocTabChange={setDocTab}
                />
  
                {manage && appsQ.data && <details>
                  <summary className="cursor-pointer text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]">{t("apps.manageDetail")}</summary>
                  <div className="mt-3">
                    <CatalogActivityPanels bindings={appsQ.data.items.flatMap((a) => a.bindings.filter((b) => b.apiId === activeId && isActiveBinding(b)))}
                      requests={appsQ.data.items.flatMap((a) => a.requests.filter((r) => r.apiId === activeId))} />
                  </div>
                </details>}
              </>
            ) : (
              <EmptyState icon={<Code2 className="h-5 w-5" />} title={directoryLoading || (version && pinnedQ.isLoading) ? t("common.loading") : directoryFailed || pinnedQ.isError ? t("common.loadFailed") : selectedId ? t("directory.unavailable", { id: selectedId, env }) : apis.length ? t("workbench.noMatches") : t("workbench.noPublished", { env })} />
            )}
          </div>
        </div>
      </div>

      {canRequest && selectedApi && (
        <Sheet open={requestOpen} onClose={closeRequest} title={t("catalog.requestFormTitle")}>
          <div className="space-y-4">
            {requestError && <NoticeBanner kind="err" text={requestError} />}
            <CatalogRequestForm
              release={selectedApi}
              environment={env}
              consumerId={reqConsumer}
              rateLimit={reqRate}
              selectedFields={reqFields}
              reason={reqReason}
              cliSnippet={cliAccessSnippet}
              submitting={submitting}
              onRateLimitChange={setReqRate}
              onFieldsChange={setReqFields}
              onReasonChange={setReqReason}
              onSubmit={handleSubmitAccessRequest}
              onCancel={closeRequest}
            />
          </div>
        </Sheet>
      )}
    </>
  );
}
