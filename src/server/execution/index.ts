import type {
  CapabilityExecutor,
  CapabilityKind,
  DataSourceExecutorPort,
  EnvironmentName,
  ExecutorRegistry,
  HttpUpstreamExecutorOptions,
  PythonTransformExecutorOptions,
  SqlWriteExecutorOptions,
  VerifyApprovalTicketInput
} from "../../data-plane/executors/index.ts";
import type {
  DelegatedUser,
  LoopBreaker,
  LoopBreakerOptions,
  MaskingFieldDefinition,
  PayloadBudgetOptions,
  PayloadBudgetResult,
  ResolveOboContextInput,
  ResolveOboContextResult,
  KeysetOrderByColumn,
  KeysetPaginationConfig
} from "../../data-plane/guardrails/index.ts";

interface KernelErrorInstance extends Error {
  code: string;
  traceId: string;
  details: Record<string, unknown>;
}

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): KernelErrorInstance;
}

interface ParamDef {
  name: string;
  type?: string;
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
  enum?: unknown[];
  source?: string;
  description?: string;
}

interface FieldDef {
  name: string;
  type?: string;
  permission?: string;
  exposure?: string;
  maskStrategy?: string;
  masking?: string | { strategy?: string };
  mask?: string | { strategy?: string };
  description?: string;
}

interface ApiDefinitionMeta {
  id?: string;
  name?: string;
  description?: string;
  operation?: string;
  method?: string;
  path?: string;
  dialect?: string;
  dataSource?: string;
  source?: string;
  environment?: EnvironmentName;
  freshness?: string;
  kind?: CapabilityKind;
  baseUrl?: string;
  pathTemplate?: string;
  headers?: Record<string, string>;
  batchThreshold?: number;
  backend?: Record<string, unknown>;
  agentic?: {
    oboEnabled?: boolean;
    oboRequired?: boolean;
    rowScope?: {
      departmentColumn?: string | null;
      regionColumn?: string | null;
    } | null;
  };
  pagination?: {
    mode: "keyset";
    orderBy: KeysetOrderByColumn[];
    defaultPageSize?: number;
    maxPageSize?: number;
  };
  limits?: {
    timeoutMs?: number;
    maxRows?: number;
    maxResponseBytes?: number;
    batchThreshold?: number;
  };
}

export interface ApiDefinition {
  api: ApiDefinitionMeta;
  sql?: string;
  params?: ParamDef[];
  fields?: FieldDef[];
  kind?: CapabilityKind;
  backend?: Record<string, unknown>;
}

interface ReleaseRecord {
  releaseNo: number;
  environment?: EnvironmentName;
  definition: ApiDefinition;
}

interface CandidateRecord {
  id: string;
  state: string;
  definition?: ApiDefinition;
}

interface BindingRecord {
  id: string;
  revokedAt?: string | null;
  expiresAt?: string | null;
  rateLimitPerMin?: number;
  allowedFields?: string[];
}

interface ConsumerIdentity {
  consumerId: string;
  consumerName?: string;
  consumerKind?: string;
}

interface Actor {
  id?: string;
  actorId?: string;
  roles?: string[];
  team?: string | null;
}

interface StorePort {
  releases: {
    getActive(apiId: string, environment?: string): Promise<ReleaseRecord | null | undefined>;
  };
  candidates?: {
    list(filter?: Record<string, unknown>): Promise<CandidateRecord[]>;
  };
  bindings: {
    list(filter: Record<string, unknown>): Promise<BindingRecord[]>;
  };
  invocations: {
    create(record: Record<string, unknown>): Promise<unknown>;
  };
  auditEvents?: {
    create(record: Record<string, unknown>): Promise<unknown>;
  };
  meta?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<unknown>;
    list(prefix?: string | null): Promise<Array<{ key: string; value: unknown }>>;
  };
  transaction?<T>(fn: () => Promise<T>): Promise<T>;
}

interface IdentityPort {
  authenticateConsumer(token: string): Promise<ConsumerIdentity | null | undefined>;
}

interface SharedRateLimiterPort {
  consume(input: { key: string; limit: number; windowMs: number }): Promise<{
    allowed: boolean;
    retryAfterMs?: number;
  }>;
}

interface ServingMetricsPort {
  recordRateLimitHit?(result: "allowed" | "limited"): void;
}

export interface ExecutionConfig {
  secrets?: {
    paramHashKeyEnv?: string;
  };
  allowedHosts?: string[];
  allowPrivateNetworks?: boolean;
  httpUpstream?: HttpUpstreamExecutorOptions;
  guardrails?: {
    loopBreaker?: LoopBreakerOptions;
  };
  limits?: {
    defaultMaxRows?: number;
    maxMaxRows?: number;
    defaultTimeoutMs?: number;
    maxTimeoutMs?: number;
    defaultMaxResponseBytes?: number;
    maxResponseBytes?: number;
    defaultBatchThreshold?: number;
  };
}

export interface ExecutionServiceDeps {
  store: StorePort;
  identity: IdentityPort;
  datasources: DataSourceExecutorPort;
  config?: ExecutionConfig;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  paramHashKey?: string | null;
  sharedRateLimiter?: SharedRateLimiterPort | null;
  sharedRateLimitKey?: ((input: { bindingId: string; environment: string }) => string) | null;
  servingMetrics?: ServingMetricsPort | null;
  executorRegistry?: ExecutorRegistry | null;
  httpUpstream?: HttpUpstreamExecutorOptions | null;
  pythonTransform?: PythonTransformExecutorOptions | null;
  sqlWrite?: {
    defaultBatchThreshold?: number;
    verifyApprovalTicket?: ((input: VerifyApprovalTicketInput) => Promise<void>) | null;
  } | null;
  loopBreaker?: LoopBreaker | null;
}

export interface ExecuteInput {
  credentialToken: string;
  apiId: string;
  requestedFields?: string[] | null;
  params?: Record<string, unknown>;
  environment?: EnvironmentName;
  channel?: string;
  requestId?: string | null;
  agentSessionId?: string | null;
  maxResponseBytes?: number | null;
  cursor?: string | null;
  pageSize?: number | null;
  delegatedUser?: DelegatedUser | null;
  mode?: "consume" | "dry-run";
  idempotencyKey?: string | null;
  approvalTicketId?: string | null;
  estimatedRows?: number | null;
}

export interface ExecuteResult {
  data: Array<Record<string, unknown>>;
  meta: {
    api: string;
    release: number;
    rowCount: number;
    truncated: boolean;
    omittedFields: string[];
    freshness: string;
    traceId: string;
    byteLength: number;
    nextCursor: string | null;
    hasMore?: boolean;
    paginationMode?: "keyset";
    pageSize?: number;
    impactSummary?: Record<string, unknown>;
  };
}

export interface ExecuteDebugInput {
  actor: Actor;
  apiId: string;
  definition?: ApiDefinition | null;
  params?: Record<string, unknown>;
  requestedFields?: string[] | string | null;
  maxRows?: number | string | null;
  timeoutMs?: number | string | null;
  environment?: EnvironmentName;
  requestId?: string | null;
}

export interface ExecuteDebugResult {
  status: string;
  rows: string;
  resultRows: Array<Record<string, unknown>>;
  omittedFields: string[];
  durationMs: number;
}

export interface ExecutionService {
  executors: ExecutorRegistry;
  execute(input: ExecuteInput): Promise<ExecuteResult>;
  executeDebug(input: ExecuteDebugInput): Promise<ExecuteDebugResult>;
}

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { checkSafePattern } = require("../../kernel/safe-pattern") as {
  checkSafePattern: (pattern: string, value: string) => "unsafe" | "mismatch" | "match";
};
const { validateParamDefinitions } = require("../../kernel/param-schema") as {
  validateParamDefinitions: (params: ParamDef[]) => string[];
};
const { analyzeSql } = require("../../kernel/sql") as {
  analyzeSql: (
    sql: string,
    options?: { dialect?: string; operation?: string }
  ) => { isValid: boolean; isReadOnly: boolean };
};
const { bindingIsExpired, withTransaction, recordAudit } = require("../support") as {
  bindingIsExpired: (binding: BindingRecord | null | undefined, nowMs?: number) => boolean;
  withTransaction: <T>(store: StorePort | null | undefined, fn: () => Promise<T>) => Promise<T>;
  recordAudit: (
    store: StorePort | null | undefined,
    actor: Actor | null | undefined,
    action: string,
    targetType: string,
    targetId: string,
    summary: string,
    details?: Record<string, unknown>
  ) => Promise<void>;
};
const { createWriteTicketService } = require("../governance/write-tickets.ts") as {
  createWriteTicketService: (store: StorePort) => {
    verifyAndConsume: (input: VerifyApprovalTicketInput) => Promise<void>;
  };
};
const {
  createExecutorRegistry,
  createSqlReadExecutor,
  createHttpUpstreamExecutor,
  createSqlWriteExecutor,
  createPythonTransformExecutor
} = require("../../data-plane/executors") as {
  createExecutorRegistry: (executors?: CapabilityExecutor[]) => ExecutorRegistry;
  createSqlReadExecutor: (deps: { datasources: DataSourceExecutorPort }) => CapabilityExecutor;
  createHttpUpstreamExecutor: (options?: HttpUpstreamExecutorOptions) => CapabilityExecutor;
  createSqlWriteExecutor: (options: SqlWriteExecutorOptions) => CapabilityExecutor;
  createPythonTransformExecutor: (options?: PythonTransformExecutorOptions) => CapabilityExecutor;
};
const {
  applyFieldMasking,
  enforcePayloadBudget,
  createLoopBreaker,
  resolveOboContext,
  normalizeKeysetConfig,
  encodeKeysetCursor,
  decodeKeysetCursor,
  buildKeysetQuery
} = require("../../data-plane/guardrails") as {
  applyFieldMasking: <TRow extends Record<string, unknown>>(
    rows: TRow[],
    fields?: MaskingFieldDefinition[]
  ) => TRow[];
  enforcePayloadBudget: <TRow = Record<string, unknown>>(
    rows: TRow[],
    options?: PayloadBudgetOptions
  ) => PayloadBudgetResult<TRow>;
  createLoopBreaker: (options?: LoopBreakerOptions) => LoopBreaker;
  resolveOboContext: (input: ResolveOboContextInput) => ResolveOboContextResult;
  normalizeKeysetConfig: (rawPagination: unknown, effectiveMaxRows: number) => KeysetPaginationConfig | null;
  encodeKeysetCursor: (
    input: {
      apiId: string;
      environment: string;
      releaseNo: number;
      definitionHash?: string | null;
      orderBy: KeysetOrderByColumn[];
      values: unknown[];
    },
    hmacKey: string
  ) => string;
  decodeKeysetCursor: (
    cursor: string,
    expected: {
      apiId: string;
      environment: string;
      releaseNo: number;
      definitionHash?: string | null;
      orderBy: KeysetOrderByColumn[];
    },
    hmacKey: string
  ) => { values: Array<string | number | boolean> };
  buildKeysetQuery: (
    baseSql: string,
    pagination: KeysetPaginationConfig,
    cursorValues: Array<string | number | boolean> | null,
    cleanParams: Record<string, unknown>,
    pageSize: number
  ) => string;
};

type ErrorCategory = "agent_input" | "authz" | "guardrail" | "upstream" | "contract";

function classifyErrorCategory(code: string): ErrorCategory {
  if (
    code === CODES.SQLAPI_PARAM_INVALID ||
    code === CODES.SQLAPI_VALIDATION_FAILED ||
    code === CODES.SQLAPI_SQL_REJECTED
  ) {
    return "agent_input";
  }
  if (
    code === CODES.SQLAPI_UNAUTHENTICATED ||
    code === CODES.SQLAPI_FORBIDDEN ||
    code === CODES.SQLAPI_FIELD_DENIED ||
    code === CODES.SQLAPI_NO_ACTIVE_RELEASE ||
    code === CODES.SQLAPI_NOT_FOUND
  ) {
    return "authz";
  }
  if (
    code === CODES.SQLAPI_RATE_LIMITED ||
    code === CODES.SQLAPI_LOOP_DETECTED ||
    code === CODES.SQLAPI_PAYLOAD_TOO_LARGE ||
    code === CODES.SQLAPI_APPROVAL_REQUIRED
  ) {
    return "guardrail";
  }
  if (code === CODES.SQLAPI_CONTRACT_MISMATCH || code === CODES.SQLAPI_DEFINITION_INVALID) {
    return "contract";
  }
  return "upstream";
}

const STRICT_UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function getHmacKey(): string {
  const key = process.env.DATAAPI_PARAM_HASH_KEY;
  if (key) return key;
  if (process.env.DATAAPI_DEV_INSECURE === "1" || process.env.NODE_ENV === "test") {
    return "dev_param_hash_key_default_32bytes_value";
  }
  throw new KernelError(
    CODES.SQLAPI_VALIDATION_FAILED,
    "DATAAPI_PARAM_HASH_KEY environment variable is required for execution service"
  );
}

function hmacParamHash(params: Record<string, unknown> | null | undefined, secret: string | null = null): string {
  const key = secret || getHmacKey();
  if (!params || Object.keys(params).length === 0) return "none";
  const sorted = Object.keys(params)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = params[k];
      return acc;
    }, {});
  return "hmac-sha256:" + crypto.createHmac("sha256", key).update(JSON.stringify(sorted)).digest("hex");
}

function validateParamValue(paramDef: ParamDef, val: unknown): string | null {
  if (val === undefined || val === null || val === "") {
    if (paramDef.required) return `Parameter '${paramDef.name}' is required.`;
    return null;
  }

  const type = (paramDef.type || "STRING").toUpperCase();
  const KNOWN_TYPES = ["STRING", "TEXT", "INTEGER", "NUMERIC", "FLOAT", "BOOLEAN", "UUID", "DATE"];
  if (!KNOWN_TYPES.includes(type)) {
    return `Parameter '${paramDef.name}' has an unsupported type '${paramDef.type}'.`;
  }
  const isScalar = (v: unknown): v is string | number =>
    typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
  if (type === "INTEGER") {
    if (!isScalar(val) || typeof val === "boolean") return `Parameter '${paramDef.name}' must be an integer.`;
    const asString = typeof val === "string" ? val : String(val);
    if (!/^-?\d+$/.test(asString) || !Number.isInteger(Number(val)) || Math.abs(Number(val)) > Number.MAX_SAFE_INTEGER) {
      return `Parameter '${paramDef.name}' must be an integer.`;
    }
  } else if (type === "NUMERIC" || type === "FLOAT") {
    if (!isScalar(val)) return `Parameter '${paramDef.name}' must be numeric.`;
    const num = Number(val);
    if (Number.isNaN(num) || !Number.isFinite(num)) {
      return `Parameter '${paramDef.name}' must be numeric.`;
    }
  } else if (type === "BOOLEAN") {
    const normalized = typeof val === "string" ? val.toLowerCase() : val;
    if (normalized !== true && normalized !== false && normalized !== "true" && normalized !== "false") {
      return `Parameter '${paramDef.name}' must be a boolean.`;
    }
  } else if (type === "DATE") {
    if (typeof val !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      return `Parameter '${paramDef.name}' must be a valid date (YYYY-MM-DD).`;
    }
    const [y, m, d] = val.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    if (
      m < 1 ||
      m > 12 ||
      d < 1 ||
      date.getUTCFullYear() !== y ||
      date.getUTCMonth() !== m - 1 ||
      date.getUTCDate() !== d
    ) {
      return `Parameter '${paramDef.name}' must be a valid date (YYYY-MM-DD).`;
    }
  } else if (type === "UUID") {
    if (typeof val !== "string" || !STRICT_UUID_REGEX.test(val)) {
      return `Parameter '${paramDef.name}' must be a valid UUID.`;
    }
  }

  const numericConstraint = (value: unknown, label: string): string | null => {
    if (value === undefined) return null;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `Parameter '${paramDef.name}' has an invalid constraint '${label}'.`;
    }
    return null;
  };
  for (const [key, label] of [
    ["min", "min"],
    ["max", "max"],
    ["maxLength", "maxLength"]
  ] as const) {
    const invalid = numericConstraint(paramDef[key], label);
    if (invalid) return invalid;
  }
  if (paramDef.min !== undefined || paramDef.max !== undefined) {
    const numVal = Number(val);
    if (!Number.isFinite(numVal)) {
      return `Parameter '${paramDef.name}' must be numeric for min/max comparison.`;
    }
    if (paramDef.min !== undefined && numVal < paramDef.min) {
      return `Parameter '${paramDef.name}' must be >= ${paramDef.min}.`;
    }
    if (paramDef.max !== undefined && numVal > paramDef.max) {
      return `Parameter '${paramDef.name}' must be <= ${paramDef.max}.`;
    }
  }
  if (paramDef.maxLength !== undefined && String(val).length > paramDef.maxLength) {
    return `Parameter '${paramDef.name}' exceeds maxLength of ${paramDef.maxLength}.`;
  }

  if (paramDef.pattern) {
    const valStr = String(val);
    if (valStr.length > 256) {
      return `Parameter '${paramDef.name}' exceeds maximum value length of 256 characters for pattern checking.`;
    }
    const verdict = checkSafePattern(paramDef.pattern, valStr);
    if (verdict === "unsafe") {
      return `Parameter '${paramDef.name}' has an unsafe pattern constraint.`;
    }
    if (verdict === "mismatch") {
      return `Parameter '${paramDef.name}' does not match pattern (declared).`;
    }
  }

  if (Array.isArray(paramDef.enum)) {
    let compareVal: unknown;
    if (type === "INTEGER") {
      compareVal = Number(val);
    } else if (type === "NUMERIC" || type === "FLOAT") {
      compareVal = Number(val);
    } else if (type === "BOOLEAN") {
      compareVal = typeof val === "string" ? val.toLowerCase() === "true" : val === true;
    } else {
      compareVal = String(val);
    }
    if (!paramDef.enum.includes(compareVal)) {
      return `Parameter '${paramDef.name}' must be one of the allowed values.`;
    }
  }

  return null;
}

function createRateLimiter(maxBuckets = 10000): { check(bindingId: string, limitPerMin?: number): boolean } {
  // Bounded fixed window rate limiter per minute per binding
  const windows = new Map<string, { count: number; windowStart: number }>();

  return {
    check(bindingId: string, limitPerMin = 100): boolean {
      const now = Date.now();
      let b = windows.get(bindingId);
      if (!b) {
        if (windows.size >= maxBuckets) {
          for (const [k, entry] of windows) {
            if (now - entry.windowStart >= 60000) windows.delete(k);
          }
          while (windows.size >= maxBuckets) {
            const oldestKey = windows.keys().next().value;
            if (oldestKey === undefined) break;
            windows.delete(oldestKey);
          }
        }
        b = { count: 0, windowStart: now };
        windows.set(bindingId, b);
      } else {
        windows.delete(bindingId);
        windows.set(bindingId, b);
      }
      const elapsedMs = now - b.windowStart;
      if (elapsedMs >= 60000) {
        b.count = 0;
        b.windowStart = now;
      }
      if (b.count >= limitPerMin) {
        return false;
      }
      b.count++;
      return true;
    }
  };
}

function createExecutionService({
  store,
  identity,
  datasources,
  config = {},
  env = process.env,
  paramHashKey = null,
  sharedRateLimiter = null,
  sharedRateLimitKey = null,
  servingMetrics = null,
  executorRegistry = null,
  httpUpstream = null,
  pythonTransform = null,
  sqlWrite = null,
  loopBreaker = null
}: ExecutionServiceDeps): ExecutionService {
  // A shared (PostgreSQL) limiter is used when the deployment coordinates
  // across instances; the in-process limiter stays the single-instance path for
  // SQLite and memory exactly as before, never as a fallback for a failed
  // PostgreSQL decision.
  const rateLimiter = sharedRateLimiter ? null : createRateLimiter();
  const RATE_LIMIT_WINDOW_MS = 60000;
  const effectiveHttpUpstream: HttpUpstreamExecutorOptions = {
    allowedHosts: httpUpstream?.allowedHosts ?? config?.httpUpstream?.allowedHosts ?? config?.allowedHosts ?? [],
    allowPrivateNetworks:
      httpUpstream?.allowPrivateNetworks ??
      config?.httpUpstream?.allowPrivateNetworks ??
      config?.allowPrivateNetworks ??
      false,
    ...((httpUpstream?.fetchImpl || config?.httpUpstream?.fetchImpl)
      ? { fetchImpl: httpUpstream?.fetchImpl || config?.httpUpstream?.fetchImpl }
      : {})
  };
  const effectiveDefaultBatchThreshold =
    sqlWrite?.defaultBatchThreshold ?? config?.limits?.defaultBatchThreshold ?? 100;
  const effectiveVerifyApprovalTicket =
    sqlWrite?.verifyApprovalTicket !== undefined
      ? sqlWrite.verifyApprovalTicket
      : store && store.meta
        ? createWriteTicketService(store).verifyAndConsume
        : null;
  const registry =
    executorRegistry ||
    createExecutorRegistry([
      createSqlReadExecutor({ datasources }),
      createHttpUpstreamExecutor(effectiveHttpUpstream),
      createSqlWriteExecutor({
        datasources,
        defaultBatchThreshold: effectiveDefaultBatchThreshold,
        verifyApprovalTicket: effectiveVerifyApprovalTicket
      }),
      createPythonTransformExecutor({ datasources, ...(pythonTransform || {}) })
    ]);
  const activeLoopBreaker = loopBreaker || createLoopBreaker(config?.guardrails?.loopBreaker);

  // Every rate-limit decision is recorded, allowed and limited alike, so
  // `dataapi_rate_limit_hits_total` measures the limiter rather than only its
  // refusals — an alert on the refusal ratio needs both sides of the fraction,
  // and a binding that is never limited must still be visible as traffic.
  // A binding id is never a label: the bounded `result` dimension is the whole
  // point of the metric.
  function recordRateLimitDecision(allowed: boolean): void {
    if (servingMetrics && typeof servingMetrics.recordRateLimitHit === "function") {
      servingMetrics.recordRateLimitHit(allowed ? "allowed" : "limited");
    }
  }

  const DEV_PARAM_HASH_KEY = "dev_param_hash_key_default_32bytes_value";

  function resolveParamHashKey(): string {
    if (typeof paramHashKey === "string" && paramHashKey) return paramHashKey;
    // Only the configured environment variable name is consulted, so a server
    // using a custom key name never falls back to the default variable.
    const envName = config?.secrets?.paramHashKeyEnv || "DATAAPI_PARAM_HASH_KEY";
    const value = env[envName];
    if (value) return value;
    if (env.DATAAPI_DEV_INSECURE === "1" || env.NODE_ENV === "test") return DEV_PARAM_HASH_KEY;
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `${envName} environment variable is required for execution service`
    );
  }
  const fixedParamHashKey = typeof paramHashKey === "string" && paramHashKey ? paramHashKey : null;

  function resolveCapabilityKind(definition: ApiDefinition | null | undefined): CapabilityKind {
    const defBackend = definition?.backend as { kind?: CapabilityKind } | undefined;
    const apiBackend = definition?.api?.backend as { kind?: CapabilityKind } | undefined;
    return definition?.api?.kind || definition?.kind || defBackend?.kind || apiBackend?.kind || "sql-read";
  }

const SAFE_SQL_COLUMN_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

function stripTrailingSqlSemicolon(sql: string): string {
  return String(sql || "").trim().replace(/;\s*$/, "").trim();
}

function applyDeclarativeRowScope(
  baseSql: string,
  rowScope: { departmentColumn?: string | null; regionColumn?: string | null } | null,
  oboContext: ResolveOboContextResult,
  cleanParams: Record<string, unknown>
): string {
  if (!rowScope || !baseSql) return baseSql;
  const clauses: string[] = [];
  if (rowScope.departmentColumn && SAFE_SQL_COLUMN_REGEX.test(rowScope.departmentColumn)) {
    clauses.push(`${rowScope.departmentColumn} = :__actor_department`);
    cleanParams.__actor_department = oboContext.actorDepartment;
  }
  if (rowScope.regionColumn && SAFE_SQL_COLUMN_REGEX.test(rowScope.regionColumn)) {
    clauses.push(`${rowScope.regionColumn} = :__actor_region`);
    cleanParams.__actor_region = oboContext.actorRegion;
  }
  if (clauses.length === 0) return baseSql;
  const stripped = stripTrailingSqlSemicolon(baseSql);
  return `SELECT * FROM (${stripped}) AS __dataapi_rls WHERE ${clauses.join(" AND ")}`;
}

  function clampBoundedPositiveInt(raw: unknown, fallback: number, minVal: number, maxVal: number): number {
    const n = Number(raw);
    const base = !Number.isNaN(n) && n > 0 ? Math.floor(n) : fallback;
    return Math.min(maxVal, Math.max(minVal, base));
  }

  function projectRows(
    rows: Record<string, unknown>[],
    allowedKeys: string[] | null,
    deniedKeys: Set<string> | null
  ): Record<string, unknown>[] {
    return rows.map((row) => {
      const projected: Record<string, unknown> = {};
      if (allowedKeys) {
        for (const f of allowedKeys) projected[f] = row[f] !== undefined ? row[f] : null;
      } else {
        for (const [k, v] of Object.entries(row)) {
          if (!deniedKeys || !deniedKeys.has(k)) projected[k] = v;
        }
      }
      return projected;
    });
  }

  interface CompiledReleasePlan {
    definitionErrors: string[];
    declaredNames: Set<string>;
    releaseAllowedNames: Set<string>;
    allReleaseFieldNames: string[];
    capabilityKind: CapabilityKind;
  }
  const releasePlanCache = new WeakMap<object, CompiledReleasePlan>();
  const releasePlanHashCache = new Map<string, CompiledReleasePlan>();
  function buildReleasePlan(definition: ApiDefinition): CompiledReleasePlan {
    const declaredParams = definition.params || [];
    const schemaParams = declaredParams.map((p) =>
      p && typeof p.source === "string" && p.source.toLowerCase() === "system" ? { ...p, source: "query" } : p
    );
    const releaseFields = definition.fields || [];
    return {
      definitionErrors: validateParamDefinitions(schemaParams),
      declaredNames: new Set(declaredParams.map((p) => p.name)),
      releaseAllowedNames: new Set(
        releaseFields.filter((f) => f.permission !== "Denied" && f.exposure !== "deny").map((f) => f.name)
      ),
      allReleaseFieldNames: releaseFields.map((f) => f.name),
      capabilityKind: resolveCapabilityKind(definition)
    };
  }
  function getReleasePlan(apiId: string, environment: string, release: ReleaseRecord): CompiledReleasePlan | null {
    const definition = release?.definition;
    if (!definition) return null;
    const hash = (release as unknown as { definitionHash?: unknown }).definitionHash;
    if (typeof hash === "string" && hash) {
      const key = `${apiId}\u0000${environment}\u0000${release.releaseNo}\u0000${hash}`;
      const hit = releasePlanHashCache.get(key);
      if (hit) return hit;
      const plan = buildReleasePlan(definition);
      if (releasePlanHashCache.size >= 512) {
        const oldest = releasePlanHashCache.keys().next().value;
        if (oldest !== undefined) releasePlanHashCache.delete(oldest);
      }
      releasePlanHashCache.set(key, plan);
      return plan;
    }
    const cached = releasePlanCache.get(definition as unknown as object);
    if (cached) return cached;
    const plan = buildReleasePlan(definition);
    releasePlanCache.set(definition as unknown as object, plan);
    return plan;
  }

  return {
    executors: registry,

    async execute({
      credentialToken,
      apiId,
      requestedFields = null,
      params = {},
      environment = "prod",
      channel = "http",
      requestId = null,
      agentSessionId = null,
      maxResponseBytes = null,
      cursor = null,
      pageSize = null,
      delegatedUser = null,
      mode = "consume",
      idempotencyKey = null,
      approvalTicketId = null,
      estimatedRows = null
    }: ExecuteInput): Promise<ExecuteResult> {
      const startTime = Date.now();
      const traceId = crypto.randomBytes(4).toString("hex");
      let consumer: ConsumerIdentity | null | undefined = null;
      let binding: BindingRecord | null = null;
      let activeRelease: ReleaseRecord | null | undefined = null;
      let verifiedActorId: string | null = null;
      let verifiedActorDepartment: string | null = null;
      let verifiedActorRegion: string | null = null;

      try {
        // Step 1: Authenticate consumer credential
        consumer = await identity.authenticateConsumer(credentialToken);
        if (!consumer) {
          throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential", {
            retry: false
          });
        }

        // Step 2: Resolve the active release of THIS environment, so a dev
        // binding can never execute the prod release (review-06 §1).
        activeRelease = await store.releases.getActive(apiId, environment);
        if (!activeRelease) {
          throw new KernelError(CODES.SQLAPI_NO_ACTIVE_RELEASE, `No active release found for SQL API '${apiId}'`, {
            retry: false
          });
        }

        // Step 3: Authorize active Access Binding (and verify not expired - E3)
        // The store applies the environment filter; listing every environment
        // and filtering here would move the same rule to a second layer.
        const environmentBindings = await store.bindings.list({ consumerId: consumer.consumerId, apiId, environment });
        const candidates = environmentBindings.filter((b) => !b.revokedAt);
        // A renewal is a new binding, so an older expired record may still be
        // in the list. Choose an unexpired one before deciding: taking the
        // first record would let yesterday's expired binding mask today's
        // valid replacement.
        binding = candidates.find((b) => !bindingIsExpired(b)) || null;
        if (!binding) {
          if (candidates.length > 0) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              `Access binding for API '${apiId}' has expired`,
              { retry: false }
            );
          }
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Consumer '${consumer.consumerName}' has no active access binding for API '${apiId}' in '${environment}'`,
            { retry: false }
          );
        }

        // Step 4: Rate limit. The shared counter is keyed by binding and
        // environment, so two instances draw from one quota; a decision the
        // shared limiter cannot make refuses the call instead of granting it.
        const limitPerMin = Number(binding.rateLimitPerMin) || 100;
        if (sharedRateLimiter) {
          const key = sharedRateLimitKey
            ? sharedRateLimitKey({ bindingId: binding.id, environment })
            : `${binding.id}|${environment}`;
          const decision = await sharedRateLimiter.consume({
            key,
            limit: limitPerMin,
            windowMs: RATE_LIMIT_WINDOW_MS
          });
          if (!decision.allowed) {
            const retryAfterMs = Math.max(1, Number(decision.retryAfterMs) || RATE_LIMIT_WINDOW_MS);
            recordRateLimitDecision(false);
            throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Rate limit exceeded for this access binding", {
              retry: true,
              retryAfterMs,
              retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000))
            });
          }
          recordRateLimitDecision(true);
        } else if (rateLimiter && !rateLimiter.check(binding.id, limitPerMin)) {
          recordRateLimitDecision(false);
          throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Rate limit exceeded for this access binding", {
            retry: true,
            retryAfterMs: RATE_LIMIT_WINDOW_MS,
            retryAfterSeconds: Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)
          });
        } else {
          recordRateLimitDecision(true);
        }

        // Step 5: Resolve OBO context and validate parameters
        const declaredParams = (activeRelease.definition && activeRelease.definition.params) || [];
        const releasePlan = getReleasePlan(apiId, environment, activeRelease);
        const oboContext = resolveOboContext({
          delegatedUser,
          callerParams: params,
          declaredParams,
          bindingAllowedFields: binding.allowedFields || []
        });
        verifiedActorId = oboContext.actorId;
        verifiedActorDepartment = oboContext.actorDepartment;
        verifiedActorRegion = oboContext.actorRegion;

        const agenticConfig = activeRelease.definition?.api?.agentic || {};
        const rowScope = agenticConfig.rowScope || null;
        const hasRowScope = Boolean(rowScope && (rowScope.departmentColumn || rowScope.regionColumn));
        const hasRequiredSystemParam = declaredParams.some(
          (p) => p && typeof p.source === "string" && p.source.toLowerCase() === "system" && Boolean(p.required)
        );
        const oboRequired = agenticConfig.oboRequired === true || hasRequiredSystemParam || hasRowScope;
        if (oboRequired && !delegatedUser) {
          throw new KernelError(
            CODES.SQLAPI_UNAUTHENTICATED,
            "Verified delegated user identity is required for this OBO-scoped API",
            { retry: false }
          );
        }
        if (rowScope?.departmentColumn && !oboContext.actorDepartment) {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, "Delegated user lacks required department scope", {
            scope: "department",
            retry: false
          });
        }
        if (rowScope?.regionColumn && !oboContext.actorRegion) {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, "Delegated user lacks required region scope", {
            scope: "region",
            retry: false
          });
        }

        const paramErrors: string[] = [];
        const cleanParams: Record<string, unknown> = {};

        // Definition-level errors (bad type/constraints/pattern/enum) must fail
        // even when an optional value is absent.
        const definitionErrors = releasePlan ? releasePlan.definitionErrors : validateParamDefinitions(declaredParams);
        if (definitionErrors.length > 0) {
          throw new KernelError(CODES.SQLAPI_PARAM_INVALID, definitionErrors.join(" "), {
            details: definitionErrors,
            retry: false
          });
        }

        for (const p of declaredParams) {
          const isSystemParam = typeof p.source === "string" && p.source.toLowerCase() === "system";
          const val = Object.prototype.hasOwnProperty.call(oboContext.params, p.name)
            ? oboContext.params[p.name]
            : undefined;
          if (isSystemParam && Boolean(p.required) && (val === undefined || val === null || val === "")) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              `Delegated user lacks required scope attribute for '${p.name}'`,
              { param: p.name, retry: false }
            );
          }
          const err = validateParamValue(p, val);
          if (err) {
            paramErrors.push(err);
          } else if (val !== undefined && val !== null && val !== "") {
            // Type-cast for clean parameter object
            const type = (p.type || "STRING").toUpperCase();
            if (type === "INTEGER") {
              cleanParams[p.name] = parseInt(String(val), 10);
            } else if (type === "NUMERIC" || type === "FLOAT") {
              cleanParams[p.name] = Number(val);
            } else if (type === "BOOLEAN") {
              cleanParams[p.name] = typeof val === "string" ? val.toLowerCase() === "true" : val === true;
            } else {
              cleanParams[p.name] = val;
            }
          }
        }

        // Reject undeclared caller params and reserved internal keyset params
        const declaredNames = releasePlan ? releasePlan.declaredNames : new Set(declaredParams.map((p) => p.name));
        for (const k of Object.keys(params || {})) {
          if (/^__ks_/i.test(k)) {
            throw new KernelError(
              CODES.SQLAPI_PARAM_INVALID,
              `Reserved internal pagination parameter '${k}' cannot be supplied by caller`,
              { param: k, retry: false }
            );
          }
          if (!declaredNames.has(k)) {
            paramErrors.push(`Unknown parameter: '${k}'`);
          }
        }

        if (paramErrors.length > 0) {
          throw new KernelError(CODES.SQLAPI_PARAM_INVALID, paramErrors.join(" "), {
            details: paramErrors,
            retry: false
          });
        }

        const paramHash = hmacParamHash(cleanParams, fixedParamHashKey || resolveParamHashKey());

        // Step 5b: Loop breaker (active only when agentSessionId is provided)
        const loopParamKey = cursor ? `${paramHash}:${cursor}` : paramHash;
        activeLoopBreaker.check({
          consumerId: consumer.consumerId,
          agentSessionId,
          apiId,
          paramHash: loopParamKey
        });

        // Step 6: Resolve fields permission (with deduplication - E5 and OBO narrowing)
        const releaseFields = (activeRelease.definition && activeRelease.definition.fields) || [];
        const releaseAllowedNames = releasePlan
          ? releasePlan.releaseAllowedNames
          : new Set(
              releaseFields
                .filter((f) => f.permission !== "Denied" && f.exposure !== "deny")
                .map((f) => f.name)
            );
        const bindingAllowedNames = new Set(oboContext.effectiveAllowedFields);

        const effectiveAllowed = new Set(
          [...releaseAllowedNames].filter((name) => bindingAllowedNames.has(name))
        );

        let fieldsToReturn: string[] = [];
        if (Array.isArray(requestedFields) && requestedFields.length > 0) {
          const uniqueRequested = [...new Set(requestedFields)];
          const denied = uniqueRequested.filter((f) => !effectiveAllowed.has(f));
          if (denied.length > 0) {
            throw new KernelError(CODES.SQLAPI_FIELD_DENIED, `Field '${denied[0]}' is denied by policy or access binding`, {
              fields: denied,
              retry: false
            });
          }
          fieldsToReturn = uniqueRequested;
        } else {
          fieldsToReturn = Array.from(effectiveAllowed);
        }

        const allNames = releasePlan ? releasePlan.allReleaseFieldNames : releaseFields.map((f) => f.name);
        const fieldsToReturnSet = new Set(fieldsToReturn);
        const omittedFields = allNames.filter((f) => !fieldsToReturnSet.has(f));

        // Step 7: Execute capability through ExecutorRegistry (capped by server limits per N7)
        const dsId = activeRelease.definition.api.dataSource || activeRelease.definition.api.source || "default";
        const serverDefaultMaxRows = config.limits?.defaultMaxRows ?? 100;
        const serverMaxMaxRows = config.limits?.maxMaxRows ?? 1000;
        const serverDefaultTimeoutMs = config.limits?.defaultTimeoutMs ?? 3000;
        const serverMaxTimeoutMs = config.limits?.maxTimeoutMs ?? 5000;

        const effectiveTimeoutMs = clampBoundedPositiveInt(
          activeRelease.definition.api.limits?.timeoutMs,
          serverDefaultTimeoutMs,
          1,
          serverMaxTimeoutMs
        );
        const effectiveMaxRows = clampBoundedPositiveInt(
          activeRelease.definition.api.limits?.maxRows,
          serverDefaultMaxRows,
          1,
          serverMaxMaxRows
        );

        if (mode !== "consume" && mode !== "dry-run") {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unsupported execution mode '${String(mode)}'`, {
            retry: false
          });
        }
        const effectiveMode: "consume" | "dry-run" = mode;
        const capabilityKind: CapabilityKind = releasePlan
          ? releasePlan.capabilityKind
          : resolveCapabilityKind(activeRelease.definition);
        const execMetadata: Record<string, unknown> = {};
        if (idempotencyKey !== null && idempotencyKey !== undefined) {
          execMetadata.idempotencyKey = idempotencyKey;
        }
        if (approvalTicketId !== null && approvalTicketId !== undefined) {
          execMetadata.approvalTicketId = approvalTicketId;
        }
        if (estimatedRows !== null && estimatedRows !== undefined) {
          execMetadata.estimatedRows = estimatedRows;
        }

        const dsRecord = typeof datasources?.get === "function" ? await datasources.get(dsId).catch(() => null) : null;
        const effectiveDialect = activeRelease.definition.api?.dialect || dsRecord?.dialect || "postgresql";
        const keysetConfig =
          capabilityKind === "sql-read"
            ? normalizeKeysetConfig(activeRelease.definition.api?.pagination, effectiveMaxRows)
            : null;
        let effectivePageSize = effectiveMaxRows;
        let keysetCursorValues: Array<string | number | boolean> | null = null;
        const releaseDefHash =
          typeof (activeRelease as unknown as { definitionHash?: unknown }).definitionHash === "string"
            ? ((activeRelease as unknown as { definitionHash?: string }).definitionHash as string)
            : null;
        const keysetHmacKey = fixedParamHashKey || resolveParamHashKey();

        if (keysetConfig) {
          if (pageSize !== null && pageSize !== undefined) {
            if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "pageSize must be a positive integer", {
                field: "pageSize",
                retry: false
              });
            }
            effectivePageSize = Math.min(pageSize, keysetConfig.maxPageSize, effectiveMaxRows);
          } else {
            effectivePageSize = Math.min(keysetConfig.defaultPageSize, keysetConfig.maxPageSize, effectiveMaxRows);
          }
          if (cursor !== null && cursor !== undefined && cursor !== "") {
            const decoded = decodeKeysetCursor(
              cursor,
              {
                apiId,
                environment,
                releaseNo: activeRelease.releaseNo,
                definitionHash: releaseDefHash,
                orderBy: keysetConfig.orderBy
              },
              keysetHmacKey
            );
            keysetCursorValues = decoded.values;
          }
        } else if (pageSize !== null && pageSize !== undefined) {
          if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1) {
            throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "pageSize must be a positive integer", {
              field: "pageSize",
              retry: false
            });
          }
        }

        const scopedSql =
          capabilityKind === "sql-read" && hasRowScope && activeRelease.definition.sql
            ? applyDeclarativeRowScope(activeRelease.definition.sql, rowScope, oboContext, cleanParams)
            : activeRelease.definition.sql;
        const effectiveSql =
          capabilityKind === "sql-read" && keysetConfig && scopedSql
            ? buildKeysetQuery(scopedSql, keysetConfig, keysetCursorValues, cleanParams, effectivePageSize)
            : scopedSql;
        const executeMaxRows = keysetConfig ? effectivePageSize : effectiveMaxRows;
        const queryResult = await registry.execute({
          kind: capabilityKind,
          mode: effectiveMode,
          apiId,
          environment,
          dataSourceId: dsId,
          sql: effectiveSql,
          dialect: effectiveDialect,
          params: cleanParams,
          timeoutMs: effectiveTimeoutMs,
          maxRows: executeMaxRows,
          requestId,
          traceId,
          definition: activeRelease.definition as unknown as Record<string, unknown>,
          ...(Object.keys(execMetadata).length > 0 ? { metadata: execMetadata } : {})
        });

        const rawRows = queryResult.rows || [];
        const isTruncated = Boolean(queryResult.truncated) || rawRows.length > executeMaxRows;
        const effectiveRows = rawRows.slice(0, executeMaxRows);

        // Step 8: Contract check: verify result columns against contract (E1)
        if (effectiveRows.length > 0) {
          const firstRow = effectiveRows[0];
          for (const f of fieldsToReturn) {
            if (!(f in firstRow)) {
              throw new KernelError(
                CODES.SQLAPI_CONTRACT_MISMATCH,
                `Query result is missing declared column '${f}' in contract`
              );
            }
          }
        }

        // Step 9: Project fields, apply field masking, and enforce payload byte budget
        const projectedRows = projectRows(effectiveRows, fieldsToReturn, null);

        const maskedRows = applyFieldMasking(projectedRows, releaseFields);

        const rawMaxResponseBytes =
          maxResponseBytes ??
          activeRelease.definition.api?.limits?.maxResponseBytes ??
          config.limits?.defaultMaxResponseBytes ??
          null;
        let effectiveMaxResponseBytes: number | null =
          typeof rawMaxResponseBytes === "number" && Number.isFinite(rawMaxResponseBytes) && rawMaxResponseBytes > 0
            ? rawMaxResponseBytes
            : null;
        if (
          effectiveMaxResponseBytes !== null &&
          typeof config.limits?.maxResponseBytes === "number" &&
          Number.isFinite(config.limits.maxResponseBytes) &&
          config.limits.maxResponseBytes > 0
        ) {
          effectiveMaxResponseBytes = Math.min(effectiveMaxResponseBytes, config.limits.maxResponseBytes);
        }

        const budgetResult = enforcePayloadBudget(maskedRows, {
          maxResponseBytes: effectiveMaxResponseBytes,
          cursor: keysetConfig ? undefined : (cursor ?? undefined)
        });
        const finalRows = budgetResult.rows;
        const finalTruncated = isTruncated || budgetResult.truncated;
        const resolvedNextCursor =
          keysetConfig && finalTruncated && finalRows.length > 0
            ? encodeKeysetCursor(
                {
                  apiId,
                  environment,
                  releaseNo: activeRelease.releaseNo,
                  definitionHash: releaseDefHash,
                  orderBy: keysetConfig.orderBy,
                  values: keysetConfig.orderBy.map((col) => effectiveRows[finalRows.length - 1]?.[col.column])
                },
                keysetHmacKey
              )
            : keysetConfig
              ? null
              : budgetResult.nextCursor;

        const durationMs = Date.now() - startTime;

        // Step 10: Record Invocation Record
        await store.invocations.create({
          traceId,
          consumerId: consumer.consumerId,
          consumerKind: consumer.consumerKind,
          bindingId: binding.id,
          apiId,
          releaseNo: activeRelease.releaseNo,
          environment,
          channel,
          paramHash,
          fieldsReturned: fieldsToReturn,
          rowCount: finalRows.length,
          truncated: finalTruncated,
          outcome: "OK",
          durationMs,
          requestId,
          ...(verifiedActorId !== null ? { delegatedUserId: verifiedActorId } : {}),
          ...(verifiedActorDepartment !== null ? { delegatedDepartment: verifiedActorDepartment } : {}),
          ...(verifiedActorRegion !== null ? { delegatedRegion: verifiedActorRegion } : {})
        });

        const impactSummary =
          queryResult.metadata &&
          typeof queryResult.metadata.impactSummary === "object" &&
          queryResult.metadata.impactSummary !== null
            ? (queryResult.metadata.impactSummary as Record<string, unknown>)
            : undefined;

        return {
          data: finalRows,
          meta: {
            api: apiId,
            release: activeRelease.releaseNo,
            rowCount: finalRows.length,
            truncated: finalTruncated,
            omittedFields,
            freshness: activeRelease.definition.api.freshness || "Replicated from primary",
            traceId,
            byteLength: budgetResult.byteLength,
            nextCursor: resolvedNextCursor,
            ...(keysetConfig
              ? { hasMore: finalTruncated, paginationMode: "keyset" as const, pageSize: effectivePageSize }
              : {}),
            ...(impactSummary ? { impactSummary } : {})
          }
        };
      } catch (err: unknown) {
        const durationMs = Date.now() - startTime;
        if (consumer) {
          // Record failed invocation from Step 2 onwards (E2)
          try {
            const errorCode =
              err && typeof err === "object" && "code" in err && typeof err.code === "string"
                ? err.code
                : "SQLAPI_EXECUTION_FAILED";
            await store.invocations.create({
              traceId,
              consumerId: consumer.consumerId,
              consumerKind: consumer.consumerKind,
              bindingId: binding ? binding.id : null,
              apiId: apiId || null,
              releaseNo: activeRelease ? activeRelease.releaseNo : null,
              environment,
              channel,
              paramHash: hmacParamHash(params, resolveParamHashKey()),
              fieldsReturned: [],
              rowCount: 0,
              truncated: false,
              outcome: errorCode,
              errorCategory: classifyErrorCategory(errorCode),
              durationMs,
              requestId,
              ...(verifiedActorId !== null ? { delegatedUserId: verifiedActorId } : {}),
              ...(verifiedActorDepartment !== null ? { delegatedDepartment: verifiedActorDepartment } : {}),
              ...(verifiedActorRegion !== null ? { delegatedRegion: verifiedActorRegion } : {})
            });
          } catch (auditErr) {
            console.error("Failed to write invocation record:", auditErr);
          }
        }
        if (err instanceof KernelError) {
          err.traceId = traceId;
          throw err;
        }
        const masked = new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Query execution failed");
        masked.traceId = traceId;
        throw masked;
      }
    },

    async executeDebug({
      actor,
      apiId,
      definition = null,
      params = {},
      requestedFields = null,
      maxRows = null,
      timeoutMs = null,
      environment = undefined,
      requestId = null
    }: ExecuteDebugInput): Promise<ExecuteDebugResult> {
      let def: ApiDefinition | null = definition || null;
      if (!def && store?.candidates && store?.releases) {
        const candidates = await store.candidates.list({ apiId });
        const openCand = [...candidates]
          .reverse()
          .find((c) => ["Proposed", "Ready", "AwaitingApproval"].includes(c.state));
        if (openCand && openCand.definition) {
          def = openCand.definition;
        } else {
          const rel = await store.releases.getActive(apiId, environment || "prod");
          if (rel && rel.definition) {
            def = rel.definition;
          }
        }
      }
      if (!def) {
        throw new KernelError(
          CODES.SQLAPI_NOT_FOUND,
          `No candidate or active release definition found for API '${apiId}'`
        );
      }

      const dsId = def.api?.dataSource || def.api?.source || "default";
      const dsRecord = typeof datasources?.get === "function" ? await datasources.get(dsId).catch(() => null) : null;
      const dialect = def.api?.dialect || dsRecord?.dialect || "postgresql";
      const effectiveEnvironment = (environment || def.api?.environment || "prod") as EnvironmentName;

      const capabilityKind = resolveCapabilityKind(def);

      if (capabilityKind === "sql-read" || (capabilityKind === "python-transform" && typeof def.sql === "string" && def.sql.trim() !== "")) {
        // Static SQL analysis: read-only check
        const analysis = analyzeSql(def.sql || "", { dialect, operation: def.api?.operation || "SELECT" });
        if (!analysis.isValid || !analysis.isReadOnly) {
          throw new KernelError(
            CODES.SQLAPI_SQL_REJECTED,
            "Debug SQL must be a valid read-only query without write side-effects"
          );
        }
      }

      // Server-side limits: respect config.limits (N7)
      const serverDebugMaxRows = Math.min(config.limits?.defaultMaxRows ?? 100, config.limits?.maxMaxRows ?? 100);
      const serverDebugTimeoutMs = Math.min(config.limits?.defaultTimeoutMs ?? 3000, config.limits?.maxTimeoutMs ?? 5000);
      const effectiveMaxRows = clampBoundedPositiveInt(maxRows, serverDebugMaxRows, 1, serverDebugMaxRows);
      const effectiveTimeoutMs = clampBoundedPositiveInt(timeoutMs, serverDebugTimeoutMs, 10, serverDebugTimeoutMs);

      // Field permissions
      const declaredFields = def.fields || [];
      const deniedFieldNames = new Set(declaredFields.filter((f) => f.permission === "Denied").map((f) => f.name));

      const requestedFieldNames = requestedFields
        ? Array.isArray(requestedFields)
          ? requestedFields
          : [requestedFields]
        : null;
      if (requestedFieldNames) {
        for (const fn of requestedFieldNames) {
          if (deniedFieldNames.has(fn)) {
            throw new KernelError(CODES.SQLAPI_FIELD_DENIED, `Field '${fn}' is denied for debug execution`, {
              field: fn
            });
          }
        }
      }

      const safeParams = params || {};
      const startTime = Date.now();
      const execRes = await registry.execute({
        kind: capabilityKind,
        mode: "debug",
        apiId,
        environment: effectiveEnvironment,
        dataSourceId: dsId,
        sql: def.sql,
        dialect,
        params: safeParams,
        timeoutMs: effectiveTimeoutMs,
        maxRows: effectiveMaxRows,
        requestId,
        definition: def as unknown as Record<string, unknown>
      });
      const durationMs = Date.now() - startTime;

      // Filter denied fields out of rows
      const filteredRows = projectRows(execRes.rows || [], null, deniedFieldNames);

      const omittedFields = Array.from(deniedFieldNames);

      // Invocation and audit share one transaction, and the parameter hash
      // uses the instance-resolved key instead of the global default.
      await withTransaction(store, async () => {
        await store.invocations.create({
          apiId,
          channel: "debug",
          paramHash: hmacParamHash(safeParams, resolveParamHashKey()),
          fieldsReturned: Object.keys(filteredRows[0] || {}),
          rowCount: filteredRows.length,
          truncated: Boolean(execRes.truncated),
          outcome: "OK",
          durationMs,
          actorId: actor?.id || actor?.actorId || null,
          ...(requestId ? { requestId } : {})
        });

        await recordAudit(store, actor, "api.debug", "api", apiId, `Executed debug query on API ${apiId}`, {
          rowCount: filteredRows.length
        });
      });

      return {
        status: "200 OK",
        rows: String(filteredRows.length),
        resultRows: filteredRows,
        omittedFields,
        durationMs
      };
    }
  };
}

module.exports = { createExecutionService, hmacParamHash, validateParamValue };
