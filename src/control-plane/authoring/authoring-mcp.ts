"use strict";

import type { EnvironmentName } from "../../data-plane/executors/index.ts";
import type { AuthorizationDecision, AuthorizationResource } from "../../server/authorization/index.ts";
import type {
  AuthoringActor,
  AuthoringHandleMessageInput,
  AuthoringIdentityPort,
  AuthoringMcpService,
  AuthoringMcpServiceDeps,
  AuthoringMcpToolDefinition,
  DatasourceSummary,
  IntrospectDatasourceSchemaInput,
  JsonRpcResponse,
  SchemaIntrospectionResult,
  ValidateDefinitionResult
} from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { analyzeSql, validateConsumptionSql } = require("../../kernel/sql") as {
  analyzeSql: (sql: string, options?: { dialect?: string; operation?: string }) => Record<string, unknown>;
  validateConsumptionSql: (
    sql: string,
    options?: {
      dialect?: string;
      operation?: string;
      params?: Array<Record<string, unknown>>;
      fields?: Array<Record<string, unknown>>;
    }
  ) => { valid: boolean; errors: string[]; analysis: Record<string, unknown> | null };
};
const { validateParamDefinitions } = require("../../kernel/param-schema") as {
  validateParamDefinitions: (params: unknown) => string[];
};
const { evaluateRisk } = require("../../kernel/risk") as {
  evaluateRisk: (
    candidate: Record<string, unknown>,
    activeRelease: Record<string, unknown> | null,
    options?: { bindings?: Array<Record<string, unknown>> }
  ) => {
    outcome: string;
    approverRoles: string[];
    matchedRules: Array<Record<string, unknown>>;
  };
};
const { authorize } = require("../../server/authorization") as {
  authorize: (
    actor: AuthoringActor | null | undefined,
    action: string,
    resource?: AuthorizationResource
  ) => AuthorizationDecision;
};
const { introspectDatasourceSchema } = require("./schema-introspection.ts") as {
  introspectDatasourceSchema: (input: IntrospectDatasourceSchemaInput) => Promise<SchemaIntrospectionResult>;
};

const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SESSION_BASED_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const MODERN_PROTOCOL_VERSIONS = new Set(["2026-07-28"]);
const SERVER_INFO = Object.freeze({ name: "dataapi-studio-authoring-mcp", version: "1.0.0" });
const ENVIRONMENTS = new Set(["dev", "test", "prod"]);

const FORBIDDEN_LIFECYCLE_TOOL_PATTERN = /^(?:author_)?(?:approve|activate|rollback|request[_-]changes|candidate[_-]approve|candidate[_-]activate|release[_-]rollback)$/i;

const AUTHORING_TOOLS: ReadonlyArray<AuthoringMcpToolDefinition> = Object.freeze([
  {
    name: "author_list_datasources",
    description: "List registered datasources with non-secret metadata (id, name, dialect, environment, status).",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string", enum: ["dev", "test", "prod"], description: "Optional environment filter." }
      },
      additionalProperties: false
    }
  },
  {
    name: "author_inspect_schema",
    description: "Inspect read-only table and column metadata of a registered datasource.",
    inputSchema: {
      type: "object",
      properties: {
        dataSourceId: { type: "string", description: "Registered datasource identifier." },
        schema: { type: "string", description: "Optional schema name filter." },
        table: { type: "string", description: "Optional table name filter." }
      },
      required: ["dataSourceId"],
      additionalProperties: false
    }
  },
  {
    name: "author_validate_definition",
    description: "Validate an API definition ({ api, sql, params, fields }) statically without mutating server state.",
    inputSchema: {
      type: "object",
      properties: {
        apiId: { type: "string", description: "Optional existing API ID to evaluate against its active release." },
        api: { type: "object", description: "API metadata (name, method, path, dataSource, operation, limits)." },
        sql: { type: "string", description: "Read-only SQL statement." },
        params: { type: "array", description: "Declared parameter definitions." },
        fields: { type: "array", description: "Declared output field contracts." },
        definition: { type: "object", description: "Optional wrapped definition object { api, sql, params, fields }." }
      },
      additionalProperties: false
    }
  },
  {
    name: "author_debug_api",
    description: "Execute a governed read-only debug run for an existing API in the caller's authorized scope.",
    inputSchema: {
      type: "object",
      properties: {
        apiId: { type: "string", description: "Existing API identifier." },
        params: { type: "object", description: "Parameter values for the debug query." },
        requestedFields: { type: "array", items: { type: "string" }, description: "Optional subset of fields." },
        maxRows: { type: "integer", minimum: 1, description: "Optional row limit capped by server bounds." },
        timeoutMs: { type: "integer", minimum: 10, description: "Optional timeout in ms capped by server bounds." },
        environment: { type: "string", enum: ["dev", "test", "prod"], description: "Target environment." }
      },
      required: ["apiId"],
      additionalProperties: false
    }
  },
  {
    name: "author_propose_candidate",
    description: "Propose a new release candidate for an API in the caller's team (never approves or activates).",
    inputSchema: {
      type: "object",
      properties: {
        apiId: { type: "string", description: "Target API identifier." },
        definition: { type: "object", description: "Full API definition { api, sql, params, fields }." }
      },
      required: ["apiId", "definition"],
      additionalProperties: false
    }
  },
  {
    name: "author_get_candidate_impact",
    description: "Compute change-impact analysis for a visible candidate without mutating state.",
    inputSchema: {
      type: "object",
      properties: {
        candidateId: { type: "string", description: "Candidate identifier." }
      },
      required: ["candidateId"],
      additionalProperties: false
    }
  }
]);

const AUTHORING_TOOL_NAMES: ReadonlyArray<string> = Object.freeze(AUTHORING_TOOLS.map((t) => t.name));

function negotiateProtocolVersion(requested: string | null | undefined): {
  protocolVersion: string;
  supported: boolean;
} {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return { protocolVersion: requested, supported: true };
  }
  return { protocolVersion: LATEST_PROTOCOL_VERSION, supported: false };
}

function usesSessionTransport(protocolVersion: string | null | undefined): boolean {
  return typeof protocolVersion === "string" && SESSION_BASED_VERSIONS.has(protocolVersion);
}

function usesModernTransport(protocolVersion: string | null | undefined): boolean {
  return typeof protocolVersion === "string" && MODERN_PROTOCOL_VERSIONS.has(protocolVersion);
}

function buildAuthoringDiscoverResult(): Record<string, unknown> {
  return {
    resultType: "complete",
    ttlMs: 0,
    cacheScope: "private",
    supportedVersions: SUPPORTED_PROTOCOL_VERSIONS.slice(),
    capabilities: { tools: { listChanged: false } },
    instructions:
      "Author and validate governed data APIs via MCP. Governance transitions (approve, activate, rollback) are intentionally excluded.",
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: SERVER_INFO.name, version: SERVER_INFO.version }
    }
  };
}

function isConsumerActorShape(actor: unknown): boolean {
  if (!actor || typeof actor !== "object") return false;
  const candidate = actor as Record<string, unknown>;
  return Boolean(
    candidate.consumerId ||
      candidate.consumerKind ||
      candidate.credentialId ||
      candidate.kind === "consumer"
  );
}

async function resolveAuthorActor(
  identity: AuthoringIdentityPort | null | undefined,
  {
    credentialToken,
    actor,
    ip
  }: {
    credentialToken?: string | null;
    actor?: AuthoringActor | null;
    ip?: string | null;
  }
): Promise<AuthoringActor> {
  if (credentialToken !== undefined && credentialToken !== null && credentialToken !== "") {
    if (typeof credentialToken !== "string") {
      throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Invalid author credential format", { retry: false });
    }
    if (credentialToken.startsWith("dapi_")) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        "Consumer credentials (dapi_) are not permitted on the authoring MCP service",
        { retry: false }
      );
    }
    const authFn =
      identity && typeof identity.authenticateAuthorToken === "function"
        ? identity.authenticateAuthorToken.bind(identity)
        : identity && typeof identity.authenticateAuthor === "function"
          ? identity.authenticateAuthor.bind(identity)
          : null;
    if (!authFn) {
      throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Author token authentication is not configured", {
        retry: false
      });
    }
    const resolved = await authFn(credentialToken, { ip: ip ?? null });
    if (!resolved || isConsumerActorShape(resolved)) {
      throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid author credential", { retry: false });
    }
    const actorId = resolved.id || resolved.actorId || null;
    if (!actorId || !Array.isArray(resolved.roles) || resolved.roles.length === 0) {
      throw new KernelError(CODES.SQLAPI_FORBIDDEN, "Authenticated author has no assigned roles", { retry: false });
    }
    return {
      ...resolved,
      id: String(actorId),
      roles: resolved.roles.slice(),
      team: resolved.team || null
    };
  }

  if (actor && typeof actor === "object") {
    if (isConsumerActorShape(actor)) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        "Consumer identities are not permitted on the authoring MCP service",
        { retry: false }
      );
    }
    const actorId = actor.id || actor.actorId || null;
    if (!actorId || typeof actorId !== "string") {
      throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Verified author actor requires a valid id", {
        retry: false
      });
    }
    if (!Array.isArray(actor.roles) || actor.roles.length === 0) {
      throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Author '${actorId}' has no roles`, { retry: false });
    }
    return {
      ...actor,
      id: actorId,
      roles: actor.roles.slice(),
      team: actor.team || null
    };
  }

  throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Authoring MCP requires an author credential or verified actor", {
    retry: false
  });
}

function requireAuthorization(
  actor: AuthoringActor,
  action: string,
  resource: AuthorizationResource = {}
): AuthorizationDecision {
  const decision = authorize(actor, action, resource);
  if (!decision.allowed) {
    throw new KernelError(
      CODES.SQLAPI_FORBIDDEN,
      `Actor '${actor.id}' is not authorized for '${action}' (${decision.reason})`,
      { retry: false, reason: decision.reason }
    );
  }
  return decision;
}

function canSeeTool(actor: AuthoringActor | null | undefined, toolName: string): boolean {
  if (!actor) return false;
  if (toolName === "author_get_candidate_impact") {
    const teamProbe = actor.team || "__probe__";
    return (
      authorize(actor, "candidate.propose", { team: teamProbe }).allowed ||
      authorize(actor, "candidate.review", { team: teamProbe }).allowed
    );
  }
  if (toolName === "author_debug_api") {
    return authorize(actor, "api.debug", { team: actor.team || "__probe__" }).allowed;
  }
  return authorize(actor, "candidate.propose", { team: actor.team || "__probe__" }).allowed;
}

function toSafeDatasourceSummary(ds: Record<string, unknown>): DatasourceSummary {
  return {
    id: String(ds.id || ""),
    name: String(ds.name || ds.id || ""),
    dialect: typeof ds.dialect === "string" && ds.dialect ? ds.dialect : "postgresql",
    environment: typeof ds.environment === "string" && ds.environment ? ds.environment : "prod",
    status: typeof ds.status === "string" && ds.status ? ds.status : "unknown"
  };
}

function resolveEffectiveProtocolVersion(
  protocolVersion: string | null | undefined,
  params: Record<string, unknown> | null | undefined
): string | null {
  if (typeof protocolVersion === "string" && protocolVersion) return protocolVersion;
  const meta = params && typeof params._meta === "object" && params._meta !== null
    ? (params._meta as Record<string, unknown>)
    : null;
  if (meta) {
    const namespaced = meta["io.modelcontextprotocol/protocolVersion"];
    if (typeof namespaced === "string" && namespaced) return namespaced;
    if (typeof meta.protocolVersion === "string" && meta.protocolVersion) return meta.protocolVersion;
  }
  return null;
}

function createAuthoringMcpService({
  store,
  identity,
  publication,
  execution,
  datasources,
  config = {}
}: AuthoringMcpServiceDeps): AuthoringMcpService {
  async function handleListDatasources(actor: AuthoringActor, args: Record<string, unknown>): Promise<unknown> {
    requireAuthorization(actor, "candidate.propose", { team: actor.team || null });
    const envFilter = args.environment;
    if (envFilter !== undefined && envFilter !== null && envFilter !== "") {
      if (typeof envFilter !== "string" || !ENVIRONMENTS.has(envFilter)) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `environment must be one of: ${Array.from(ENVIRONMENTS).join(", ")}`
        );
      }
    }
    const all = await datasources.list();
    const visible = (Array.isArray(all) ? all : []).filter((ds) => {
      if (!ds || typeof ds !== "object") return false;
      const dsEnv = typeof ds.environment === "string" && ds.environment ? ds.environment : "prod";
      if (envFilter && dsEnv !== envFilter) return false;
      const dsTeam =
        typeof ds.ownerTeam === "string"
          ? ds.ownerTeam
          : typeof ds.team === "string"
            ? ds.team
            : null;
      if (dsTeam) {
        return authorize(actor, "candidate.propose", { team: dsTeam }).allowed;
      }
      return true;
    });
    return {
      datasources: visible.map(toSafeDatasourceSummary)
    };
  }

  async function handleInspectSchema(actor: AuthoringActor, args: Record<string, unknown>): Promise<unknown> {
    requireAuthorization(actor, "candidate.propose", { team: actor.team || null });
    const dataSourceId = typeof args.dataSourceId === "string" ? args.dataSourceId.trim() : "";
    if (!dataSourceId) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "dataSourceId is required");
    }
    const ds = await datasources.get(dataSourceId);
    if (!ds) {
      throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${dataSourceId}' not found`);
    }
    const dsTeam =
      typeof ds.ownerTeam === "string" ? ds.ownerTeam : typeof ds.team === "string" ? ds.team : null;
    if (dsTeam) {
      requireAuthorization(actor, "candidate.propose", { team: dsTeam });
    }
    const schema = typeof args.schema === "string" ? args.schema : args.schema === null ? null : undefined;
    const table = typeof args.table === "string" ? args.table : args.table === null ? null : undefined;
    return introspectDatasourceSchema({ store, datasources, dataSourceId, schema, table });
  }

  async function handleValidateDefinition(
    actor: AuthoringActor,
    args: Record<string, unknown>
  ): Promise<ValidateDefinitionResult> {
    const def =
      args.definition && typeof args.definition === "object" && !Array.isArray(args.definition)
        ? (args.definition as Record<string, unknown>)
        : args;
    const api =
      def.api && typeof def.api === "object" && !Array.isArray(def.api)
        ? (def.api as Record<string, unknown>)
        : {};
    const sql = typeof def.sql === "string" ? def.sql : "";
    const paramsInput = def.params !== undefined ? def.params : [];
    const fieldsInput = Array.isArray(def.fields) ? (def.fields as Array<Record<string, unknown>>) : [];

    const apiId =
      typeof args.apiId === "string" && args.apiId.trim()
        ? args.apiId.trim()
        : typeof api.id === "string" && api.id.trim()
          ? api.id.trim()
          : null;

    const existingApi = apiId && store?.apis ? await store.apis.get(apiId) : null;
    const resourceTeam = existingApi ? existingApi.ownerTeam || null : actor.team || null;
    requireAuthorization(actor, "candidate.propose", { team: resourceTeam });

    let dialect = typeof api.dialect === "string" && api.dialect ? api.dialect : "";
    if (!dialect && typeof api.dataSource === "string" && api.dataSource && datasources) {
      const ds = await datasources.get(api.dataSource);
      if (ds && typeof ds.dialect === "string" && ds.dialect) {
        dialect = ds.dialect;
      }
    }
    if (!dialect) dialect = "postgresql";
    const operation = typeof api.operation === "string" && api.operation ? api.operation : "SELECT";

    const analysis = analyzeSql(sql, { dialect, operation });
    const sqlValidation = validateConsumptionSql(sql, {
      dialect,
      operation,
      params: Array.isArray(paramsInput) ? (paramsInput as Array<Record<string, unknown>>) : [],
      fields: fieldsInput
    });
    const paramErrors = validateParamDefinitions(paramsInput);

    const environment =
      typeof api.environment === "string" && api.environment
        ? api.environment
        : config.environment || "prod";
    const activeRelease =
      existingApi && store?.releases && apiId ? await store.releases.getActive(apiId, environment) : null;
    const bindings = existingApi && store?.bindings && apiId ? await store.bindings.list({ apiId }) : [];

    const risk = evaluateRisk(
      {
        api,
        fields: fieldsInput,
        params: Array.isArray(paramsInput) ? paramsInput : [],
        analysis
      },
      activeRelease || null,
      { bindings: Array.isArray(bindings) ? bindings : [] }
    );

    const errors = Array.from(new Set([...(sqlValidation.errors || []), ...paramErrors]));
    const isSqlValid = Boolean(analysis && analysis.isValid === true);
    const valid = errors.length === 0 && isSqlValid && risk.outcome !== "Block";

    return {
      valid,
      errors,
      sqlErrors: sqlValidation.errors || [],
      paramErrors,
      analysis: sqlValidation.analysis || analysis,
      risk
    };
  }

  async function handleDebugApi(actor: AuthoringActor, args: Record<string, unknown>): Promise<unknown> {
    const apiId = typeof args.apiId === "string" ? args.apiId.trim() : "";
    if (!apiId) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "apiId is required");
    }
    if (args.sql !== undefined || args.dataSource !== undefined || args.definition !== undefined) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "Debug SQL, dataSource, and definition cannot be overridden; they are loaded from the registered API"
      );
    }

    const api = await store.apis.get(apiId);
    if (!api) {
      throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
    }
    requireAuthorization(actor, "api.debug", { team: api.ownerTeam || null });

    const requestedFields = Array.isArray(args.requestedFields)
      ? (args.requestedFields as string[])
      : Array.isArray(args.fields)
        ? (args.fields as string[])
        : null;

    return execution.executeDebug({
      actor,
      apiId,
      params:
        args.params && typeof args.params === "object" && !Array.isArray(args.params)
          ? (args.params as Record<string, unknown>)
          : {},
      requestedFields,
      maxRows: args.maxRows as number | string | null | undefined,
      timeoutMs: args.timeoutMs as number | string | null | undefined,
      environment: (args.environment as EnvironmentName | undefined) || config.environment
    });
  }

  async function handleProposeCandidate(actor: AuthoringActor, args: Record<string, unknown>): Promise<unknown> {
    const apiId = typeof args.apiId === "string" ? args.apiId.trim() : "";
    if (!apiId) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "apiId is required");
    }
    if (!args.definition || typeof args.definition !== "object" || Array.isArray(args.definition)) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "definition object is required");
    }
    const definition = args.definition as Record<string, unknown>;
    const existingApi = await store.apis.get(apiId);
    if (existingApi) {
      requireAuthorization(actor, "candidate.propose", { team: existingApi.ownerTeam || null });
    } else {
      const apiMeta =
        definition.api && typeof definition.api === "object" ? (definition.api as Record<string, unknown>) : {};
      const declaredOwner = typeof apiMeta.owner === "string" && apiMeta.owner ? apiMeta.owner : null;
      const targetTeam = declaredOwner || actor.team || null;
      requireAuthorization(actor, "candidate.propose", { team: targetTeam });
    }

    return publication.propose({
      apiId,
      definition,
      proposedBy: { id: actor.id, roles: actor.roles, team: actor.team || null },
      proposedVia: "authoring_mcp",
      actor
    });
  }

  async function handleGetCandidateImpact(actor: AuthoringActor, args: Record<string, unknown>): Promise<unknown> {
    const candidateId = typeof args.candidateId === "string" ? args.candidateId.trim() : "";
    if (!candidateId) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "candidateId is required");
    }
    const candidate = await store.candidates.get(candidateId);
    if (!candidate) {
      throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
    }
    const api = await store.apis.get(candidate.apiId);
    const resource: AuthorizationResource = { team: (api && api.ownerTeam) || null };
    const proposeDecision = authorize(actor, "candidate.propose", resource);
    const reviewDecision = authorize(actor, "candidate.review", resource);
    if (!proposeDecision.allowed && !reviewDecision.allowed) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        `Actor '${actor.id}' is not authorized to view impact for candidate '${candidateId}' (${proposeDecision.reason || reviewDecision.reason})`,
        { retry: false }
      );
    }

    return publication.impact({ candidateId, actor });
  }

  const handlers: Record<string, (actor: AuthoringActor, args: Record<string, unknown>) => Promise<unknown>> = {
    author_list_datasources: handleListDatasources,
    author_inspect_schema: handleInspectSchema,
    author_validate_definition: handleValidateDefinition,
    author_debug_api: handleDebugApi,
    author_propose_candidate: handleProposeCandidate,
    author_get_candidate_impact: handleGetCandidateImpact
  };

  return {
    listTools(actor?: AuthoringActor | null): AuthoringMcpToolDefinition[] {
      if (!actor) return AUTHORING_TOOLS.slice();
      return AUTHORING_TOOLS.filter((tool) => canSeeTool(actor, tool.name));
    },

    async handleMessage({
      credentialToken = null,
      actor: providedActor = null,
      message,
      protocolVersion = null,
      ip = null
    }: AuthoringHandleMessageInput): Promise<JsonRpcResponse | null> {
      const actor = await resolveAuthorActor(identity, {
        credentialToken,
        actor: providedActor,
        ip
      });

      const { id, method, params } = message || ({} as { id?: string | number | null; method?: string; params?: Record<string, unknown> | null });
      const effectiveVersion = resolveEffectiveProtocolVersion(protocolVersion, params);
      const modern = usesModernTransport(effectiveVersion);
      const stamp = (result: Record<string, unknown>): Record<string, unknown> =>
        modern ? { resultType: "complete", ...result } : result;

      if (method === "server/discover") {
        if (effectiveVersion && !modern) {
          return {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32601,
              message: `Method 'server/discover' is only defined for protocol revision ${LATEST_PROTOCOL_VERSION}`
            }
          };
        }
        return { jsonrpc: "2.0", id: id ?? null, result: buildAuthoringDiscoverResult() };
      }

      if (method === "initialize") {
        const requested =
          params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
        const negotiated = negotiateProtocolVersion(requested);
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: negotiated.protocolVersion,
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: false }
            }
          }
        };
      }

      if (method === "notifications/initialized") {
        return null;
      }

      if (method === "tools/list") {
        const tools = AUTHORING_TOOLS.filter((tool) => canSeeTool(actor, tool.name));
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: stamp({
            tools,
            ...(modern ? { ttlMs: 0, cacheScope: "private" } : {})
          })
        };
      }

      if (method === "tools/call") {
        const rawToolName = params && typeof params.name === "string" ? params.name.trim() : "";
        const rawArgs =
          params && typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        try {
          if (FORBIDDEN_LIFECYCLE_TOOL_PATTERN.test(rawToolName)) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              `Governance tool '${rawToolName}' is strictly prohibited on the authoring MCP service`,
              { retry: false }
            );
          }
          const handler = Object.prototype.hasOwnProperty.call(handlers, rawToolName)
            ? handlers[rawToolName]
            : null;
          if (!handler) {
            throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Unknown authoring tool '${rawToolName}'`, {
              retry: false
            });
          }

          const output = await handler(actor, rawArgs);
          return {
            jsonrpc: "2.0",
            id: id ?? null,
            result: stamp({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(output, null, 2)
                }
              ],
              structuredContent: output as Record<string, unknown>,
              isError: false
            })
          };
        } catch (err: unknown) {
          const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
          const code = typeof errObj.code === "string" ? errObj.code : CODES.SQLAPI_EXECUTION_FAILED;
          const errMessage = typeof errObj.message === "string" ? errObj.message : "Authoring tool execution failed";
          const traceId =
            typeof errObj.traceId === "string" ? errObj.traceId : crypto.randomBytes(4).toString("hex");
          const details =
            errObj.details && typeof errObj.details === "object"
              ? (errObj.details as Record<string, unknown>)
              : {};
          return {
            jsonrpc: "2.0",
            id: id ?? null,
            result: stamp({
              content: [
                {
                  type: "text",
                  text: `${code}: ${errMessage} (Trace: ${traceId})`
                }
              ],
              isError: true,
              error: {
                code,
                message: errMessage,
                traceId,
                retry: Boolean(details.retry)
              }
            })
          };
        }
      }

      return {
        jsonrpc: "2.0",
        id: id ?? null,
        error: {
          code: -32601,
          message: `Method '${String(method || "")}' not found`
        }
      };
    }
  };
}

module.exports = {
  AUTHORING_TOOLS,
  AUTHORING_TOOL_NAMES,
  LATEST_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSIONS,
  SERVER_INFO,
  SESSION_BASED_VERSIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildAuthoringDiscoverResult,
  createAuthoringMcpService,
  negotiateProtocolVersion,
  usesModernTransport,
  usesSessionTransport
};
