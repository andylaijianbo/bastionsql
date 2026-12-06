"use strict";

const http = require("node:http");
const https = require("node:https");
const { CODES, KernelError } = require("../../kernel/errors");
const { checkRole, hasRole, hasAnyRole, isApiVisibleToActor, authorizeApiAction } = require("../support");
const {
  statusFor,
  statusForSessionCode,
  sendJson,
  sendError,
  matchRouteTemplate,
  createTransportSecurityHelpers,
  createResponseSender,
  handleCorsPreflight,
  parseQueryParams,
  serveStaticAsset
} = require("../../surfaces/http-common/transport.ts");
const { createMiddleware, wrapRequestObservability } = require("../../surfaces/http-common/middleware.ts");
const { createOpsHandler } = require("../../surfaces/ops/routes.ts");
const { createAuthHandler } = require("../../surfaces/auth/routes.ts");
const { createMcpTransport } = require("../../surfaces/mcp-consumer/transport.ts");
const { createAuthoringMcpTransport } = require("../../surfaces/mcp-author/transport.ts");
const { createHttpConsumerHandler } = require("../../surfaces/http-consumer/routes.ts");
const { createManageHandler } = require("../../surfaces/http-manage/index.ts");

const VALID_ROLES = new Set(["all", "control", "data"]);

function createStudioServerApp(deps) {
  const {
    store,
    identity,
    publication,
    acceptance = null,
    writeTickets = null,
    execution,
    mcp,
    authoringMcp = null,
    datasources,
    config = {},
    configSource = "default",
    options = {},
    tls = null,
    role = undefined,
    retentionStatus = null,
    secretConfigured = null,
    isDevInsecure = null,
    paramHashKey = null,
    sharedAuthFailureLimiter = null,
    clusterStatus = null,
    policyStatus = null,
    policyDetail = null,
    jobsStatus = null,
    logger = null,
    jobHistory = null,
    jobsRun = null,
    datasourceHealth = null,
    servingMetrics = null,
    tracing = null,
    openApiValidator = null,
    metricsToken = null,
    publishMetricsGauges = null,
    auth = null,
    keysRotate = null,
    publishChange = null,
    eventBus = null,
    invocationSummaryLimits = null
  } = deps;

  const effectiveRole = role || options?.role || config?.role || "all";
  if (!VALID_ROLES.has(effectiveRole)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Invalid server role '${effectiveRole}'. Must be one of: all, control, data`
    );
  }
  const controlEnabled = effectiveRole === "all" || effectiveRole === "control";
  const dataEnabled = effectiveRole === "all" || effectiveRole === "data";

  const transport = createTransportSecurityHelpers({ config, auth });
  const middleware = createMiddleware({
    store,
    identity,
    auth,
    config,
    isDevInsecure,
    sharedAuthFailureLimiter,
    metricsToken,
    trustedClientIp: transport.trustedClientIp,
    cookieSessionTransportAllowed: transport.cookieSessionTransportAllowed,
    SESSION_COOKIE_TRANSPORT_MESSAGE: transport.SESSION_COOKIE_TRANSPORT_MESSAGE,
    invocationSummaryLimits
  });

  const handleOpsRequest = createOpsHandler({
    store,
    servingMetrics,
    authorizeMetrics: middleware.authorizeMetrics,
    publishMetricsGauges
  });
  const handleAuthRequest = createAuthHandler({
    auth,
    identity,
    trustedClientIp: transport.trustedClientIp,
    cookieSessionTransportAllowed: transport.cookieSessionTransportAllowed,
    registerAuthFailure: middleware.registerAuthFailure,
    SESSION_COOKIE_TRANSPORT_MESSAGE: transport.SESSION_COOKIE_TRANSPORT_MESSAGE
  });
  const mcpTransport = createMcpTransport({
    store,
    identity,
    mcp,
    config,
    publishChange,
    auth,
    cookieSessionTransportAllowed: transport.cookieSessionTransportAllowed
  });
  const authoringMcpTransport = authoringMcp ? createAuthoringMcpTransport({ authoringMcp, config, middleware, trustedClientIp: transport.trustedClientIp }) : null;
  const handleHttpConsumerRequest = createHttpConsumerHandler({
    store,
    identity,
    execution,
    config,
    openApiValidator,
    auth,
    cookieSessionTransportAllowed: transport.cookieSessionTransportAllowed,
    eventBus
  });
  const handleManageRequest = createManageHandler({
    store,
    identity,
    publication,
    acceptance,
    writeTickets,
    eventBus,
    execution,
    datasources,
    auth,
    config,
    configSource,
    paramHashKey,
    retentionStatus,
    secretConfigured,
    clusterStatus,
    policyStatus,
    policyDetail,
    jobsStatus,
    jobHistory,
    jobsRun,
    datasourceHealth,
    tracing,
    keysRotate,
    middleware,
    broadcastToolsChanged: mcpTransport.broadcastToolsChanged,
    broadcastToolsChangedByApi: mcpTransport.broadcastToolsChangedByApi
  });

  const inflight = { count: 0 };

  const handleRequest = async (req, res, requestTraceId = null) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname || "/";
    const sendResponse = createResponseSender(req, res, config);

    let query;
    try {
      query = parseQueryParams(reqUrl);
    } catch (err) {
      sendError(res, err, requestTraceId);
      return;
    }

    if (handleCorsPreflight(req, res, pathname, config)) return;

    const ctx = { req, res, reqUrl, pathname, query, requestTraceId, sendResponse };
    try {
      if (await handleOpsRequest(ctx)) return;
      if (controlEnabled && (await handleAuthRequest(ctx))) return;
      if (controlEnabled && authoringMcpTransport && (await authoringMcpTransport.handleAuthoringMcpRequest(ctx))) return;
      if (dataEnabled && (await mcpTransport.handleMcpRequest(ctx))) return;
      if (dataEnabled && (await handleHttpConsumerRequest(ctx))) return;
      if (controlEnabled && (await handleManageRequest(ctx))) return;
      if (controlEnabled && serveStaticAsset(pathname, res)) return;
      sendJson(res, 404, { message: "Not found" });
    } catch (err) {
      sendError(res, err, requestTraceId);
    }
  };

  const handler = wrapRequestObservability({ inflight, servingMetrics, tracing, logger, config, handleRequest });
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.tlsEnabled = Boolean(tls);
  server.inflightRequests = () => inflight.count;
  server.notifyMcpToolsChanged = mcpTransport.notifyMcpToolsChanged;
  server.closeMcpStreams = mcpTransport.closeMcpStreams;
  server.closeManageStreams = handleManageRequest.closeStreams;
  server.mcpTransportStats = mcpTransport.mcpTransportStats;
  return server;
}

module.exports = {
  createStudioServerApp,
  statusFor,
  statusForSessionCode,
  matchRouteTemplate,
  checkRole,
  hasRole,
  hasAnyRole,
  isApiVisibleToActor,
  authorizeApiAction
};
