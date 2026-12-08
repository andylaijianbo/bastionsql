import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  Activity,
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
import { api, setCsrfToken, useDomainEvents, type AccountInfo } from "./api/client";
import { queryKeys } from "./api/queryKeys";
import { persistLocale, type SupportedLocale } from "./i18n";
import { applyTheme, detectInitialTheme, type ThemeMode } from "./theme";
import CommandPalette from "./components/app/CommandPalette";
import DeviceAuthCard from "./components/app/DeviceAuthCard";
import Sidebar from "./components/app/Sidebar";
import TopBar from "./components/app/TopBar";
import ViewErrorBoundary from "./components/app/ViewErrorBoundary";
import type { NavGroup } from "./components/app/types";
import LoginView from "./components/LoginView";
import { PermissionProvider, useCan } from "./components/permissions";

const OverviewView = lazy(() => import("./views/OverviewView"));
const CatalogView = lazy(() => import("./views/CatalogView"));
const StudioView = lazy(() => import("./views/StudioView"));
const ComponentsView = lazy(() => import("./views/ComponentsView"));
const GovernanceView = lazy(() => import("./views/GovernanceView"));
const DatasourcesView = lazy(() => import("./views/DatasourcesView"));
const ConsumersView = lazy(() => import("./views/ConsumersView"));
const IAMView = lazy(() => import("./views/IAMView"));
const ObservabilityView = lazy(() => import("./views/ObservabilityView"));

export type TabId =
  | "overview"
  | "catalog"
  | "studio"
  | "components"
  | "governance"
  | "datasources"
  | "consumers"
  | "iam"
  | "observability";

const VALID_TABS: Set<TabId> = new Set([
  "overview",
  "catalog",
  "studio",
  "components",
  "governance",
  "datasources",
  "consumers",
  "iam",
  "observability",
]);

function readTabFromHash(): TabId {
  if (typeof window === "undefined") return "overview";
  const raw = window.location.hash.replace(/^#\/?/, "").split("?")[0] as TabId;
  return VALID_TABS.has(raw) ? raw : "overview";
}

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
      <AuthenticatedShell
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
  const canViewGovernanceQueue =
    useCan("consumer:manage") || useCan("api:approve") || useCan("access:request") || useCan("api:edit");

  const [activeTab, setActiveTab] = useState<TabId>(() => readTabFromHash());
  const [studioApiId, setStudioApiId] = useState<string>("");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const paletteWasOpenRef = useRef(false);
  const [deviceRoute, setDeviceRoute] = useState<boolean>(() =>
    typeof window !== "undefined" && window.location.pathname === "/auth/device"
  );

  const sysQ = useQuery({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo });
  const candsQ = useQuery({ queryKey: queryKeys.candidates, queryFn: () => api.listCandidates() });
  const reqsQ = useQuery({
    queryKey: queryKeys.accessRequests,
    queryFn: () => api.listAccessRequests("PENDING"),
    enabled: canViewGovernanceQueue,
  });
  const apisQ = useQuery({ queryKey: queryKeys.apis, queryFn: api.listAPIs });

  useEffect(() => {
    const onHashChange = () => {
      setActiveTab(readTabFromHash());
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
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
      paletteTriggerRef.current?.focus();
    }
  }, [paletteOpen]);

  const navigate = (tab: TabId, apiId?: string) => {
    if (apiId) {
      setStudioApiId(apiId);
    }
    setActiveTab(tab);
    setMobileNavOpen(false);
    setPaletteOpen(false);
    if (typeof window !== "undefined" && window.location.hash !== `#${tab}`) {
      window.history.replaceState(null, "", `#${tab}`);
    }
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

  const allNavItems = useMemo(() => navGroups.flatMap((g) => g.items), [navGroups]);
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
      {/* Desktop Left Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-[var(--border-subtle)] lg:sticky lg:top-0 lg:block lg:h-screen">
        <Sidebar
          navGroups={navGroups}
          activeTab={activeTab}
          account={account}
          role={sysQ.data?.role || "all"}
          onNavigate={navigate}
          onCloseMobile={() => setMobileNavOpen(false)}
          onLogout={() => void handleLogout()}
        />
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="fixed inset-0 bg-black/60 backdrop-blur-xs" onClick={() => setMobileNavOpen(false)} />
          <aside className="relative z-50 h-full w-64 border-r border-[var(--border-subtle)]">
            <Sidebar
              navGroups={navGroups}
              activeTab={activeTab}
              account={account}
              role={sysQ.data?.role || "all"}
              onNavigate={navigate}
              onCloseMobile={() => setMobileNavOpen(false)}
              onLogout={() => void handleLogout()}
            />
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          activeNavLabel={activeNavLabel}
          storeDialect={sysQ.data?.storeDialect}
          theme={theme}
          paletteTriggerRef={paletteTriggerRef}
          onOpenMobileNav={() => setMobileNavOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onRefresh={() => void qc.invalidateQueries()}
          onToggleTheme={onToggleTheme}
          onToggleLanguage={onToggleLanguage}
        />

        <main className="w-full flex-1 px-4 py-6 sm:px-6 lg:px-8">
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
                {activeTab === "overview" && <OverviewView onNavigate={navigate} />}
                {activeTab === "catalog" && <CatalogView onNavigate={navigate} />}
                {activeTab === "studio" && <StudioView initialApiId={studioApiId} theme={theme} />}
                {activeTab === "components" && <ComponentsView />}
                {activeTab === "governance" && <GovernanceView />}
                {activeTab === "datasources" && <DatasourcesView />}
                {activeTab === "consumers" && <ConsumersView initialApiId={studioApiId} />}
                {activeTab === "iam" && <IAMView currentAccountId={account.id} />}
                {activeTab === "observability" && <ObservabilityView />}
              </Suspense>
            </ViewErrorBoundary>
          )}
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        navItems={allNavItems}
        apis={apisQ.data?.items || []}
        theme={theme}
        locale={locale}
        onClose={() => setPaletteOpen(false)}
        onNavigate={navigate}
        onToggleTheme={onToggleTheme}
        onToggleLanguage={onToggleLanguage}
      />
    </div>
  );
}
