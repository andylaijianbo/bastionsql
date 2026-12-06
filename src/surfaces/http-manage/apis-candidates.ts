"use strict";

import type { ManageRequestContext } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { analyzeSql, validateConsumptionSql } = require("../../kernel/sql");
const { validateParamDefinitions } = require("../../kernel/param-schema");
const {
  isApiVisibleToActor,
  checkRole,
  authorizeApiAction
} = require("../../server/support");
const { sendJson, readBody } = require("../http-common/transport.ts");

type ApisCandidatesDeps = {
  store: any;
  publication: any;
  acceptance?: any;
  writeTickets?: any;
  eventBus?: any;
  execution: any;
  datasources?: any;
  config: any;
  paramHashKey?: string | null;
  broadcastToolsChangedByApi: (apiId: string, environment?: string | null) => Promise<void>;
};

const API_ID_REGEX = /^[a-z0-9][a-z0-9-]{2,63}$/;

function createApisCandidatesManageHandler({
  store,
  publication,
  acceptance = null,
  writeTickets = null,
  eventBus = null,
  execution,
  datasources = null,
  config,
  broadcastToolsChangedByApi
}: ApisCandidatesDeps) {
  function emitDomainEvent(event: Record<string, unknown>) {
    if (eventBus && typeof eventBus.publish === "function") {
      Promise.resolve(eventBus.publish({ ...event, timestamp: new Date().toISOString() })).catch(() => {});
    }
  }
  return async function handleApisCandidatesManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, query, sendResponse, resource, resourceId, subAction, actor, requestTraceId } = ctx;

    // POST /manage/validate — stateless authoring validation + SQL parameter/column inference
    if (resource === "validate" && !resourceId && req.method === "POST") {
      checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "validating definitions");
      const body = await readBody(req);
      const def =
        body && body.definition && typeof body.definition === "object" && !Array.isArray(body.definition)
          ? body.definition
          : body && typeof body === "object" && !Array.isArray(body)
            ? body
            : {};
      const apiMeta = def.api && typeof def.api === "object" && !Array.isArray(def.api) ? def.api : {};
      const sql = typeof def.sql === "string" ? def.sql : "";
      const paramsList = Array.isArray(def.params) ? def.params : [];
      const fieldsList = Array.isArray(def.fields) ? def.fields : [];
      const kind = String(apiMeta.kind || (apiMeta.upstream || apiMeta.backend ? "http-upstream" : "sql-read"));
      const operation = String(apiMeta.operation || (kind === "sql-write" ? "UPDATE" : "SELECT")).toUpperCase();

      const messages: string[] = [];
      let inferred = {
        placeholders: [] as string[],
        outputColumns: [] as string[],
        outputColumnsResolved: false,
        statementType: operation,
        hasWildcard: false,
        isReadOnly: kind !== "sql-write"
      };

      const paramErrors = validateParamDefinitions(paramsList);
      messages.push(...paramErrors);

      if (kind === "http-upstream") {
        const rawUrl = apiMeta.upstream?.url || apiMeta.backend?.baseUrl || "";
        if (!rawUrl || !/^https?:\/\//i.test(String(rawUrl).trim())) {
          messages.push("http-upstream 需要配置有效的 HTTP(S) 上游 URL。");
        }
      } else if (kind === "python-transform") {
        const script = typeof apiMeta.python === "string" ? apiMeta.python : typeof def.python === "string" ? def.python : "";
        if (!script.trim() || !/\bdef\s+transform\s*\(/.test(script)) {
          messages.push("python-transform 需要定义 def transform(rows, params): 函数。");
        }
      } else {
        let dialect = typeof apiMeta.dialect === "string" && apiMeta.dialect ? apiMeta.dialect : "";
        if (!dialect && typeof apiMeta.dataSource === "string" && apiMeta.dataSource && datasources?.get) {
          const ds = await datasources.get(apiMeta.dataSource);
          if (ds && typeof ds.dialect === "string" && ds.dialect) dialect = ds.dialect;
        }
        if (!dialect) dialect = "postgresql";
        const analysis = analyzeSql(sql, { dialect, operation });
        inferred = {
          placeholders: Array.isArray(analysis?.placeholders) ? analysis.placeholders : [],
          outputColumns: Array.isArray(analysis?.outputColumns) ? analysis.outputColumns : [],
          outputColumnsResolved: Boolean(analysis?.outputColumnsResolved),
          statementType: String(analysis?.statementType || operation),
          hasWildcard: Boolean(analysis?.hasWildcard),
          isReadOnly: Boolean(analysis?.isReadOnly)
        };
        if (kind === "sql-write" || ["INSERT", "UPDATE", "DELETE"].includes(operation)) {
          if (!sql.trim()) messages.push("SQL 必填。");
          else if (!analysis?.isValid) messages.push(analysis?.error || "SQL 解析失败。");
          else if (analysis?.isMultiple) messages.push("仅允许执行单个 SQL 语句。");
          else {
            const declaredSet = new Set(paramsList.map((p: any) => p?.name).filter(Boolean));
            for (const ph of inferred.placeholders) {
              if (!declaredSet.has(ph)) messages.push(`未声明的参数占位符: :${ph}`);
            }
          }
        } else {
          const sqlRes = validateConsumptionSql(sql, { dialect, operation, params: paramsList, fields: fieldsList });
          messages.push(...(sqlRes.errors || []));
        }
      }

      const uniqueMessages = Array.from(new Set(messages));
      const valid = uniqueMessages.length === 0;
      sendJson(res, 200, {
        status: valid ? "Passed" : "Failed",
        valid,
        messages: uniqueMessages,
        inferred
      });
      return true;
    }

    // GET /manage/apis (A2, A4)
    if (resource === "apis" && !resourceId && req.method === "GET") {
      const list: any[] = await store.apis.list();
      const visible = list.filter((a) => isApiVisibleToActor(a, actor));
      const environment = String((query && query.environment) || config?.environment || "prod");
      const activeByApiId = new Map<string, any>();
      if (typeof store?.releases?.listActive === "function") {
        const activeEntries: Array<{ api: any; release: any }> = (await store.releases.listActive(environment)) || [];
        for (const entry of activeEntries) {
          if (entry?.api?.id && entry?.release) activeByApiId.set(entry.api.id, entry.release);
        }
      } else if (typeof store?.releases?.getActive === "function") {
        const pairs = await Promise.all(
          visible.map(async (a) => {
            const release = await store.releases.getActive(a.id, environment);
            return release ? [a.id, release] : null;
          })
        );
        for (const pair of pairs) {
          if (pair) activeByApiId.set(pair[0], pair[1]);
        }
      }
      const candidatesByApiId = new Map<string, any[]>();
      if (typeof store?.candidates?.list === "function") {
        const allCandidates: any[] = (await store.candidates.list()) || [];
        for (const cand of allCandidates) {
          if (!cand || !cand.apiId) continue;
          const bucket = candidatesByApiId.get(cand.apiId);
          if (bucket) bucket.push(cand);
          else candidatesByApiId.set(cand.apiId, [cand]);
        }
      }
      const openStates = new Set(["Proposed", "Ready", "AwaitingApproval", "ChangesRequested"]);
      const reviewStates = new Set(["Ready", "AwaitingApproval", "ChangesRequested"]);
      const enriched = visible.map((a) => {
        const activeRelease = activeByApiId.get(a.id) || null;
        const apiCandidates = candidatesByApiId.get(a.id) || [];
        const openCandidate = [...apiCandidates].reverse().find((c) => openStates.has(c.state)) || null;
        const latestCandidate = apiCandidates.length ? apiCandidates[apiCandidates.length - 1] : null;
        const latestDef = (openCandidate && openCandidate.definition) || (activeRelease && activeRelease.definition) || (latestCandidate && latestCandidate.definition) || null;
        const apiMeta = latestDef?.api || {};
        const fields = Array.isArray(latestDef?.fields) ? latestDef.fields : [];
        const kind = apiMeta.kind || (apiMeta.upstream || apiMeta.backend ? "http-upstream" : "sql-read");
        const operation = String(apiMeta.operation || (kind === "sql-write" ? "UPDATE" : "SELECT")).toUpperCase();
        const method = String(apiMeta.method || (operation === "SELECT" ? "GET" : "POST")).toUpperCase();
        const hasActiveRelease = Boolean(activeRelease);
        const activeReleaseNo = activeRelease?.releaseNo ?? a.activeReleaseNo ?? null;
        const status = openCandidate && reviewStates.has(openCandidate.state)
          ? "Review"
          : hasActiveRelease
            ? "Published"
            : "Draft";
        const risk = kind === "sql-write" || operation === "INSERT" || operation === "UPDATE" || operation === "DELETE"
          ? "High"
          : fields.some((f: any) => f && f.permission === "Denied")
            ? "Medium"
            : "Low";
        return {
          ...a,
          name: apiMeta.name || a.name || a.id,
          method,
          path: apiMeta.path || a.path || "",
          operation,
          kind,
          dataSource: apiMeta.dataSource || a.dataSource || "",
          toolset: apiMeta.toolset || "",
          hasActiveRelease,
          activeReleaseNo,
          version: activeRelease?.releaseNo ?? a.activeReleaseNo ?? 0,
          status,
          risk,
          openCandidateState: openCandidate ? openCandidate.state : null,
          openCandidateId: openCandidate ? openCandidate.id : null
        };
      });
      sendResponse(200, enriched);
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
      emitDomainEvent({
        type: "candidate.updated",
        apiId: resourceId,
        candidateId: result?.candidate?.id,
        state: result?.candidate?.state,
        environment: result?.candidate?.environment || "prod",
        action: "propose"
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

      // Delegate directly to unified ExecutionService.executeDebug.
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
      const rollbackEnv = result && result.environment ? result.environment : body.environment;
      await broadcastToolsChangedByApi(resourceId, rollbackEnv);
      emitDomainEvent({
        type: "release.activated",
        apiId: resourceId,
        environment: rollbackEnv || "prod",
        releaseNo: result && result.releaseNo,
        actorId: actor.id
      });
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
      emitDomainEvent({
        type: "candidate.updated",
        apiId: result?.candidate?.apiId || result?.apiId || "",
        candidateId: resourceId,
        state: result?.candidateState || result?.candidate?.state,
        environment: result?.environment || result?.candidate?.environment || "prod",
        action: "approve"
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
      emitDomainEvent({
        type: "candidate.updated",
        apiId: result?.candidate?.apiId || result?.apiId || "",
        candidateId: resourceId,
        state: result?.candidateState || result?.candidate?.state,
        environment: result?.environment || result?.candidate?.environment || "prod",
        action: "request-changes"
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
        environment: activateBody && activateBody.environment,
        compatibilityAck: activateBody && activateBody.compatibilityAck,
        emergencyRevocation: activateBody && activateBody.emergencyRevocation
      });
      // Activation is the other change that rewrites the tool list every
      // consumer bound to this API sees (review-08 §2).
      const activatedEnv = (result && result.environment) || (activateBody && activateBody.environment);
      await broadcastToolsChangedByApi(candidate.apiId, activatedEnv);
      emitDomainEvent({
        type: "release.activated",
        apiId: candidate.apiId,
        environment: activatedEnv || "prod",
        releaseNo: result && result.releaseNo,
        actorId: actor.id
      });
      sendJson(res, 200, result);
      return true;
    }

    // GET /manage/apis/:id/acceptance-cases
    if (resource === "apis" && resourceId && subAction === "acceptance-cases" && req.method === "GET") {
      if (!acceptance) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Acceptance service is unavailable");
      const cases = await acceptance.listCases({ apiId: resourceId, actor });
      sendJson(res, 200, { apiId: resourceId, cases });
      return true;
    }

    // PUT /manage/apis/:id/acceptance-cases
    if (resource === "apis" && resourceId && subAction === "acceptance-cases" && req.method === "PUT") {
      if (!acceptance) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Acceptance service is unavailable");
      const body = await readBody(req);
      const result = await acceptance.saveCases({
        apiId: resourceId,
        cases: Array.isArray(body) ? body : body.cases,
        actor
      });
      sendJson(res, 200, result);
      return true;
    }

    // POST /manage/apis/:id/acceptance-run
    if (resource === "apis" && resourceId && subAction === "acceptance-run" && req.method === "POST") {
      if (!acceptance) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Acceptance service is unavailable");
      const body = await readBody(req);
      const report = await acceptance.runCases({
        apiId: resourceId,
        candidateId: body.candidateId || null,
        environment: body.environment || null,
        caseIds: Array.isArray(body.caseIds) ? body.caseIds : null,
        actor
      });
      sendJson(res, 200, report);
      return true;
    }

    // POST /manage/candidates/:cid/acceptance-run
    if (resource === "candidates" && resourceId && subAction === "acceptance-run" && req.method === "POST") {
      if (!acceptance) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Acceptance service is unavailable");
      const candidate = await store.candidates.get(resourceId);
      if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
      const body = await readBody(req);
      const report = await acceptance.runCases({
        apiId: candidate.apiId,
        candidateId: resourceId,
        environment: body.environment || candidate.environment || null,
        caseIds: Array.isArray(body.caseIds) ? body.caseIds : null,
        actor
      });
      sendJson(res, 200, report);
      return true;
    }

    // GET /manage/apis/:id/write-tickets
    if (resource === "apis" && resourceId && subAction === "write-tickets" && req.method === "GET") {
      if (!writeTickets) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Write ticket service is unavailable");
      const tickets = await writeTickets.list({ apiId: resourceId, actor });
      sendJson(res, 200, { apiId: resourceId, tickets });
      return true;
    }

    // POST /manage/apis/:id/write-tickets
    if (resource === "apis" && resourceId && subAction === "write-tickets" && req.method === "POST") {
      if (!writeTickets) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Write ticket service is unavailable");
      const body = await readBody(req);
      const ticket = await writeTickets.issue({
        apiId: resourceId,
        environment: body.environment || "prod",
        maxEstimatedRows: body.maxEstimatedRows,
        reason: body.reason,
        expiresInSeconds: body.expiresInSeconds,
        singleUse: body.singleUse,
        requestedBy: body.requestedBy || null,
        actor
      });
      emitDomainEvent({
        type: "write.ticket.updated",
        apiId: resourceId,
        ticketId: ticket.ticketId,
        environment: ticket.environment,
        action: "issued"
      });
      sendJson(res, 200, ticket);
      return true;
    }

    // POST /manage/write-tickets/:tid/revoke
    if (resource === "write-tickets" && resourceId && subAction === "revoke" && req.method === "POST") {
      if (!writeTickets) throw new KernelError(CODES.SQLAPI_NOT_FOUND, "Write ticket service is unavailable");
      const body = await readBody(req);
      const ticket = await writeTickets.revoke({
        ticketId: resourceId,
        reason: body.reason || "",
        actor
      });
      emitDomainEvent({
        type: "write.ticket.updated",
        apiId: ticket.apiId,
        ticketId: ticket.ticketId,
        environment: ticket.environment,
        action: "revoked"
      });
      sendJson(res, 200, ticket);
      return true;
    }

    return false;
  };
}

module.exports = { createApisCandidatesManageHandler };
