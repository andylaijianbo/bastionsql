import type {
  CapabilityFieldSpec,
  CapabilityIR,
  EffectiveFieldsProjection,
  JsonSchemaProperty,
  McpToolDefinition
} from "./types.ts";

function paramToJsonSchemaType(type: string): string {
  const t = (type || "STRING").toUpperCase();
  if (t === "INTEGER" || t === "INT" || t === "BIGINT" || t === "SMALLINT") return "integer";
  if (t === "NUMERIC" || t === "DECIMAL" || t === "DOUBLE" || t === "FLOAT" || t === "REAL") return "number";
  if (t === "BOOLEAN" || t === "BOOL") return "boolean";
  return "string";
}

function fieldTypeToJsonSchema(type: string): { type: string[]; format?: string } {
  const t = (type || "STRING").toUpperCase();
  if (t === "UUID") return { type: ["string", "null"], format: "uuid" };
  if (t === "INTEGER" || t === "INT" || t === "BIGINT" || t === "SMALLINT") {
    return { type: ["integer", "string", "null"] };
  }
  if (t === "NUMERIC" || t === "DECIMAL" || t === "DOUBLE" || t === "FLOAT" || t === "REAL") {
    return { type: ["number", "string", "null"] };
  }
  if (t === "BOOLEAN" || t === "BOOL") return { type: ["boolean", "null"] };
  if (t === "JSON" || t === "JSONB") return { type: ["object", "array", "null"] };
  return { type: ["string", "null"] };
}

function projectEffectiveFields(
  ir: CapabilityIR,
  bindingAllowedFields: Iterable<string> | null | undefined
): EffectiveFieldsProjection {
  const allowedSet = new Set<string>(bindingAllowedFields || []);
  const permitted: CapabilityFieldSpec[] = [];
  const permittedNames: string[] = [];
  const omittedNames: string[] = [];

  for (const field of ir.fields) {
    if (field.exposure !== "deny" && allowedSet.has(field.name)) {
      permitted.push(field);
      permittedNames.push(field.name);
    } else {
      omittedNames.push(field.name);
    }
  }

  return { permitted, permittedNames, omittedNames };
}

function projectMcpTool(
  ir: CapabilityIR,
  bindingAllowedFields: Iterable<string> | null | undefined
): McpToolDefinition {
  const descriptionParts = [
    ir.description || ir.name || ir.toolName,
    ir.freshness ? `Data freshness: ${ir.freshness}.` : null,
    `Max rows: ${ir.limits.maxRows || 1000}.`
  ].filter((part): part is string => Boolean(part));

  const { permitted, permittedNames } = projectEffectiveFields(ir, bindingAllowedFields);

  const inputProperties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];

  for (const p of ir.params) {
    const prop: JsonSchemaProperty = {
      type: paramToJsonSchemaType(p.type),
      description: p.description || p.name
    };
    if (p.enum && Array.isArray(p.enum)) prop.enum = p.enum.slice();
    if (p.min !== undefined) prop.minimum = Number(p.min);
    if (p.max !== undefined) prop.maximum = Number(p.max);
    if (p.maxLength !== undefined) prop.maxLength = Number(p.maxLength);
    if (p.pattern) prop.pattern = p.pattern;
    inputProperties[p.name] = prop;

    if (p.required) required.push(p.name);
  }

  inputProperties.fields = {
    type: "array",
    description: "Optional list of fields to project. Defaults to all permitted fields.",
    items: {
      type: "string",
      enum: permittedNames
    }
  };

  const rowProperties: Record<string, JsonSchemaProperty> = {};
  for (const field of permitted) {
    const desc = field.description || field.name;
    if (field.exposure === "mask") {
      rowProperties[field.name] = {
        type: ["string", "null"],
        description: `${desc} (masked)`
      };
    } else {
      rowProperties[field.name] = {
        ...fieldTypeToJsonSchema(field.type),
        description: desc
      };
    }
  }

  return {
    name: ir.toolName,
    description: descriptionParts.join(" "),
    inputSchema: {
      type: "object",
      properties: inputProperties,
      required
    },
    outputSchema: {
      type: "object",
      properties: {
        data: {
          type: "array",
          items: {
            type: "object",
            properties: rowProperties
          }
        },
        meta: {
          type: "object",
          properties: {
            api: { type: "string" },
            release: { type: "integer" },
            rowCount: { type: "integer" },
            truncated: { type: "boolean" },
            omittedFields: { type: "array", items: { type: "string" } },
            freshness: { type: "string" },
            traceId: { type: "string" }
          },
          required: ["api", "release", "rowCount", "truncated", "omittedFields", "freshness", "traceId"]
        }
      },
      required: ["data", "meta"]
    }
  };
}

module.exports = { projectEffectiveFields, projectMcpTool };
