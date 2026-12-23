import { lazy } from "react";
import { createRootRoute, createRoute, createRouter, useRouter } from "@tanstack/react-router";
import App from "./App";
import DeviceAuthCard from "./components/app/DeviceAuthCard";
import { useShell } from "./components/app/shell";
import { parseRouteSearch, type WorkbenchRoute, type WorkbenchSearch } from "./components/app/route";
import type { ReleaseEnvironment } from "./api/client";

const OverviewView = lazy(() => import("./views/OverviewView"));
const CatalogView = lazy(() => import("./views/CatalogView"));
const StudioView = lazy(() => import("./views/StudioView"));
const ComponentsView = lazy(() => import("./views/ComponentsView"));
const GovernanceView = lazy(() => import("./views/GovernanceView"));
const DatasourcesView = lazy(() => import("./views/DatasourcesView"));
const ConsumersView = lazy(() => import("./views/ConsumersView"));
const IAMView = lazy(() => import("./views/IAMView"));
const ObservabilityView = lazy(() => import("./views/ObservabilityView"));
const MyAppsView = lazy(() => import("./views/MyAppsView"));

const rootRoute = createRootRoute({
  component: App,
});

function OverviewRoute() {
  const shell = useShell();
  return <OverviewView accountId={shell.account.id} onNavigate={shell.navigate} />;
}

function CatalogRoute() {
  const shell = useShell();
  const search = catalogRoute.useSearch();
  const env: ReleaseEnvironment = search.env ?? "prod";
  const selectedId = search.api ?? "";
  const app = search.app;
  const version = search.version;
  const base: WorkbenchRoute = { tab: "catalog", env, apiId: selectedId || undefined, app, version };
  return (
    <CatalogView
      key={env}
      preferences={shell.catalogPreferences}
      onNavigate={shell.navigate}
      env={env}
      selectedApp={app}
      onAppChange={(next, automatic) => shell.go({ ...base, app: next }, automatic)}
      onEnvChange={(next, nextApp) => shell.go({ tab: "catalog", env: next, app: nextApp })}
      selectedId={selectedId}
      version={version}
      onVersionChange={(next) => shell.go({ tab: "catalog", env, apiId: selectedId || undefined, app, version: next })}
      onSelect={(apiId, automatic) => shell.go({ tab: "catalog", env, apiId, app }, automatic)}
    />
  );
}

function StudioRoute() {
  const shell = useShell();
  const search = studioRoute.useSearch();
  const env: ReleaseEnvironment = search.env ?? "prod";
  return (
    <StudioView
      onTargetChange={(apiId, nextEnv, automatic) => shell.go({ tab: "studio", apiId, env: nextEnv }, automatic)}
      initialApiId={search.api ?? ""}
      initialEnv={env}
      localDrafts={shell.localDrafts}
      theme={shell.theme}
    />
  );
}

function ComponentsRoute() {
  return <ComponentsView />;
}

function GovernanceRoute() {
  return <GovernanceView />;
}

function DatasourcesRoute() {
  const shell = useShell();
  return <DatasourcesView onOpenDraft={(apiId, env) => shell.go({ tab: "studio", apiId, env })} />;
}

function MyAppsRoute() {
  const shell = useShell();
  const search = myAppsRoute.useSearch();
  const env: ReleaseEnvironment = search.env ?? "prod";
  const base: WorkbenchRoute = { tab: "my-apps", env, apiId: search.api, app: search.app };
  return (
    <MyAppsView
      selectedApi={search.api}
      environment={env}
      selectedApp={search.app}
      onSelect={(app) => shell.go({ ...base, app }, true)}
      onEnvChange={(next) => shell.go({ ...base, env: next })}
      onSandbox={(apiId, app) => shell.go({ tab: "consumers", env, apiId, app })}
    />
  );
}

function ConsumersRoute() {
  const shell = useShell();
  const search = consumersRoute.useSearch();
  const env: ReleaseEnvironment = search.env ?? "prod";
  const app = search.app;
  const base: WorkbenchRoute = { tab: "consumers", env, apiId: search.api, app, task: search.task };
  return (
    <ConsumersView
      key={app || ""}
      task={search.task}
      onTaskChange={(task) => shell.go({ ...base, task })}
      application={app}
      initialApiId={search.api ?? ""}
      env={env}
      onSelectApi={(apiId) => shell.go({ ...base, apiId })}
      onDocs={(apiId) => {
        const previous = shell.lastCatalog.current;
        shell.go(previous.apiId === apiId && previous.env === env ? { ...previous, app: app || previous.app } : { tab: "catalog", apiId, env, app });
      }}
      onEnvChange={(next) => shell.go({ ...base, env: next })}
    />
  );
}

function IAMRoute() {
  const shell = useShell();
  return <IAMView currentAccountId={shell.account.id} />;
}

function ObservabilityRoute() {
  const shell = useShell();
  const search = observabilityRoute.useSearch();
  return (
    <ObservabilityView
      key={search.trace || ""}
      trace={search.trace}
      onTraceChange={(trace) => shell.go({ tab: "observability", trace })}
    />
  );
}

function DeviceAuthRoute() {
  const router = useRouter();
  const search = deviceRoute.useSearch();
  return (
    <DeviceAuthCard
      initialCode={search.code || ""}
      onReturn={() => void router.navigate({ href: "/overview" })}
    />
  );
}

const validateCatalog = (search: Record<string, unknown>): WorkbenchSearch => parseRouteSearch(search, "catalog");
const validateStudio = (search: Record<string, unknown>): WorkbenchSearch => parseRouteSearch(search, "studio");
const validateConsumers = (search: Record<string, unknown>): WorkbenchSearch => parseRouteSearch(search, "consumers");
const validateMyApps = (search: Record<string, unknown>): WorkbenchSearch => parseRouteSearch(search, "my-apps");
const validateObservability = (search: Record<string, unknown>): WorkbenchSearch => parseRouteSearch(search, "observability");

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: OverviewRoute });
const overviewRoute = createRoute({ getParentRoute: () => rootRoute, path: "/overview", component: OverviewRoute });
const catalogRoute = createRoute({ getParentRoute: () => rootRoute, path: "/catalog", validateSearch: validateCatalog, component: CatalogRoute });
const studioRoute = createRoute({ getParentRoute: () => rootRoute, path: "/studio", validateSearch: validateStudio, component: StudioRoute });
const componentsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/components", component: ComponentsRoute });
const governanceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/governance", component: GovernanceRoute });
const datasourcesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/datasources", component: DatasourcesRoute });
const consumersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/consumers", validateSearch: validateConsumers, component: ConsumersRoute });
const myAppsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/my-apps", validateSearch: validateMyApps, component: MyAppsRoute });
const iamRoute = createRoute({ getParentRoute: () => rootRoute, path: "/iam", component: IAMRoute });
const observabilityRoute = createRoute({ getParentRoute: () => rootRoute, path: "/observability", validateSearch: validateObservability, component: ObservabilityRoute });
const deviceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/auth/device",
  validateSearch: (search: Record<string, unknown>): { code?: string } =>
    typeof search.code === "string" ? { code: search.code } : {},
  component: DeviceAuthRoute,
});

export const routeTree = rootRoute.addChildren([
  indexRoute,
  overviewRoute,
  catalogRoute,
  studioRoute,
  componentsRoute,
  governanceRoute,
  datasourcesRoute,
  consumersRoute,
  myAppsRoute,
  iamRoute,
  observabilityRoute,
  deviceRoute,
]);

export type AppRouter = ReturnType<typeof createAppRouter>;

export function createAppRouter(history?: Parameters<typeof createRouter>[0]["history"]) {
  return createRouter({
    routeTree,
    history,
    defaultPreload: false,
    parseSearch: (searchStr) => Object.fromEntries(new URLSearchParams(searchStr)),
    stringifySearch: (search) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(search as Record<string, unknown>)) {
        if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
      }
      const text = query.toString();
      return text ? `?${text}` : "";
    },
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
