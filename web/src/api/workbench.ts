import { apiFetch, type AccessBindingItem, type CandidateState, type PromotionRequest, type ReleaseEnvironment } from "./client";

export interface BatchItem {
  candidateId: string;
  apiId: string;
  state: CandidateState;
  sourceEnvironment: string;
  releaseNo: number;
  baseReleaseNo: number;
  sourceDataSource?: string;
  targetDataSource?: string;
  passed: boolean;
  failure?: string;
}

export interface ReleaseBatch {
  id: string;
  name: string;
  creator: string;
  createdAt: string;
  items: BatchItem[];
}

export interface BatchRequest {
  id: string;
  name: string;
  datasourceMappings: Record<string, string>;
  items: Array<PromotionRequest & { apiId: string }>;
}

export interface GrantAssessment {
  binding: AccessBindingItem;
  fingerprint: string;
  flags: Array<"expiring" | "inactive" | "sensitive" | "incomplete">;
  sensitiveFields: string[];
  team: string;
  lastUsed?: string;
  review?: { decision: string; actor: string; note: string; createdAt: string; fingerprint: string };
}

export interface TrendPoint {
  day: string;
  calls: number;
  failures: number;
  p95Ms?: number | null;
}

export interface ConsumerUsageItem {
  consumerId: string;
  consumerName?: string;
  team?: string;
  requests: number;
  allowed: number;
  denied: number;
  errors: number;
  errorRate: number;
  p95Ms?: number | null;
  rows: number;
  bytes: number;
  agentCalls: number;
  denials?: Record<string, number>;
  channels?: Record<string, number>;
  lastSeen?: string;
}

export interface UsageAnomaly {
  consumerId: string;
  rule: string;
  severity: string;
  requests: number;
  previousRequests: number;
  errorRate: number;
  previousErrorRate: number;
  p95Ms?: number | null;
  previousP95Ms?: number | null;
  message: string;
}

export interface ConsumerUsageReport {
  environment: ReleaseEnvironment;
  days: number;
  from: string;
  to: string;
  items: ConsumerUsageItem[];
  anomalies: UsageAnomaly[];
}

interface DownstreamAPI {
  apiId: string;
  releaseNo: number;
  owner: string;
  team: string;
  match: string;
  via?: string;
  applications: Array<{ id: string; team: string }> | null;
}

const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
export const workbench = {
  batches: () => apiFetch<{items: ReleaseBatch[]}>("/api/v1/release-batches"),
  createBatch: (body: BatchRequest) => apiFetch<ReleaseBatch>("/api/v1/release-batches", post(body)),
  activateBatch: (id: string) => apiFetch<ReleaseBatch>(`/api/v1/release-batches/${encodeURIComponent(id)}/activate`, post({})),
  downstream: (id: string, schema: string, table: string, column: string) =>
    apiFetch<{items: DownstreamAPI[]}>(`/api/v1/datasources/${encodeURIComponent(id)}/downstream?${new URLSearchParams({schema, table, column})}`),
  grants: (env: ReleaseEnvironment) => apiFetch<{items: GrantAssessment[]}>(`/api/v1/grant-reviews?env=${env}`),
  review: (body: { environment: ReleaseEnvironment; decision: string; note: string; grants: Array<{id: string; fingerprint: string}> }) =>
    apiFetch<{reviewed: number}>("/api/v1/grant-reviews", post(body)),
  usageConsumers: (env: ReleaseEnvironment, days: number) =>
    apiFetch<ConsumerUsageReport>(`/api/v1/usage/consumers?${new URLSearchParams({ env, days: String(days) })}`),
  usageConsumersCsvUrl: (env: ReleaseEnvironment, days: number) =>
    `/api/v1/usage/consumers?${new URLSearchParams({ env, days: String(days), format: "csv" })}`,
  trends: (env: ReleaseEnvironment, days: number, apiId: string, consumerId: string) =>
    apiFetch<{incomplete?: boolean; days: TrendPoint[]; total: TrendPoint; denials: Record<string, number>}>(`/api/v1/invocations/trends?${new URLSearchParams({ env, days: String(days), apiId, consumerId })}`),
};
