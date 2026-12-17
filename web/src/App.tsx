import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AppWindow,
  Blocks,
  BookOpen,
  Code2,
  Database,
  FileCheck2,
  LayoutDashboard,
  Shield,
  UserCog,
  Users,
} from "lucide-react";
import { api, setCsrfToken, useDomainEvents, type AccountInfo, type ReleaseEnvironment, type APIDefinitionPayload } from "./api/client";
import { queryKeys } from "./api/queryKeys";
import { persistLocale, type SupportedLocale } from "./i18n";
import { applyTheme, detectInitialTheme, type ThemeMode } from "./theme";
import type { CatalogPreferences } from "./views/CatalogView";
import CommandPalette from "./components/app/CommandPalette";
import DeviceAuthCard from "./components/app/DeviceAuthCard";
import Sidebar from "./components/app/Sidebar";
import TopBar from "./components/app/TopBar";
import ViewErrorBoundary from "./components/app/ViewErrorBoundary";
import type { NavGroup } from "./components/app/types";
import LoginView from "./components/LoginView";
import { consumerReadPermissions, PermissionProvider, usePermissions } from "./components/permissions";

import { readRoute, routeHash, type TabId, type WorkbenchRoute } from "./components/app/route";
export type { TabId } from "./components/app/route";

const MyAppsView = lazy(() => import("./views/MyAppsView"));
const OverviewView = lazy(() => import("./views/OverviewView"));
const CatalogView = lazy(() => import("./views/CatalogView"));
const StudioView = lazy(() => import("./views/StudioView"));
const ComponentsView = lazy(() => import("./views/ComponentsView"));
const GovernanceView = lazy(() => import("./views/GovernanceView"));
const DatasourcesView = lazy(() => import("./views/DatasourcesView"));
const ConsumersView = lazy(() => import("./views/ConsumersView"));
const IAMView = lazy(() => import("./views/IAMView"));
const ObservabilityView = lazy(() => import("./views/ObservabilityView"));

export default function App() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const locale: SupportedLocale = i18n.language === "zh" ? "zh" : "en";

  const [theme, setTheme] = useState<ThemeMode>(() => {
    const init = detectInitialTheme();
    applyTheme(init);
    return init;
  });

  const sessionQ = useQuery({
    queryKey: queryKeys.session,
    queryFn: api.getSession,
    retry: false,
  });

  const authenticated = Boolean(sessionQ.data?.authenticated && sessionQ.data?.account);
  useDomainEvents(authenticated);

  useEffect(() => {
    const onUnauth = () => {
      setCsrfToken("");
      qc.setQueryData(queryKeys.session, { authenticated: false });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] });
    };
    window.addEventListener("bastion:unauthorized", onUnauth);
    return () => window.removeEventListener("bastion:unauthorized", onUnauth);
  }, [qc]);

  const toggleLanguage = () => {
    const next: SupportedLocale = locale === "en" ? "zh" : "en";
    persistLocale(next);
    void i18n.changeLanguage(next);
  };

  const toggleTheme = () => {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  };

  if (sessionQ.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] text-sm text-[var(--text-secondary)]">
        <div className="flex items-center gap-2.5">
          <Shield className="h-5 w-5 animate-pulse text-[var(--accent-fg)]" />
          <span>{t("common.loading")}</span>
        </div>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginView
        theme={theme}
        onToggleTheme={toggleTheme}
        onSuccess={(sess) => {
          qc.setQueryData(queryKeys.session, sess);
        }}
      />
    );
  }

  const account = sessionQ.data!.account!;

  return (
    <PermissionProvider permissions={account.permissions || []} roles={account.roles || []}>
      <AuthenticatedShell key={account.id}
        account={account}
        locale={locale}
        theme={theme}
        onToggleLanguage={toggleLanguage}
        onToggleTheme={toggleTheme}
      />
    </PermissionProvider>
  );
}

function AuthenticatedShell({
  account,
  locale,
  theme,
  onToggleLanguage,
  onToggleTheme,
}: {
  account: AccountInfo;
  locale: SupportedLocale;
  theme: ThemeMode;
  onToggleLanguage: () => void;
  onToggleTheme: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const canViewGovernanceQueue = usePermissions().canAny(...consumerReadPermissions);

  const [localDrafts] = useState(() => new Map<string, APIDefinitionPayload>());
  useEffect(() => {
    const warnAboutDrafts = (event: BeforeUnloadEvent) => {
      if (localDrafts.size) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warnAboutDrafts);
    return () => window.removeEventListener("beforeunload", warnAboutDrafts);
  }, [localDrafts]);

  const [route, setRoute] = useState(() => readRoute(window.location.hash));
  const activeTab = route.tab;
  const catalogEnv = route.env ?? "prod";
  const catalogApiId = route.apiId ?? "";
  const [catalogPreferences] = useState(() => new Map<ReleaseEnvironment, CatalogPreferences>());
  const lastStudio = useRef<WorkbenchRoute>({ tab: "studio" });
  if (activeTab === "studio") lastStudio.current = route;
  const lastCatalog = useRef<WorkbenchRoute>({ tab: "catalog", env: "prod" });
  if (activeTab === "catalog") lastCatalog.current = route;
  const mobileDrawer = useRef<HTMLDialogElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const focusAfterPalette = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const paletteWasOpenRef = useRef(false);
  const [deviceRoute, setDeviceRoute] = useState<boolean>(() =>
    typeof window !== "undefined" && window.location.pathname === "/auth/device"
  );

  const sysQ = useQuery({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo });
  const candsQ = useQuery({ queryKey: queryKeys.candidates, queryFn: () => api.listCandidates() });
  const reqsQ = useQuery({
    queryKey: queryKeys.pendingAccessRequests,
    queryFn: () => api.listAccessRequests("PENDING"),
    enabled: canViewGovernanceQueue,
  });
  const canEdit = usePermissions().can("api:edit");
  const paletteAPIs = useQuery({ queryKey: queryKeys.publishedAPIs(""), queryFn: () => api.listPublishedAPIs(""), enabled: paletteOpen });
  const drafts = useQuery({ queryKey: queryKeys.apis, queryFn: api.listAPIs, enabled: paletteOpen && canEdit });

  useEffect(() => {
    const desktop = window.matchMedia?.("(min-width: 64rem)");
    const closeDrawerOnDesktop = () => {
      if (desktop?.matches && mobileDrawer.current?.open) mobileDrawer.current.close();
    };
    const onHashChange = () => {
      if (mobileDrawer.current?.open) mobileDrawer.current.close();
      setPaletteOpen(false);
      setRoute(readRoute(window.location.hash));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (mobileDrawer.current?.open) mobileDrawer.current.close();
        if (!document.querySelector('[aria-modal="true"]')) focusAfterPalette.current = document.activeElement as HTMLElement;
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    desktop?.addEventListener("change", closeDrawerOnDesktop);
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      desktop?.removeEventListener("change", closeDrawerOnDesktop);
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (paletteOpen) {
      paletteWasOpenRef.current = true;
      return;
    }
    if (paletteWasOpenRef.current) {
      paletteWasOpenRef.current = false;
      const origin = focusAfterPalette.current;
      (origin?.isConnected && origin !== document.body ? origin : paletteTriggerRef.current)?.focus({ preventScroll: true });
      focusAfterPalette.current = null;
    }
  }, [paletteOpen]);

  const go = (next: WorkbenchRoute, replace = false) => {
    const hash = routeHash(next);
    if (window.location.hash !== hash) {
      if (replace) window.history.replaceState(null, "", hash);
      else window.history.pushState(null, "", hash);
    }
    setRoute(next);
    if (!replace) {
      if (paletteOpen) focusAfterPalette.current = mainRef.current;
      if (mobileDrawer.current?.open) {
        mobileDrawer.current.close();
        mainRef.current?.focus({ preventScroll: true });
      }
      if (next.tab !== activeTab && window.scrollY) window.scrollTo(0, 0);
      setPaletteOpen(false);
    }
  };
  const navigate = (tab: TabId, apiId?: string, env?: ReleaseEnvironment, app?: string) => {
    if (tab === "catalog" && !apiId && !env) go(lastCatalog.current);
    else if (tab === "catalog" && apiId) go({ tab, apiId, env, app: app || route.app });
    else if (tab === "studio" && !apiId && !env) go(lastStudio.current);
    else if (tab === "consumers" && apiId) {
      go({ tab, apiId, env, app: app || route.app, task: "sandbox" });
    }
    else go({ tab, apiId, env, app });
  };

  const pendingCount =
    (candsQ.data?.items || []).filter((c) => c.state === "PROPOSED" || c.state === "APPROVED").length +
    (reqsQ.data?.items || []).filter((r) => r.state === "PENDING").length;

  const navGroups: NavGroup[] = [
    {
      group: t("navGroupWorkspace"),
      items: [
        { id: "overview", label: t("nav.overview"), icon: <LayoutDashboard className="h-4 w-4" /> },
        { id: "catalog", label: t("nav.catalog"), icon: <BookOpen className="h-4 w-4" /> },
        { id: "studio", label: t("nav.studio"), icon: <Code2 className="h-4 w-4" /> },
        { id: "components", label: t("nav.components"), icon: <Blocks className="h-4 w-4" /> },
        {
          id: "governance",
          label: t("nav.governance"),
          icon: <FileCheck2 className="h-4 w-4" />,
          badge: pendingCount > 0 ? String(pendingCount) : undefined,
        },
      ],
    },
    {
      group: t("navGroupInfra"),
      items: [
        { id: "datasources", label: t("nav.datasources"), icon: <Database className="h-4 w-4" /> },
        ...(canViewGovernanceQueue ? [{ id: "my-apps" as const, label: t("apps.title"), icon: <AppWindow className="h-4 w-4" /> }] : []),
        { id: "consumers", label: t("nav.consumers"), icon: <Users className="h-4 w-4" /> },
      ],
    },
    {
      group: t("navGroupSecurity"),
      items: [
        { id: "iam", label: t("nav.iam"), icon: <UserCog className="h-4 w-4" /> },
        { id: "observability", label: t("nav.observability"), icon: <Activity className="h-4 w-4" /> },
      ],
    },
  ];

  const allNavItems = navGroups.flatMap((g) => g.items);
  const activeNavLabel = allNavItems.find((item) => item.id === activeTab)?.label || t("nav.overview");

  const handleLogout = async () => {
    try {
      await api.logout();
    } finally {
      setCsrfToken("");
      qc.setQueryData(queryKeys.session, { authenticated: false });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] });
    }
  };

  const deviceInitialCode =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("code") || "" : "";

  return (
    <div className="flex min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <a href="#workspace-main" onClick={(e) => { e.preventDefault(); mainRef.current?.focus(); }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-[var(--bg-surface)] focus:p-3">{t("interaction.skip")}</a>
      {/* Desktop Left Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-[var(--border-subtle)] lg:sticky lg:top-0 lg:block lg:h-screen">
        <Sidebar
          navGroups={navGroups}
          activeTab={activeTab}
          account={account}
          role={sysQ.data?.role || "all"}
          onNavigate={navigate}
          onCloseMobile={() => mobileDrawer.current?.close()}
          onLogout={() => void handleLogout()}
        />
      </aside>

      {/* Mobile Drawer Sidebar */}
      <dialog ref={mobileDrawer} id="mobile-navigation" aria-label={t("common.mainNavigation")}
        className="fixed inset-y-0 left-0 m-0 h-dvh max-h-none w-64 max-w-[90vw] border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] p-0 text-[var(--text-primary)] backdrop:bg-black/60"
        onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
        <Sidebar
          navGroups={navGroups}
          activeTab={activeTab}
          account={account}
          role={sysQ.data?.role || "all"}
          onNavigate={navigate}
          onCloseMobile={() => mobileDrawer.current?.close()}
          onLogout={() => void handleLogout()}
        />
      </dialog>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          activeNavLabel={activeNavLabel}
          storeDialect={sysQ.data?.storeDialect}
          theme={theme}
          paletteTriggerRef={paletteTriggerRef}
          onOpenMobileNav={() => mobileDrawer.current?.showModal()}
          onOpenPalette={() => { focusAfterPalette.current = paletteTriggerRef.current; setPaletteOpen(true); }}
          onRefresh={() => void qc.invalidateQueries()}
          onToggleTheme={onToggleTheme}
          onToggleLanguage={onToggleLanguage}
        />

        <main id="workspace-main" ref={mainRef} tabIndex={-1} className="w-full flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {deviceRoute ? (
            <DeviceAuthCard
              initialCode={deviceInitialCode}
              onReturn={() => {
                window.history.replaceState({}, "", "/");
                setDeviceRoute(false);
                navigate("overview");
              }}
            />
          ) : (
            <ViewErrorBoundary
              title={t("errorBoundary.title")}
              retryLabel={t("errorBoundary.retry")}
              resetKey={activeTab}
            >
              <Suspense
                fallback={
                  <div className="flex min-h-[240px] items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)]">
                    <Shield className="mr-2 h-4 w-4 animate-pulse text-[var(--accent-fg)]" />
                    <span>{t("common.loading")}</span>
                  </div>
                }
              >
                {activeTab === "overview" && <OverviewView accountId={account.id} onNavigate={navigate} />}
                {activeTab === "catalog" && <CatalogView key={catalogEnv} preferences={catalogPreferences} onNavigate={navigate} env={catalogEnv}
                  selectedApp={route.app} onAppChange={(app, automatic) => go({...route, app}, automatic)}
                  onEnvChange={(env, app) => go({tab: "catalog", env, app})} selectedId={catalogApiId}
                  version={route.version} onVersionChange={(version) => go({...route, env: catalogEnv, version})}
                  onSelect={(apiId, automatic) => go({tab: "catalog", env: catalogEnv, apiId, app: route.app}, automatic)} />}
                {activeTab === "studio" && <StudioView onTargetChange={(apiId, env, automatic) => go({ tab: "studio", apiId, env }, automatic)} initialApiId={catalogApiId} initialEnv={catalogEnv} localDrafts={localDrafts} theme={theme} />}
                {activeTab === "components" && <ComponentsView />}
                {activeTab === "governance" && <GovernanceView />}
                {activeTab === "datasources" && <DatasourcesView onOpenDraft={(apiId, env) => go({tab: "studio", apiId, env})} />}
                {activeTab === "my-apps" && <MyAppsView selectedApi={route.apiId} environment={catalogEnv} selectedApp={route.app} onSelect={(app) => go({...route, app}, true)}
                  onEnvChange={(env) => go({...route, env})} onSandbox={(apiId, app) => go({tab: "consumers", env: catalogEnv, apiId, app})} />}
                {activeTab === "consumers" && <ConsumersView key={route.app || ""} task={route.task} onTaskChange={(task) => go({...route, task})} application={route.app} initialApiId={catalogApiId} env={catalogEnv}
                  onSelectApi={(apiId) => go({...route, apiId, env: catalogEnv})}
                  onDocs={(apiId) => {
                    const previous = lastCatalog.current;
                    go(previous.apiId === apiId && previous.env === catalogEnv ? {...previous, app: route.app || previous.app} : { tab: "catalog", apiId, env: catalogEnv, app: route.app });
                  }}
                  onEnvChange={(env) => go({...route, env})} />}
                {activeTab === "iam" && <IAMView currentAccountId={account.id} />}
                {activeTab === "observability" && <ObservabilityView key={route.trace || ""} trace={route.trace} onTraceChange={(trace) => go({tab: "observability", trace})} />}
              </Suspense>
            </ViewErrorBoundary>
          )}
        </main>
      </div>

      {paletteOpen && <CommandPalette
        route={route}
        loading={paletteAPIs.isLoading || (canEdit && drafts.isLoading)}
        queries={canEdit ? [paletteAPIs, drafts] : [paletteAPIs]}
        navItems={allNavItems}
        apis={paletteAPIs.data?.items || []}
        editableApis={canEdit ? drafts.data?.items : undefined}
        theme={theme}
        locale={locale}
        onClose={() => setPaletteOpen(false)}
        onNavigate={navigate}
        onToggleTheme={onToggleTheme}
        onToggleLanguage={onToggleLanguage}
      />}
    </div>
  );
}
