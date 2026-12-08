import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState, type ErrorInfo, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  Activity,
  Blocks,
  BookOpen,
  Code2,
  Database,
  FileCheck2,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  Search,
  Shield,
  Sun,
  UserCog,
  Users,
  X,
} from "lucide-react";
import { api, errorMessage, setCsrfToken, useDomainEvents, type AccountInfo } from "./api/client";
import { queryKeys } from "./api/queryKeys";
import { persistLocale, type SupportedLocale } from "./i18n";
import { applyTheme, detectInitialTheme, type ThemeMode } from "./theme";
import LoginView from "./components/LoginView";
import { PermissionProvider, useCan } from "./components/permissions";
import { Badge, NoticeBanner, Panel, btnPrimaryCls, btnSecondaryCls, inputCls } from "./components/ui";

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

interface BoundaryProps {
  title: string;
  retryLabel: string;
  resetKey: string;
  children: ReactNode;
}
interface BoundaryState {
  err: Error | null;
}
class ViewErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { err: null };

  static getDerivedStateFromError(err: Error): BoundaryState {
    return { err };
  }

  componentDidUpdate(prevProps: BoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.err) {
      this.setState({ err: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("BastionSQL view error:", error, info);
  }

  render() {
    if (this.state.err) {
      return (
        <Panel title={this.props.title}>
          <div className="space-y-3">
            <NoticeBanner kind="err" text={this.state.err.message} />
            <button
              type="button"
              onClick={() => this.setState({ err: null })}
              className={btnSecondaryCls}
            >
              {this.props.retryLabel}
            </button>
          </div>
        </Panel>
      );
    }
    return this.props.children;
  }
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
  const [paletteQuery, setPaletteQuery] = useState("");
  const paletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const paletteDialogRef = useRef<HTMLDivElement | null>(null);
  const paletteWasOpenRef = useRef(false);
  const [deviceRoute, setDeviceRoute] = useState<boolean>(() =>
    typeof window !== "undefined" && window.location.pathname === "/auth/device"
  );
  const [deviceCode, setDeviceCode] = useState<string>(() =>
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("code") || "" : ""
  );
  const [deviceNotice, setDeviceNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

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
        setPaletteQuery("");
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

  const handlePaletteKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") {
      return;
    }
    const root = paletteDialogRef.current;
    if (!root) {
      return;
    }
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !root.contains(active)) {
        e.preventDefault();
        last.focus();
      }
      return;
    }
    if (active === last || !root.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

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

  const navGroups: {
    group: string;
    items: { id: TabId; label: string; icon: ReactNode; badge?: string }[];
  }[] = [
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
  const initials = (account.id || account.name || "U").slice(0, 2).toUpperCase();

  const paletteMatches = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    const views = allNavItems.filter((item) => !q || item.label.toLowerCase().includes(q) || item.id.includes(q));
    const apis = (apisQ.data?.items || []).filter(
      (a) =>
        !q ||
        a.id.toLowerCase().includes(q) ||
        (a.name || "").toLowerCase().includes(q) ||
        (a.definition?.api.path || "").toLowerCase().includes(q)
    );
    return { views, apis: apis.slice(0, 8) };
  }, [paletteQuery, allNavItems, apisQ.data?.items]);

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col justify-between bg-[var(--bg-rail)]">
      <div>
        {/* Brand */}
        <div className="flex h-14 items-center justify-between border-b border-[var(--border-subtle)] px-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)]">
              <Shield className="h-4 w-4 text-[var(--accent-fg)]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">BastionSQL</span>
                <Badge tone="accent" className="text-[10px]">
                  {sysQ.data?.role || "all"}
                </Badge>
              </div>
              <div className="truncate text-[10px] text-[var(--text-muted)]">{t("controlPlaneBadge")}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="rounded-md p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] lg:hidden"
            aria-label="Close navigation"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Grouped Navigation */}
        <nav className="space-y-5 px-3 py-4" aria-label="Main navigation">
          {navGroups.map((grp) => (
            <div key={grp.group}>
              <div className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {grp.group}
              </div>
              <div className="space-y-1">
                {grp.items.map((tab) => {
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      data-tab={tab.id}
                      onClick={() => navigate(tab.id)}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium transition ${
                        active
                          ? "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        {tab.icon}
                        <span>{tab.label}</span>
                      </span>
                      {tab.badge && (
                        <span className="tabular-nums rounded-full bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--warning-fg)]">
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </div>

      {/* Operator Footer */}
      <div className="border-t border-[var(--border-subtle)] p-3">
        <div className="mb-2.5 flex items-center gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] font-mono text-[11px] font-semibold text-[var(--accent-fg)]">
            {initials}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-[var(--text-primary)]">{account.id}</div>
            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">{account.roles.join(", ")}</div>
          </div>
        </div>

        <button
          type="button"
          onClick={async () => {
            try {
              await api.logout();
            } finally {
              setCsrfToken("");
              qc.setQueryData(queryKeys.session, { authenticated: false });
              qc.removeQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] });
            }
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--danger-border)] hover:text-[var(--danger-fg)]"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span>{t("common.signOut")}</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Desktop Left Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-[var(--border-subtle)] lg:sticky lg:top-0 lg:block lg:h-screen">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="fixed inset-0 bg-black/60 backdrop-blur-xs" onClick={() => setMobileNavOpen(false)} />
          <aside className="relative z-50 h-full w-64 border-r border-[var(--border-subtle)]">
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Sticky Top Utility Bar */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-4 backdrop-blur sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-secondary)] lg:hidden"
              aria-label="Open navigation"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-2 text-xs">
              <span className="hidden text-[var(--text-muted)] sm:inline">BastionSQL</span>
              <span className="hidden text-[var(--text-muted)] sm:inline">/</span>
              <span className="font-semibold text-[var(--text-primary)]">{activeNavLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              ref={paletteTriggerRef}
              onClick={() => {
                setPaletteQuery("");
                setPaletteOpen(true);
              }}
              title={t("commandPalette.trigger")}
              aria-label={t("commandPalette.trigger")}
              className="hidden h-8 items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] md:inline-flex"
            >
              <Search className="h-3.5 w-3.5" />
              <span className="text-[11px]">{t("commandPalette.trigger")}</span>
              <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                Ctrl+K
              </kbd>
            </button>
            <Badge tone="success" className="hidden sm:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--success-fg)]" />
              {t("common.ready")}
            </Badge>
            {sysQ.data?.storeDialect && (
              <Badge tone="neutral" className="hidden md:inline-flex">
                {sysQ.data.storeDialect.toUpperCase()}
              </Badge>
            )}
            <button
              type="button"
              onClick={() => void qc.invalidateQueries()}
              title={t("common.refresh")}
              aria-label={t("common.refresh")}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onToggleTheme}
              title={theme === "dark" ? t("themeLight") : t("themeDark")}
              aria-label={theme === "dark" ? t("themeLight") : t("themeDark")}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
            <button
              id="langToggleBtn"
              type="button"
              onClick={onToggleLanguage}
              className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)]"
            >
              {t("langToggleLabel")}
            </button>
          </div>
        </header>

        <main className="w-full flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {deviceRoute ? (
            <div className="mx-auto max-w-lg py-8">
              <Panel title={t("deviceAuth.title")}>
                <div className="space-y-4">
                  <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{t("deviceAuth.subtitle")}</p>
                  {deviceNotice && <NoticeBanner kind={deviceNotice.kind} text={deviceNotice.text} />}
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t("deviceAuth.codeLabel")}
                    </label>
                    <input
                      value={deviceCode}
                      onChange={(e) => setDeviceCode(e.target.value.toUpperCase())}
                      placeholder={t("deviceAuth.codePlaceholder")}
                      className={`${inputCls} font-mono text-sm tracking-wider`}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={!deviceCode.trim()}
                      onClick={async () => {
                        setDeviceNotice(null);
                        try {
                          await api.approveDevice(deviceCode.trim(), true);
                          setDeviceNotice({ kind: "ok", text: t("deviceAuth.approvedMsg") });
                        } catch (err) {
                          setDeviceNotice({ kind: "err", text: errorMessage(err) });
                        }
                      }}
                      className={btnPrimaryCls}
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      {t("deviceAuth.approveBtn")}
                    </button>
                    <button
                      type="button"
                      disabled={!deviceCode.trim()}
                      onClick={async () => {
                        setDeviceNotice(null);
                        try {
                          await api.approveDevice(deviceCode.trim(), false);
                          setDeviceNotice({ kind: "ok", text: t("deviceAuth.deniedMsg") });
                        } catch (err) {
                          setDeviceNotice({ kind: "err", text: errorMessage(err) });
                        }
                      }}
                      className={btnSecondaryCls}
                    >
                      {t("deviceAuth.denyBtn")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        window.history.replaceState({}, "", "/");
                        setDeviceRoute(false);
                        navigate("overview");
                      }}
                      className={btnSecondaryCls}
                    >
                      {t("deviceAuth.returnBtn")}
                    </button>
                  </div>
                </div>
              </Panel>
            </div>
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

      {/* Cmd/Ctrl+K Command Palette Modal */}
      {paletteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-20 backdrop-blur-xs"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            ref={paletteDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("commandPalette.trigger")}
            onKeyDown={handlePaletteKeyDown}
            style={{ boxShadow: "var(--shadow-card)" }}
            className="w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
              <Search className="h-4 w-4 text-[var(--text-muted)]" />
              <input
                autoFocus
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder={t("commandPalette.placeholder")}
                className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setPaletteOpen(false)}
                className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
              >
                ESC
              </button>
            </div>
            <div className="max-h-80 space-y-3 overflow-y-auto p-2.5">
              {paletteMatches.views.length > 0 && (
                <div>
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {t("commandPalette.viewsHeading")}
                  </div>
                  <div className="space-y-0.5">
                    {paletteMatches.views.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => navigate(v.id)}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <span className="flex items-center gap-2">
                          {v.icon}
                          <span>{v.label}</span>
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">#{v.id}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {paletteMatches.apis.length > 0 && (
                <div>
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {t("commandPalette.apisHeading")}
                  </div>
                  <div className="space-y-0.5">
                    {paletteMatches.apis.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => navigate("studio", a.id)}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <span className="truncate font-medium">{a.name || a.id}</span>
                        <span className="ml-2 shrink-0 font-mono text-[10px] text-[var(--accent-fg)]">
                          {a.definition?.api.path || a.id}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {t("commandPalette.actionsHeading")}
                </div>
                <div className="grid grid-cols-2 gap-1.5 px-1">
                  <button
                    type="button"
                    onClick={() => {
                      onToggleTheme();
                      setPaletteOpen(false);
                    }}
                    className={`${btnSecondaryCls} justify-start`}
                  >
                    {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                    {theme === "dark" ? t("themeLight") : t("themeDark")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onToggleLanguage();
                      setPaletteOpen(false);
                    }}
                    className={`${btnSecondaryCls} justify-start`}
                  >
                    {locale === "en" ? "Switch to 中文" : "Switch to EN"}
                  </button>
                </div>
              </div>

              {paletteMatches.views.length === 0 && paletteMatches.apis.length === 0 && (
                <div className="py-4 text-center text-xs text-[var(--text-muted)]">{t("commandPalette.noMatches")}</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
