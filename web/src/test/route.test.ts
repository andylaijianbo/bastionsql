import { describe, expect, it } from "vitest";
import { legacyHashPath, parseRouteSearch, routeFromLocation, routeHref, routePath, searchFromRoute } from "../components/app/route";

describe("workbench path routes", () => {
  it("builds path and query strings for each route", () => {
    expect(routePath({ tab: "catalog", env: "dev", apiId: "orders", app: "reader", version: "2" })).toBe(
      "/catalog?api=orders&env=dev&version=2&app=reader",
    );
    expect(routeHref({ tab: "observability", trace: "t-1" })).toBe("/observability?trace=t-1");
    expect(routePath({ tab: "governance" })).toBe("/governance");
    expect(routePath({ tab: "consumers", apiId: "orders", env: "prod", app: "reader", task: "sandbox" })).toBe(
      "/consumers?api=orders&env=prod&app=reader&task=sandbox",
    );
  });

  it("parses validated search params and drops invalid ones", () => {
    expect(parseRouteSearch({ env: "bogus", api: "orders", task: "nope" }, "consumers")).toEqual({
      env: undefined,
      api: "orders",
      version: undefined,
      trace: undefined,
      app: undefined,
      task: undefined,
    });
    expect(parseRouteSearch({ env: "test", task: "manage" }, "catalog").task).toBeUndefined();
    expect(parseRouteSearch({ env: "test", task: "manage" }, "consumers").task).toBe("manage");
  });

  it("derives the workbench route from the pathname and search", () => {
    expect(routeFromLocation("/catalog", { api: "orders", env: "dev", app: "reader" })).toEqual({
      tab: "catalog",
      env: "dev",
      apiId: "orders",
      version: undefined,
      trace: undefined,
      app: "reader",
      task: undefined,
    });
    expect(routeFromLocation("/unknown", {}).tab).toBe("overview");
    expect(routeFromLocation("/", {}).tab).toBe("overview");
  });

  it("round-trips a route through its path", () => {
    const route = { tab: "studio" as const, apiId: "orders", env: "prod" as const };
    const search = searchFromRoute(route);
    expect(routeFromLocation(`/${route.tab}`, search)).toEqual({ ...route, version: undefined, trace: undefined, app: undefined, task: undefined });
  });

  it("rewrites legacy hash bookmarks to paths", () => {
    expect(legacyHashPath("#catalog?api=orders&env=dev")).toBe("/catalog?api=orders&env=dev");
    expect(legacyHashPath("#/studio")).toBe("/studio");
    expect(legacyHashPath("#not-a-tab")).toBeNull();
    expect(legacyHashPath("")).toBeNull();
  });
});
