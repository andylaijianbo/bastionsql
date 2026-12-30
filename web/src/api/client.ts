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

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Flat BASTION_* fields of an error body. RFC 9457 top-level members win; the
 * deprecated {"error": {...}} envelope is the fallback, and an OAuth-style
 * {"error": "invalid_grant"} string becomes the code. Undefined when the body
 * carries none of these.
 */
export function errorPayload(body: unknown): Partial<BastionApiErrorPayload> | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const b = body as Record<string, unknown>;
  const legacy = b.error && typeof b.error === "object" && !Array.isArray(b.error) ? b.error as Partial<BastionApiErrorPayload> : undefined;
  const code = nonEmpty(b.code);
  if (code) {
    return {
      ...legacy,
      code,
      message: nonEmpty(b.detail) || legacy?.message || nonEmpty(b.title),
      ...(typeof b.retryable === "boolean" ? { retryable: b.retryable } : {}),
      ...(nonEmpty(b.action) ? { action: b.action as string } : {}),
      ...(nonEmpty(b.remediationHint) ? { remediationHint: b.remediationHint as string } : {}),
      ...(nonEmpty(b.traceId) ? { traceId: b.traceId as string } : {}),
      ...(b.details && typeof b.details === "object" ? { details: b.details as Record<string, unknown> } : {}),
    };
  }
  if (legacy) return legacy;
  const oauth = nonEmpty(b.error);
  if (oauth) return { code: oauth, message: nonEmpty(b.error_description) || oauth };
  const detail = nonEmpty(b.detail) || nonEmpty(b.title);
  return detail ? { message: detail } : undefined;
}

/** Canonical human-readable message for an unknown thrown value. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let inMemoryCsrfToken = "";

export function setCsrfToken(token?: string): void {
  inMemoryCsrfToken = token || "";
}

export async function apiFetch<T>(url: string, init: RequestInit = {}, acceptedStatuses: readonly number[] = []): Promise<T> {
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

  if (!res.ok && !acceptedStatuses.includes(res.status)) {
    if (res.status === 401 && !url.startsWith("/auth/")) {
      inMemoryCsrfToken = "";
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("bastion:unauthorized"));
      }
    }
    const found = errorPayload(parsed);
    const errObj: BastionApiErrorPayload = {
      ...found,
      code: found?.code || "HTTP_ERROR",
      message: found?.message || (typeof parsed === "string" ? parsed : `HTTP ${res.status}`),
    };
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

export interface WorkflowStep {
  id: string;
  apiId: string;
  params?: Record<string, string>;
  when?: { ref: string; equals: unknown };
  onError?: "stop" | "continue";
}

export interface Workflow {
  steps: WorkflowStep[];
  rowsFrom?: string;
  output: Record<string, string>;
}

export interface GrantNotice {
  id: string;
  apiId: string;
  actor: string;
  message: string;
  createdAt: string;
}

export interface APIDefinitionPayload {
  api: {
    id: string;
    name: string;
    description?: string;
    kind: APIKind;
    workflow?: Workflow;
    toolset?: string;
    businessDomain?: string;
    method: string;
    path: string;
    dataSource?: string;
    limits?: { timeoutMs?: number; maxRows?: number; batchThreshold?: number };
    pagination?: { mode: string; defaultPageSize?: number; maxPageSize?: number; orderBy?: { column: string; direction: string }[] };
    query?: {
      filters?: { name: string; column: string; type?: string; operators?: string[]; enum?: string[]; maxValues?: number }[];
      sort?: { param?: string; columns: Record<string, string>; default?: string; maxKeys?: number };
    };
    cache?: { enabled: boolean; ttlSeconds?: number; maxEntries?: number };
    deprecated?: boolean;
    sunsetAt?: string;
    agentic?: { oboEnabled: boolean; oboRequired: boolean; rowScope?: { regionColumn?: string; departmentColumn?: string } };
    upstream?: { url: string; method?: string; headers?: Record<string, string> };
    python?: { script: string; maxMemoryMB?: number; timeoutMs?: number };
    starlark?: StarlarkTransformConfig;
  };
  sql?: string;
  params?: ParamDef[];
  fields?: FieldDef[];
}

export type APIExecutionMeta = APIDefinitionPayload["api"];

export interface StarlarkTransformConfig {
  script: string;
  maxSteps?: number;
  timeoutMs?: number;
}

// Mirrors contract.CapabilityKind; internal/architecture checks that they stay equal.
export const apiKinds = ["sql-read", "sql-write", "http-upstream", "python-transform", "starlark-transform", "workflow"] as const;
export type APIKind = (typeof apiKinds)[number];

// Mirrors internal/contract DatasourceDialects; internal/architecture checks that they stay equal.
export const datasourceDialects = [
  "postgres",
  "mysql",
  "sqlite",
  "starrocks",
  "doris",
  "clickhouse",
  "trino",
  "sqlserver",
  "oracle",
  "http_upstream",
] as const;
export type DatasourceDialect = (typeof datasourceDialects)[number];

export function usesBacktickIdentifiers(dialect: string): boolean {
  const lower = dialect.toLowerCase();
  return ["mysql", "mariadb", "starrocks", "doris", "clickhouse"].some((name) => lower.includes(name));
}

// Mirrors internal/contract QueryFilterOperators; internal/architecture checks that they stay equal.
export const queryFilterOperators = [
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "like",
  "between",
  "isnull",
  "notnull",
] as const;
export type QueryFilterOperator = (typeof queryFilterOperators)[number];

// Mirror internal/store/states.go; internal/architecture checks that they stay equal.
// Candidate states are listed in lifecycle order for filters.
export const candidateStates = ["PROPOSED", "APPROVED", "ACTIVATED", "REJECTED"] as const;
export type CandidateState = (typeof candidateStates)[number];
export const accessRequestStates = ["PENDING", "APPROVED", "REJECTED"] as const;
export type AccessRequestState = (typeof accessRequestStates)[number];

/** Candidates still under review or approved but not yet activated. */
export function isOpenCandidate(state: CandidateState): boolean {
  return state === "PROPOSED" || state === "APPROVED";
}

// Mirrors governance.GrantExpiryNoticeDays; internal/architecture checks that they stay equal.
export const grantExpiryNoticeDays = 30;

// Mirrors internal/kernel/environment; internal/architecture checks that they stay equal.
export const releaseEnvironments = ["dev", "test", "prod"] as const;
export type ReleaseEnvironment = (typeof releaseEnvironments)[number];

export function isReleaseEnvironment(value: string | null | undefined): value is ReleaseEnvironment {
  return releaseEnvironments.includes(value as ReleaseEnvironment);
}

// Promotion always targets prod, so every other environment can be a source.
export const promotionSourceEnvironments = releaseEnvironments.filter(
  (env): env is Exclude<ReleaseEnvironment, "prod"> => env !== "prod",
);

export function isPromotionSource(value: string | null | undefined): boolean {
  return isReleaseEnvironment(value) && value !== "prod";
}

export type CatalogField = Pick<FieldDef, "name" | "type" | "permission" | "mask"> & { maskExample?: string };

export interface PublishedAPIItem {
  id: string;
  name: string;
  ownerTeam?: string;
  ownerId?: string;
  environment: ReleaseEnvironment;
  activeReleaseNo: number;
  contract: {
    api: Pick<APIExecutionMeta, "id" | "name" | "description" | "kind" | "method" | "path" | "toolset" | "businessDomain" | "agentic" | "cache" | "pagination" | "deprecated" | "sunsetAt">;
    params?: ParamDef[] | null;
    fields: CatalogField[];
    explicitFields: boolean;
    sideEffect: "read" | "write";
  };
}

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
  httpPassed?: boolean;
  mcpPassed?: boolean;
  error?: string;
}

export interface PromotionRequest {
  sourceEnvironment: string;
  releaseNo: number;
  baseReleaseNo: number;
  targetDataSource?: string;
  targetUpstream?: { url: string; headers?: Record<string, string> };
}

export interface SandboxCase {
  draft?: boolean;
  environment: string;
  releaseNo: number;
  name: string;
  params: Record<string, unknown>;
  expectMinRows: number;
  expectFields: string[];
  forbiddenFields: string[];
  oboUserId?: string;
  dryRun?: boolean;
}

export interface ContractChange {
  code: string;
  subject: string;
  channel: string;
  field?: string;
}

export interface CandidateImpact {
  applicationSmoke?: ApplicationSmoke[];
  compatibility: ContractChange[];
  permissions: ContractChange[];
  bindings: { consumerId: string; bindingId: string; changes: ContractChange[] }[];
  incomplete: boolean;
  observedConsumers: string[];
}

export interface WorkflowDependency {
  stepId: string;
  apiId: string;
  releaseNo: number;
  definitionHash: string;
}

export interface AcceptanceReport {
  error?: string;
  executedAt: string;
  passed: boolean;
  cases: AcceptanceCaseResult[];
  dependencies?: WorkflowDependency[];
}

export interface WorkflowImpact {
  apiId: string;
  releaseNo: number;
  definitionHash: string;
  changes: { stepId: string; code: string; subject: string }[];
  caseSource: "candidate" | "api";
  acceptance: AcceptanceReport;
}

interface SmokeChannel {
  traceId: string;
  calledAt: string;
  fields: string[] | null;
  rows: number;
  passed: boolean;
  errorCode?: string;
}

export interface ApplicationSmoke {
  consumerId: string;
  environment: string;
  releaseNo: number;
  definitionHash: string;
  expectedFields: string[];
  passed: boolean;
  http: SmokeChannel;
  mcp: SmokeChannel;
}

export interface CandidateItem {
  id: string;
  apiId: string;
  environment: string;
  baseReleaseNo: number;
  state: CandidateState;
  proposedBy: string;
  proposedVia: string;
  definitionHash: string;
  policyHash: string;
  definition?: APIDefinitionPayload;
  risk?: {
    batchId?: string;
    source?: { environment: string; releaseNo: number; definitionHash: string; dataSource?: string; targetDataSource?: string };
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
    acceptance?: AcceptanceReport;
    affectedWorkflows?: WorkflowImpact[];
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
  dailyRequestQuota?: number;
  monthlyRequestQuota?: number;
  maxRowsPerRequest?: number;
  dailyRowBudget?: number;
  monthlyRowBudget?: number;
  dailyByteBudget?: number;
  approvedBy: string;
  revokedAt?: string;
  expiresAt?: string;
}

export interface AccessRequestItem {
  requestedExpiresAt?: string;
  id: string;
  consumerId: string;
  apiId: string;
  environment: string;
  requestedFields: string[];
  rateLimitPerMin: number;
  reason?: string;
  state: AccessRequestState;
  requestedBy: string;
  reviewedBy?: string;
  reviewComment?: string;
  bindingId?: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt?: string;
}

export interface ApplicationAccess extends Pick<ConsumerItem, "id" | "name" | "team" | "status"> {
  bindings: AccessBindingItem[];
  requests: AccessRequestItem[];
  notices?: GrantNotice[];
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

export const componentKinds = ["param_schema", "mask_profile", "row_scope", "guardrail_profile"] as const;
export type ComponentKind = (typeof componentKinds)[number];

export interface ComponentSpec {
  id?: string;
  kind: ComponentKind;
  name: string;
  description?: string;
  spec: Record<string, unknown>;
}

export interface ComponentRecord extends ComponentSpec {
  id: string;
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
  getSystemInfo: () => apiFetch<SystemInfoPayload>("/api/v1/system/info"),

  listDatasources: () => apiFetch<{ items: DatasourceItem[] }>("/api/v1/datasources"),
  createDatasource: (payload: Record<string, unknown>) =>
    apiFetch<DatasourceItem>("/api/v1/datasources", { method: "POST", body: JSON.stringify(payload) }),
  testDatasource: (id: string) =>
    apiFetch<{ ok: boolean; latencyMs: number; error?: string }>(`/api/v1/datasources/${encodeURIComponent(id)}/test`, { method: "POST" }),
  introspectDatasource: (id: string) =>
    apiFetch<SchemaIntrospection>(`/api/v1/datasources/${encodeURIComponent(id)}/schema`),

  listAPIs: () => apiFetch<{ items: APIListItem[] }>("/api/v1/apis"),
  listPublishedAPIs: (env: ReleaseEnvironment | "") =>
    apiFetch<{ items: PublishedAPIItem[] }>(`/api/v1/apis?published=true&view=catalog&env=${env}`),
  getAPI: (id: string, env = "") =>
    apiFetch<{ api: APIListItem; lock: EditLock | null; releases: ReleaseItem[]; candidates: CandidateItem[] }>(
      `/api/v1/apis/${encodeURIComponent(id)}${env ? `?env=${encodeURIComponent(env)}` : ""}`
    ),
  saveDraft: (id: string, definition: APIDefinitionPayload, createOnly?: boolean) =>
    apiFetch<{ api: APIListItem }>("/api/v1/apis", { method: "POST", body: JSON.stringify({ id, definition, createOnly }) }),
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

  listCandidates: (apiId = "", signal?: AbortSignal) =>
    apiFetch<{ items: CandidateItem[] }>(`/api/v1/candidates${apiId ? `?apiId=${encodeURIComponent(apiId)}` : ""}`, { signal }),
  proposeCandidate: (apiId: string, environment: string, definition: APIDefinitionPayload) =>
    apiFetch<{ candidate: CandidateItem }>("/api/v1/candidates", {
      method: "POST",
      body: JSON.stringify({ apiId, environment, definition }),
    }),
  promoteRelease: (apiId: string, request: PromotionRequest) =>
    apiFetch<{ candidate: CandidateItem }>(`/api/v1/apis/${encodeURIComponent(apiId)}/promotions`, {
      method: "POST", body: JSON.stringify(request),
    }),
  getCandidateImpact: (id: string) => apiFetch<CandidateImpact>(`/api/v1/candidates/${encodeURIComponent(id)}/impact`),
  saveSandboxCase: (apiId: string, testCase: SandboxCase) =>
    apiFetch<{ saved: boolean }>(`/api/v1/apis/${encodeURIComponent(apiId)}/acceptance-cases`, {
      method: "POST", body: JSON.stringify(testCase),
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
    apiFetch<{ credentialId: string; token: string; prefix: string; expiresAt?: string; expiresInSeconds?: number }>(
      `/api/v1/consumers/${encodeURIComponent(consumerId)}/credentials`,
      { method: "POST", body: JSON.stringify({ name }) }
    ),

  listBindings: () => apiFetch<{ items: AccessBindingItem[] }>("/api/v1/bindings"),
  upsertBinding: (payload: {
    consumerId: string; apiId: string; environment: string; allowedFields?: string[];
    rateLimitPerMin?: number; dailyRequestQuota?: number; monthlyRequestQuota?: number;
    maxRowsPerRequest?: number; dailyRowBudget?: number; monthlyRowBudget?: number; dailyByteBudget?: number;
    expiresAt?: string;
  }) =>
    apiFetch<AccessBindingItem>("/api/v1/bindings", { method: "POST", body: JSON.stringify(payload) }),

  listMyApps: (env: ReleaseEnvironment) =>
    apiFetch<{ items: ApplicationAccess[] }>(`/api/v1/my-apps?env=${env}`),
  requestRenewal: (app: string, apiId: string, environment: ReleaseEnvironment, expiresAt: string) =>
    apiFetch<AccessRequestItem>(`/api/v1/my-apps/${encodeURIComponent(app)}/renewals`, {
      method: "POST", body: JSON.stringify({ apiId, environment, expiresAt }),
    }),
  catalogMock: (path: string) => apiFetch<{ data?: Record<string, unknown>[]; error?: BastionApiErrorPayload; meta: { mock: true } }>(
    path, {}, [429]),
  catalogVersions: (apiId: string, env: ReleaseEnvironment) =>
    apiFetch<{ versions: number[] }>(`/api/v1/catalog/releases?${new URLSearchParams({ apiId, env })}`),
  catalogVersion: (apiId: string, env: ReleaseEnvironment, version: string) =>
    apiFetch<Omit<PublishedAPIItem, "activeReleaseNo"> & { releaseNo: number }>(
      `/api/v1/catalog/releases?${new URLSearchParams({ apiId, env, version })}`),
  getCatalogOpenAPI: (apiId = "", env = "prod", version = "") => {
    const qs = new URLSearchParams();
    if (apiId) qs.set("apiId", apiId);
    if (env) qs.set("env", env);
    if (version) qs.set("version", version);
    return apiFetch<Record<string, unknown>>(`/api/v1/catalog/openapi?${qs.toString()}`);
  },

  getFieldScope: (apiId: string, env: ReleaseEnvironment, fields: string[]) => {
    const query = new URLSearchParams({ apiId, env });
    for (const field of fields) query.append("field", field);
    return apiFetch<{ fields: CatalogField[]; explicitFields: boolean; releaseNo: number }>(`/api/v1/catalog/field-scope?${query}`);
  },
  listAccessRequests: (state: AccessRequestState | "" = "", signal?: AbortSignal) =>
    apiFetch<{ items: AccessRequestItem[] }>(`/api/v1/access-requests${state ? `?state=${encodeURIComponent(state)}` : ""}`, { signal }),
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
  issueAuthorToken: (accountId: string, name: string, expiresInDays = 7) =>
    apiFetch<{ tokenId: string; accountId: string; name: string; prefix: string; token: string; expiresAt?: string; expiresInSeconds?: number }>(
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
  upsertComponent: (payload: ComponentSpec) =>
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

  findInvocations: (traceId: string) => apiFetch<{ items: InvocationItem[] }>(
    `/api/v1/invocations?${new URLSearchParams({ traceId, limit: "500" })}`),
  listInvocations: () => apiFetch<{ items: InvocationItem[] }>("/api/v1/invocations?limit=100"),
  reconcileAudit: () => apiFetch<{ verified: boolean; verifiedAt: string; count: number; items: AuditEventItem[]; verifyError?: string; missingGovernanceAudit: {action: string; resource: string}[] }>("/api/v1/audit?full=true"),
  listAudit: () => apiFetch<{ verified: boolean; verifiedAt?: string; count: number; items: AuditEventItem[]; verifyError?: string }>("/api/v1/audit"),
  exportSnapshot: () => apiFetch<Record<string, unknown>>("/api/v1/snapshot/export"),
  importSnapshot: (payload: Record<string, unknown>) =>
    apiFetch<Record<string, unknown>>("/api/v1/snapshot/import", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
