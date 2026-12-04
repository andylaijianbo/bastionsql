const { CODES, KernelError } = require("../../kernel/errors");
const { bindingIsExpired } = require("../support");

// Protocol version matrix (review-08 §1). The server negotiates one version per
// session: it answers with the client's requested version when it is supported,
// and otherwise with its own latest supported version, which is the documented
// MCP behaviour. `2026-07-28` is the per-request metadata model; the earlier
// versions use the initialize/session model. Both are served by the same
// transport, and the negotiated version decides which one applies.
// The matrix follows the official specification revisions. `2025-11-25` was
// added because the official SDK client (1.32.1) requests it: interop with a
// standard client is what drives this list, not a guess.
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SESSION_BASED_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
// 2026-07-28 is the per-request-metadata model: no initialize session, no GET
// stream, no DELETE; subscriptions use a POST subscriptions/listen response
// stream (R207-07).
const MODERN_PROTOCOL_VERSIONS = new Set(["2026-07-28"]);

const SERVER_INFO = Object.freeze({ name: "dataapi-studio-server", version: "1.0.0" });

function negotiateProtocolVersion(requested) {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return { protocolVersion: requested, supported: true };
  }
  return { protocolVersion: LATEST_PROTOCOL_VERSION, supported: false };
}

/**
 * The `server/discover` result for the per-request-metadata era (review-67
 * item 1). An official 2.x client probes this method at connect time BEFORE it
 * runs any handshake; in `pin` mode it is the only evidence that decides
 * whether the connection is usable at all. The wire result therefore has to
 * match the published 2026-07-28 shape exactly:
 *
 *   - `resultType: "complete"` is REQUIRED on this revision (a decoder that
 *     sees it missing rejects the whole result rather than assuming
 *     completeness);
 *   - `supportedVersions` is what the client intersects its own list with;
 *   - `ttlMs`/`cacheScope` belong to the cacheable-result anchor and are
 *     echoed for compatibility with clients that read them;
 *   - `_meta["io.modelcontextprotocol/serverInfo"]` is the namespaced
 *     server identity key (the flat `serverInfo` field is the 2025 shape and
 *     must not be used here).
 */
function buildDiscoverResult() {
  return {
    resultType: "complete",
    ttlMs: 0,
    cacheScope: "private",
    supportedVersions: SUPPORTED_PROTOCOL_VERSIONS.slice(),
    capabilities: { tools: { listChanged: true } },
    instructions: "Query permitted data APIs as MCP tools. Each tool maps to one published API release.",
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: SERVER_INFO.name, version: SERVER_INFO.version }
    }
  };
}

function usesSessionTransport(protocolVersion) {
  return SESSION_BASED_VERSIONS.has(protocolVersion);
}

function usesModernTransport(protocolVersion) {
  return MODERN_PROTOCOL_VERSIONS.has(protocolVersion);
}

function paramToJsonSchemaType(type) {
  const t = (type || "STRING").toUpperCase();
  if (t === "INTEGER") return "integer";
  if (t === "NUMERIC" || t === "FLOAT") return "number";
  if (t === "BOOLEAN") return "boolean";
  return "string";
}

function buildToolDefinition(apiId, release, binding) {
  const api = (release.definition && release.definition.api) || {};
  const params = (release.definition && release.definition.params) || [];
  const fields = (release.definition && release.definition.fields) || [];

  const toolName = apiId.replace(/-/g, "_");
  const descriptionParts = [
    api.description || api.name || toolName,
    api.freshness ? `Data freshness: ${api.freshness}.` : null,
    `Max rows: ${api.limits?.maxRows || 1000}.`
  ].filter(Boolean);

  const releaseAllowedNames = new Set(
    fields.filter((f) => f.permission === "Allowed").map((f) => f.name)
  );
  const bindingAllowedNames = new Set(binding.allowedFields || []);
  const permittedFields = Array.from(releaseAllowedNames).filter((f) => bindingAllowedNames.has(f));

  const properties = {};
  const required = [];

  for (const p of params) {
    const prop = {
      type: paramToJsonSchemaType(p.type),
      description: p.description || p.name
    };
    if (p.enum && Array.isArray(p.enum)) prop.enum = p.enum;
    if (p.min !== undefined) prop.minimum = Number(p.min);
    if (p.max !== undefined) prop.maximum = Number(p.max);
    if (p.maxLength !== undefined) prop.maxLength = Number(p.maxLength);
    if (p.pattern) prop.pattern = p.pattern;
    properties[p.name] = prop;

    if (p.required) required.push(p.name);
  }

  properties.fields = {
    type: "array",
    description: "Optional list of fields to project. Defaults to all permitted fields.",
    items: {
      type: "string",
      enum: permittedFields
    }
  };

  return {
    name: toolName,
    description: descriptionParts.join(" "),
    inputSchema: {
      type: "object",
      properties,
      required
    },
    outputSchema: {
      type: "object",
      properties: {
        data: {
          type: "array",
          items: {
            type: "object"
          }
        },
        meta: {
          type: "object"
        }
      }
    }
  };
}

function createMcpService({ store, identity, execution }) {
  return {
    async handleMessage({ credentialToken, message, environment = "prod", protocolVersion = null }) {
      const consumer = await identity.authenticateConsumer(credentialToken);
      if (!consumer) {
        throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
      }

      const { id, method, params } = message || {};
      // The negotiated (or declared) revision decides which wire shape a result
      // takes. On the 2026-07-28 per-request-metadata era every result must
      // carry the explicit `resultType` discriminator; on the earlier revisions
      // the field does not exist and adding it would be a protocol lie.
      const modern = usesModernTransport(protocolVersion);
      const stamp = (result) => (modern ? { resultType: "complete", ...result } : result);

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
              // tools/list_changed is delivered on the session stream, so the
              // capability is only advertised because it is implemented.
              tools: { listChanged: true }
            }
          }
        };
      }

      // A notification has no id and no result body; the transport answers 202.
      if (method === "notifications/initialized") {
        return null;
      }

      if (method === "tools/list") {
        // List only APIs the consumer holds an active Access Binding for
        const bindings = await store.bindings.list({ consumerId: consumer.consumerId, environment });
        const tools = [];

        for (const binding of bindings) {
          if (binding.revokedAt) continue;
          // An expired binding advertises nothing: the catalog applies the
          // same rule, and tools/call would refuse it anyway.
          if (bindingIsExpired(binding)) continue;
          // The session's environment decides which release a tool exposes.
          const activeRelease = await store.releases.getActive(binding.apiId, environment);
          if (activeRelease) {
            tools.push(buildToolDefinition(binding.apiId, activeRelease, binding));
          }
        }

        return {
          jsonrpc: "2.0",
          id,
          result: stamp({
            tools,
            // The cacheable-result anchor: both fields are required on the
            // 2026-07-28 era. A zero TTL is the honest value here — the tool
            // set changes the moment a binding, activation or rollback alters
            // what this consumer may call, so nothing may be cached.
            ...(modern ? { ttlMs: 0, cacheScope: "private" } : {})
          })
        };
      }

      if (method === "tools/call") {
        const rawToolName = (params && params.name) || "";
        const args = (params && params.arguments) || {};
        const apiId = rawToolName.replace(/_/g, "-");

        const { fields: requestedFields, ...queryParams } = args;

        try {
          const execResult = await execution.execute({
            credentialToken,
            apiId,
            requestedFields,
            params: queryParams,
            environment,
            channel: "mcp"
          });

          return {
            jsonrpc: "2.0",
            id,
            result: stamp({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(execResult, null, 2)
                }
              ],
              structuredContent: execResult,
              isError: false
            })
          };
        } catch (err) {
          const code = err.code || "SQLAPI_EXECUTION_FAILED";
          const traceId = err.traceId || require("node:crypto").randomBytes(4).toString("hex");
          return {
            jsonrpc: "2.0",
            id,
            result: stamp({
              content: [
                {
                  type: "text",
                  text: `${code}: ${err.message} (Trace: ${traceId})`
                }
              ],
              isError: true,
              error: {
                code,
                message: err.message,
                traceId,
                retry: Boolean(err.details?.retry)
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
  LATEST_PROTOCOL_VERSION,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildDiscoverResult,
  buildToolDefinition,
  createMcpService,
  negotiateProtocolVersion,
  MODERN_PROTOCOL_VERSIONS,
  SESSION_BASED_VERSIONS,
  usesModernTransport,
  usesSessionTransport
};
