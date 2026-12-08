import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Menu, Moon, RefreshCw, Search, Sun } from "lucide-react";
import type { ThemeMode } from "../../theme";
import { Badge } from "../ui";

interface TopBarProps {
  activeNavLabel: string;
  storeDialect?: string;
  theme: ThemeMode;
  paletteTriggerRef: RefObject<HTMLButtonElement | null>;
  onOpenMobileNav: () => void;
  onOpenPalette: () => void;
  onRefresh: () => void;
  onToggleTheme: () => void;
  onToggleLanguage: () => void;
}

export default function TopBar({
  activeNavLabel,
  storeDialect,
  theme,
  paletteTriggerRef,
  onOpenMobileNav,
  onOpenPalette,
  onRefresh,
  onToggleTheme,
  onToggleLanguage,
}: TopBarProps) {
  const { t } = useTranslation();

  return (
    <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-4 backdrop-blur sm:px-6">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onOpenMobileNav}
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-secondary)] lg:hidden"
          aria-label={t("common.openNavigation")}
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
          onClick={onOpenPalette}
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
        {storeDialect && (
          <Badge tone="neutral" className="hidden md:inline-flex">
            {storeDialect.toUpperCase()}
          </Badge>
        )}
        <button
          type="button"
          onClick={onRefresh}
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
  );
}
