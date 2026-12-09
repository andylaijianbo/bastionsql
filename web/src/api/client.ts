import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";
import { newTraceparent, traceIdFromResponse } from "./trace";

export interface BastionApiErrorPayload {
  code: string;
  message: string;
  retryable?: boolean;
  action?: string;
  remediationHint?: string;
  traceId?: string;
  details?: Record<string, unknown>;
}

export class BastionApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly traceId?: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, payload: BastionApiErrorPayload) {
    super(payload.message || payload.code || `HTTP ${status}`);
    this.name = "BastionApiError";
    this.status = status;
    this.code = payload.code || "BASTION_ERROR";
    this.traceId = payload.traceId;
    this.details = payload.details;
  }
}

/** Canonical human-readable message for an unknown thrown value. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let inMemoryCsrfToken = "";

export function setCsrfToken(token?: string): void {
  inMemoryCsrfToken = token || "";
}

export function getCsrfToken(): string {
  return inMemoryCsrfToken;
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || "GET").toUpperCase();
  const headers = new Headers(init.headers || {});
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && inMemoryCsrfToken) {
    headers.set("X-Bastion-CSRF", inMemoryCsrfToken);
  }
  if (!headers.has("traceparent")) {
    headers.set("traceparent", newTraceparent());
  }

  const res = await fetch(url, {
    ...init,
    credentials: "include",
    headers,
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    if (res.status === 401 && !url.startsWith("/auth/")) {
      inMemoryCsrfToken = "";
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("bastion:unauthorized"));
      }
    }
    const errObj: BastionApiErrorPayload =
      parsed && typeof parsed === "object" && "error" in parsed
        ? ((parsed as { error: BastionApiErrorPayload }).error || { code: "HTTP_ERROR", message: `HTTP ${res.status}` })
        : { code: "HTTP_ERROR", message: typeof parsed === "string" ? parsed : `HTTP ${res.status}` };
    throw new BastionApiError(res.status, {
      ...errObj,
      traceId: errObj.traceId || traceIdFromResponse(res),
    });
  }
  return parsed as T;
}

// Domain DTO interfaces synchronized with Go Control & Data Plane handlers
export interface AccountInfo {
  id: string;
  name: string;
  kind: string;
  roles: string[];
  team?: string;
  department?: string;
  region?: string;
  status: string;
  permissions?: string[];
}

export interface SessionPayload {
  authenticated: boolean;
  csrfToken?: string;
  account?: AccountInfo;
}

export interface SystemInfoPayload {
  role?: string;
  mode?: string;
  wasmWarmupMs?: number;
  approvalPolicyVersion?: string;
  approvalPolicyAdr?: string;
  approvalPolicyHash?: string;
  storeDialect?: string;
  schemaVersion?: string;
  dataPlaneUrl?: string;
}

export interface DatasourceItem {
  id: string;
  name: string;
  dialect: string;
  kind?: string;
  environment: string;
  status: string;
  ownerTeam?: string;
  hasSecret?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface SchemaColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
}

export interface SchemaTable {
  schema: string;
  name: string;
  columns: SchemaColumn[];
}

export interface SchemaIntrospection {
  datasourceId: string;
  dialect: string;
  tables: SchemaTable[];
}

export interface ParamDef {
  name: string;
  type: string;
  source?: string;
  required: boolean;
  default?: unknown;
  example?: string;
  pattern?: string;
  enum?: string[];
}

export interface FieldDef {
  name: string;
  type: string;
  permission: "Allowed" | "Masked" | "Denied";
  mask?: string;
  sensitive?: boolean;
}

export interface APIDefinitionPayload {
  api: {
    id: string;
    name: string;
    description?: string;
    kind: "sql-read" | "sql-write" | "http-upstream";
    toolset?: string;
    method: string;
    path: string;
    dataSource?: string;
    limits?: { timeoutMs?: number; maxRows?: number; batchThreshold?: number };
    pagination?: { mode: string; defaultPageSize?: number; maxPageSize?: number; orderBy?: { column: string; direction: string }[] };
    cache?: { enabled: boolean; ttlSeconds?: number; maxEntries?: number };
    deprecated?: boolean;
    sunsetAt?: string;
    agentic?: { oboEnabled: boolean; oboRequired: boolean; rowScope?: { regionColumn?: string; departmentColumn?: string } };
    upstream?: { url: string; method?: string; headers?: Record<string, string> };
  };
  sql?: string;
  params?: ParamDef[];
  fields?: FieldDef[];
}

export type APIExecutionMeta = APIDefinitionPayload["api"];

export interface APIListItem {
  id: string;
  name: string;
  ownerTeam?: string;
  ownerId?: string;
  activeReleaseNo: number;
  environment?: string;
  definition?: APIDefinitionPayload;
  draftDefinition?: APIDefinitionPayload;
  draftUpdatedBy?: string;
  draftUpdatedAt?: string;
  updatedAt?: string;
}

export interface EditLock {
  apiId: string;
  holderId: string;
  holderName: string;
  expiresAt: string;
}

export interface ReleaseItem {
  apiId: string;
  releaseNo: number;
  environment: string;
  candidateId?: string;
  definitionHash: string;
  createdBy: string;
  createdAt: string;
  definition?: APIDefinitionPayload;
}

export interface AcceptanceCaseResult {
  name: string;
  passed: boolean;
  httpStatus: number;
  httpOk: boolean;
  mcpOk: boolean;
  error?: string;
}

export interface CandidateItem {
  id: string;
  apiId: string;
  environment: string;
  baseReleaseNo: number;
  state: string;
  proposedBy: string;
  proposedVia: string;
  definitionHash: string;
  policyHash: string;
  definition?: APIDefinitionPayload;
  risk?: {
    riskLevel?: string;
    requiredRole?: string;
    ruleHits?: string[];
    reasons?: Array<{ code: string; params?: Record<string, string>; text?: string }>;
    diff?: {
      hasBaseRelease?: boolean;
      sqlChanged?: boolean;
      addedFields?: string[];
      removedFields?: string[];
      widenedFields?: string[];
      weakenedObo?: boolean;
    };
    acceptance?: {
      executedAt: string;
      passed: boolean;
      cases: AcceptanceCaseResult[];
    };
  };
  createdAt: string;
}

export interface ConsumerItem {
  id: string;
  name: string;
  kind: string;
  team?: string;
  allowedCidrs?: string[];
  status: string;
  credentials?: { id: string; name: string; prefix: string; revokedAt?: string; expiresAt?: string; createdAt: string }[];
  createdAt: string;
}

export interface WebhookRecord {
  id: string;
  name: string;
  url: string;
  events: string[];
  hasSecret?: boolean;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AccessBindingItem {
  id: string;
  consumerId: string;
  apiId: string;
  environment: string;
  allowedFields: string[];
  rateLimitPerMin: number;
  approvedBy: string;
  revokedAt?: string;
  expiresAt?: string;
}

export interface AccessRequestItem {
  id: string;
  consumerId: string;
  apiId: string;
  environment: string;
  requestedFields: string[];
  rateLimitPerMin: number;
  reason?: string;
  state: string;
  requestedBy: string;
  reviewedBy?: string;
  reviewComment?: string;
  bindingId?: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt?: string;
}

export interface InvocationItem {
  id: string;
  consumerId?: string;
  apiId: string;
  releaseNo: number;
  environment: string;
  channel: string;
  outcome: string;
  errorCode?: string;
  durationMs: number;
  rowCount: number;
  traceId: string;
  createdAt: string;
}

export interface AuditEventItem {
  seq: number;
  eventId: string;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  summary: string;
  prevHash: string;
  eventHash: string;
  createdAt: string;
}

export type ComponentKind = "param_schema" | "mask_profile" | "row_scope" | "guardrail_profile";

export interface ComponentRecord {
  id: string;
  kind: ComponentKind;
  name: string;
  description?: string;
  spec: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthorTokenRecord {
  id: string;
  accountId: string;
  name: string;
  prefix: string;
  revokedAt?: string;
  expiresAt?: string;
  createdAt: string;
}

export interface PermissionSpec {
  key: string;
  category: string;
  label: string;
  description: string;
}

export interface RoleRecord {
  id: string;
  name: string;
  description?: string;
  permissions: string[];
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface RolesPayload {
  permissions: PermissionSpec[];
  builtin: RoleRecord[];
  custom: RoleRecord[];
}

export interface PolicyRule {
  id: string;
  appliesTo?: string;
  outcome: string;
  requiredRole?: string;
  requiredCount: number;
  environments?: string[];
}

export interface PolicyInfo {
  version: string;
  adr: string;
  adrFile?: string;
  source?: string;
  hash: string;
  rules: PolicyRule[];
}

// High-level API client methods
export const api = {
  getSession: async (): Promise<SessionPayload> => {
    const res = await apiFetch<SessionPayload>("/auth/session");
    setCsrfToken(res.csrfToken);
    return res;
  },
  login: async (username: string, password: string): Promise<SessionPayload> => {
    const res = await apiFetch<SessionPayload>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
    setCsrfToken(res.csrfToken);
    return res;
  },
  logout: async (): Promise<void> => {
    await apiFetch("/auth/logout", { method: "POST" });
    setCsrfToken("");
  },
  getReadyz: () => apiFetch<Record<string, unknown>>("/readyz"),
  getSystemInfo: () => apiFetch<SystemInfoPayload>("/api/v1/system/info"),

  listDatasources: () => apiFetch<{ items: DatasourceItem[] }>("/api/v1/datasources"),
  createDatasource: (payload: Record<string, unknown>) =>
    apiFetch<DatasourceItem>("/api/v1/datasources", { method: "POST", body: JSON.stringify(payload) }),
  testDatasource: (id: string) =>
    apiFetch<{ ok: boolean; latencyMs: number; error?: string }>(`/api/v1/datasources/${encodeURIComponent(id)}/test`, { method: "POST" }),
  introspectDatasource: (id: string) =>
    apiFetch<SchemaIntrospection>(`/api/v1/datasources/${encodeURIComponent(id)}/schema`),

  listAPIs: () => apiFetch<{ items: APIListItem[] }>("/api/v1/apis"),
  getAPI: (id: string, env = "") =>
    apiFetch<{ api: APIListItem; lock: EditLock | null; releases: ReleaseItem[]; candidates: CandidateItem[] }>(
      `/api/v1/apis/${encodeURIComponent(id)}${env ? `?env=${encodeURIComponent(env)}` : ""}`
    ),
  saveDraft: (id: string, definition: APIDefinitionPayload) =>
    apiFetch<{ api: APIListItem }>("/api/v1/apis", { method: "POST", body: JSON.stringify({ id, definition }) }),
  acquireLock: (id: string) =>
    apiFetch<EditLock>(`/api/v1/apis/${encodeURIComponent(id)}/lock`, { method: "POST" }),
  releaseLock: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/v1/apis/${encodeURIComponent(id)}/lock`, { method: "DELETE" }),
  debugRun: (id: string, body: { environment: string; params: Record<string, unknown>; definition?: APIDefinitionPayload }) =>
    apiFetch<{ data: Record<string, unknown>[]; meta: Record<string, unknown> }>(
      `/api/v1/apis/${encodeURIComponent(id)}/debug-run`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  rollbackAPI: (id: string, targetVersion: number, environment = "prod") =>
    apiFetch<ReleaseItem>(`/api/v1/apis/${encodeURIComponent(id)}/rollback`, {
      method: "POST",
      body: JSON.stringify({ targetVersion, environment }),
    }),
  purgeAPICache: (id: string) =>
    apiFetch<{ purged: number; apiId: string }>(`/api/v1/apis/${encodeURIComponent(id)}/cache/purge`, {
      method: "POST",
    }),

  listCandidates: (apiId = "") =>
    apiFetch<{ items: CandidateItem[] }>(`/api/v1/candidates${apiId ? `?apiId=${encodeURIComponent(apiId)}` : ""}`),
  proposeCandidate: (apiId: string, environment: string, definition: APIDefinitionPayload) =>
    apiFetch<{ candidate: CandidateItem }>("/api/v1/candidates", {
      method: "POST",
      body: JSON.stringify({ apiId, environment, definition }),
    }),
  runAcceptance: (candId: string) =>
    apiFetch<{ candidate: CandidateItem }>(`/api/v1/candidates/${encodeURIComponent(candId)}/acceptance`, { method: "POST" }),
  approveCandidate: (candId: string, comment = "") =>
    apiFetch<CandidateItem>(`/api/v1/candidates/${encodeURIComponent(candId)}/approve`, {
      method: "POST",
      body: JSON.stringify({ comment }),
    }),
  rejectCandidate: (candId: string, comment = "") =>
    apiFetch<CandidateItem>(`/api/v1/candidates/${encodeURIComponent(candId)}/reject`, {
      method: "POST",
      body: JSON.stringify({ comment }),
    }),
  activateCandidate: (candId: string) =>
    apiFetch<ReleaseItem>(`/api/v1/candidates/${encodeURIComponent(candId)}/activate`, { method: "POST" }),

  listConsumers: () => apiFetch<{ items: ConsumerItem[] }>("/api/v1/consumers"),
  createConsumer: (payload: { id?: string; name: string; kind: string; team?: string; allowedCidrs?: string[] }) =>
    apiFetch<ConsumerItem>("/api/v1/consumers", { method: "POST", body: JSON.stringify(payload) }),
  updateConsumerStatus: (id: string, status: "active" | "disabled") =>
    apiFetch<ConsumerItem>(`/api/v1/consumers/${encodeURIComponent(id)}/status`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  issueCredential: (consumerId: string, name: string) =>
    apiFetch<{ credentialId: string; token: string; prefix: string }>(
      `/api/v1/consumers/${encodeURIComponent(consumerId)}/credentials`,
      { method: "POST", body: JSON.stringify({ name }) }
    ),

  listBindings: () => apiFetch<{ items: AccessBindingItem[] }>("/api/v1/bindings"),
  upsertBinding: (payload: { consumerId: string; apiId: string; environment: string; allowedFields?: string[]; rateLimitPerMin?: number }) =>
    apiFetch<AccessBindingItem>("/api/v1/bindings", { method: "POST", body: JSON.stringify(payload) }),

  getCatalogOpenAPI: (apiId = "", env = "prod") => {
    const qs = new URLSearchParams();
    if (apiId) qs.set("apiId", apiId);
    if (env) qs.set("env", env);
    return apiFetch<Record<string, unknown>>(`/api/v1/catalog/openapi?${qs.toString()}`);
  },
  listAccessRequests: (state = "") =>
    apiFetch<{ items: AccessRequestItem[] }>(`/api/v1/access-requests${state ? `?state=${encodeURIComponent(state)}` : ""}`),
  createAccessRequest: (payload: {
    consumerId: string;
    apiId: string;
    environment: string;
    requestedFields?: string[];
    rateLimitPerMin?: number;
    reason?: string;
  }) => apiFetch<AccessRequestItem>("/api/v1/access-requests", { method: "POST", body: JSON.stringify(payload) }),
  approveAccessRequest: (id: string, comment = "") =>
    apiFetch<{ request: AccessRequestItem; binding?: AccessBindingItem }>(
      `/api/v1/access-requests/${encodeURIComponent(id)}/approve`,
      { method: "POST", body: JSON.stringify({ comment }) }
    ),
  rejectAccessRequest: (id: string, comment = "") =>
    apiFetch<{ request: AccessRequestItem }>(
      `/api/v1/access-requests/${encodeURIComponent(id)}/reject`,
      { method: "POST", body: JSON.stringify({ comment }) }
    ),

  listAccounts: () => apiFetch<{ items: AccountInfo[] }>("/api/v1/accounts"),
  upsertAccount: (payload: {
    id?: string;
    name: string;
    kind?: string;
    roles: string[];
    team?: string;
    department?: string;
    region?: string;
    status?: string;
    password?: string;
  }) => apiFetch<AccountInfo>("/api/v1/accounts", { method: "POST", body: JSON.stringify(payload) }),
  updateAccountStatus: (id: string, status: "active" | "disabled") =>
    apiFetch<AccountInfo>(`/api/v1/accounts/${encodeURIComponent(id)}/status`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  listAuthorTokens: (accountId: string) =>
    apiFetch<{ items: AuthorTokenRecord[] }>(`/api/v1/accounts/${encodeURIComponent(accountId)}/tokens`),
  issueAuthorToken: (accountId: string, name: string, expiresInDays = 90) =>
    apiFetch<{ tokenId: string; accountId: string; name: string; prefix: string; token: string; expiresAt?: string }>(
      `/api/v1/accounts/${encodeURIComponent(accountId)}/tokens`,
      { method: "POST", body: JSON.stringify({ name, expiresInDays }) }
    ),
  revokeAuthorToken: (id: string) =>
    apiFetch<{ revoked: boolean; id: string }>(`/api/v1/author-tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),

  revokeConsumerCredential: (id: string) =>
    apiFetch<{ revoked: boolean; id: string }>(`/api/v1/credentials/${encodeURIComponent(id)}`, { method: "DELETE" }),
  revokeBinding: (id: string) =>
    apiFetch<{ revoked: boolean; id: string }>(`/api/v1/bindings/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listRoles: () => apiFetch<RolesPayload>("/api/v1/roles"),
  upsertRole: (payload: { id: string; name: string; description?: string; permissions: string[] }) =>
    apiFetch<RoleRecord>("/api/v1/roles", { method: "POST", body: JSON.stringify(payload) }),
  deleteRole: (id: string) =>
    apiFetch<{ deleted: boolean; id: string }>(`/api/v1/roles/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getPolicy: () => apiFetch<{ policy: PolicyInfo | null }>("/api/v1/policy"),

  listComponents: (kind = "") =>
    apiFetch<{ items: ComponentRecord[] }>(`/api/v1/components${kind ? `?kind=${encodeURIComponent(kind)}` : ""}`),
  upsertComponent: (payload: { id?: string; kind: ComponentKind; name: string; description?: string; spec: Record<string, unknown> }) =>
    apiFetch<ComponentRecord>("/api/v1/components", { method: "POST", body: JSON.stringify(payload) }),
  deleteComponent: (id: string) =>
    apiFetch<{ deleted: boolean; id: string }>(`/api/v1/components/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listWebhooks: () => apiFetch<{ items: WebhookRecord[] }>("/api/v1/webhooks"),
  upsertWebhook: (payload: { id?: string; name: string; url: string; events?: string[]; secret?: string; enabled?: boolean }) =>
    apiFetch<WebhookRecord>("/api/v1/webhooks", { method: "POST", body: JSON.stringify(payload) }),
  deleteWebhook: (id: string) =>
    apiFetch<{ deleted: boolean; id: string }>(`/api/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testWebhook: (id: string) =>
    apiFetch<{ delivered: boolean; status: number; id: string }>(`/api/v1/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" }),

  approveDevice: (userCode: string, approve: boolean) =>
    apiFetch<{ approved: boolean; userCode: string }>("/auth/device/approve", {
      method: "POST",
      body: JSON.stringify({ userCode, approve }),
    }),

  listInvocations: () => apiFetch<{ items: InvocationItem[] }>("/api/v1/invocations?limit=100"),
  listAudit: () => apiFetch<{ verified: boolean; count: number; items: AuditEventItem[]; verifyError?: string }>("/api/v1/audit"),
  exportSnapshot: () => apiFetch<Record<string, unknown>>("/api/v1/snapshot/export"),
  importSnapshot: (payload: Record<string, unknown>) =>
    apiFetch<Record<string, unknown>>("/api/v1/snapshot/import", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};

// Subscribe to Control Plane SSE domain events and invalidate affected TanStack Query caches.
export function useDomainEvents(enabled: boolean): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      return;
    }
    const es = new EventSource("/api/v1/events", { withCredentials: true });
    const onDomain = (msg: MessageEvent) => {
      let evType = "";
      try {
        const parsed = JSON.parse(String(msg.data || "{}")) as { type?: string };
        evType = parsed.type || "";
      } catch {
        // fallback to targeted refresh
      }
      if (!evType || evType.startsWith("datasource")) {
        void qc.invalidateQueries({ queryKey: queryKeys.datasources });
      }
      if (!evType || evType.startsWith("api") || evType.startsWith("release") || evType.startsWith("candidate")) {
        void qc.invalidateQueries({ queryKey: queryKeys.apis });
        void qc.invalidateQueries({ queryKey: queryKeys.apiDetailAll });
        void qc.invalidateQueries({ queryKey: queryKeys.candidates });
      }
      if (!evType || evType.startsWith("consumer") || evType.startsWith("binding") || evType.startsWith("access_request")) {
        void qc.invalidateQueries({ queryKey: queryKeys.consumers });
        void qc.invalidateQueries({ queryKey: queryKeys.bindings });
        void qc.invalidateQueries({ queryKey: queryKeys.accessRequests });
      }
      if (!evType || evType.startsWith("component")) {
        void qc.invalidateQueries({ queryKey: queryKeys.components });
      }
      if (!evType || evType.startsWith("account") || evType.startsWith("role")) {
        void qc.invalidateQueries({ queryKey: queryKeys.accounts });
        void qc.invalidateQueries({ queryKey: queryKeys.roles });
        void qc.invalidateQueries({ queryKey: queryKeys.authorTokensAll });
      }
      if (!evType || evType.startsWith("webhook")) {
        void qc.invalidateQueries({ queryKey: queryKeys.webhooks });
      }
      void qc.invalidateQueries({ queryKey: queryKeys.audit });
      void qc.invalidateQueries({ queryKey: queryKeys.invocations });
    };
    es.addEventListener("domain", onDomain);
    return () => {
      es.removeEventListener("domain", onDomain);
      es.close();
    };
  }, [enabled, qc]);
}
