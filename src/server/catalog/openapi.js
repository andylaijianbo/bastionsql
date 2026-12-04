"use strict";

const { buildErrorSchema, buildResponseSchema, buildRequestBodySchema, paramSchema } = require("./schema");

const ERROR_STATUSES = ["400", "401", "403", "429", "500"];

function parameterObject(param) {
  const object = {
    name: param.name,
    in: param.source,
    required: param.source === "path" ? true : param.required === true,
    schema: paramSchema(param)
  };
  if (typeof param.description === "string" && param.description.length > 0) {
    object.description = param.description;
  }
  return object;
}

function httpExample(entry, params) {
  // Both `{name}` and `:name` path syntaxes are supported by the runtime, so the
  // example uses the same segments and replaces either form with a placeholder.
  const path = entry.path
    .split("/")
    .map((segment) => {
      const braces = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(segment);
      if (braces) return `$DAPI_PATH_${braces[1].toUpperCase()}`;
      if (segment.startsWith(":") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(segment.slice(1))) {
        return `$DAPI_PATH_${segment.slice(1).toUpperCase()}`;
      }
      return segment;
    })
    .join("/");
  const query = params.filter((param) => param.source === "query");
  const queryString = query.length > 0 ? `?${query.map((param) => `${param.name}=$DAPI_QUERY_${param.name.toUpperCase()}`).join("&")}` : "";
  const base = `"$DAPI_BASE_URL${path}${queryString}"`;
  const auth = `-H "Authorization: Bearer $DAPI_CONSUMER_TOKEN"`;
  const encodeNote = "# URL-encode each $DAPI_PATH_* and $DAPI_QUERY_* value before running this.";
  if (entry.method === "HEAD") {
    return `${encodeNote}\ncurl -sS -I ${auth} ${base}`;
  }
  if (entry.method === "GET") {
    return `${encodeNote}\ncurl -sS ${auth} ${base}`;
  }
  return `${encodeNote}\ncurl -sS -X ${entry.method} ${auth} -H "Content-Type: application/json" -d "$DAPI_BODY_JSON" ${base}`;
}

/**
 * Check the HTTP example against the operation it is attached to. The example
 * is generated from the same entry, so a mismatch means the two have drifted:
 * a parameter added to `parameters` but not reflected in the command, a body
 * added without `$DAPI_BODY_JSON`, a placeholder left behind after a path was
 * edited, or a credential pasted in where the variable belongs.
 *
 * Returns `{ status: "validated" }` or `{ status: "invalid", reason }`, and the
 * reason is published on the operation as-is: an example that cannot be shown
 * to be coherent must not claim to be runnable (review-08 §3).
 */
function validateHttpExample(operation, entry) {
  const example = operation["x-dataapi-http-example"];
  const invalid = (reason) => ({ status: "invalid", reason });

  if (typeof example !== "string" || example.length === 0) {
    return invalid("the example is not a non-empty string");
  }
  const lines = example.split("\n");
  if (!lines[0].startsWith("# ")) {
    return invalid("the example must open with a comment line");
  }
  // A single, self-contained command. Shell metacharacters would let an example
  // do something other than the one request it claims to make.
  for (const metacharacter of [";", "&&", "||", "`", "$(", "|", ">", "<"]) {
    if (example.includes(metacharacter)) {
      return invalid(`the example contains the shell metacharacter '${metacharacter}'`);
    }
  }

  const expectedMethod =
    entry.method === "HEAD" ? "curl -sS -I " : entry.method === "GET" ? "curl -sS " : `curl -sS -X ${entry.method} `;
  const command = lines.slice(1).join("\n");
  if (!command.startsWith(expectedMethod)) {
    return invalid(`the example does not issue ${entry.method}`);
  }
  // A method-bearing example must name exactly the entry's method (the prefix
  // check above pins it). A GET or HEAD example has no `-X` to pin, and
  // `curl -sS -X DELETE ...` also starts with the GET prefix, so the verb has to
  // be refused explicitly: the example must make the one request it claims to.
  if ((entry.method === "GET" || entry.method === "HEAD") && /-X/.test(command)) {
    return invalid(`the example overrides the ${entry.method} request method`);
  }
  if (!command.includes(`"$DAPI_BASE_URL`)) {
    return invalid("the example does not build the URL from $DAPI_BASE_URL");
  }
  if (!command.includes("-H \"Authorization: Bearer $DAPI_CONSUMER_TOKEN\"")) {
    return invalid("the example does not authenticate with $DAPI_CONSUMER_TOKEN");
  }
  // The only variable the example may expand into a header is the documented
  // one: no real credential, and no second placeholder standing in for one.
  const bearer = /Authorization: Bearer ([^\s"]+)/.exec(example);
  if (!bearer || bearer[1] !== "$DAPI_CONSUMER_TOKEN") {
    return invalid("the example carries something other than the consumer credential placeholder");
  }
  if (/(dpat_|dapi_|Bearer [A-Za-z0-9])/.test(example)) {
    return invalid("the example appears to contain a real credential");
  }

  // Every parameter the operation declares must appear as its own placeholder,
  // and no placeholder may stand for a parameter that does not exist.
  const expected = new Map();
  const bump = (token) => expected.set(token, (expected.get(token) || 0) + 1);
  for (const param of entry.params) {
    if (param.source === "path") bump(`$DAPI_PATH_${param.name.toUpperCase()}`);
    else if (param.source === "query") bump(`$DAPI_QUERY_${param.name.toUpperCase()}`);
  }
  const declaredPathParams = operation.parameters ? operation.parameters.filter((p) => p.in === "path").length : 0;
  const declaredQueryParams = operation.parameters ? operation.parameters.filter((p) => p.in === "query").length : 0;
  if (declaredPathParams + declaredQueryParams !== entry.params.filter((p) => p.source !== "body").length) {
    return invalid("the declared parameters do not match the API definition");
  }
  const found = new Map();
  for (const token of example.match(/\$DAPI_(?:PATH|QUERY)_[A-Z0-9_]+/g) || []) {
    found.set(token, (found.get(token) || 0) + 1);
  }
  if (found.size !== expected.size) {
    return invalid("the example does not use exactly one placeholder per declared parameter");
  }
  for (const [token, count] of expected) {
    if (found.get(token) !== count) {
      return invalid(`the example does not carry the placeholder ${token}`);
    }
  }

  const hasBodyPlaceholder = example.includes("$DAPI_BODY_JSON");
  if (Boolean(operation.requestBody) !== hasBodyPlaceholder) {
    return invalid("the example and the request body disagree about whether the call sends a body");
  }
  if (hasBodyPlaceholder && !command.includes(`-d "$DAPI_BODY_JSON"`)) {
    return invalid("the body placeholder is not passed to the request");
  }
  return { status: "validated" };
}

function buildOperation(entry) {
  const parameters = entry.params.filter((param) => param.source !== "body");
  const bodyParams = entry.params.filter((param) => param.source === "body");
  const successSchema = buildResponseSchema(entry.fields);
  const errorSchema = buildErrorSchema();

  const responses = {
    "200": {
      description: "Successful response",
      content: { "application/json": { schema: successSchema } }
    }
  };
  for (const status of ERROR_STATUSES) {
    responses[status] = {
      description: "Error response",
      content: { "application/json": { schema: errorSchema } }
    };
  }

  const operation = {
    operationId: entry.toolName,
    summary: entry.name || entry.apiId,
    responses,
    security: [{ bearerAuth: [] }],
    "x-dataapi-api-id": entry.apiId,
    "x-dataapi-release": entry.releaseNo,
    "x-dataapi-effective-limits": entry.limits,
    "x-dataapi-http-example": httpExample(entry, entry.params)
  };
  if (entry.description) operation.description = entry.description;
  if (parameters.length > 0) operation.parameters = parameters.map(parameterObject);
  if (bodyParams.length > 0) {
    operation.requestBody = {
      required: bodyParams.some((param) => param.required === true),
      content: { "application/json": { schema: buildRequestBodySchema(bodyParams) } }
    };
  }
  // Published after the operation is complete, because the check reads it: the
  // example and the parameters/requestBody it accompanies must agree, and the
  // document reports what was actually verified rather than a placeholder that
  // promises a check nobody ran.
  operation["x-dataapi-example-execution"] = validateHttpExample(operation, entry);
  return operation;
}

function buildDocument({ info, servers, entries, environment, generatedAt, truncated }) {
  const document = {
    openapi: "3.1.0",
    info: {
      title: info.title,
      version: info.version,
      ...(info.description ? { description: info.description } : {})
    },
    ...(servers.length > 0 ? { servers: servers.map((server) => ({ url: server.url })) } : {}),
    paths: {},
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Consumer credential issued by DataAPI Studio"
        }
      }
    },
    "x-dataapi-environment": environment,
    "x-dataapi-generated-at": generatedAt,
    "x-dataapi-freshness": "unknown",
    "x-dataapi-truncated": Boolean(truncated)
  };

  for (const entry of entries) {
    const pathItem = document.paths[entry.path] || (document.paths[entry.path] = {});
    pathItem[entry.method.toLowerCase()] = buildOperation(entry);
  }
  return document;
}

module.exports = { buildDocument, buildOperation, httpExample, validateHttpExample, ERROR_STATUSES };
