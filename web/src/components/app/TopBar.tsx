import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { LogOut, Moon, RefreshCw, Search, Sun } from "lucide-react";
import { Header } from "../layout/header";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Avatar, AvatarFallback } from "../ui/avatar";
import type { AccountInfo } from "../../api/client";
import type { ThemeMode } from "../../theme";

interface TopBarProps {
  activeNavLabel: string;
  account: AccountInfo;
  theme: ThemeMode;
  paletteTriggerRef?: RefObject<HTMLButtonElement | null>;
  onOpenPalette: () => void;
  onRefresh: () => void;
  onToggleTheme: () => void;
  onToggleLanguage: () => void;
  onLogout: () => void;
}

export default function TopBar({
  activeNavLabel,
  account,
  theme,
  paletteTriggerRef,
  onOpenPalette,
  onRefresh,
  onToggleTheme,
  onToggleLanguage,
  onLogout,
}: TopBarProps) {
  const { t } = useTranslation();
  const initials = (account.id || account.name || "U").slice(0, 2).toUpperCase();
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl+K";

  return (
    <Header fixed triggerLabel={t("common.openNavigation")} className="bg-background/95 backdrop-blur">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="truncate text-sm font-semibold text-foreground" title={activeNavLabel}>
          {activeNavLabel}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          ref={paletteTriggerRef}
          type="button"
          variant="outline"
          size="sm"
          onClick={onOpenPalette}
          title={t("commandPalette.trigger")}
          aria-label={t("commandPalette.trigger")}
          className="h-8 gap-2 px-2.5 text-xs font-normal text-muted-foreground md:w-56 md:justify-start"
        >
          <Search className="h-3.5 w-3.5" />
          <span className="hidden md:inline">{t("commandPalette.trigger")}</span>
          <kbd className="ms-auto hidden rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground md:inline">
            {shortcut}
          </kbd>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onRefresh}
          title={t("common.refresh")}
          aria-label={t("common.refresh")}
          className="h-8 w-8"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onToggleTheme}
          title={theme === "dark" ? t("themeLight") : t("themeDark")}
          aria-label={theme === "dark" ? t("themeLight") : t("themeDark")}
          className="h-8 w-8"
        >
          {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
        </Button>
        <Button
          id="langToggleBtn"
          type="button"
          variant="outline"
          size="sm"
          onClick={onToggleLanguage}
          className="h-8 px-2.5 text-xs font-medium"
        >
          {t("langToggleLabel")}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-full"
              aria-label={account.name || account.id}
            >
              <Avatar className="h-7 w-7">
                <AvatarFallback className="bg-primary/15 font-mono text-[11px] font-semibold text-primary">
                  {initials}
                </AvatarFallback>
              </Avatar>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="font-normal">
              <div className="truncate text-sm font-medium">{account.name || account.id}</div>
              <div className="truncate font-mono text-xs text-muted-foreground">{account.id}</div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={onLogout}>
              <LogOut className="h-4 w-4" />
              {t("common.signOut")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </Header>
  );
}
