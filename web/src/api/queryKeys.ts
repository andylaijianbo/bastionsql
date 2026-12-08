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
  apis: ["apis"] as const,
  apiDetailAll: ["apiDetail"] as const,
  apiDetail: (apiId: string, env: string) => ["apiDetail", apiId, env] as const,
  candidates: ["candidates"] as const,
  datasources: ["datasources"] as const,
  components: ["components"] as const,

  consumers: ["consumers"] as const,
  bindings: ["bindings"] as const,
  accessRequests: ["accessRequests"] as const,

  accounts: ["accounts"] as const,
  roles: ["roles"] as const,
  policy: ["policy"] as const,
  webhooks: ["webhooks"] as const,
  authorTokensAll: ["authorTokens"] as const,
  authorTokens: (accountId: string) => ["authorTokens", accountId] as const,

  audit: ["audit"] as const,
  invocations: ["invocations"] as const,
  catalogOpenAPI: (apiId: string, env: string) => ["catalogOpenAPI", apiId, env] as const,
};
