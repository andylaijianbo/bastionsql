/**
 * Single registry for React Query cache keys.
 *
 * Keys are a cross-view contract: one view's mutation invalidates data that
 * another view displays, so they must not be spelled as ad-hoc literals.
 * Parameterized keys are functions; `*All` keys are prefixes for invalidation.
 */
export const queryKeys = {
  session: ["session"] as const,

  systemInfo: ["systemInfo"] as const,
  apis: ["apis", "list"] as const,
  publishedAPIsAll: ["publishedAPIs"] as const,
  publishedAPIs: (env: string) => ["publishedAPIs", env] as const,
  fieldScope: (id: string, env: string, version: number, fields: string[]) => ["fieldScope", id, env, version, fields] as const,
  apiDetailAll: ["apiDetail"] as const,
  apiDetailByAPI: (apiId: string) => ["apiDetail", apiId] as const,
  apiDetail: (apiId: string, env: string) => ["apiDetail", apiId, env] as const,
  draftSave: (apiId: string) => ["saveDraft", apiId] as const,
  candidates: ["candidates", "list"] as const,
  batches: ["releaseBatches"] as const,
  grantsAll: ["grantReviews"] as const,
  downstreamAll: ["downstream"] as const,
  grants: (env: string) => ["grantReviews", env] as const,
  downstream: (id: string, schema: string, table: string, column: string) => ["downstream", id, schema, table, column] as const,
  // Not under ["invocations"]: every domain event invalidates that prefix, and
  // recomputing 7- or 30-day aggregates per event is wasted work.
  trends: (env: string, days: number, api: string, consumer: string) => ["invocationTrends", env, days, api, consumer] as const,
  consumerUsage: (env: string, days: number) => ["consumerUsage", env, days] as const,
  candidateImpact: (id: string) => ["candidateImpact", id] as const,
  catalogVersionsAll: ["catalogVersions"] as const,
  catalogVersions: (id: string, env: string) => ["catalogVersions", id, env] as const,
  catalogVersion: (id: string, env: string, version: string) => ["catalogVersion", id, env, version] as const,
  myApps: (env: string) => ["myApps", env] as const,
  myAppsAll: ["myApps"] as const,
  mock: (path: string) => ["catalogMock", path] as const,
  traceInvocations: (trace: string) => ["traceInvocations", trace] as const,
  datasources: ["datasources"] as const,
  components: ["components"] as const,

  consumers: ["consumers"] as const,
  bindings: ["bindings"] as const,
  accessRequests: ["accessRequests"] as const,
  pendingAccessRequests: ["accessRequests", "pending"] as const,

  accounts: ["accounts"] as const,
  roles: ["roles"] as const,
  policy: ["policy"] as const,
  webhooks: ["webhooks"] as const,
  authorTokensAll: ["authorTokens"] as const,
  authorTokens: (accountId: string) => ["authorTokens", accountId] as const,

  auditReconciliation: ["auditReconciliation"] as const,
  audit: ["audit", "list"] as const,
  invocations: ["invocations", "list"] as const,
  catalogOpenAPIAll: ["catalogOpenAPI"] as const,
  catalogOpenAPI: (apiId: string, env: string, version = "") => ["catalogOpenAPI", apiId, env, version] as const,
};

/**
 * Cache keys a change in each domain area can affect. Server domain events
 * and local mutations refresh the same groups, so "what does a grant change
 * touch" is answered in one place.
 */
export const affectedKeys = {
  datasources: [queryKeys.datasources],
  releases: [queryKeys.apis, queryKeys.publishedAPIsAll, queryKeys.catalogVersionsAll, queryKeys.apiDetailAll, queryKeys.catalogOpenAPIAll, queryKeys.candidates, queryKeys.batches],
  dependencies: [queryKeys.grantsAll, queryKeys.downstreamAll],
  access: [queryKeys.myAppsAll, queryKeys.consumers, queryKeys.bindings, queryKeys.accessRequests],
  components: [queryKeys.components],
  identity: [queryKeys.accounts, queryKeys.roles, queryKeys.authorTokensAll],
  webhooks: [queryKeys.webhooks],
  activity: [queryKeys.audit, queryKeys.invocations],
} as const;

export type AffectedArea = keyof typeof affectedKeys;

/** Invalidates every key the given areas can affect. */
export function invalidateAreas(qc: { invalidateQueries: (filters: { queryKey: readonly unknown[] }) => Promise<void> }, ...areas: AffectedArea[]) {
  return Promise.all(areas.flatMap((area) => affectedKeys[area].map((queryKey) => qc.invalidateQueries({ queryKey }))));
}
