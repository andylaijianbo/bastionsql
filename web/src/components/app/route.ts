import type { ReleaseEnvironment } from "../../api/client";

const tabs = ["overview", "catalog", "studio", "components", "governance", "datasources", "consumers", "my-apps", "iam", "observability"] as const;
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

export function readRoute(hash: string): WorkbenchRoute {
  const [name, query] = hash.replace(/^#\/?/, "").split("?", 2);
  const tab = tabs.find((item) => item === name) ?? "overview";
  const params = new URLSearchParams(query);
  const rawEnv = params.get("env");
  const env = rawEnv === "dev" || rawEnv === "test" || rawEnv === "prod" ? rawEnv : undefined;
  const task = params.get("task");
  return { tab, env, task: tab === "consumers" && (task === "sandbox" || task === "manage") ? task : undefined, apiId: params.get("api") || undefined, version: params.get("version") || undefined,
    trace: params.get("trace") || undefined, app: params.get("app") || undefined };
}

export function routeHash(route: WorkbenchRoute) {
  const query = new URLSearchParams();
  if (route.apiId) query.set("api", route.apiId);
  if (route.env) query.set("env", route.env);
  if (route.version) query.set("version", route.version);
  if (route.trace) query.set("trace", route.trace);
  if (route.app) query.set("app", route.app);
  if (route.task) query.set("task", route.task);
  return `#${route.tab}${query.size ? "?" + query : ""}`;
}
