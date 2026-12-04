"use strict";

import type { ManageRequestContext } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { analyzeSql } = require("../../kernel/sql");
const { hmacParamHash } = require("../../server/execution");
const {
  recordAudit,
  withTransaction,
  isApiVisibleToActor,
  checkRole,
  authorizeApiAction
} = require("../../server/support");
const { sendJson, readBody } = require("../http-common/transport.ts");

type ApisCandidatesDeps = {
  store: any;
  publication: any;
  execution: any;
  datasources: any;
  config: any;
  paramHashKey: string | null;
  broadcastToolsChangedByApi: (apiId: string, environment?: string | null) => Promise<void>;
};

const API_ID_REGEX = /^[a-z0-9][a-z0-9-]{2,63}$/;

function createApisCandidatesManageHandler({
  store,
  publication,
  execution,
  datasources,
  config,
  paramHashKey,
  broadcastToolsChangedByApi
}: ApisCandidatesDeps) {
  return async function handleApisCandidatesManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, query, sendResponse, resource, resourceId, subAction, actor, requestTraceId } = ctx;

    // GET /manage/apis (A2, A4)
    if (resource === "apis" && !resourceId && req.method === "GET") {
      const list: any[] = await store.apis.list();
      const visible = list.filter((a) => isApiVisibleToActor(a, actor));
      sendResponse(200, visible);
      return true;
    }

    // GET /manage/apis/:id (A2, A4)
    if (resource === "apis" && resourceId && !subAction && req.method === "GET") {
      const api = await store.apis.get(resourceId);
      if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
      if (!isApiVisibleToActor(api, actor)) {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view API '${resourceId}'`);
      }
      const activeRelease = await store.releases.getActive(resourceId);
      const candidates: any[] = await store.candidates.list({ apiId: resourceId });
      // The releases the open candidates were proposed from (review-08 §4).
      // A candidate records the `baseReleaseNo` it was created against, and
      // that release — not whatever is active now — is what a "what does this
      // candidate change" view must compare with. Only the referenced
      // releases are returned, so the response stays bounded by the number of
      // candidates rather than by the whole append-only release history.
      const baseReleaseNos = [
        ...new Set(
          candidates
            .map((candidate) => candidate.baseReleaseNo)
            .filter((releaseNo) => Number.isInteger(releaseNo) && releaseNo > 0)
        )
      ];
      const baseReleases: any[] = [];
      for (const releaseNo of baseReleaseNos) {
        const release = await store.releases.get(resourceId, releaseNo);
        if (release) baseReleases.push(release);
      }
      baseReleases.sort((left, right) => left.releaseNo - right.releaseNo);
      sendJson(res, 200, { api, activeRelease, candidates, baseReleases });
      return true;
    }

    // POST /manage/apis/:id/candidates (propose) - A2: First propose assigns ownerTeam
    if (resource === "apis" && resourceId && subAction === "candidates" && req.method === "POST") {
      checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.PLATFORM_ADMIN], "proposing candidates");
      if (!API_ID_REGEX.test(resourceId)) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `API id '${resourceId}' is invalid. Must match ^[a-z0-9][a-z0-9-]{2,63}$`
        );
      }
      const body = await readBody(req);
      const existingApi = await store.apis.get(resourceId);
      if (existingApi) {
        authorizeApiAction(actor, existingApi, "propose");
      }
      const result = await publication.propose({
        apiId: resourceId,
        definition: body.definition || body,
        proposedBy: { id: actor.id, roles: actor.roles, team: actor.team },
        actor,
        proposedVia: "manage_api"
      });
      sendJson(res, 200, result);
      return true;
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
      let def: any = null;
      const candidates: any[] = await store.candidates.list({ apiId: resourceId });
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

      const requestedFieldNames: string[] | null = body.fields
        ? Array.isArray(body.fields)
          ? body.fields
          : [body.fields]
        : body.field
          ? [body.field]
          : null;

      // Delegate to unified ExecutionService.executeDebug when available (execution-spi).
      if (execution && typeof execution.executeDebug === "function") {
        const debugResult = await execution.executeDebug({
          actor,
          apiId: resourceId,
          definition: def,
          params: body.params || {},
          requestedFields: requestedFieldNames,
          maxRows: body.maxRows,
          timeoutMs: body.timeoutMs,
          environment: body.environment || config?.environment || "prod",
          requestId: requestTraceId
        });
        sendJson(res, 200, debugResult);
        return true;
      }

      // Thin fallback for standalone pre-merge execution without executeDebug.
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
      const maxRows = Math.min(
        serverDebugMaxRows,
        Math.max(1, !Number.isNaN(requestedMaxRows) && requestedMaxRows > 0 ? requestedMaxRows : serverDebugMaxRows)
      );
      const requestedTimeout = Number(body.timeoutMs);
      const timeoutMs = Math.min(
        serverDebugTimeoutMs,
        Math.max(10, !Number.isNaN(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : serverDebugTimeoutMs)
      );

      // Field permissions
      const declaredFields: any[] = def.fields || [];
      const deniedFieldNames = new Set<string>(
        declaredFields.filter((f) => f.permission === "Denied").map((f) => f.name)
      );

      // Check if caller explicitly requested a denied field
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
      const filteredRows: Array<Record<string, unknown>> = (execRes.rows || []).map((row: Record<string, unknown>) => {
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          if (!deniedFieldNames.has(k)) {
            clean[k] = v;
          }
        }
        return clean;
      });

      const omittedFields = Array.from(deniedFieldNames);

      // Write invocation record (channel: "debug")
      // Invocation and audit share one transaction, and the parameter hash
      // uses the instance-resolved key instead of the global default.
      await withTransaction(store, async () => {
        await store.invocations.create({
          apiId: resourceId,
          channel: "debug",
          paramHash: hmacParamHash(body.params || {}, paramHashKey),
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
      });

      sendJson(res, 200, {
        status: "200 OK",
        rows: String(filteredRows.length),
        resultRows: filteredRows,
        omittedFields,
        durationMs
      });
      return true;
    }

    // POST /manage/apis/:id/rollback - A2
    if (resource === "apis" && resourceId && subAction === "rollback" && req.method === "POST") {
      checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "rollback release");
      const body = await readBody(req);
      const target =
        body.toReleaseNo !== undefined
          ? body.toReleaseNo
          : body.releaseNo !== undefined
            ? body.releaseNo
            : body.targetReleaseNo;
      const api = await store.apis.get(resourceId);
      if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
      authorizeApiAction(actor, api, "rollback");

      const result = await publication.rollback({
        apiId: resourceId,
        toReleaseNo: target,
        actor: { id: actor.id, roles: actor.roles, team: actor.team },
        // R207-04: the requested environment is validated against the
        // release's own environment inside publication.rollback.
        environment: body.environment
      });
      // A rollback changes what every consumer bound to this API can call
      // (review-08 §2), so each of them is told, not just the caller.
      await broadcastToolsChangedByApi(resourceId, result && result.environment ? result.environment : body.environment);
      sendJson(res, 200, result);
      return true;
    }

    // GET /manage/candidates (A2)
    if (resource === "candidates" && !resourceId && req.method === "GET") {
      const allCandidates: any[] = await store.candidates.list({ state: query.state });
      const allApis: any[] = await store.apis.list();
      const visibleApiIds = new Set(allApis.filter((a) => isApiVisibleToActor(a, actor)).map((a) => a.id));
      const visible = allCandidates.filter((c) => visibleApiIds.has(c.apiId));
      sendJson(res, 200, visible);
      return true;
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
      return true;
    }

    // GET /manage/candidates/:cid/impact (review-06 §3): the change impact,
    // computed from real store data and scoped to the owning team/admin.
    if (resource === "candidates" && resourceId && subAction === "impact" && req.method === "GET") {
      const impact = await publication.impact({ candidateId: resourceId, actor });
      sendJson(res, 200, impact);
      return true;
    }

    // POST /manage/candidates/:cid/approve
    if (resource === "candidates" && resourceId && subAction === "approve" && req.method === "POST") {
      checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "approving candidates");
      const body = await readBody(req);
      const result = await publication.approve({
        candidateId: resourceId,
        reviewer: { id: actor.id, roles: actor.roles, team: actor.team },
        actor,
        decision: "approve",
        comment: body.comment || ""
      });
      sendJson(res, 200, result);
      return true;
    }

    // POST /manage/candidates/:cid/request-changes
    if (resource === "candidates" && resourceId && subAction === "request-changes" && req.method === "POST") {
      checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "requesting changes");
      const body = await readBody(req);
      const result = await publication.approve({
        candidateId: resourceId,
        reviewer: { id: actor.id, roles: actor.roles, team: actor.team },
        actor,
        decision: "request-changes",
        comment: body.comment || ""
      });
      sendJson(res, 200, result);
      return true;
    }

    // POST /manage/candidates/:cid/activate (A2)
    if (resource === "candidates" && resourceId && subAction === "activate" && req.method === "POST") {
      checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "activating candidate");
      const candidate = await store.candidates.get(resourceId);
      if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
      const api = await store.apis.get(candidate.apiId);
      authorizeApiAction(actor, api, "activate");

      // The environment is never an upgrade path: publication.activate
      // refuses any mismatch with the candidate's own environment.
      const activateBody = await readBody(req);
      const result = await publication.activate({
        candidateId: resourceId,
        actor: { id: actor.id, roles: actor.roles, team: actor.team },
        environment: activateBody && activateBody.environment
      });
      // Activation is the other change that rewrites the tool list every
      // consumer bound to this API sees (review-08 §2).
      await broadcastToolsChangedByApi(
        candidate.apiId,
        (result && result.environment) || (activateBody && activateBody.environment)
      );
      sendJson(res, 200, result);
      return true;
    }

    return false;
  };
}

module.exports = { createApisCandidatesManageHandler };
