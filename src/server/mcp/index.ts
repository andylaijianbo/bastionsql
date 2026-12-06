import type { CapabilityIR, McpToolDefinition, ReleaseInput } from "../../core/contract/types.ts";
import type { AgentRemediationDetail } from "../../core/errors/remediation.ts";
import type {
  CapabilityContract,
  CapabilitySummary,
  DiscoverCapabilitiesOptions,
  DiscoveryEntry,
  McpResourceDescriptor,
  ReadResourceResult
} from "../../data-plane/discovery/types.ts";

export type DiscoveryMode = "direct" | "progressive";

export interface McpBindingRecord {
  id?: string;
  consumerId?: string;
  apiId: string;
  environment?: string;
  allowedFields?: string[];
  revokedAt?: string | null;
  expiresAt?: string | null;
}

export interface McpStorePort {
  bindings: {
    list(filter: Record<string, unknown>): Promise<McpBindingRecord[]>;
  };
  releases: {
    getActive(apiId: string, environment?: string): Promise<ReleaseInput | null | undefined>;
  };
  apis?: {
    get(apiId: string): Promise<{ id: string; domain?: string; tags?: string[]; [key: string]: unknown } | null | undefined>;
  };
}

export interface McpConsumerIdentity {
  consumerId: string;
  consumerName?: string;
  consumerKind?: string;
}

export interface McpIdentityPort {
  authenticateConsumer(token: string): Promise<McpConsumerIdentity | null | undefined>;
}

export interface McpExecuteInput {
  credentialToken: string;
  apiId: string;
  requestedFields?: unknown;
  params?: Record<string, unknown>;
  environment?: string;
  channel?: string;
  agentSessionId?: string;
  maxResponseBytes?: number;
  cursor?: string;
  pageSize?: number;
  delegatedUser?: Record<string, unknown> | null;
}

export interface McpExecutionPort {
  execute(input: McpExecuteInput): Promise<Record<string, unknown>>;
}

export interface McpServiceConfig {
  discoveryMode?: DiscoveryMode;
  progressiveThreshold?: number;
  maxResponseBytes?: number;
  mcp?: {
    discoveryMode?: DiscoveryMode;
    progressiveThreshold?: number;
    maxResponseBytes?: number;
  };
}

export interface McpServiceDeps {
  store: McpStorePort;
  identity: McpIdentityPort;
  execution: McpExecutionPort;
  config?: McpServiceConfig;
}

export interface HandleMessageInput {
  credentialToken: string;
  message?: {
    jsonrpc?: string;
    id?: unknown;
    method?: string;
    params?: Record<string, unknown>;
  } | null;
  environment?: string;
  protocolVersion?: string | null;
  discoveryMode?: DiscoveryMode;
  toolset?: string | string[] | null;
  agentSessionId?: string;
  maxResponseBytes?: number;
  progressiveThreshold?: number;
  delegatedUser?: Record<string, unknown> | null;
}

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

interface BoundEntry extends DiscoveryEntry {
  apiId: string;
  ir: CapabilityIR;
  release: ReleaseInput;
  binding: McpBindingRecord;
  allowedFields: string[];
  domain: string | null;
  tags: string[];
}

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { compileCapabilityIR, projectMcpTool } = require("../../core/contract") as {
  compileCapabilityIR: (apiId: string, release: ReleaseInput) => CapabilityIR;
  projectMcpTool: (
    ir: CapabilityIR,
    bindingAllowedFields: Iterable<string> | null | undefined
  ) => McpToolDefinition;
};
const { buildAgentRemediation } = require("../../core/errors") as {
  buildAgentRemediation: (code: string, details?: Record<string, unknown>) => AgentRemediationDetail;
};
const {
  discoverCapabilities,
  describeCapability,
  listCatalogResources,
  readCatalogResource,
  matchesToolset
} = require("../../data-plane/discovery") as {
  discoverCapabilities: (
    entries: Iterable<DiscoveryEntry>,
    options?: DiscoverCapabilitiesOptions
  ) => CapabilitySummary[];
  describeCapability: (
    ir: CapabilityIR,
    bindingAllowedFields: Iterable<string> | null | undefined
  ) => CapabilityContract;
  listCatalogResources: (entries: Iterable<DiscoveryEntry>) => McpResourceDescriptor[];
  readCatalogResource: (uri: string, entries: Iterable<DiscoveryEntry>) => ReadResourceResult;
  matchesToolset: (domain: string | null | undefined, toolset: string | string[] | null | undefined) => boolean;
};
const { bindingIsExpired } = require("../support") as {
  bindingIsExpired: (binding: McpBindingRecord | null | undefined, nowMs?: number) => boolean;
};

// Protocol version matrix (review-08 §1). The server negotiates one version per
// session: it answers with the client's requested version when it is supported,
// and otherwise with its own latest supported version, which is the documented
// MCP behaviour. `2026-07-28` is the per-request metadata model; the earlier
// versions use the initialize/session model. Both are served by the same
// transport, and the negotiated version decides which one applies.
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);
const LATEST_PROTOCOL_VERSION: string = SUPPORTED_PROTOCOL_VERSIONS[0];
const SESSION_BASED_VERSIONS: ReadonlySet<string> = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);
// 2026-07-28 is the per-request-metadata model: no initialize session, no GET
// stream, no DELETE; subscriptions use a POST subscriptions/listen response
// stream (R207-07).
const MODERN_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set(["2026-07-28"]);

const SERVER_INFO = Object.freeze({ name: "dataapi-studio-server", version: "1.0.0" });
const DEFAULT_PROGRESSIVE_THRESHOLD = 25;

const PROGRESSIVE_META_TOOLS = Object.freeze([
  {
    name: "dataapi_discover_apis",
    description:
      "Search and discover permitted data APIs by keyword query, domain, or tag. Returns compact summaries without loading full schemas.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional keyword search across apiId, name, description, domain, tags, parameters, and permitted fields."
        },
        domain: {
          type: "string",
          description: "Optional domain filter."
        },
        tag: {
          type: "string",
          description: "Optional tag filter."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of summaries to return."
        }
      },
      required: []
    }
  },
  {
    name: "dataapi_describe_api",
    description:
      "Get the full contract (inputSchema, typed outputSchema, permittedFields, omittedFields, freshness, limits) for a permitted API.",
    inputSchema: {
      type: "object",
      properties: {
        apiId: {
          type: "string",
          description: "The API identifier (or tool name) to describe."
        }
      },
      required: ["apiId"]
    }
  },
  {
    name: "dataapi_invoke_api",
    description:
      "Invoke a permitted data API by apiId with parameters, optional field projection, pagination cursor, and response byte budget.",
    inputSchema: {
      type: "object",
      properties: {
        apiId: {
          type: "string",
          description: "The API identifier to invoke."
        },
        params: {
          type: "object",
          description: "Query, path, or body parameters declared by the API."
        },
        fields: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of permitted fields to project."
        },
        cursor: {
          type: "string",
          description: "Optional pagination cursor returned by a previous truncated call."
        },
        pageSize: {
          type: "integer",
          minimum: 1,
          description: "Optional page size for keyset-paginated APIs."
        },
        maxResponseBytes: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum response payload budget in bytes."
        }
      },
      required: ["apiId"]
    }
  }
]);

function negotiateProtocolVersion(requested: unknown): { protocolVersion: string; supported: boolean } {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return { protocolVersion: requested, supported: true };
  }
  return { protocolVersion: LATEST_PROTOCOL_VERSION, supported: false };
}

function buildDiscoverResult(): Record<string, unknown> {
  return {
    resultType: "complete",
    ttlMs: 0,
    cacheScope: "private",
    supportedVersions: SUPPORTED_PROTOCOL_VERSIONS.slice(),
    capabilities: {
      tools: { listChanged: true },
      resources: { listChanged: true }
    },
    instructions: "Query permitted data APIs as MCP tools. Each tool maps to one published API release.",
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: SERVER_INFO.name, version: SERVER_INFO.version }
    }
  };
}

function usesSessionTransport(protocolVersion: string | null | undefined): boolean {
  return typeof protocolVersion === "string" && SESSION_BASED_VERSIONS.has(protocolVersion);
}

function usesModernTransport(protocolVersion: string | null | undefined): boolean {
  return typeof protocolVersion === "string" && MODERN_PROTOCOL_VERSIONS.has(protocolVersion);
}

function buildToolDefinition(
  apiId: string,
  release: ReleaseInput,
  binding?: McpBindingRecord | null
): McpToolDefinition {
  const ir = compileCapabilityIR(apiId, release);
  return projectMcpTool(ir, (binding && binding.allowedFields) || []);
}

function resolveThreshold(override: unknown, config: McpServiceConfig | undefined): number {
  const candidates = [override, config?.progressiveThreshold, config?.mcp?.progressiveThreshold];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
      return Math.floor(candidate);
    }
  }
  return DEFAULT_PROGRESSIVE_THRESHOLD;
}

function extractReleaseApiMeta(release: ReleaseInput): Record<string, unknown> {
  if (release && typeof release === "object" && "definition" in release && release.definition) {
    const defApi = release.definition.api;
    return (defApi && typeof defApi === "object" ? defApi : {}) as Record<string, unknown>;
  }
  return {};
}

function createMcpService({ store, identity, execution, config = {} }: McpServiceDeps) {
  async function loadBoundEntries(
    consumerId: string,
    environment: string,
    toolset: string | string[] | null | undefined
  ): Promise<BoundEntry[]> {
    const bindings = await store.bindings.list({ consumerId, environment });
    const eligible: McpBindingRecord[] = [];
    const seenApiIds = new Set<string>();

    for (const binding of bindings) {
      if (binding.revokedAt || bindingIsExpired(binding) || seenApiIds.has(binding.apiId)) continue;
      seenApiIds.add(binding.apiId);
      eligible.push(binding);
    }

    const canGetApi = Boolean(store.apis && typeof store.apis.get === "function");
    const resolved = await Promise.all(
      eligible.map(async (binding) => {
        const [activeRelease, apiRecord] = await Promise.all([
          store.releases.getActive(binding.apiId, environment),
          canGetApi ? store.apis!.get(binding.apiId) : Promise.resolve(null)
        ]);
        return { binding, activeRelease, apiRecord };
      })
    );

    const entries: BoundEntry[] = [];
    for (const { binding, activeRelease, apiRecord } of resolved) {
      if (!activeRelease) continue;
      const defApi = extractReleaseApiMeta(activeRelease);
      const rawDomain = defApi.domain ?? defApi.group ?? apiRecord?.domain ?? null;
      const domain = typeof rawDomain === "string" && rawDomain.trim() ? rawDomain.trim() : null;
      if (!matchesToolset(domain, toolset)) continue;

      const rawTags = Array.isArray(defApi.tags)
        ? defApi.tags
        : Array.isArray(apiRecord?.tags)
          ? apiRecord.tags
          : [];
      const tags = rawTags.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
      const ir = compileCapabilityIR(binding.apiId, activeRelease);
      const allowedFields = Array.isArray(binding.allowedFields) ? binding.allowedFields : [];

      entries.push({
        apiId: binding.apiId,
        ir,
        release: activeRelease,
        binding,
        allowedFields,
        domain,
        tags
      });
    }

    return entries;
  }

  return {
    async handleMessage({
      credentialToken,
      message,
      environment = "prod",
      protocolVersion = null,
      discoveryMode = undefined,
      toolset = null,
      agentSessionId = undefined,
      maxResponseBytes = undefined,
      progressiveThreshold = undefined,
      delegatedUser = null
    }: HandleMessageInput) {
      const consumer = await identity.authenticateConsumer(credentialToken);
      if (!consumer) {
        throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
      }

      const { id, method, params } = message || {};
      const modern = usesModernTransport(protocolVersion);
      const stamp = <T extends Record<string, unknown>>(result: T): T & { resultType?: string } =>
        modern ? { resultType: "complete", ...result } : result;

      // server/discover (review-67 item 1). Connection-establishing and
      // stateless: an official 2.x client sends it BEFORE any initialize and
      // without a session, so it must be answerable on its own.
      if (method === "server/discover") {
        if (!modern) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Method 'server/discover' is only defined for protocol revision ${LATEST_PROTOCOL_VERSION}`
            }
          };
        }
        return { jsonrpc: "2.0", id, result: buildDiscoverResult() };
      }

      if (method === "initialize") {
        const requested =
          params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
        const negotiated = negotiateProtocolVersion(requested);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiated.protocolVersion,
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: true },
              resources: { listChanged: true }
            }
          }
        };
      }

      // A notification has no id and no result body; the transport answers 202.
      if (method === "notifications/initialized") {
        return null;
      }

      if (method === "resources/list") {
        const entries = await loadBoundEntries(consumer.consumerId, environment, toolset);
        const resources = listCatalogResources(entries);
        return {
          jsonrpc: "2.0",
          id,
          result: stamp({
            resources,
            ...(modern ? { ttlMs: 0, cacheScope: "private" } : {})
          })
        };
      }

      if (method === "resources/read") {
        const uri = params && typeof params.uri === "string" ? params.uri.trim() : "";
        if (!uri) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: 'uri' is required"
            }
          };
        }
        const entries = await loadBoundEntries(consumer.consumerId, environment, toolset);
        try {
          const readResult = readCatalogResource(uri, entries);
          return {
            jsonrpc: "2.0",
            id,
            result: stamp({
              ...readResult,
              ...(modern ? { ttlMs: 0, cacheScope: "private" } : {})
            })
          };
        } catch (err: unknown) {
          const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
          const code = typeof errObj.code === "string" ? errObj.code : CODES.SQLAPI_NOT_FOUND;
          const errMessage = typeof errObj.message === "string" ? errObj.message : `Resource '${uri}' not found`;
          const details =
            errObj.details && typeof errObj.details === "object"
              ? (errObj.details as Record<string, unknown>)
              : undefined;
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32002,
              message: errMessage,
              data: {
                code,
                remediation: buildAgentRemediation(code, details)
              }
            }
          };
        }
      }

      if (method === "tools/list") {
        const entries = await loadBoundEntries(consumer.consumerId, environment, toolset);
        const requestedMode = discoveryMode ?? config.discoveryMode ?? config.mcp?.discoveryMode;
        const threshold = resolveThreshold(progressiveThreshold, config);
        const progressive =
          requestedMode === "progressive" || (requestedMode === undefined && entries.length > threshold);

        const tools = progressive
          ? PROGRESSIVE_META_TOOLS.slice()
          : entries.map((entry) => projectMcpTool(entry.ir, entry.allowedFields));

        return {
          jsonrpc: "2.0",
          id,
          result: stamp({
            tools,
            ...(modern ? { ttlMs: 0, cacheScope: "private" } : {})
          })
        };
      }

      if (method === "tools/call") {
        const rawToolName = params && typeof params.name === "string" ? params.name : "";
        const rawArgs = params && params.arguments;
        const args: Record<string, unknown> =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};

        const toolSuccess = (payload: Record<string, unknown>) => ({
          jsonrpc: "2.0",
          id,
          result: stamp({
            content: [
              {
                type: "text",
                text: JSON.stringify(payload, null, 2)
              }
            ],
            structuredContent: payload,
            isError: false
          })
        });

        const defaultMaxBytes =
          maxResponseBytes !== undefined
            ? maxResponseBytes
            : config.maxResponseBytes ?? config.mcp?.maxResponseBytes;

        try {
          if (rawToolName === "dataapi_discover_apis") {
            if (
              args.limit !== undefined &&
              (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit <= 0)
            ) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'limit' must be a positive integer.", {
                retry: false
              });
            }
            const entries = await loadBoundEntries(consumer.consumerId, environment, toolset);
            const apis = discoverCapabilities(entries, {
              query: typeof args.query === "string" ? args.query : undefined,
              domain: typeof args.domain === "string" ? args.domain : undefined,
              tag: typeof args.tag === "string" ? args.tag : undefined,
              limit: typeof args.limit === "number" ? args.limit : undefined
            });
            return toolSuccess({ apis, total: apis.length });
          }

          if (rawToolName === "dataapi_describe_api") {
            const targetId = typeof args.apiId === "string" ? args.apiId.trim() : "";
            if (!targetId) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'apiId' is required.", {
                retry: false
              });
            }
            const entries = await loadBoundEntries(consumer.consumerId, environment, toolset);
            const matched = entries.find((entry) => entry.ir.apiId === targetId || entry.ir.toolName === targetId);
            if (!matched) {
              const active = await store.releases.getActive(targetId, environment);
              if (!active) {
                throw new KernelError(
                  CODES.SQLAPI_NO_ACTIVE_RELEASE,
                  `No active release found for SQL API '${targetId}'`,
                  { retry: false }
                );
              }
              throw new KernelError(
                CODES.SQLAPI_FORBIDDEN,
                `Consumer '${consumer.consumerName || consumer.consumerId}' has no active access binding for API '${targetId}' in '${environment}'`,
                { retry: false }
              );
            }
            const contract = describeCapability(matched.ir, matched.allowedFields);
            return toolSuccess(contract as unknown as Record<string, unknown>);
          }

          if (rawToolName === "dataapi_invoke_api") {
            const targetApiId = typeof args.apiId === "string" ? args.apiId.trim() : "";
            if (!targetApiId) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'apiId' is required.", {
                retry: false
              });
            }
            if (
              args.params !== undefined &&
              (args.params === null || typeof args.params !== "object" || Array.isArray(args.params))
            ) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'params' must be an object.", {
                retry: false
              });
            }
            if (args.fields !== undefined && args.fields !== null && !Array.isArray(args.fields)) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'fields' must be an array.", {
                retry: false
              });
            }
            const invokeMaxBytes =
              typeof args.maxResponseBytes === "number" ? args.maxResponseBytes : defaultMaxBytes;
            const invokeCursor = typeof args.cursor === "string" ? args.cursor : undefined;
            if (args.pageSize !== undefined && (typeof args.pageSize !== "number" || !Number.isInteger(args.pageSize) || args.pageSize < 1)) {
              throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'pageSize' must be a positive integer.", {
                field: "pageSize",
                retry: false
              });
            }
            const invokePageSize = typeof args.pageSize === "number" ? args.pageSize : undefined;
            const execResult = await execution.execute({
              credentialToken,
              apiId: targetApiId,
              requestedFields: args.fields ?? undefined,
              params: (args.params as Record<string, unknown>) || {},
              environment,
              channel: "mcp",
              ...(agentSessionId !== undefined ? { agentSessionId } : {}),
              ...(invokeMaxBytes !== undefined ? { maxResponseBytes: invokeMaxBytes } : {}),
              ...(invokeCursor !== undefined ? { cursor: invokeCursor } : {}),
              ...(invokePageSize !== undefined ? { pageSize: invokePageSize } : {}),
              ...(delegatedUser ? { delegatedUser } : {})
            });
            return toolSuccess(execResult);
          }

          // Direct bound tool invocation
          const apiId = rawToolName.replace(/_/g, "-");
          const {
            fields: requestedFields,
            cursor: argCursor,
            pageSize: argPageSize,
            maxResponseBytes: argMaxResponseBytes,
            ...queryParams
          } = args;
          const effectiveMaxBytes =
            typeof argMaxResponseBytes === "number" ? argMaxResponseBytes : defaultMaxBytes;
          if (argPageSize !== undefined && (typeof argPageSize !== "number" || !Number.isInteger(argPageSize) || argPageSize < 1)) {
            throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'pageSize' must be a positive integer.", {
              field: "pageSize",
              retry: false
            });
          }

          const execResult = await execution.execute({
            credentialToken,
            apiId,
            requestedFields,
            params: queryParams,
            environment,
            channel: "mcp",
            ...(agentSessionId !== undefined ? { agentSessionId } : {}),
            ...(effectiveMaxBytes !== undefined ? { maxResponseBytes: effectiveMaxBytes } : {}),
            ...(typeof argCursor === "string" ? { cursor: argCursor } : {}),
            ...(typeof argPageSize === "number" ? { pageSize: argPageSize } : {}),
            ...(delegatedUser ? { delegatedUser } : {})
          });

          return toolSuccess(execResult);
        } catch (err: unknown) {
          const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
          const code = typeof errObj.code === "string" ? errObj.code : "SQLAPI_EXECUTION_FAILED";
          const errMessage = typeof errObj.message === "string" ? errObj.message : "Tool execution failed";
          const traceId =
            (typeof errObj.traceId === "string" && errObj.traceId) || crypto.randomBytes(4).toString("hex");
          const details =
            errObj.details && typeof errObj.details === "object"
              ? (errObj.details as Record<string, unknown>)
              : undefined;
          const remediation = buildAgentRemediation(code, details);

          return {
            jsonrpc: "2.0",
            id,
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
                retry: Boolean(details?.retry),
                remediation
              }
            })
          };
        }
      }

      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method '${method}' not found`
        }
      };
    }
  };
}

module.exports = {
  DEFAULT_PROGRESSIVE_THRESHOLD,
  LATEST_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSIONS,
  PROGRESSIVE_META_TOOLS,
  SERVER_INFO,
  SESSION_BASED_VERSIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildDiscoverResult,
  buildToolDefinition,
  createMcpService,
  negotiateProtocolVersion,
  usesModernTransport,
  usesSessionTransport
};
