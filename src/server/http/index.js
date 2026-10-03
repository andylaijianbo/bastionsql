const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");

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

function sendJson(res, status, payload, { allowCors = false } = {}) {
  const body = JSON.stringify(payload ?? null);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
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

function checkRole(actor, allowedRoles, operationName = "operation") {
  const actorRoles = actor.roles || [];
  const isAllowed = allowedRoles.some((role) =>
    actorRoles.some((ar) => ar.toLowerCase().replace(/[-_ ]/g, "") === role.toLowerCase().replace(/[-_ ]/g, ""))
  );
  if (!isAllowed) {
    throw new KernelError(
      CODES.SQLAPI_FORBIDDEN,
      `Actor '${actor.id}' lacks required role to perform ${operationName}; requires one of: ${allowedRoles.join(", ")}`
    );
  }
}

function createStudioServerApp({ store, identity, publication, execution, mcp, datasources, options = {} }) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname || "/";

    // Extract query parameters, strictly checking for duplicates (H2)
    const query = {};
    for (const [key, value] of reqUrl.searchParams.entries()) {
      if (key in query) {
        sendError(res, new KernelError(CODES.SQLAPI_PARAM_INVALID, `Duplicate query parameter: ${key}`));
        return;
      }
      query[key] = value;
    }

    // CORS preflight handling (P0-4)
    if (req.method === "OPTIONS") {
      if (pathname.startsWith("/manage")) {
        // Management API never exposes open CORS
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-Id"
      });
      res.end();
      return;
    }

    try {
      // 1. MCP Endpoint
      if (pathname === "/mcp") {
        if (req.method !== "POST") {
          sendJson(res, 405, { message: "Method Not Allowed" });
          return;
        }
        const token = extractBearer(req);
        const body = await readBody(req);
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
          sendJson(res, 200, { catalog }, { allowCors: true });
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

        sendJson(res, 200, execResult, { allowCors: true });
        return;
      }

      // 3. Management API: /manage/... (Strict Security: P0-1, P0-2, P0-3, P0-4)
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

        // Insecure local dev bypass ONLY when explicitly enabled
        if (!actor) {
          const clientIp = req.socket.remoteAddress;
          const isLoopback = clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "::ffff:127.0.0.1";
          if (process.env.DATAAPI_DEV_INSECURE === "1" && isLoopback) {
            actor = {
              id: "dev-admin",
              roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.REVIEWER, ROLES.DEVELOPER_OWNER],
              team: "default"
            };
          } else {
            throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Management API requires a valid author Bearer token");
          }
        }

        // GET /manage/apis
        if (resource === "apis" && !resourceId && req.method === "GET") {
          const list = await store.apis.list();
          sendJson(res, 200, list);
          return;
        }

        // GET /manage/apis/:id
        if (resource === "apis" && resourceId && !subAction && req.method === "GET") {
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          const activeRelease = await store.releases.getActive(resourceId);
          const candidates = await store.candidates.list({ apiId: resourceId });
          sendJson(res, 200, { api, activeRelease, candidates });
          return;
        }

        // POST /manage/apis/:id/candidates (propose) - P0-2: identity from token only
        if (resource === "apis" && resourceId && subAction === "candidates" && req.method === "POST") {
          checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.PLATFORM_ADMIN], "proposing candidates");
          const body = await readBody(req);
          const result = await publication.propose({
            apiId: resourceId,
            definition: body.definition || body,
            proposedBy: { id: actor.id, roles: actor.roles },
            proposedVia: "manage_api"
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/apis/:id/debug (H3: debug run)
        if (resource === "apis" && resourceId && subAction === "debug" && req.method === "POST") {
          checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "debug query execution");
          const body = await readBody(req);
          const activeRelease = await store.releases.getActive(resourceId);
          const sql = body.sql || (activeRelease ? activeRelease.definition.sql : null);
          const dsId = body.dataSource || (activeRelease ? activeRelease.definition.api.dataSource : "default");
          if (!sql) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "SQL query is required for debug");

          const result = await datasources.executeQuery(dsId, {
            sql,
            params: body.params || {},
            timeoutMs: body.timeoutMs || 3000,
            maxRows: body.maxRows || 100
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/apis/:id/rollback - P0-2, P0-3
        if (resource === "apis" && resourceId && subAction === "rollback" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "rollback release");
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
          sendJson(res, 200, result);
          return;
        }

        // GET /manage/candidates
        if (resource === "candidates" && !resourceId && req.method === "GET") {
          const list = await store.candidates.list({ state: query.state });
          sendJson(res, 200, list);
          return;
        }

        // GET /manage/candidates/:cid
        if (resource === "candidates" && resourceId && !subAction && req.method === "GET") {
          const candidate = await store.candidates.get(resourceId);
          if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
          const approvals = await store.approvals.listForCandidate(resourceId);
          const activeRelease = await store.releases.getActive(candidate.apiId);
          sendJson(res, 200, { candidate, approvals, activeRelease });
          return;
        }

        // POST /manage/candidates/:cid/approve - P0-2: identity from token only
        if (resource === "candidates" && resourceId && subAction === "approve" && req.method === "POST") {
          checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "approving candidates");
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: { id: actor.id, roles: actor.roles },
            decision: "approve",
            comment: body.comment || ""
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/request-changes - P0-2: identity from token only
        if (resource === "candidates" && resourceId && subAction === "request-changes" && req.method === "POST") {
          checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "requesting changes");
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: { id: actor.id, roles: actor.roles },
            decision: "request-changes",
            comment: body.comment || ""
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/activate - P0-2, P0-3
        if (resource === "candidates" && resourceId && subAction === "activate" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "activating candidate");
          const result = await publication.activate({
            candidateId: resourceId,
            actor: { id: actor.id, roles: actor.roles }
          });
          sendJson(res, 200, result);
          return;
        }

        // GET/POST /manage/consumers - P0-3
        if (resource === "consumers" && !resourceId) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "managing consumers");
          if (req.method === "GET") {
            const list = await store.consumers.list();
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const created = await identity.createConsumer(body);
            sendJson(res, 200, created);
            return;
          }
        }

        // POST /manage/consumers/:id/credentials - P0-3
        if (resource === "consumers" && resourceId && subAction === "credentials" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "issuing consumer credentials");
          const body = await readBody(req);
          const cred = await identity.issueConsumerCredential(resourceId, body);
          sendJson(res, 200, cred);
          return;
        }

        // POST /manage/consumers/:id/revoke (H3)
        if (resource === "consumers" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking consumer");
          await store.consumers.update(resourceId, { revokedAt: new Date().toISOString() });
          sendJson(res, 200, { revoked: true, consumerId: resourceId });
          return;
        }

        // POST /manage/credentials/:id/revoke (H3)
        if (resource === "credentials" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking credential");
          await store.credentials.revoke(resourceId);
          sendJson(res, 200, { revoked: true, credentialId: resourceId });
          return;
        }

        // GET/POST /manage/bindings - P0-3, H4
        if (resource === "bindings" && !resourceId) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "managing bindings");
          if (req.method === "GET") {
            const list = await store.bindings.list(query);
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            // H4 Binding validation
            const consumer = await store.consumers.get(body.consumerId);
            if (!consumer) {
              throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${body.consumerId}' not found`);
            }
            const api = await store.apis.get(body.apiId);
            if (!api) {
              throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${body.apiId}' not found`);
            }
            const activeRelease = await store.releases.getActive(body.apiId);
            if (activeRelease && activeRelease.definition && Array.isArray(activeRelease.definition.fields)) {
              const allowedSet = new Set(
                activeRelease.definition.fields.filter((f) => f.permission !== "Denied").map((f) => f.name)
              );
              for (const f of body.allowedFields || []) {
                if (!allowedSet.has(f)) {
                  throw new KernelError(
                    CODES.SQLAPI_FIELD_DENIED,
                    `Field '${f}' is not allowed in active release of API '${body.apiId}'`
                  );
                }
              }
            }

            const created = await store.bindings.create({
              ...body,
              approvedBy: actor.id
            });
            sendJson(res, 200, created);
            return;
          }
        }

        // POST /manage/bindings/:id/revoke (H3)
        if (resource === "bindings" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking binding");
          await store.bindings.update(resourceId, { revokedAt: new Date().toISOString() });
          sendJson(res, 200, { revoked: true, bindingId: resourceId });
          return;
        }

        // GET /manage/invocations - P0-3, H5
        if (resource === "invocations" && req.method === "GET") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER], "listing invocations");
          const isPlatformAdmin = (actor.roles || []).some((r) => r.toLowerCase().includes("platform"));
          let filter = { ...query };
          if (!isPlatformAdmin) {
            // Limited to APIs managed/owned by this actor/team (H5)
            const apis = await store.apis.list();
            const ownedApiIds = apis
              .filter((a) => a.ownerTeam === actor.team || a.owner === actor.id)
              .map((a) => a.id);
            if (filter.apiId && !ownedApiIds.includes(filter.apiId)) {
              throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view invocations for '${filter.apiId}'`);
            }
          }
          const list = await store.invocations.list(filter);
          sendJson(res, 200, list);
          return;
        }

        // GET/POST /manage/datasources - P0-3
        if (resource === "datasources") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN], "managing data sources");
          if (req.method === "GET") {
            const list = await datasources.list();
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const created = await datasources.register(body);
            sendJson(res, 200, created);
            return;
          }
        }

        sendJson(res, 404, { message: `Manage route not found: ${req.method} ${pathname}` });
        return;
      }

      // 4. Static frontend asset serving
      const asset = STATIC_FILES.get(pathname);
      if (asset) {
        const filePath = path.join(STATIC_ROOT, asset.file);
        if (fs.existsSync(filePath)) {
          const content = fs.readFileSync(filePath);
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

module.exports = { createStudioServerApp, statusFor, matchRouteTemplate, checkRole };
