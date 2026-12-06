export type MaskStrategy = "redact" | "partial" | "hash";

export type FieldExposure = "allow" | "mask" | "deny";

export interface MaskingFieldDefinition {
  name: string;
  exposure?: FieldExposure | string;
  permission?: string;
  maskStrategy?: MaskStrategy | string;
  masking?: MaskStrategy | string | { strategy?: MaskStrategy | string };
  mask?: MaskStrategy | string | { strategy?: MaskStrategy | string };
}

export interface PayloadBudgetOptions {
  maxResponseBytes?: number | null;
  cursor?: string | null;
}

export interface PayloadBudgetResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  truncated: boolean;
  byteLength: number;
  nextCursor: string | null;
}

export interface LoopBreakerOptions {
  maxIdenticalCalls?: number;
  windowMs?: number;
  now?: () => number;
}

export interface LoopCheckInput {
  consumerId: string;
  agentSessionId?: string | null;
  apiId: string;
  paramHash: string;
}

export interface LoopBreaker {
  check(input: LoopCheckInput): void;
  reset(): void;
}

export interface DelegatedUser {
  id?: string;
  actorId?: string;
  sub?: string;
  team?: string | null;
  department?: string | null;
  region?: string | null;
  roles?: string[];
  allowedFields?: string[] | null;
  verified?: boolean;
}

export interface OboParamDefinition {
  name: string;
  source?: string;
  required?: boolean;
}

export interface ResolveOboContextInput {
  delegatedUser?: DelegatedUser | null;
  callerParams?: Record<string, unknown> | null;
  declaredParams?: OboParamDefinition[];
  bindingAllowedFields?: Iterable<string> | null;
}

export interface ResolveOboContextResult {
  params: Record<string, unknown>;
  systemParams: Record<string, unknown>;
  effectiveAllowedFields: string[];
  actorId: string | null;
  actorTeam: string | null;
  actorDepartment: string | null;
  actorRegion: string | null;
}

export interface KeysetOrderByColumn {
  column: string;
  direction?: "ASC" | "DESC" | string;
}

export interface KeysetPaginationConfig {
  mode: "keyset";
  orderBy: KeysetOrderByColumn[];
  defaultPageSize: number;
  maxPageSize: number;
}

export interface KeysetCursorPayload {
  v: 1;
  apiId: string;
  environment: string;
  releaseNo: number;
  definitionHash: string | null;
  orderBy: KeysetOrderByColumn[];
  values: Array<string | number | boolean>;
}
