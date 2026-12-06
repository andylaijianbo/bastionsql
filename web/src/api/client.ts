import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { paths } from "./schema";

export type ApiPaths = paths;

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
    const errObj =
      parsed && typeof parsed === "object" && "error" in parsed
        ? ((parsed as { error: BastionApiErrorPayload }).error || { code: "HTTP_ERROR", message: `HTTP ${res.status}` })
        : { code: "HTTP_ERROR", message: typeof parsed === "string" ? parsed : `HTTP ${res.status}` };
    throw new BastionApiError(res.status, errObj);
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
  pattern?: string;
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
    pagination?: { mode: string; defaultPageSize?: number; orderBy?: { column: string; direction: string }[] };
    agentic?: { oboEnabled: boolean; oboRequired: boolean; rowScope?: { regionColumn?: string; departmentColumn?: string } };
  };
  sql?: string;
  params?: ParamDef[];
  fields?: FieldDef[];
}

export interface APIListItem {
  id: string;
  name: string;
  ownerTeam?: string;
  ownerId?: string;
  activeReleaseNo: number;
  environment?: string;
  definition?: APIDefinitionPayload;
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
    reasons?: string[];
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
  status: string;
  credentials?: { id: string; name: string; prefix: string; createdAt: string }[];
  createdAt: string;
}

export interface AccessBindingItem {
  id: string;
  consumerId: string;
  apiId: string;
  environment: string;
  allowedFields: string[];
  rateLimitPerMin: number;
  approvedBy: string;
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
  createConsumer: (payload: { id?: string; name: string; kind: string; team?: string }) =>
    apiFetch<ConsumerItem>("/api/v1/consumers", { method: "POST", body: JSON.stringify(payload) }),
  issueCredential: (consumerId: string, name: string) =>
    apiFetch<{ credentialId: string; token: string; prefix: string }>(
      `/api/v1/consumers/${encodeURIComponent(consumerId)}/credentials`,
      { method: "POST", body: JSON.stringify({ name }) }
    ),

  listBindings: () => apiFetch<{ items: AccessBindingItem[] }>("/api/v1/bindings"),
  upsertBinding: (payload: { consumerId: string; apiId: string; environment: string; allowedFields?: string[]; rateLimitPerMin?: number }) =>
    apiFetch<AccessBindingItem>("/api/v1/bindings", { method: "POST", body: JSON.stringify(payload) }),

  listAccounts: () => apiFetch<{ items: AccountInfo[] }>("/api/v1/accounts"),
  listInvocations: () => apiFetch<{ items: InvocationItem[] }>("/api/v1/invocations?limit=100"),
  listAudit: () => apiFetch<{ verified: boolean; count: number; items: AuditEventItem[]; verifyError?: string }>("/api/v1/audit"),
  exportSnapshot: () => apiFetch<Record<string, unknown>>("/api/v1/snapshot/export"),
};

// Subscribe to Control Plane SSE domain events and invalidate affected TanStack Query caches.
export function useDomainEvents(enabled: boolean): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      return;
    }
    const es = new EventSource("/api/v1/events", { withCredentials: true });
    const onDomain = () => {
      void qc.invalidateQueries({ queryKey: ["apis"] });
      void qc.invalidateQueries({ queryKey: ["apiDetail"] });
      void qc.invalidateQueries({ queryKey: ["candidates"] });
      void qc.invalidateQueries({ queryKey: ["bindings"] });
      void qc.invalidateQueries({ queryKey: ["audit"] });
      void qc.invalidateQueries({ queryKey: ["invocations"] });
    };
    es.addEventListener("domain", onDomain);
    return () => {
      es.removeEventListener("domain", onDomain);
      es.close();
    };
  }, [enabled, qc]);
}
