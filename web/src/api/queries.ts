import { queryOptions } from "@tanstack/react-query";
import { api } from "./client";
import { queryKeys } from "./queryKeys";

/**
 * Query options for data many views share. A cache key must always be filled
 * by the same request, so the key and its fetcher are paired here once;
 * callers pass them to useQuery, spreading them to add options such as `enabled`.
 */
export const queries = {
  systemInfo: () => queryOptions({ queryKey: queryKeys.systemInfo, queryFn: api.getSystemInfo }),
  apis: () => queryOptions({ queryKey: queryKeys.apis, queryFn: api.listAPIs }),
  publishedAPIs: (env: Parameters<typeof api.listPublishedAPIs>[0]) =>
    queryOptions({ queryKey: queryKeys.publishedAPIs(env), queryFn: () => api.listPublishedAPIs(env) }),
  candidates: () =>
    queryOptions({ queryKey: queryKeys.candidates, queryFn: ({ signal }) => api.listCandidates("", signal) }),
  accessRequests: (state: "" | "PENDING" = "") =>
    queryOptions({
      queryKey: state ? queryKeys.pendingAccessRequests : queryKeys.accessRequests,
      queryFn: ({ signal }) => api.listAccessRequests(state, signal),
    }),
  datasources: () => queryOptions({ queryKey: queryKeys.datasources, queryFn: api.listDatasources }),
  components: () => queryOptions({ queryKey: queryKeys.components, queryFn: () => api.listComponents() }),
};
