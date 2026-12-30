import { isReleaseEnvironment, type ReleaseEnvironment } from "../../api/client";

export const tabs = ["overview", "catalog", "studio", "components", "governance", "datasources", "consumers", "my-apps", "iam", "observability"] as const;
export type TabId = typeof tabs[number];

export interface WorkbenchRoute {
  tab: TabId;
  env?: ReleaseEnvironment;
  apiId?: string;
  version?: string;
  trace?: string;
  app?: string;
  task?: "sandbox" | "manage";
}

/** Route search parameters as they appear in the URL and in TanStack Router's `validateSearch`. */
export interface WorkbenchSearch {
  env?: ReleaseEnvironment;
  api?: string;
  version?: string;
  trace?: string;
  app?: string;
  task?: "sandbox" | "manage";
}

export function parseRouteSearch(raw: Record<string, unknown> | WorkbenchSearch, tab?: TabId): WorkbenchSearch {
  // TanStack Router's JSON query parser keeps numeric-looking values as
  // numbers when it validates, but stringifies them on the next read; drop
  // the originals and always return plain strings.
  return buildRouteSearch(raw, tab);
}

function buildRouteSearch(raw: Record<string, unknown> | WorkbenchSearch, tab?: TabId): WorkbenchSearch {
  const source = raw as Record<string, unknown>;
  // TanStack Router parses numeric query values as numbers (`version=1`), so
  // accept both strings and numbers and normalize them back to strings.
  const str = (key: string) => {
    const value = source[key];
    if (typeof value === "string") return value === "" ? undefined : value;
    if (typeof value === "number") return String(value);
    return undefined;
  };
  const env = typeof source.env === "string" && isReleaseEnvironment(source.env) ? source.env : undefined;
  const task = source.task === "sandbox" || source.task === "manage" ? source.task : undefined;
  return {
    env,
    api: str("api"),
    version: str("version"),
    trace: str("trace"),
    app: str("app"),
    task: tab === "consumers" || tab === undefined ? task : undefined,
  };
}

export function searchFromRoute(route: WorkbenchRoute): WorkbenchSearch {
  const query = new URLSearchParams();
  if (route.apiId) query.set("api", route.apiId);
  if (route.env) query.set("env", route.env);
  if (route.version) query.set("version", route.version);
  if (route.trace) query.set("trace", route.trace);
  if (route.app) query.set("app", route.app);
  if (route.task) query.set("task", route.task);
  return buildRouteSearch(Object.fromEntries(query), route.tab);
}

export function routeFromLocation(pathname: string, search: WorkbenchSearch): WorkbenchRoute {
  const name = pathname.replace(/^\/+|\/+$/g, "").split("/")[0] || "overview";
  const tab = tabs.find((item) => item === name) ?? "overview";
  const parsed = parseRouteSearch(search, tab);
  return {
    tab,
    env: parsed.env,
    apiId: parsed.api,
    version: parsed.version,
    trace: parsed.trace,
    app: parsed.app,
    task: parsed.task,
  };
}

/** Path plus query string for a workbench route, e.g. `/catalog?api=orders&env=prod`. */
export function routePath(route: WorkbenchRoute): string {
  const query = new URLSearchParams();
  if (route.apiId) query.set("api", route.apiId);
  if (route.env) query.set("env", route.env);
  if (route.version) query.set("version", route.version);
  if (route.trace) query.set("trace", route.trace);
  if (route.app) query.set("app", route.app);
  if (route.task) query.set("task", route.task);
  return `/${route.tab}${query.size ? "?" + query : ""}`;
}

/** Link target for a workbench route. */
export function routeHref(route: WorkbenchRoute): string {
  return routePath(route);
}

/**
 * Whether a `go(next, replace)` call should be skipped.
 *
 * `current` is the router's last committed location. While an explicit
 * (non-replace) navigation is still pending — for example waiting for a lazy
 * route chunk — `current` still points at the view being left, so an automatic
 * replace from that view would otherwise cancel the pending navigation and
 * pull the user back. `pendingPath` records the target of that explicit
 * navigation until it settles.
 */
export function shouldSkipNavigation(current: string, next: string, replace: boolean, pendingPath?: string): boolean {
  const nextTab = next.split("?")[0];
  const currentTab = current.split("?")[0];
  if (replace) {
    if (pendingPath && pendingPath.split("?")[0] !== nextTab) return true;
    if (currentTab !== nextTab) return true;
  }
  return current === next;
}

export function tabPath(tab: TabId) {
  return `/${tab}` as const;
}

/**
 * Legacy bookmarks used hash routes (`#catalog?api=orders`). The app shell
 * rewrites them to the matching path on first load.
 */
export function legacyHashPath(hash: string): string | null {
  const raw = hash.replace(/^#\/?/, "");
  if (!raw) return null;
  const [name, query] = raw.split("?", 2);
  if (!tabs.includes(name as TabId)) return null;
  return `/${name}${query ? "?" + query : ""}`;
}
