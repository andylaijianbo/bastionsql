"use strict";

import type { ManageRequestContext, MiddlewareHelpers, RequestContext } from "../http-common/types.ts";

const { sendJson } = require("../http-common/transport.ts");
const { createApisCandidatesManageHandler } = require("./apis-candidates.ts");
const { createConsumersBindingsManageHandler } = require("./consumers-bindings.ts");
const { createDatasourcesManageHandler } = require("./datasources.ts");
const { createAuditOpsManageHandler } = require("./audit-ops.ts");
const { createIdentityTokensManageHandler } = require("./identity-tokens.ts");
const { createManageEventsStream } = require("./events.ts");

type ManageHandlerDeps = {
  store: any;
  identity: any;
  publication: any;
  acceptance?: any;
  writeTickets?: any;
  eventBus?: any;
  execution: any;
  datasources: any;
  auth: any;
  config: any;
  configSource: string;
  paramHashKey: string | null;
  retentionStatus: (() => unknown) | null;
  secretConfigured: { secretKey?: boolean; paramHashKey?: boolean } | null;
  clusterStatus: (() => unknown) | null;
  policyStatus: (() => unknown) | null;
  policyDetail: (() => unknown[]) | null;
  jobsStatus: (() => Promise<unknown>) | null;
  jobHistory: ((name: string, limit: number) => Promise<unknown>) | null;
  jobsRun: ((name: string, meta?: Record<string, unknown>) => Promise<unknown>) | null;
  datasourceHealth: (() => Promise<unknown>) | null;
  tracing: any;
  keysRotate: ((actor: unknown) => Promise<any>) | null;
  middleware: MiddlewareHelpers;
  broadcastToolsChanged: (consumerId?: string | null) => void;
  broadcastToolsChangedByApi: (apiId: string, environment?: string | null) => Promise<void>;
};

function createManageHandler(deps: ManageHandlerDeps) {
  const { middleware } = deps;
  const eventsStream = createManageEventsStream({ eventBus: deps.eventBus || null });

  const subHandlers = [
    (manageCtx: ManageRequestContext) => Promise.resolve(eventsStream.handle(manageCtx)),
    createIdentityTokensManageHandler({
      store: deps.store,
      identity: deps.identity,
      auth: deps.auth,
      requireAuthorization: middleware.requireAuthorization
    }),
    createApisCandidatesManageHandler({
      store: deps.store,
      publication: deps.publication,
      acceptance: deps.acceptance,
      writeTickets: deps.writeTickets,
      eventBus: deps.eventBus,
      execution: deps.execution,
      datasources: deps.datasources,
      config: deps.config,
      paramHashKey: deps.paramHashKey,
      broadcastToolsChangedByApi: deps.broadcastToolsChangedByApi
    }),
    createConsumersBindingsManageHandler({
      store: deps.store,
      identity: deps.identity,
      eventBus: deps.eventBus,
      requireAuthorization: middleware.requireAuthorization,
      broadcastToolsChanged: deps.broadcastToolsChanged
    }),
    createDatasourcesManageHandler({
      store: deps.store,
      datasources: deps.datasources,
      requireAuthorization: middleware.requireAuthorization
    }),
    createAuditOpsManageHandler({
      store: deps.store,
      identity: deps.identity,
      config: deps.config,
      configSource: deps.configSource,
      retentionStatus: deps.retentionStatus,
      secretConfigured: deps.secretConfigured,
      clusterStatus: deps.clusterStatus,
      policyStatus: deps.policyStatus,
      policyDetail: deps.policyDetail,
      jobsStatus: deps.jobsStatus,
      jobHistory: deps.jobHistory,
      jobsRun: deps.jobsRun,
      datasourceHealth: deps.datasourceHealth,
      tracing: deps.tracing,
      keysRotate: deps.keysRotate,
      requireAuthorization: middleware.requireAuthorization,
      visibleInvocations: middleware.visibleInvocations,
      summaryLimits: middleware.summaryLimits
    })
  ];

  async function handleManageRequest(ctx: RequestContext): Promise<boolean> {
    const { req, res, pathname } = ctx;
    if (!pathname.startsWith("/manage")) return false;

    const parts = pathname.split("/").filter(Boolean); // e.g. ["manage", "apis", "cand_1", "approve"]
    const resource = parts[1];
    const resourceId = parts[2];
    const subAction = parts[3];

    const authResult = await middleware.authenticateManageActor(req, res);
    if (authResult.handled || !authResult.actor) return true;

    const manageCtx: ManageRequestContext = {
      ...ctx,
      parts,
      resource,
      resourceId,
      subAction,
      actor: authResult.actor,
      sessionToken: authResult.sessionToken
    };

    for (const handle of subHandlers) {
      if (await handle(manageCtx)) return true;
    }

    sendJson(res, 404, { message: `Manage route not found: ${req.method} ${pathname}` });
    return true;
  }

  handleManageRequest.closeStreams = eventsStream.close;
  return handleManageRequest;
}

module.exports = { createManageHandler };
