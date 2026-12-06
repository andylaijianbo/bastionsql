import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Activity, Code2, Database, FileCheck2, LayoutDashboard, LogOut, Shield, Users } from "lucide-react";
import { api, useDomainEvents } from "./api/client";
import { persistLocale, type SupportedLocale } from "./i18n";
import LoginView from "./components/LoginView";
import OverviewView from "./views/OverviewView";
import StudioView from "./views/StudioView";
import GovernanceView from "./views/GovernanceView";
import DatasourcesView from "./views/DatasourcesView";
import ConsumersView from "./views/ConsumersView";
import ObservabilityView from "./views/ObservabilityView";

type TabId = "overview" | "studio" | "governance" | "datasources" | "consumers" | "observability";

export default function App() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const locale: SupportedLocale = i18n.language === "zh" ? "zh" : "en";
  const [activeTab, setActiveTab] = useState<TabId>("overview");

  const sessionQ = useQuery({
    queryKey: ["session"],
    queryFn: api.getSession,
    retry: false,
  });

  const authenticated = Boolean(sessionQ.data?.authenticated && sessionQ.data?.account);
  useDomainEvents(authenticated);

  const toggleLanguage = () => {
    const next: SupportedLocale = locale === "en" ? "zh" : "en";
    persistLocale(next);
    void i18n.changeLanguage(next);
  };

  if (sessionQ.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-sm text-slate-400">
        {t("common.loading")}
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginView
        onSuccess={(sess) => {
          qc.setQueryData(["session"], sess);
        }}
      />
    );
  }

  const account = sessionQ.data!.account!;

  const navItems: { id: TabId; label: string; icon: React.ReactNode }[] = [
    { id: "overview", label: t("nav.overview"), icon: <LayoutDashboard className="h-4 w-4" /> },
    { id: "studio", label: t("nav.studio"), icon: <Code2 className="h-4 w-4" /> },
    { id: "governance", label: t("nav.governance"), icon: <FileCheck2 className="h-4 w-4" /> },
    { id: "datasources", label: t("nav.datasources"), icon: <Database className="h-4 w-4" /> },
    { id: "consumers", label: t("nav.consumers"), icon: <Users className="h-4 w-4" /> },
    { id: "observability", label: t("nav.observability"), icon: <Activity className="h-4 w-4" /> },
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-slate-900/85 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-500/15 ring-1 ring-sky-400/30">
              <Shield className="h-5 w-5 text-sky-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base font-semibold tracking-tight text-white">BastionSQL</span>
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                  {t("common.ready")}
                </span>
              </div>
              <p className="hidden text-[11px] text-slate-400 sm:block">{t("brandTagline")}</p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <span className="hidden rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-xs text-slate-300 md:inline-block">
              {account.id} ({account.roles.join(",")})
            </span>
            <button
              id="langToggleBtn"
              type="button"
              onClick={toggleLanguage}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-500/60"
            >
              {t("langToggleLabel")}
            </button>
            <button
              type="button"
              onClick={async () => {
                await api.logout();
                qc.setQueryData(["session"], { authenticated: false });
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:border-rose-400/60 hover:text-rose-200"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("common.signOut")}</span>
            </button>
          </div>
        </div>

        <nav className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 pb-2 sm:px-6" aria-label="Main navigation">
          {navItems.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-tab={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/40"
                    : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
                }`}
              >
                {tab.icon}
                {tab.label}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {activeTab === "overview" && <OverviewView />}
        {activeTab === "studio" && <StudioView />}
        {activeTab === "governance" && <GovernanceView />}
        {activeTab === "datasources" && <DatasourcesView />}
        {activeTab === "consumers" && <ConsumersView />}
        {activeTab === "observability" && <ObservabilityView />}
      </main>
    </div>
  );
}
