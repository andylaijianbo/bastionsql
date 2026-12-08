import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Moon, Search, Sun } from "lucide-react";
import type { APIListItem } from "../../api/client";
import type { SupportedLocale } from "../../i18n";
import type { ThemeMode } from "../../theme";
import type { TabId } from "../../App";
import { btnSecondaryCls } from "../ui";
import type { NavItem } from "./types";

interface CommandPaletteProps {
  open: boolean;
  navItems: NavItem[];
  apis: APIListItem[];
  theme: ThemeMode;
  locale: SupportedLocale;
  onClose: () => void;
  onNavigate: (tab: TabId, apiId?: string) => void;
  onToggleTheme: () => void;
  onToggleLanguage: () => void;
}

export default function CommandPalette({
  open,
  navItems,
  apis,
  theme,
  locale,
  onClose,
  onNavigate,
  onToggleTheme,
  onToggleLanguage,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const views = navItems.filter((item) => !q || item.label.toLowerCase().includes(q) || item.id.includes(q));
    const matchedApis = apis.filter(
      (a) =>
        !q ||
        a.id.toLowerCase().includes(q) ||
        (a.name || "").toLowerCase().includes(q) ||
        (a.definition?.api.path || "").toLowerCase().includes(q)
    );
    return { views, apis: matchedApis.slice(0, 8) };
  }, [query, navItems, apis]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") {
      return;
    }
    const root = dialogRef.current;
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

  if (!open) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-20 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("commandPalette.trigger")}
        onKeyDown={handleKeyDown}
        style={{ boxShadow: "var(--shadow-card)" }}
        className="w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("commandPalette.placeholder")}
            className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
          >
            ESC
          </button>
        </div>
        <div className="max-h-80 space-y-3 overflow-y-auto p-2.5">
          {matches.views.length > 0 && (
            <div>
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t("commandPalette.viewsHeading")}
              </div>
              <div className="space-y-0.5">
                {matches.views.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => onNavigate(v.id)}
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

          {matches.apis.length > 0 && (
            <div>
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t("commandPalette.apisHeading")}
              </div>
              <div className="space-y-0.5">
                {matches.apis.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onNavigate("studio", a.id)}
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
                  onClose();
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
                  onClose();
                }}
                className={`${btnSecondaryCls} justify-start`}
              >
                {locale === "en" ? "Switch to 中文" : "Switch to EN"}
              </button>
            </div>
          </div>

          {matches.views.length === 0 && matches.apis.length === 0 && (
            <div className="py-4 text-center text-xs text-[var(--text-muted)]">{t("commandPalette.noMatches")}</div>
          )}
        </div>
      </div>
    </div>
  );
}
