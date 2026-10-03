const http = require("node:http");
const url = require("node:url");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, KernelError } = require("../../kernel/errors");

const STATIC_ROOT = path.resolve(__dirname, "../../..");
const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }]
]);

function statusFor(code) {
  if (code === CODES.SQLAPI_APPROVAL_STALE || code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL || code === CODES.SQLAPI_RELEASE_BASE_STALE) return 409;
  if (code === CODES.SQLAPI_NOT_FOUND || code === CODES.SQLAPI_NO_ACTIVE_RELEASE) return 404;
  if (code === CODES.SQLAPI_UNAUTHENTICATED) return 401;
  if (code === CODES.SQLAPI_FORBIDDEN || code === CODES.SQLAPI_SELF_APPROVAL) return 403;
  if (code === CODES.SQLAPI_FIELD_DENIED) return 403;
  if (code === CODES.SQLAPI_RATE_LIMITED) return 429;
  if (code === CODES.SQLAPI_TIMEOUT) return 504;
  if (code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE) return 503;
  if (code === CODES.SQLAPI_EXECUTION_FAILED || code === CODES.SQLAPI_CONTRACT_MISMATCH) return 500;
  return 400;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-Id, X-DataAPI-Actor"
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof KernelError) {
    sendJson(res, statusFor(err.code), err.toJSON());
    return;
  }
  const message = err && err.message ? err.message : String(err);
  sendJson(res, 400, {
    code: "SQLAPI_BAD_REQUEST",
    message,
    traceId: crypto.randomBytes(4).toString("hex")
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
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

function createStudioServerApp({ store, identity, publication, execution, mcp, datasources }) {
  const server = http.createServer(async (req, res) => {
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-Id, X-DataAPI-Actor"
      });
      res.end();
      return;
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname || "/";
    const query = parsedUrl.query || {};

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
          sendJson(res, 200, { catalog });
          return;
        }

        // Match published route path to active API release
        const targetPath = pathname.slice(4); // remove /svc
        const allApis = await store.apis.list();
        let matchedApi = null;
        let matchedRelease = null;

        for (const a of allApis) {
          const rel = await store.releases.getActive(a.id);
          if (rel && rel.definition && rel.definition.api) {
            const apiPath = rel.definition.api.path;
            const apiMethod = (rel.definition.api.method || "GET").toUpperCase();
            if (req.method === apiMethod && (targetPath === apiPath || targetPath === apiPath.replace(/\{[^}]+\}/g, ":id"))) {
              matchedApi = a;
              matchedRelease = rel;
              break;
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

        const requestedFields = query.fields ? String(query.fields).split(",").map((s) => s.trim()) : null;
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

        sendJson(res, 200, execResult);
        return;
      }

      // 3. Management API: /manage/...
      if (pathname.startsWith("/manage")) {
        const parts = pathname.split("/").filter(Boolean); // e.g. ["manage", "apis"]
        const resource = parts[1];
        const resourceId = parts[2];
        const subAction = parts[3];

        // Actor authentication (session or author token or header fallback in dev)
        const token = extractBearer(req);
        let actor = null;
        if (token) {
          actor = await identity.authenticateAuthor(token);
        }
        if (!actor) {
          actor = { id: req.headers["x-dataapi-actor"] || "admin", roles: ["platform-admin", "reviewer", "developer-owner"] };
        }

        // GET /manage/apis
        if (resource === "apis" && !resourceId && req.method === "GET") {
          const apis = await store.apis.list();
          const list = await Promise.all(
            apis.map(async (a) => {
              const active = await store.releases.getActive(a.id);
              const openCands = await store.candidates.list({ apiId: a.id });
              return {
                ...a,
                activeRelease: active,
                candidateCount: openCands.length
              };
            })
          );
          sendJson(res, 200, list);
          return;
        }

        // GET /manage/apis/:id
        if (resource === "apis" && resourceId && !subAction && req.method === "GET") {
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          const active = await store.releases.getActive(resourceId);
          const releases = await store.releases.list(resourceId);
          const candidates = await store.candidates.list({ apiId: resourceId });
          const bindings = await store.bindings.list({ apiId: resourceId });
          sendJson(res, 200, { api, activeRelease: active, releases, candidates, bindings });
          return;
        }

        // POST /manage/apis/:id/candidates (propose)
        if (resource === "apis" && resourceId && subAction === "candidates" && req.method === "POST") {
          const body = await readBody(req);
          const result = await publication.propose({
            apiId: resourceId,
            definition: body.definition || body,
            proposedBy: body.proposedBy || actor,
            proposedVia: "manage_api"
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/apis/:id/activate or rollback
        if (resource === "apis" && resourceId && (subAction === "activate" || subAction === "rollback") && req.method === "POST") {
          const body = await readBody(req);
          const target = body.toReleaseNo !== undefined ? body.toReleaseNo : (body.releaseNo !== undefined ? body.releaseNo : body.targetReleaseNo);
          const result = await publication.rollback({
            apiId: resourceId,
            toReleaseNo: target,
            actor: body.actor || actor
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

        // POST /manage/candidates/:cid/approve
        if (resource === "candidates" && resourceId && subAction === "approve" && req.method === "POST") {
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: body.reviewer || actor,
            decision: "approve",
            comment: body.comment || ""
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/request-changes
        if (resource === "candidates" && resourceId && subAction === "request-changes" && req.method === "POST") {
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: actor,
            decision: "request-changes",
            comment: body.comment || ""
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/activate
        if (resource === "candidates" && resourceId && subAction === "activate" && req.method === "POST") {
          const result = await publication.activate({
            candidateId: resourceId,
            actor
          });
          sendJson(res, 200, result);
          return;
        }

        // GET/POST /manage/consumers
        if (resource === "consumers" && !resourceId) {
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

        // POST /manage/consumers/:id/credentials
        if (resource === "consumers" && resourceId && subAction === "credentials" && req.method === "POST") {
          const body = await readBody(req);
          const cred = await identity.issueConsumerCredential(resourceId, body);
          sendJson(res, 200, cred);
          return;
        }

        // GET/POST /manage/bindings
        if (resource === "bindings") {
          if (req.method === "GET") {
            const list = await store.bindings.list(query);
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const created = await store.bindings.create(body);
            sendJson(res, 200, created);
            return;
          }
        }

        // GET /manage/invocations
        if (resource === "invocations" && req.method === "GET") {
          const list = await store.invocations.list(query);
          sendJson(res, 200, list);
          return;
        }

        // GET/POST /manage/datasources
        if (resource === "datasources") {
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

module.exports = { createStudioServerApp, statusFor };
