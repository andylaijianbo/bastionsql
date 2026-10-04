const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { analyzeSql } = require("../../kernel/sql");
const { hmacParamHash } = require("../execution");

const STATIC_ROOT = path.resolve(__dirname, "../../..");
const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }]
]);

function statusFor(code) {
  if (
    code === CODES.SQLAPI_APPROVAL_STALE ||
    code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL ||
    code === CODES.SQLAPI_RELEASE_BASE_STALE ||
    code === CODES.SQLAPI_ROUTE_CONFLICT
  ) {
    return 409;
  }
  if (code === CODES.SQLAPI_NOT_FOUND || code === CODES.SQLAPI_NO_ACTIVE_RELEASE || code === CODES.SQLAPI_NO_SNAPSHOT) {
    return 404;
  }
  if (code === CODES.SQLAPI_UNAUTHENTICATED) return 401;
  if (code === CODES.SQLAPI_FORBIDDEN || code === CODES.SQLAPI_SELF_APPROVAL || code === CODES.SQLAPI_FIELD_DENIED) {
    return 403;
  }
  if (code === CODES.SQLAPI_RATE_LIMITED) return 429;
  if (code === CODES.SQLAPI_TIMEOUT) return 504;
  if (code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE) return 503;
  if (code === CODES.SQLAPI_EXECUTION_FAILED || code === CODES.SQLAPI_CONTRACT_MISMATCH) return 500;
  return 400;
}

function sendJson(res, status, payload, { allowCors = false, headers: extraHeaders = {} } = {}) {
  const body = JSON.stringify(payload ?? null);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  };
  if (allowCors) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Request-Id";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof KernelError) {
    sendJson(res, statusFor(err.code), err.toJSON());
    return;
  }
  const traceId = crypto.randomBytes(4).toString("hex");
  sendJson(res, 500, {
    code: CODES.SQLAPI_EXECUTION_FAILED,
    message: "An internal server error occurred",
    traceId
  });
}

function readBody(req, maxBytes = 1048576) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let byteCount = 0;
    req.on("data", (chunk) => {
      byteCount += chunk.length;
      if (byteCount > maxBytes) {
        req.destroy();
        reject(new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Request body exceeds maximum allowed size of 1MB"));
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Malformed JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function extractBearer(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

function matchRouteTemplate(pattern, pathname) {
  if (!pattern || !pathname) return { matched: false, params: {} };
  const paramNames = [];
  const regexStr =
    "^" +
    pattern
      .replace(/\{([a-zA-Z0-9_]+)\}/g, (_, name) => {
        paramNames.push(name);
        return "([^/]+)";
      })
      .replace(/\/+/g, "\\/") +
    "$";

  const match = pathname.match(new RegExp(regexStr));
  if (!match) return { matched: false, params: {} };
  const params = {};
  for (let i = 0; i < paramNames.length; i++) {
    params[paramNames[i]] = decodeURIComponent(match[i + 1]);
  }
  return { matched: true, params };
}

function hasRole(actor, role) {
  return Array.isArray(actor?.roles) && actor.roles.includes(role);
}

function hasAnyRole(actor, roles) {
  return Array.isArray(actor?.roles) && roles.some((r) => actor.roles.includes(r));
}

function checkRole(actor, allowedRoles, operationName = "operation") {
  if (!hasAnyRole(actor, allowedRoles)) {
    throw new KernelError(
      CODES.SQLAPI_FORBIDDEN,
      `Actor '${actor?.id}' lacks required role to perform ${operationName}; requires one of: ${allowedRoles.join(", ")}`
    );
  }
}

function isApiVisibleToActor(api, actor) {
  if (!api || !actor) return false;
  if (hasAnyRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN])) return true;
  if (hasRole(actor, ROLES.DEVELOPER_OWNER)) {
    if (api.ownerTeam && actor.team && api.ownerTeam === actor.team) return true;
    if (api.owner) {
      if (Array.isArray(api.owner)) {
        if (api.owner.includes(actor.id)) return true;
      } else if (api.owner === actor.id) {
        return true;
      }
    }
  }
  return false;
}

function authorizeApiAction(actor, api, action = "manage") {
  if (hasAnyRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN])) return;
  if (hasRole(actor, ROLES.DEVELOPER_OWNER)) {
    if (isApiVisibleToActor(api, actor)) return;
  }
  throw new KernelError(
    CODES.SQLAPI_FORBIDDEN,
    `Actor '${actor?.id}' is not authorized to ${action} API '${api?.id}' owned by team '${api?.ownerTeam || "unknown"}'`
  );
}

function maskSensitive(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map(maskSensitive);
  }
  const sensitiveRegex = /pass|secret|token|key|connection/i;
  const result = {};
  for (const [k, v] of Object.entries(obj)) {
    if (sensitiveRegex.test(k)) {
      result[k] = "[REDACTED]";
    } else if (v && typeof v === "object") {
      result[k] = maskSensitive(v);
    } else {
      result[k] = v;
    }
  }
  return result;
}

async function recordAudit(store, actor, action, targetType, targetId, summary, details = {}) {
  if (store && store.auditEvents) {
    await store.auditEvents.create({
      actor,
      action,
      targetType,
      targetId,
      summary,
      details: maskSensitive(details)
    });
  }
}

function createStudioServerApp({ store, identity, publication, execution, mcp, datasources, config = {}, configSource = "default", options = {} }) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname || "/";

    function sendResponse(status, payload, { allowCors = false, headers: extraHeaders = {} } = {}) {
      let corsHeaders = {};
      if (allowCors && config?.cors?.enabled) {
        const origin = req.headers["origin"];
        const allowedOrigins = config.cors.allowedOrigins || [];
        const isAllowedOrigin = allowedOrigins.length === 0 || allowedOrigins.includes("*") || allowedOrigins.includes(origin);
        if (isAllowedOrigin) {
          corsHeaders["Access-Control-Allow-Origin"] = origin || "*";
          corsHeaders["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Request-Id";
          corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
        }
      }
      sendJson(res, status, payload, { headers: { ...corsHeaders, ...extraHeaders } });
    }

    // Extract query parameters, strictly checking for duplicates (H2)
    const query = {};
    for (const [key, value] of reqUrl.searchParams.entries()) {
      if (key in query) {
        sendError(res, new KernelError(CODES.SQLAPI_PARAM_INVALID, `Duplicate query parameter: ${key}`));
        return;
      }
      query[key] = value;
    }

    // CORS preflight handling (P0-4, N7)
    if (req.method === "OPTIONS") {
      if (pathname.startsWith("/manage")) {
        // Management API never exposes open CORS
        res.writeHead(204);
        res.end();
        return;
      }
      if (config?.cors?.enabled) {
        const origin = req.headers["origin"];
        const allowedOrigins = config.cors.allowedOrigins || [];
        const isAllowedOrigin = allowedOrigins.length === 0 || allowedOrigins.includes("*") || allowedOrigins.includes(origin);
        if (isAllowedOrigin) {
          res.writeHead(204, {
            "Access-Control-Allow-Origin": origin || "*",
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-Id"
          });
          res.end();
          return;
        }
      }
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // 0. Health and Readiness Endpoints (S1, S13, O5)
      if (pathname === "/healthz") {
        sendResponse(200, { status: "ok" });
        return;
      }

      if (pathname === "/readyz") {
        try {
          if (store.isMigrated && !store.isMigrated()) {
            sendResponse(503, { status: "unhealthy", ready: false });
            return;
          }
          await store.apis.list();
          sendResponse(200, { status: "ready", ready: true });
        } catch (err) {
          console.error("[Readiness] Health check failed:", err.message);
          sendResponse(503, { status: "unhealthy", ready: false });
        }
        return;
      }

      // 1. MCP Endpoint (R1, test 15)
      if (pathname === "/mcp") {
        if (req.method !== "POST") {
          sendJson(res, 405, { message: "Method Not Allowed" });
          return;
        }
        const token = extractBearer(req);
        if (!token) {
          res.writeHead(401, {
            "Content-Type": "application/json; charset=utf-8",
            "WWW-Authenticate": 'Bearer realm="DataAPI MCP Service"'
          });
          res.end(
            JSON.stringify({
              code: CODES.SQLAPI_UNAUTHENTICATED,
              message: "Missing consumer credential token"
            })
          );
          return;
        }

        const body = await readBody(req);
        const isNotification =
          body &&
          (!("id" in body) || body.id === null || body.id === undefined || String(body.method || "").startsWith("notifications/"));

        if (isNotification) {
          try {
            await mcp.handleMessage({ credentialToken: token, message: body });
          } catch (_) {}
          res.writeHead(202);
          res.end();
          return;
        }

        const mcpRes = await mcp.handleMessage({ credentialToken: token, message: body });
        sendJson(res, 200, mcpRes);
        return;
      }

      // 2. HTTP Consumer Channel: /svc/...
      if (pathname.startsWith("/svc")) {
        const token = extractBearer(req);
        const requestId = req.headers["x-request-id"] || null;

        if (pathname === "/svc/_catalog" && req.method === "GET") {
          const consumer = await identity.authenticateConsumer(token);
          if (!consumer) {
            throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
          }
          const bindings = await store.bindings.list({ consumerId: consumer.consumerId, environment: "prod" });
          const catalog = [];
          for (const b of bindings) {
            if (b.revokedAt) continue;
            const release = await store.releases.getActive(b.apiId);
            if (release) {
              catalog.push({
                apiId: b.apiId,
                name: release.definition.api.name,
                description: release.definition.api.description,
                path: release.definition.api.path,
                method: release.definition.api.method,
                allowedFields: b.allowedFields,
                freshness: release.definition.api.freshness
              });
            }
          }
          sendResponse(200, { catalog }, { allowCors: true });
          return;
        }

        // Match published route path to active API release with URL template matching (H1)
        const targetPath = pathname.slice(4); // remove /svc
        const allApis = await store.apis.list();
        let matchedApi = null;
        let matchedRelease = null;
        let pathParams = {};

        for (const a of allApis) {
          const rel = await store.releases.getActive(a.id);
          if (rel && rel.definition && rel.definition.api) {
            const apiPath = rel.definition.api.path;
            const apiMethod = (rel.definition.api.method || "GET").toUpperCase();
            if (req.method === apiMethod) {
              const routeMatch = matchRouteTemplate(apiPath, targetPath);
              if (routeMatch.matched) {
                matchedApi = a;
                matchedRelease = rel;
                pathParams = routeMatch.params;
                break;
              }
            }
          }
        }

        if (!matchedRelease) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `No active SQL API found matching ${req.method} ${targetPath}`);
        }

        let inputParams = {};
        if (req.method === "GET") {
          inputParams = { ...query };
        } else {
          inputParams = await readBody(req);
        }

        // Merge path parameters (H1)
        inputParams = { ...inputParams, ...pathParams };

        let requestedFields = null;
        if (query.fields) {
          requestedFields = String(query.fields).split(",").map((s) => s.trim());
        } else if (inputParams.fields && Array.isArray(inputParams.fields)) {
          requestedFields = inputParams.fields;
        }
        delete inputParams.fields;

        const execResult = await execution.execute({
          credentialToken: token,
          apiId: matchedRelease.apiId,
          requestedFields,
          params: inputParams,
          environment: "prod",
          channel: "http",
          requestId
        });

        sendResponse(200, execResult, { allowCors: true });
        return;
      }

      // 3. Management API: /manage/... (Strict Security: P0-1, P0-2, P0-3, P0-4, A1-A4)
      if (pathname.startsWith("/manage")) {
        const parts = pathname.split("/").filter(Boolean); // e.g. ["manage", "apis", "cand_1", "approve"]
        const resource = parts[1];
        const resourceId = parts[2];
        const subAction = parts[3];

        // Actor authentication via Bearer token (P0-1)
        const token = extractBearer(req);
        let actor = null;
        if (token) {
          actor = await identity.authenticateAuthor(token);
        }

        // Insecure local dev bypass ONLY when explicitly enabled (O8)
        if (!actor) {
          const hasProxyHeaders = Boolean(req.headers["x-forwarded-for"] || req.headers["x-real-ip"]);
          const clientIp = req.socket?.remoteAddress;
          const isLoopbackIp = clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "::ffff:127.0.0.1";
          const hostHeader = (req.headers["host"] || "").split(":")[0];
          const isLoopbackHost = hostHeader === "127.0.0.1" || hostHeader === "localhost" || hostHeader === "::1";

          if (process.env.DATAAPI_DEV_INSECURE === "1" && isLoopbackIp && isLoopbackHost && !hasProxyHeaders) {
            actor = {
              id: "dev-admin",
              roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.REVIEWER, ROLES.DEVELOPER_OWNER],
              team: "default"
            };
          } else {
            await recordAudit(store, { id: "anonymous", roles: [] }, "auth.failed", "security", "token", "Failed author token authentication").catch?.(() => {});
            throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Management API requires a valid author Bearer token");
          }
        }

        // GET /manage/whoami (N11)
        if (resource === "whoami" && req.method === "GET") {
          sendResponse(200, {
            id: actor.id,
            roles: actor.roles || [],
            team: actor.team || "default"
          });
          return;
        }

        // GET /manage/apis (A2, A4)
        if (resource === "apis" && !resourceId && req.method === "GET") {
          const list = await store.apis.list();
          const visible = list.filter((a) => isApiVisibleToActor(a, actor));
          sendResponse(200, visible);
          return;
        }

        // GET /manage/apis/:id (A2, A4)
        if (resource === "apis" && resourceId && !subAction && req.method === "GET") {
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          if (!isApiVisibleToActor(api, actor)) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view API '${resourceId}'`);
          }
          const activeRelease = await store.releases.getActive(resourceId);
          const candidates = await store.candidates.list({ apiId: resourceId });
          sendJson(res, 200, { api, activeRelease, candidates });
          return;
        }

        // POST /manage/apis/:id/candidates (propose) - A2: First propose assigns ownerTeam
        if (resource === "apis" && resourceId && subAction === "candidates" && req.method === "POST") {
          checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.PLATFORM_ADMIN], "proposing candidates");
          const API_ID_REGEX = /^[a-z0-9][a-z0-9-]{2,63}$/;
          if (!API_ID_REGEX.test(resourceId)) {
            throw new KernelError(
              CODES.SQLAPI_VALIDATION_FAILED,
              `API id '${resourceId}' is invalid. Must match ^[a-z0-9][a-z0-9-]{2,63}$`
            );
          }
          let api = await store.apis.get(resourceId);
          if (api) {
            authorizeApiAction(actor, api, "propose");
          } else {
            api = await store.apis.upsert({
              id: resourceId,
              name: resourceId,
              ownerTeam: actor.team || "default",
              owner: actor.id
            });
            await recordAudit(store, actor, "api.create", "api", resourceId, `Created API ${resourceId} for team ${actor.team || "default"}`);
          }
          const body = await readBody(req);
          const result = await publication.propose({
            apiId: resourceId,
            definition: body.definition || body,
            proposedBy: { id: actor.id, roles: actor.roles },
            proposedVia: "manage_api"
          });
          await recordAudit(store, actor, "candidate.propose", "candidate", result.candidate?.id, `Proposed candidate for ${resourceId}`);
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/apis/:id/debug (A1: Secure debug endpoint)
        if (resource === "apis" && resourceId && subAction === "debug" && req.method === "POST") {
          checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "debug query execution");
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          authorizeApiAction(actor, api, "debug");

          const body = await readBody(req);
          if (body.sql !== undefined || body.dataSource !== undefined) {
            throw new KernelError(
              CODES.SQLAPI_VALIDATION_FAILED,
              "Debug SQL and dataSource cannot be overridden in request body; they are retrieved from API definition"
            );
          }

          // Fetch definition from open candidate or active release
          let def = null;
          const candidates = await store.candidates.list({ apiId: resourceId });
          const openCand = [...candidates].reverse().find((c) => ["Proposed", "Ready", "AwaitingApproval"].includes(c.state));
          if (openCand && openCand.definition) {
            def = openCand.definition;
          } else {
            const rel = await store.releases.getActive(resourceId);
            if (rel && rel.definition) {
              def = rel.definition;
            }
          }
          if (!def) {
            throw new KernelError(CODES.SQLAPI_NOT_FOUND, `No candidate or active release definition found for API '${resourceId}'`);
          }

          const dialect = def.api?.dialect || "postgresql";
          const dsId = def.api?.dataSource || "default";

          // Static SQL analysis: read-only check
          const analysis = analyzeSql(def.sql, { dialect, operation: def.api?.operation || "SELECT" });
          if (!analysis.isValid || !analysis.isReadOnly) {
            throw new KernelError(CODES.SQLAPI_SQL_REJECTED, "Debug SQL must be a valid read-only query without write side-effects");
          }

          // Server-side limits: respect config.limits (N7)
          const serverDebugMaxRows = Math.min(config.limits?.defaultMaxRows ?? 100, config.limits?.maxMaxRows ?? 100);
          const serverDebugTimeoutMs = Math.min(config.limits?.defaultTimeoutMs ?? 3000, config.limits?.maxTimeoutMs ?? 5000);
          const requestedMaxRows = Number(body.maxRows);
          const maxRows = Math.min(serverDebugMaxRows, Math.max(1, !Number.isNaN(requestedMaxRows) && requestedMaxRows > 0 ? requestedMaxRows : serverDebugMaxRows));
          const requestedTimeout = Number(body.timeoutMs);
          const timeoutMs = Math.min(serverDebugTimeoutMs, Math.max(10, !Number.isNaN(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : serverDebugTimeoutMs));

          // Field permissions
          const declaredFields = def.fields || [];
          const deniedFieldNames = new Set(
            declaredFields.filter((f) => f.permission === "Denied").map((f) => f.name)
          );

          // Check if caller explicitly requested a denied field
          const requestedFieldNames = body.fields
            ? Array.isArray(body.fields)
              ? body.fields
              : [body.fields]
            : body.field
            ? [body.field]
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

          const startTime = Date.now();
          const execRes = await datasources.executeQuery(dsId, {
            sql: def.sql,
            params: body.params || {},
            timeoutMs,
            maxRows
          });
          const durationMs = Date.now() - startTime;

          // Filter denied fields out of rows
          const filteredRows = (execRes.rows || []).map((row) => {
            const clean = {};
            for (const [k, v] of Object.entries(row)) {
              if (!deniedFieldNames.has(k)) {
                clean[k] = v;
              }
            }
            return clean;
          });

          const omittedFields = Array.from(deniedFieldNames);

          // Write invocation record (channel: "debug")
          await store.invocations.create({
            apiId: resourceId,
            channel: "debug",
            paramHash: hmacParamHash(body.params || {}),
            fieldsReturned: Object.keys(filteredRows[0] || {}),
            rowCount: filteredRows.length,
            truncated: execRes.truncated,
            outcome: "OK",
            durationMs,
            actorId: actor.id
          });

          await recordAudit(store, actor, "api.debug", "api", resourceId, `Executed debug query on API ${resourceId}`, {
            rowCount: filteredRows.length
          });

          sendJson(res, 200, {
            status: "200 OK",
            rows: String(filteredRows.length),
            resultRows: filteredRows,
            omittedFields,
            durationMs
          });
          return;
        }

        // POST /manage/apis/:id/rollback - A2
        if (resource === "apis" && resourceId && subAction === "rollback" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "rollback release");
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          authorizeApiAction(actor, api, "rollback");

          const body = await readBody(req);
          const target =
            body.toReleaseNo !== undefined
              ? body.toReleaseNo
              : body.releaseNo !== undefined
              ? body.releaseNo
              : body.targetReleaseNo;
          const result = await publication.rollback({
            apiId: resourceId,
            toReleaseNo: target,
            actor: { id: actor.id, roles: actor.roles }
          });
          await recordAudit(store, actor, "api.rollback", "api", resourceId, `Rollback ${resourceId} to release ${target}`);
          sendJson(res, 200, result);
          return;
        }

        // GET /manage/candidates (A2)
        if (resource === "candidates" && !resourceId && req.method === "GET") {
          const allCandidates = await store.candidates.list({ state: query.state });
          const allApis = await store.apis.list();
          const visibleApiIds = new Set(allApis.filter((a) => isApiVisibleToActor(a, actor)).map((a) => a.id));
          const visible = allCandidates.filter((c) => visibleApiIds.has(c.apiId));
          sendJson(res, 200, visible);
          return;
        }

        // GET /manage/candidates/:cid (A2, A4)
        if (resource === "candidates" && resourceId && !subAction && req.method === "GET") {
          const candidate = await store.candidates.get(resourceId);
          if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
          const api = await store.apis.get(candidate.apiId);
          if (!isApiVisibleToActor(api, actor)) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view candidate '${resourceId}'`);
          }
          const approvals = await store.approvals.listForCandidate(resourceId);
          const activeRelease = await store.releases.getActive(candidate.apiId);
          sendJson(res, 200, { candidate, approvals, activeRelease });
          return;
        }

        // POST /manage/candidates/:cid/approve
        if (resource === "candidates" && resourceId && subAction === "approve" && req.method === "POST") {
          checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "approving candidates");
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: { id: actor.id, roles: actor.roles },
            decision: "approve",
            comment: body.comment || ""
          });
          await recordAudit(store, actor, "candidate.approve", "candidate", resourceId, `Approved candidate ${resourceId}`);
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/request-changes
        if (resource === "candidates" && resourceId && subAction === "request-changes" && req.method === "POST") {
          checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "requesting changes");
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: { id: actor.id, roles: actor.roles },
            decision: "request-changes",
            comment: body.comment || ""
          });
          await recordAudit(store, actor, "candidate.request_changes", "candidate", resourceId, `Requested changes on candidate ${resourceId}`);
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/activate (A2)
        if (resource === "candidates" && resourceId && subAction === "activate" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "activating candidate");
          const candidate = await store.candidates.get(resourceId);
          if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
          const api = await store.apis.get(candidate.apiId);
          authorizeApiAction(actor, api, "activate");

          const result = await publication.activate({
            candidateId: resourceId,
            actor: { id: actor.id, roles: actor.roles }
          });
          await recordAudit(store, actor, "candidate.activate", "candidate", resourceId, `Activated release for ${candidate.apiId}`);
          sendJson(res, 200, result);
          return;
        }

        // GET/POST /manage/consumers (A4: field whitelist)
        if (resource === "consumers" && !resourceId) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "managing consumers");
          if (req.method === "GET") {
            const list = await store.consumers.list();
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const { id, name, kind, team, responsiblePerson } = body;
            const created = await identity.createConsumer({ id, name, kind, team, responsiblePerson });
            await recordAudit(store, actor, "consumer.create", "consumer", created.id, `Created consumer '${created.name}'`, { id, name, kind, team });
            sendJson(res, 200, created);
            return;
          }
        }

        // POST /manage/consumers/:id/credentials (A4)
        if (resource === "consumers" && resourceId && subAction === "credentials" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "issuing consumer credentials");
          const body = await readBody(req);
          const { name, expiresAt } = body;
          const cred = await identity.issueConsumerCredential(resourceId, { name, expiresAt });
          await recordAudit(store, actor, "credential.issue", "credential", cred.credentialId, `Issued credential for consumer ${resourceId}`);
          sendJson(res, 200, cred);
          return;
        }

        // POST /manage/consumers/:id/revoke (R7: Existence check & Audit)
        if (resource === "consumers" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking consumer");
          const existing = await store.consumers.get(resourceId);
          if (!existing) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${resourceId}' not found`);
          await store.consumers.update(resourceId, { revokedAt: new Date().toISOString() });
          await recordAudit(store, actor, "consumer.revoke", "consumer", resourceId, `Revoked consumer ${resourceId}`);
          sendJson(res, 200, { revoked: true, consumerId: resourceId });
          return;
        }

        // POST /manage/credentials/:id/revoke (R7)
        if (resource === "credentials" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking credential");
          const success = await store.credentials.revoke(resourceId);
          if (!success) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Credential '${resourceId}' not found`);
          await recordAudit(store, actor, "credential.revoke", "credential", resourceId, `Revoked credential ${resourceId}`);
          sendJson(res, 200, { revoked: true, credentialId: resourceId });
          return;
        }

        // GET/POST /manage/bindings (A4: field whitelist)
        if (resource === "bindings" && !resourceId) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "managing bindings");
          if (req.method === "GET") {
            const filter = {};
            if (query.consumerId) filter.consumerId = query.consumerId;
            if (query.apiId) filter.apiId = query.apiId;
            if (query.environment) filter.environment = query.environment;
            const list = await store.bindings.list(filter);
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const { consumerId, apiId, environment = "prod", allowedFields = [], rateLimitPerMin, expiresAt } = body;
            const consumer = await store.consumers.get(consumerId);
            if (!consumer) {
              throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${consumerId}' not found`);
            }
            const api = await store.apis.get(apiId);
            if (!api) {
              throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
            }
            const activeRelease = await store.releases.getActive(apiId);
            if (activeRelease && activeRelease.definition && Array.isArray(activeRelease.definition.fields)) {
              const allowedSet = new Set(
                activeRelease.definition.fields.filter((f) => f.permission !== "Denied").map((f) => f.name)
              );
              for (const f of allowedFields) {
                if (!allowedSet.has(f)) {
                  throw new KernelError(
                    CODES.SQLAPI_FIELD_DENIED,
                    `Field '${f}' is not allowed in active release of API '${apiId}'`
                  );
                }
              }
            }

            const created = await store.bindings.create({
              consumerId,
              apiId,
              environment,
              allowedFields,
              rateLimitPerMin: rateLimitPerMin || body.rateLimitRps || 100,
              expiresAt: expiresAt || null,
              approvedBy: actor.id
            });
            await recordAudit(store, actor, "binding.create", "binding", created.id, `Created binding for ${consumerId} -> ${apiId}`, { consumerId, apiId, environment });
            sendJson(res, 200, created);
            return;
          }
        }

        // POST /manage/bindings/:id/revoke (R7)
        if (resource === "bindings" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking binding");
          const existing = await store.bindings.get(resourceId);
          if (!existing) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Binding '${resourceId}' not found`);
          await store.bindings.update(resourceId, { revokedAt: new Date().toISOString() });
          await recordAudit(store, actor, "binding.revoke", "binding", resourceId, `Revoked binding ${resourceId}`);
          sendJson(res, 200, { revoked: true, bindingId: resourceId });
          return;
        }

        // GET /manage/invocations (A2, A3)
        if (resource === "invocations" && req.method === "GET") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER], "listing invocations");
          const isPlatform = hasRole(actor, ROLES.PLATFORM_ADMIN) || hasRole(actor, ROLES.API_ADMIN);
          let filter = { ...query };
          if (!isPlatform) {
            const allApis = await store.apis.list();
            const ownedApiIds = allApis.filter((a) => isApiVisibleToActor(a, actor)).map((a) => a.id);
            if (filter.apiId) {
              if (!ownedApiIds.includes(filter.apiId)) {
                throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view invocations for '${filter.apiId}'`);
              }
            }
            if (ownedApiIds.length === 0) {
              sendJson(res, 200, []);
              return;
            } else {
              const allInvocations = await store.invocations.list(filter);
              const filtered = allInvocations.filter((i) => ownedApiIds.includes(i.apiId));
              sendJson(res, 200, filtered);
              return;
            }
          }
          const list = await store.invocations.list(filter);
          sendJson(res, 200, list);
          return;
        }

        // S3: Accounts Management (/manage/accounts)
        if (resource === "accounts") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN], "managing accounts");
          if (!resourceId && req.method === "GET") {
            const list = await identity.listAccounts();
            sendJson(res, 200, list);
            return;
          }
          if (!resourceId && req.method === "POST") {
            const body = await readBody(req);
            const { id, name, roles, team, status } = body;
            const created = await identity.createAccount({ id, name, roles, team, status });
            await recordAudit(store, actor, "account.create", "account", created.id, `Created account ${created.id}`, { id, name, roles, team });
            sendJson(res, 200, created);
            return;
          }
          if (resourceId && req.method === "PATCH") {
            const patch = await readBody(req);
            const updated = await identity.updateAccount(resourceId, patch, actor);
            await recordAudit(store, actor, "account.update", "account", resourceId, `Updated account ${resourceId}`, {
              modifiedFields: Object.keys(patch || {})
            });
            sendJson(res, 200, updated);
            return;
          }
        }

        // S4: Author Tokens Management (/manage/tokens)
        if (resource === "tokens") {
          if (!resourceId && req.method === "GET") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "listing tokens");
            const filter = hasRole(actor, ROLES.PLATFORM_ADMIN) ? query : { accountId: actor.id };
            const list = await identity.listAuthorTokens(filter);
            sendJson(res, 200, list);
            return;
          }
          if (!resourceId && req.method === "POST") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "issuing author token");
            const body = await readBody(req);
            const targetAccountId = hasRole(actor, ROLES.PLATFORM_ADMIN) ? (body.accountId || actor.id) : actor.id;
            const tokenRes = await identity.issueAuthorToken({
              accountId: targetAccountId,
              name: body.name,
              ttlDays: body.ttlDays,
              expiresAt: body.expiresAt
            });
            await recordAudit(store, actor, "token.issue", "token", tokenRes.id, `Issued author token for account ${targetAccountId}`);
            sendJson(res, 200, tokenRes);
            return;
          }
          if (resourceId && subAction === "revoke" && req.method === "POST") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "revoking author token");
            const tok = await store.authorTokens.getById(resourceId);
            if (!tok) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
            if (!hasRole(actor, ROLES.PLATFORM_ADMIN) && tok.accountId !== actor.id) {
              throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to revoke token '${resourceId}'`);
            }
            const success = await identity.revokeAuthorToken(resourceId);
            if (!success) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
            await recordAudit(store, actor, "token.revoke", "token", resourceId, `Revoked author token ${resourceId}`);
            sendJson(res, 200, { revoked: true, id: resourceId });
            return;
          }
        }

        // S5: Data Sources Management (/manage/datasources)
        if (resource === "datasources") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN], "managing data sources");
          if (!resourceId && req.method === "GET") {
            const list = await datasources.list();
            sendJson(res, 200, list);
            return;
          }
          if (!resourceId && req.method === "POST") {
            const body = await readBody(req);
            const { id, name, dialect, connection } = body;
            const created = await datasources.register({ id, name, dialect, connection });
            await recordAudit(store, actor, "datasource.create", "datasource", created.id, `Created data source ${created.id}`);
            sendJson(res, 201, created);
            return;
          }
          if (resourceId && !subAction && req.method === "PATCH") {
            const patch = await readBody(req);
            const updated = await datasources.update(resourceId, patch);
            await recordAudit(store, actor, "datasource.update", "datasource", resourceId, `Updated data source ${resourceId}`, {
              modifiedFields: Object.keys(patch || {})
            });
            sendJson(res, 200, updated);
            return;
          }
          if (resourceId && !subAction && req.method === "DELETE") {
            await datasources.delete(resourceId);
            await recordAudit(store, actor, "datasource.delete", "datasource", resourceId, `Deleted data source ${resourceId}`);
            sendJson(res, 200, { deleted: true, id: resourceId });
            return;
          }
          if (resourceId && subAction === "test" && req.method === "POST") {
            const testRes = await datasources.testConnection(resourceId);
            await recordAudit(store, actor, "datasource.test", "datasource", resourceId, `Tested data source ${resourceId}`, {
              ok: testRes.ok,
              error: testRes.error
            });
            sendJson(res, 200, testRes);
            return;
          }
        }

        // S8: Audit Log Query Endpoint (/manage/audit)
        if (resource === "audit" && req.method === "GET") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN], "viewing audit logs");
          const logs = await store.auditEvents.list(query);
          sendJson(res, 200, logs);
          return;
        }

        // S6: Platform Settings (Read-only effective values)
        if (resource === "settings" && req.method === "GET") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN], "viewing settings");
          sendJson(res, 200, {
            environment: config?.environment || "development",
            storeType: store.kind || (store.db ? "sqlite" : "memory"),
            configSource: configSource || "default",
            limits: {
              defaultMaxRows: config?.limits?.defaultMaxRows ?? 100,
              maxMaxRows: config?.limits?.maxMaxRows ?? 1000,
              defaultTimeoutMs: config?.limits?.defaultTimeoutMs ?? 3000,
              maxTimeoutMs: config?.limits?.maxTimeoutMs ?? 5000,
              defaultRateLimitPerMin: config?.limits?.defaultRateLimitPerMin ?? 100,
              tokenTtlDays: config?.limits?.tokenTtlDays ?? 30
            },
            retention: {
              auditDays: config?.retention?.auditDays ?? 90,
              invocationsDays: config?.retention?.invocationsDays ?? 30
            },
            cors: {
              enabled: !!config?.cors?.enabled,
              allowedOrigins: config?.cors?.allowedOrigins || []
            }
          });
          return;
        }

        sendJson(res, 404, { message: `Manage route not found: ${req.method} ${pathname}` });
        return;
      }

      // 4. Static frontend asset serving
      const asset = STATIC_FILES.get(pathname);
      if (asset) {
        const filePath = path.join(STATIC_ROOT, asset.file);
        if (fs.existsSync(filePath)) {
          let content = fs.readFileSync(filePath);
          if (asset.file === "index.html") {
            const html = content.toString("utf8").replace(
              "<head>",
              '<head><script>window.__DATAAPI_MODE__ = "server";</script>'
            );
            res.writeHead(200, {
              "Content-Type": asset.type,
              "Content-Length": Buffer.byteLength(html)
            });
            res.end(html);
            return;
          }
          res.writeHead(200, { "Content-Type": asset.type });
          res.end(content);
          return;
        }
      }

      sendJson(res, 404, { message: "Not found" });
    } catch (err) {
      sendError(res, err);
    }
  });

  return server;
}

module.exports = {
  createStudioServerApp,
  statusFor,
  matchRouteTemplate,
  checkRole,
  hasRole,
  hasAnyRole,
  isApiVisibleToActor,
  authorizeApiAction
};
