const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { createKernel } = require("../kernel");
const { CODES, KernelError } = require("../kernel/errors");

const STATIC_ROOT = path.join(__dirname, "../..");
const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }]
]);

const LOCK_CODES = new Set([
  CODES.SQLAPI_LOCK_HELD,
  CODES.SQLAPI_LOCK_REQUIRED,
  CODES.SQLAPI_LOCK_STALE
]);

const API_POST_ACTIONS = {
  validate: "validate",
  debug: "debug",
  submit: "submitReview",
  approve: "approve",
  "request-changes": "requestChanges",
  schedule: "schedule",
  publish: "publish",
  rollback: "rollback"
};

const LOCK_POST_ACTIONS = {
  acquire: "acquireLock",
  renew: "renewLock",
  release: "releaseLock",
  break: "breakLock"
};

function loadStudioActor(workspace) {
  try {
    const studio = yaml.parse(fs.readFileSync(path.join(workspace, "studio.yaml"), "utf8")) || {};
    return studio.actor || null;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function actorId(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value.id || null;
}

function webActor(id) {
  return { id: id || "local-dev", source: "web" };
}

function newTraceId() {
  return crypto.randomBytes(4).toString("hex");
}

function statusFor(code) {
  if (LOCK_CODES.has(code)) return 409;
  if (code === CODES.SQLAPI_APPROVAL_STALE || code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL || code === CODES.SQLAPI_RELEASE_BASE_STALE) return 409;
  if (code === CODES.SQLAPI_NOT_FOUND || code === CODES.SQLAPI_NO_ACTIVE_RELEASE) return 404;
  if (code === CODES.SQLAPI_UNAUTHENTICATED) return 401;
  if (code === CODES.SQLAPI_FORBIDDEN || code === CODES.SQLAPI_SELF_APPROVAL) return 403;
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
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof KernelError) {
    sendJson(res, statusFor(err.code), err.toJSON());
    return;
  }
  const message = err && err.message ? err.message : String(err);
  sendJson(res, 400, { message, traceId: newTraceId() });
}

function serveStatic(res, pathname) {
  const asset = STATIC_FILES.get(pathname);
  if (!asset) return false;
  const filePath = path.join(STATIC_ROOT, asset.file);
  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch {
    return false;
  }
  if (asset.file === "index.html") {
    const html = content.toString("utf8").replace(
      "<head>",
      '<head><script>window.__DATAAPI_MODE__ = "local";</script>'
    );
    res.writeHead(200, {
      "Content-Type": asset.type,
      "Content-Length": Buffer.byteLength(html)
    });
    res.end(html);
    return true;
  }
  res.writeHead(200, {
    "Content-Type": asset.type,
    "Content-Length": content.length
  });
  res.end(content);
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseJsonBody(raw) {
  const text = raw.trim();
  if (!text) return {};
  return JSON.parse(text);
}

function matchRoute(method, pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "api") return null;

  if (parts[1] === "apis") {
    if (parts.length === 2) {
      if (method === "GET") return { op: "listApis" };
      if (method === "POST") return { op: "createApi" };
      return null;
    }
    const id = decodeURIComponent(parts[2]);
    if (parts.length === 3) {
      if (method === "GET") return { op: "loadApi", id };
      if (method === "PUT") return { op: "saveDefinition", id };
      return null;
    }
    if (parts.length === 4) {
      if (method === "GET" && parts[3] === "diff") return { op: "diff", id };
      if (method === "POST" && API_POST_ACTIONS[parts[3]]) {
        return { op: API_POST_ACTIONS[parts[3]], id };
      }
    }
    return null;
  }

  if (parts[1] === "gov" && parts.length === 3 && method === "GET") {
    if (parts[2] === "packages") return { op: "listPackages" };
    if (parts[2] === "policies") return { op: "listPolicies" };
    if (parts[2] === "errors") return { op: "listErrorCodes" };
  }

  if (parts.length === 2 && method === "GET") {
    if (parts[1] === "audit") return { op: "listRecentAudit" };
    if (parts[1] === "session") return { op: "session" };
  }

  if (parts[1] === "locks" && parts.length >= 3) {
    const id = decodeURIComponent(parts[2]);
    if (parts.length === 3 && method === "GET") return { op: "lockStatus", id };
    if (parts.length === 4 && method === "POST" && LOCK_POST_ACTIONS[parts[3]]) {
      return { op: LOCK_POST_ACTIONS[parts[3]], id };
    }
  }

  return null;
}

function dispatch(kernel, route, actor, body, query) {
  const { op, id } = route;
  switch (op) {
    case "listPackages":
      return kernel.listPackages();
    case "listPolicies":
      return kernel.listPolicies();
    case "listErrorCodes":
      return kernel.listErrorCodes();
    case "listRecentAudit":
      return kernel.listRecentAudit({ limit: Number(query.get("limit")) || 20 });
    case "session":
      return { actor: actor.id, mode: "local", verified: false };
    case "listApis":
      return kernel.listApis({
        query: query.get("query") || undefined,
        status: query.get("status") || undefined
      });
    case "createApi":
      return kernel.createApi(body, actor);
    case "loadApi":
      return kernel.loadApi(id);
    case "saveDefinition":
      return kernel.saveDefinition(id, actor, body);
    case "diff":
      return kernel.diff(id);
    case "validate":
      return kernel.validate(id, actor);
    case "debug":
      return kernel.debug(id, actor, { params: body.params, fields: body.fields });
    case "submitReview":
      return kernel.submitReview(id, actor);
    case "approve":
      return kernel.approve(id, actor);
    case "requestChanges":
      return kernel.requestChanges(id, actor);
    case "schedule":
      return kernel.schedule(id, actor);
    case "publish":
      return kernel.publish(id, actor);
    case "rollback":
      return kernel.rollback(id, actor, body);
    case "lockStatus":
      return kernel.loadApi(id).lock;
    case "acquireLock":
      return kernel.acquireLock(id, actor);
    case "renewLock":
      return kernel.renewLock(id, actor);
    case "releaseLock":
      kernel.releaseLock(id, actor);
      return { id };
    case "breakLock":
      kernel.breakLock(id, actor);
      return { id };
    default:
      return undefined;
  }
}

function requestActor(req, fallbackId) {
  const header = req.headers["x-dataapi-actor"];
  const raw = Array.isArray(header) ? header[0] : header;
  const id = (typeof raw === "string" && raw.trim()) || fallbackId;
  return webActor(id);
}

let serveDeprecationWarned = false;

/**
 * @deprecated Use `createStudioServer` (`dataapi server start`) instead.
 * Local authoring preview server kept only for legacy `dataapi serve` compatibility.
 */
function startServer({ workspace, port = 0, actor } = {}) {
  if (!serveDeprecationWarned) {
    serveDeprecationWarned = true;
    try {
      process.stderr.write(
        "[DEPRECATED] `dataapi serve` (`startServer`) is deprecated and will be removed in a future release; use `dataapi server start` instead.\n"
      );
    } catch {
      // Never fail startup if stderr is unavailable.
    }
  }
  const workspacePath = path.resolve(workspace || process.cwd());
  const defaultActorId = actorId(actor) || loadStudioActor(workspacePath) || "local-dev";
  const kernel = createKernel(workspacePath, { actor: webActor(defaultActorId) });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = req.method || "GET";

    try {
      if (method === "GET" && serveStatic(res, url.pathname)) return;

      const route = matchRoute(method, url.pathname);
      if (!route) {
        sendJson(res, 404, { code: CODES.SQLAPI_NOT_FOUND, message: "Not found", traceId: newTraceId() });
        return;
      }

      let body = {};
      if (method === "POST" || method === "PUT") {
        try {
          body = parseJsonBody(await readBody(req));
        } catch {
          sendJson(res, 400, { message: "Invalid JSON body", traceId: newTraceId() });
          return;
        }
      }

      const result = dispatch(kernel, route, requestActor(req, defaultActorId), body, url.searchParams);
      if (route.op === "validate" && result && result.status === "Failed") {
        sendJson(res, 400, {
          code: CODES.SQLAPI_VALIDATION_FAILED,
          message: (result.messages || []).join(" "),
          messages: result.messages,
          traceId: newTraceId()
        });
        return;
      }
      if (route.op === "debug" && result && result.status === "Blocked") {
        sendJson(res, 400, {
          code: result.code || CODES.SQLAPI_VALIDATION_FAILED,
          message: "Debug run blocked",
          traceId: newTraceId()
        });
        return;
      }
      sendJson(res, 200, result ?? null);
    } catch (err) {
      sendError(res, err);
    }
  });

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("error", onError);
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((err) => (err ? closeReject(err) : closeResolve()));
          })
      });
    });
  });
}

module.exports = { startServer };
