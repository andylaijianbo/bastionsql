const { CODES, KernelError } = require("../../kernel/errors");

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
    async handleMessage({ credentialToken, message, environment = "prod" }) {
      const consumer = await identity.authenticateConsumer(credentialToken);
      if (!consumer) {
        throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
      }

      const { id, method, params } = message || {};

      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            serverInfo: {
              name: "dataapi-studio-server",
              version: "1.0.0"
            },
            capabilities: {
              tools: { listChanged: true }
            }
          }
        };
      }

      if (method === "tools/list") {
        // List only APIs the consumer holds an active Access Binding for
        const bindings = await store.bindings.list({ consumerId: consumer.consumerId, environment });
        const tools = [];

        for (const binding of bindings) {
          if (binding.revokedAt) continue;
          const activeRelease = await store.releases.getActive(binding.apiId);
          if (activeRelease) {
            tools.push(buildToolDefinition(binding.apiId, activeRelease, binding));
          }
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools
          }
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
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(execResult, null, 2)
                }
              ],
              structuredContent: execResult,
              isError: false
            }
          };
        } catch (err) {
          const code = err.code || "SQLAPI_EXECUTION_FAILED";
          const traceId = err.traceId || require("node:crypto").randomBytes(4).toString("hex");
          return {
            jsonrpc: "2.0",
            id,
            result: {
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
            }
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

module.exports = { createMcpService, buildToolDefinition };
