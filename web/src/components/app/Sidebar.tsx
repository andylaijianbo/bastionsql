import { useTranslation } from "react-i18next";
import { LogOut, Shield, X } from "lucide-react";
import type { AccountInfo } from "../../api/client";
import type { TabId } from "../../App";
import { Badge } from "../ui";
import type { NavGroup } from "./types";

interface SidebarProps {
  navGroups: NavGroup[];
  activeTab: TabId;
  account: AccountInfo;
  role: string;
  onNavigate: (tab: TabId) => void;
  onCloseMobile: () => void;
  onLogout: () => void;
}

export default function Sidebar({
  navGroups,
  activeTab,
  account,
  role,
  onNavigate,
  onCloseMobile,
  onLogout,
}: SidebarProps) {
  const { t } = useTranslation();
  const initials = (account.id || account.name || "U").slice(0, 2).toUpperCase();

  return (
    <div className="flex h-full flex-col justify-between overflow-y-auto overscroll-contain bg-[var(--bg-rail)]">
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
                <Badge tone="accent" className="text-xs">
                  {role || "all"}
                </Badge>
              </div>
              <div className="truncate text-xs text-[var(--text-muted)]">{t("controlPlaneBadge")}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={onCloseMobile}
            className="rounded-md p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] lg:hidden"
            aria-label={t("common.closeNavigation")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Grouped Navigation */}
        <nav className="space-y-5 px-3 py-4" aria-label={t("common.mainNavigation")}>
          {navGroups.map((grp) => (
            <div key={grp.group}>
              <div className="mb-1.5 px-2.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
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
                      aria-current={active ? "page" : undefined}
                      onClick={() => onNavigate(tab.id)}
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
                        <span className="tabular-nums rounded-full bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-xs font-semibold text-[var(--warning-fg)]">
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
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] font-mono text-xs font-semibold text-[var(--accent-fg)]">
            {initials}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-[var(--text-primary)]">{account.id}</div>
            <div className="truncate font-mono text-xs text-[var(--text-muted)]">{account.roles.join(", ")}</div>
          </div>
        </div>

        <button
          type="button"
          onClick={onLogout}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--danger-border)] hover:text-[var(--danger-fg)]"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span>{t("common.signOut")}</span>
        </button>
      </div>
    </div>
  );
}
