"use strict";

const TYPE_MAP = Object.freeze({
  UUID: { type: "string", format: "uuid" },
  TEXT: { type: "string" },
  VARCHAR: { type: "string" },
  CHAR: { type: "string" },
  STRING: { type: "string" },
  INT: { type: "integer" },
  INTEGER: { type: "integer" },
  BIGINT: { type: "integer" },
  SMALLINT: { type: "integer" },
  NUMERIC: { type: "number" },
  DECIMAL: { type: "number" },
  DOUBLE: { type: "number" },
  FLOAT: { type: "number" },
  REAL: { type: "number" },
  BOOLEAN: { type: "boolean" },
  BOOL: { type: "boolean" },
  DATE: { type: "string", format: "date" },
  TIMESTAMP: { type: "string", format: "date-time" },
  TIMESTAMPTZ: { type: "string", format: "date-time" },
  DATETIME: { type: "string", format: "date-time" },
  JSON: { type: "object" },
  JSONB: { type: "object" }
});

const { CATALOG_CODES } = require("./errors");
const { fail } = require("./guards");

const CONTROL_REGEX = /[\u0000-\u001f\u007f]/;

function definitionFail() {
  fail(CATALOG_CODES.CATALOG_DEFINITION_INVALID, "API definition is not valid for catalog generation");
}

// Unknown declared types are not guessed; the schema stays open and says the
// structure is not defined. The raw type name is never echoed.
function jsonSchemaForType(type) {
  if (typeof type !== "string" || type.trim() === "") return {};
  const key = type.trim().toUpperCase();
  const mapped = TYPE_MAP[key];
  if (mapped) return { ...mapped };
  return { description: "Declared column type has no defined JSON schema mapping" };
}

function paramSchema(param) {
  if (typeof param.type !== "string" || !TYPE_MAP[param.type.trim().toUpperCase()]) {
    // An unknown parameter type cannot be described as a validating schema, so
    // it is refused instead of being silently opened up.
    definitionFail();
  }
  const schema = { ...TYPE_MAP[param.type.trim().toUpperCase()] };
  if (param.enum !== undefined) {
    if (!Array.isArray(param.enum) || param.enum.length === 0 || param.enum.length > 64) definitionFail();
    const values = [];
    for (const value of param.enum) {
      if (typeof value === "string") {
        if (value.length === 0 || value.length > 200 || CONTROL_REGEX.test(value)) definitionFail();
        values.push(value);
      } else if (typeof value === "number") {
        if (!Number.isFinite(value)) definitionFail();
        values.push(value);
      } else if (typeof value === "boolean") {
        values.push(value);
      } else {
        definitionFail();
      }
    }
    schema.enum = values;
  }
  if (param.min !== undefined) {
    if (typeof param.min !== "number" || !Number.isFinite(param.min)) definitionFail();
    schema.minimum = param.min;
  }
  if (param.max !== undefined) {
    if (typeof param.max !== "number" || !Number.isFinite(param.max)) definitionFail();
    schema.maximum = param.max;
  }
  if (param.maxLength !== undefined) {
    if (!Number.isInteger(param.maxLength) || param.maxLength <= 0 || param.maxLength > 1000000) definitionFail();
    schema.maxLength = param.maxLength;
  }
  if (param.pattern !== undefined) {
    if (typeof param.pattern !== "string" || param.pattern.length === 0 || param.pattern.length > 200 || CONTROL_REGEX.test(param.pattern)) {
      definitionFail();
    }
    schema.pattern = param.pattern;
  }
  return schema;
}

function fieldSchema(field) {
  const schema = jsonSchemaForType(field.type);
  if (field.sensitive === true) schema["x-dataapi-sensitive"] = true;
  return schema;
}

function buildErrorSchema() {
  return {
    type: "object",
    required: ["code", "message", "traceId"],
    properties: {
      code: { type: "string" },
      message: { type: "string" },
      traceId: { type: "string" },
      details: { description: "Optional error details; the shape depends on the error code." }
    }
  };
}

function buildResponseSchema(exposedFields) {
  const properties = {};
  for (const field of exposedFields) {
    properties[field.name] = fieldSchema(field);
  }
  return {
    type: "object",
    required: ["data", "meta"],
    properties: {
      data: {
        type: "array",
        items: { type: "object", properties }
      },
      meta: {
        type: "object",
        required: ["api", "release", "rowCount", "truncated", "omittedFields", "freshness", "traceId"],
        properties: {
          api: { type: "string" },
          release: { type: "integer" },
          rowCount: { type: "integer" },
          truncated: { type: "boolean" },
          omittedFields: { type: "array", items: { type: "string" } },
          freshness: { type: "string" },
          traceId: { type: "string" }
        }
      }
    }
  };
}

function buildRequestBodySchema(bodyParams) {
  const properties = {};
  const required = [];
  for (const param of bodyParams) {
    properties[param.name] = paramSchema(param);
    if (param.required === true) required.push(param.name);
  }
  const schema = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  return schema;
}

module.exports = {
  jsonSchemaForType,
  paramSchema,
  fieldSchema,
  buildErrorSchema,
  buildResponseSchema,
  buildRequestBodySchema
};
