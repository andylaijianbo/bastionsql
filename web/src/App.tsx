import { queries } from "./api/queries";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Shield } from "lucide-react";
import { api, isOpenCandidate, setCsrfToken, type AccountInfo, type APIDefinitionPayload, type ReleaseEnvironment } from "./api/client";
import { useDomainEvents } from "./hooks/useDomainEvents";
import { queryKeys } from "./api/queryKeys";

const EMPTY_STRINGS: string[] = [];
import { switchLocale, type SupportedLocale } from "./i18n";
import { applyTheme, detectInitialTheme, type ThemeMode } from "./theme";
import type { CatalogPreferences } from "./components/catalog/types";
import CommandPalette from "./components/app/CommandPalette";
import Sidebar from "./components/app/Sidebar";
import TopBar from "./components/app/TopBar";
import ViewErrorBoundary from "./components/app/ViewErrorBoundary";
import { useNavGroups } from "./components/app/navigation";
import { ShellContext, type ShellContextValue } from "./components/app/shell";
import { routeFromLocation, routePath, shouldSkipNavigation, type TabId, type WorkbenchRoute, type WorkbenchSearch } from "./components/app/route";
import LoginView from "./components/LoginView";
import { consumerReadPermissions, PermissionProvider, usePermissions } from "./components/permissions";
import { SidebarInset, SidebarProvider } from "./components/ui/sidebar";
import { Main } from "./components/layout/main";
import { SkipToMain } from "./components/skip-to-main";
import { Outlet } from "@tanstack/react-router";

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
  const [signingOut, setSigningOut] = useState(false);
  useDomainEvents(authenticated && !signingOut);

  const clearSession = useCallback(() => {
    setCsrfToken("");
    qc.setQueryData(queryKeys.session, { authenticated: false });
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] });
  }, [qc]);

  useEffect(() => {
    window.addEventListener("bastion:unauthorized", clearSession);
    return () => window.removeEventListener("bastion:unauthorized", clearSession);
  }, [clearSession]);

  const handleLogout = async () => {
    setSigningOut(true);
    try {
      await qc.cancelQueries();
      await api.logout();
    } finally {
      clearSession();
      setSigningOut(false);
    }
  };

  const toggleLanguage = () => {
    const next: SupportedLocale = locale === "en" ? "zh" : "en";
    void switchLocale(next);
  };

  const toggleTheme = () => {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  };

  if (sessionQ.isLoading || signingOut) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-background text-sm text-muted-foreground">
        <div className="flex items-center gap-2.5">
          <Shield className="h-5 w-5 animate-pulse text-primary" />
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
    <PermissionProvider permissions={account.permissions || EMPTY_STRINGS} roles={account.roles || EMPTY_STRINGS}>
      <AuthenticatedShell key={account.id}
        account={account}
        onLogout={() => void handleLogout()}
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
  onLogout,
  locale,
  theme,
  onToggleLanguage,
  onToggleTheme,
}: {
  account: AccountInfo;
  onLogout: () => void;
  locale: SupportedLocale;
  theme: ThemeMode;
  onToggleLanguage: () => void;
  onToggleTheme: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const router = useRouter();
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

  const location = useRouterState({ select: (state) => state.location });
  const route = useMemo(
    () => routeFromLocation(location.pathname, location.search as Record<string, unknown>),
    [location.pathname, location.search]
  );
  const activeTab = route.tab;
  const [catalogPreferences] = useState(() => new Map<ReleaseEnvironment, CatalogPreferences>());
  const lastStudio = useRef<WorkbenchRoute>({ tab: "studio" });
  if (activeTab === "studio") lastStudio.current = route;
  const pendingPath = useRef<string | undefined>(undefined);
  const lastCatalog = useRef<WorkbenchRoute>({ tab: "catalog", env: "prod" });
  if (activeTab === "catalog") lastCatalog.current = route;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mainRef = useRef<HTMLElement>(null);

  const candsQ = useQuery(queries.candidates());
  const reqsQ = useQuery({
    ...queries.accessRequests("PENDING"),
    enabled: canViewGovernanceQueue,
  });
  const canEdit = usePermissions().can("api:edit");
  const paletteAPIs = useQuery({ ...queries.publishedAPIs(""), enabled: paletteOpen });
  const drafts = useQuery({ ...queries.apis(), enabled: paletteOpen && canEdit });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const go = useCallback((next: WorkbenchRoute, replace = false) => {
    const path = routePath(next);
    const current = routePath(routeFromLocation(router.state.location.pathname, router.state.location.search as WorkbenchSearch));
    // Automatic selections (replace) only refine the view that is still on
    // screen; a view being navigated away from must not pull the user back.
    // That includes an explicit navigation still in flight (lazy route chunk or
    // transition pending), where router.state.location still shows the old view.
    if (shouldSkipNavigation(current, path, replace, pendingPath.current)) return;
    if (!replace) pendingPath.current = path;
    void router.navigate({ href: path, replace, resetScroll: false }).finally(() => {
      if (!replace && pendingPath.current === path) pendingPath.current = undefined;
    });
    if (!replace) {
      if (next.tab !== activeTab && window.scrollY) window.scrollTo(0, 0);
      setPaletteOpen(false);
    }
  }, [router, activeTab]);

  const navigate = useCallback((tab: TabId, apiId?: string, env?: ReleaseEnvironment, app?: string) => {
    if (tab === "catalog" && !apiId && !env) go(lastCatalog.current);
    else if (tab === "catalog" && apiId) go({ tab, apiId, env, app: app || route.app });
    else if (tab === "studio" && !apiId && !env) go(lastStudio.current);
    else if (tab === "consumers" && apiId) {
      go({ tab, apiId, env, app: app || route.app, task: "sandbox" });
    } else go({ tab, apiId, env, app });
  }, [go, route.app]);

  const shellValue = useMemo<ShellContextValue>(() => ({
    account, theme, localDrafts, catalogPreferences, route, navigate, go, lastCatalog,
  }), [account, theme, localDrafts, catalogPreferences, route, navigate, go]);

  const pendingCount =
    (candsQ.data?.items || []).filter((c) => isOpenCandidate(c.state)).length +
    (reqsQ.data?.items || []).filter((r) => r.state === "PENDING").length;

  const navGroups = useNavGroups(pendingCount, canViewGovernanceQueue);

  const allNavItems = navGroups.flatMap((g) => g.items);
  const activeNavLabel = allNavItems.find((item) => item.id === activeTab)?.label || t("nav.overview");

  return (
    <ShellContext.Provider value={shellValue}>
      <SidebarProvider>
        <SkipToMain />
        <Sidebar
          navGroups={navGroups}
          activeTab={activeTab}
          account={account}
          onNavigate={navigate}
          onLogout={onLogout}
        />
        <SidebarInset className="@container/content">
          <TopBar
            activeNavLabel={activeNavLabel}
            account={account}
            theme={theme}
            paletteTriggerRef={paletteTriggerRef}
            onOpenPalette={() => setPaletteOpen(true)}
            onRefresh={() => void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] })}
            onToggleTheme={onToggleTheme}
            onToggleLanguage={onToggleLanguage}
            onLogout={onLogout}
          />

          <Main id="workspace-main" ref={mainRef} tabIndex={-1} fluid className="flex-1 outline-none">
            <ViewErrorBoundary
              title={t("errorBoundary.title")}
              retryLabel={t("errorBoundary.retry")}
              resetKey={route.tab}
            >
              <Suspense
                fallback={
                  <div className="flex min-h-[240px] items-center justify-center rounded-xl border border-border bg-card text-xs text-muted-foreground">
                    <Shield className="mr-2 h-4 w-4 animate-pulse text-primary" />
                    <span>{t("common.loading")}</span>
                  </div>
                }
              >
                <Outlet />
              </Suspense>
            </ViewErrorBoundary>
          </Main>
        </SidebarInset>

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
          focusTriggerRef={paletteTriggerRef}
        />}
      </SidebarProvider>
    </ShellContext.Provider>
  );
}
