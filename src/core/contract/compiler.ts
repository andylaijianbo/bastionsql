import type {
  AgentRemediation,
  CapabilityBackendMetadata,
  CapabilityFieldSpec,
  CapabilityIR,
  CapabilityKind,
  CapabilityLimits,
  CapabilityParamSpec,
  CompileCapabilityOptions,
  EnvironmentName,
  FieldExposurePolicy,
  ParamSource,
  ReleaseDefinitionInput,
  ReleaseFieldInput,
  ReleaseInput,
  ReleaseParamInput,
  ReleaseRecordInput,
  SideEffectLevel
} from "./types.ts";

const VALID_KINDS: ReadonlySet<string> = new Set([
  "sql-read",
  "sql-write",
  "http-upstream",
  "python-transform"
]);

const VALID_SIDE_EFFECTS: ReadonlySet<string> = new Set(["read", "dry-run-write", "write"]);

const VALID_ENVIRONMENTS: ReadonlySet<string> = new Set(["dev", "test", "prod"]);

const WRITE_OPERATIONS: ReadonlySet<string> = new Set(["INSERT", "UPDATE", "DELETE"]);
const IR_RELEASE_CACHE = new WeakMap<object, Map<string, CapabilityIR>>();

function extractDefinition(release: ReleaseInput | null | undefined): {
  record: ReleaseRecordInput;
  definition: ReleaseDefinitionInput;
} {
  if (!release || typeof release !== "object") {
    return { record: {}, definition: {} };
  }
  if ("definition" in release && release.definition && typeof release.definition === "object") {
    return { record: release, definition: release.definition };
  }
  return { record: {}, definition: release as ReleaseDefinitionInput };
}

function normalizeEnvironment(raw: unknown): EnvironmentName {
  if (raw === undefined || raw === null || raw === "") {
    return "prod";
  }
  const value = String(raw).trim();
  if (!VALID_ENVIRONMENTS.has(value)) {
    throw new Error(`Unsupported environment '${value}'; expected dev, test, or prod`);
  }
  return value as EnvironmentName;
}

function normalizeRoutePath(rawPath: string | undefined): string {
  const trimmed = typeof rawPath === "string" && rawPath.trim() ? rawPath.trim() : "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash
    .split("/")
    .map((segment) => {
      const colonMatch = /^:([A-Za-z_][A-Za-z0-9_]*)$/.exec(segment);
      return colonMatch ? `{${colonMatch[1]}}` : segment;
    })
    .join("/");
}

function extractPathParamNames(routePath: string): Set<string> {
  const names = new Set<string>();
  for (const segment of routePath.split("/")) {
    const match = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(segment);
    if (match) {
      names.add(match[1]);
    }
  }
  return names;
}

function normalizeKind(rawKind: unknown, operation: string): CapabilityKind {
  if (typeof rawKind === "string" && VALID_KINDS.has(rawKind)) {
    return rawKind as CapabilityKind;
  }
  if (WRITE_OPERATIONS.has(operation)) {
    return "sql-write";
  }
  return "sql-read";
}

function normalizeSideEffect(rawSideEffect: unknown, kind: CapabilityKind, dryRun: boolean): SideEffectLevel {
  if (typeof rawSideEffect === "string" && VALID_SIDE_EFFECTS.has(rawSideEffect)) {
    return rawSideEffect as SideEffectLevel;
  }
  if (kind === "sql-write") {
    return dryRun ? "dry-run-write" : "write";
  }
  return "read";
}

function normalizeParamSource(
  rawSource: unknown,
  paramName: string,
  pathParamNames: Set<string>,
  method: string
): ParamSource {
  if (typeof rawSource === "string") {
    const lower = rawSource.trim().toLowerCase();
    if (lower === "path" || lower === "query" || lower === "body") {
      return lower;
    }
  }
  if (pathParamNames.has(paramName)) {
    return "path";
  }
  if (method === "GET" || method === "HEAD") {
    return "query";
  }
  return "body";
}

function normalizeParam(
  raw: ReleaseParamInput,
  pathParamNames: Set<string>,
  method: string
): CapabilityParamSpec {
  const name = String(raw.name);
  const source = normalizeParamSource(raw.source, name, pathParamNames, method);
  const spec: CapabilityParamSpec = {
    name,
    type: String(raw.type || "STRING").trim().toUpperCase(),
    required: source === "path" ? true : Boolean(raw.required),
    source,
    description: typeof raw.description === "string" && raw.description.length > 0 ? raw.description : name
  };
  if (Array.isArray(raw.enum)) {
    spec.enum = raw.enum.slice();
  }
  if (raw.min !== undefined) {
    spec.min = Number(raw.min);
  }
  if (raw.max !== undefined) {
    spec.max = Number(raw.max);
  }
  if (raw.maxLength !== undefined) {
    spec.maxLength = Number(raw.maxLength);
  }
  if (typeof raw.pattern === "string" && raw.pattern.length > 0) {
    spec.pattern = raw.pattern;
  }
  return spec;
}

function normalizeFieldExposure(raw: ReleaseFieldInput): FieldExposurePolicy {
  if (raw.exposure === "allow" || raw.exposure === "mask" || raw.exposure === "deny") {
    return raw.exposure;
  }
  const permission = typeof raw.permission === "string" ? raw.permission.trim().toLowerCase() : "";
  if (permission === "allowed" || permission === "allow") return "allow";
  if (permission === "masked" || permission === "mask") return "mask";
  if (permission === "denied" || permission === "deny") return "deny";
  return "deny";
}

function normalizeField(raw: ReleaseFieldInput): CapabilityFieldSpec {
  const spec: CapabilityFieldSpec = {
    name: String(raw.name),
    type: String(raw.type || "STRING").trim().toUpperCase(),
    exposure: normalizeFieldExposure(raw)
  };
  if (raw.sensitive === true) {
    spec.sensitive = true;
  }
  if (typeof raw.description === "string" && raw.description.trim().length > 0) {
    spec.description = raw.description.trim();
  }
  return spec;
}

function normalizeLimits(
  rawLimits: { timeoutMs?: number | string; maxRows?: number | string } | undefined,
  optionLimits: CompileCapabilityOptions["limits"]
): CapabilityLimits {
  const defaultTimeoutMs = optionLimits?.defaultTimeoutMs ?? 3000;
  const defaultMaxRows = optionLimits?.defaultMaxRows ?? 1000;
  const parsedTimeout = rawLimits?.timeoutMs !== undefined ? Number(rawLimits.timeoutMs) : NaN;
  const parsedMaxRows = rawLimits?.maxRows !== undefined ? Number(rawLimits.maxRows) : NaN;
  const baseTimeout = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : defaultTimeoutMs;
  const baseMaxRows = Number.isFinite(parsedMaxRows) && parsedMaxRows > 0 ? parsedMaxRows : defaultMaxRows;

  return {
    timeoutMs:
      optionLimits?.maxTimeoutMs !== undefined ? Math.min(baseTimeout, optionLimits.maxTimeoutMs) : baseTimeout,
    maxRows: optionLimits?.maxMaxRows !== undefined ? Math.min(baseMaxRows, optionLimits.maxMaxRows) : baseMaxRows
  };
}

function normalizeRemediation(
  ...candidates: Array<AgentRemediation[] | undefined>
): AgentRemediation[] | undefined {
  for (const list of candidates) {
    if (Array.isArray(list) && list.length > 0) {
      return list.map((item) => ({ ...item }));
    }
  }
  return undefined;
}

function compileCapabilityIR(
  apiId: string,
  release: ReleaseInput,
  options: CompileCapabilityOptions = {}
): CapabilityIR {
  if (typeof apiId !== "string" || apiId.trim().length === 0) {
    throw new Error("apiId must be a non-empty string");
  }
  const normalizedApiId = apiId.trim();
  const canCache =
    release !== null &&
    typeof release === "object" &&
    options.environment === undefined &&
    options.limits === undefined &&
    options.remediation === undefined;
  if (canCache) {
    const byApi = IR_RELEASE_CACHE.get(release as object);
    const hit = byApi?.get(normalizedApiId);
    if (hit) return hit;
  }
  const toolName = normalizedApiId.replace(/-/g, "_");
  const { record, definition } = extractDefinition(release);
  const api = definition.api || {};

  const method = String(api.method || "GET").trim().toUpperCase();
  const path = normalizeRoutePath(api.path);
  const pathParamNames = extractPathParamNames(path);

  const operation = String(api.operation || "SELECT").trim().toUpperCase();
  const kind = normalizeKind(api.kind, operation);
  const sideEffect = normalizeSideEffect(api.sideEffect, kind, Boolean(api.dryRun));
  const environment = normalizeEnvironment(options.environment ?? record.environment ?? api.environment);

  const rawParams = Array.isArray(definition.params) ? definition.params : [];
  const rawFields = Array.isArray(definition.fields) ? definition.fields : [];

  const freshness =
    typeof api.freshness === "string" && api.freshness.trim().length > 0 ? api.freshness.trim() : null;

  const backend: CapabilityBackendMetadata =
    kind === "sql-read"
      ? {
          kind: "sql-read",
          dataSource: String(api.dataSource || api.source || "default"),
          operation,
          sql: String(definition.sql || ""),
          ...(typeof api.schema === "string" && api.schema.trim() ? { schema: api.schema.trim() } : {})
        }
      : {
          kind,
          dataSource: String(api.dataSource || api.source || "default"),
          operation,
          sql: String(definition.sql || "")
        };

  const remediation = normalizeRemediation(options.remediation, api.remediation, definition.remediation);

  const ir: CapabilityIR = {
    apiId: normalizedApiId,
    toolName,
    name: typeof api.name === "string" && api.name.trim() ? api.name.trim() : normalizedApiId,
    description: typeof api.description === "string" ? api.description : "",
    kind,
    sideEffect,
    environment,
    releaseNo: typeof record.releaseNo === "number" ? record.releaseNo : null,
    definitionHash: typeof record.definitionHash === "string" ? record.definitionHash : null,
    route: { method, path },
    params: rawParams
      .filter((p) => !(p && typeof p.source === "string" && p.source.trim().toLowerCase() === "system"))
      .map((p) => normalizeParam(p, pathParamNames, method)),
    fields: rawFields.map((f) => normalizeField(f)),
    freshness,
    limits: normalizeLimits(api.limits, options.limits),
    backend
  };

  if (remediation) {
    ir.remediation = remediation;
  }

  if (canCache) {
    let byApi = IR_RELEASE_CACHE.get(release as object);
    if (!byApi) {
      byApi = new Map();
      IR_RELEASE_CACHE.set(release as object, byApi);
    }
    byApi.set(normalizedApiId, ir);
  }

  return ir;
}

module.exports = { compileCapabilityIR };
