import { useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import type { APIListItem, PublishedAPIItem, ReleaseEnvironment } from "../../api/client";
import type { SupportedLocale } from "../../i18n";
import type { ThemeMode } from "../../theme";
import type { TabId, WorkbenchRoute } from "./route";
import type { NavItem } from "./types";
import QueryError from "../QueryError";

interface CommandPaletteProps {
  route: WorkbenchRoute;
  navItems: NavItem[];
  apis: PublishedAPIItem[];
  editableApis?: APIListItem[];
  loading: boolean;
  queries: Parameters<typeof QueryError>[0]["queries"];
  theme: ThemeMode;
  locale: SupportedLocale;
  onClose: () => void;
  onNavigate: (tab: TabId, apiId?: string, env?: ReleaseEnvironment) => void;
  onToggleTheme: () => void;
  onToggleLanguage: () => void;
  focusTriggerRef?: RefObject<HTMLButtonElement | null>;
}

interface Command {
  id: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
  run: () => void;
}

function parseCommand(input: string) {
  const text = input.trim().toLowerCase();
  const match = /^(?:(try|sandbox|edit|docs)(?:\s+|$)|(试调|编辑|文档)\s*)/.exec(text);
  const verb = match?.[1] || match?.[2];
  const action = verb === "edit" || verb === "编辑" ? "edit" : verb === "docs" || verb === "文档" ? "docs" : verb ? "try" : undefined;
  return { action, term: match ? text.slice(match[0].length).trim() : text };
}

export default function CommandPalette({
  route, navItems, apis, editableApis, loading, queries, theme, locale, onClose, onNavigate, onToggleTheme, onToggleLanguage, focusTriggerRef,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const { action, term } = parseCommand(query);
  const env = route.env || "prod";
  const matches = (...values: (string | undefined)[]) => values.some((v) => v?.toLowerCase().includes(term));
  const release = apis.find((api) => api.id === route.apiId && api.environment === env);
  const currentCommands: Command[] = [];
  const openSandbox = (item: PublishedAPIItem): Command => ({
    id: `try-${item.id}@${item.environment}`, label: t("interaction.tryApi", { name: item.name || item.id }),
    detail: `${item.environment} · v${item.activeReleaseNo}`, run: () => onNavigate("consumers", item.id, item.environment),
  });
  const editDraft = (item: APIListItem): Command => ({
    id: `edit-${item.id}`, label: t("directory.edit", { name: item.name || item.id }), detail: env,
    run: () => onNavigate("studio", item.id, env),
  });
  if (!query.trim() && route.apiId) {
    if (release && route.tab !== "consumers" && (!route.version || Number(route.version) === release.activeReleaseNo)) currentCommands.push(openSandbox(release));
    if (release && route.tab !== "catalog") currentCommands.push({
      id: "current-docs", label: t("interaction.openDocs", { name: release.name || release.id }), detail: env,
      run: () => onNavigate("catalog", release.id, env),
    });
    const draft = editableApis?.find((api) => api.id === route.apiId);
    if (draft && route.tab !== "studio") currentCommands.push(editDraft(draft));
  }

  const published = (action === "edit" ? [] : apis)
    .filter((api) => matches(api.id, api.name, api.contract.api.path, api.environment, `${api.id}@${api.environment}`))
    .sort((a, b) => Number(b.environment === env) - Number(a.environment === env))
    .slice(0, 12);
  const themeLabel = t(theme === "dark" ? "themeLight" : "themeDark");
  const languageLabel = t("interaction.switchLanguage");
  const groups: { title: string; commands: Command[] }[] = [
    { title: t("interaction.currentApi"), commands: currentCommands },
    { title: t("commandPalette.apisHeading"), commands: published.map((api) => action === "try" ? openSandbox(api) : ({
      id: `docs-${api.id}@${api.environment}`, label: api.name || api.id, detail: `${api.contract.api.path} · ${api.environment}`,
      run: () => onNavigate("catalog", api.id, api.environment),
    })) },
    { title: t("nav.studio"), commands: (action === "edit" || (!action && term) ? editableApis || [] : [])
      .filter((api) => matches(api.id, api.name, api.draftDefinition?.api.path, api.definition?.api.path)).slice(0, 8).map(editDraft) },
    { title: t("commandPalette.viewsHeading"), commands: (action ? [] : navItems)
      .filter((item) => matches(item.label, item.id)).map((item) => ({ id: item.id, label: item.label, icon: item.icon, run: () => onNavigate(item.id) })) },
    { title: t("commandPalette.actionsHeading"), commands: action ? [] : [
      { id: "theme", label: themeLabel, terms: ["theme", "主题"], run: onToggleTheme },
      { id: "language", label: languageLabel, terms: ["language", "语言", locale === "en" ? "中文" : "English"], run: onToggleLanguage },
    ].filter((item) => matches(item.label, ...item.terms)).map((item) => ({ ...item, run: () => { item.run(); onClose(); } })) },
  ];
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || !dialog.current) return;
    const buttons = Array.from(dialog.current.querySelectorAll<HTMLButtonElement>("button[data-command]"));
    const current = document.activeElement;
    const index = buttons.findIndex((button) => button === current);
    if (event.key === "Enter" && current === search.current) {
      event.preventDefault();
      buttons[0]?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (event.key === "ArrowDown") (buttons[index + 1] || search.current)?.focus();
      else (index === -1 ? buttons.at(-1) : buttons[index - 1] || search.current)?.focus();
    } else if (event.key === "Tab") {
      const stops = dialog.current.querySelectorAll<HTMLElement>("input, button:not([disabled])");
      const first = stops[0], last = stops[stops.length - 1];
      if (event.shiftKey && current === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && current === last) { event.preventDefault(); first?.focus(); }
    }
  };
  const empty = groups.every((group) => !group.commands.length);

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        ref={contentRef}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          search.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusTriggerRef?.current?.focus();
        }}
        showCloseButton={false}
        aria-describedby={undefined}
        className="top-[min(14vh,6rem)] max-w-lg translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">{t("commandPalette.trigger")}</DialogTitle>
        <div ref={dialog} onKeyDown={handleKeyDown} className="flex max-h-[78dvh] flex-col">
          <div className="flex items-center gap-2 border-b border-border px-3 py-2">
            <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input ref={search} autoFocus value={query} onChange={(event) => setQuery(event.target.value)}
              aria-label={t("commandPalette.trigger")} aria-describedby="command-usage" placeholder={t("commandPalette.placeholder")}
              className="min-w-0 flex-1 bg-transparent p-1.5 text-sm text-foreground outline-none" />
            <button type="button" aria-label={t("common.close")} onClick={onClose}
              className="rounded border border-border px-2 py-1 font-mono text-xs text-muted-foreground">Esc</button>
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2">
            <QueryError queries={queries} />
            {groups.filter((group) => group.commands.length).map((group) => (
              <section key={group.title} aria-label={group.title}>
                <h3 className="px-2 py-1 text-xs font-semibold text-muted-foreground">{group.title}</h3>
                {group.commands.map((command) => (
                  <button key={command.id} data-command type="button" onClick={command.run}
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-xs text-foreground hover:bg-accent focus-visible:bg-accent">
                    <span className="flex min-w-0 items-center gap-2">{command.icon}<span className="break-words">{command.label}</span></span>
                    {command.detail && <span className="max-w-[48%] truncate font-mono text-muted-foreground" title={command.detail}>{command.detail}</span>}
                  </button>
                ))}
              </section>
            ))}
            {loading && <p role="status" className="px-2 py-1 text-xs">{t("common.loading")}</p>}
            {empty && !loading && !queries.some((q) => q.isError) && <p role="status" className="px-2 py-3 text-xs">{t("commandPalette.noMatches")}</p>}
          </div>
          <p id="command-usage" className="border-t border-border px-3 py-2 text-xs text-muted-foreground">{t("interaction.commandsHint")}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
