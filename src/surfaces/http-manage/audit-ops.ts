"use strict";

import type { InvocationSummaryLimits, ManageRequestContext, MiddlewareHelpers } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { describeActions } = require("../../server/authorization");
const { traceAdapterNames } = require("../../server/operations/tracing");
const { recordAudit } = require("../../server/support");
const { sendJson, decodeChainStart, decodeCheckpoint } = require("../http-common/transport.ts");
const { invocationSummary } = require("../http-common/middleware.ts");

type AuditOpsDeps = {
  store: any;
  identity: any;
  config: any;
  configSource: string;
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
  requireAuthorization: MiddlewareHelpers["requireAuthorization"];
  visibleInvocations: MiddlewareHelpers["visibleInvocations"];
  summaryLimits: InvocationSummaryLimits;
};

function createAuditOpsManageHandler({
  store,
  identity,
  config,
  configSource,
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
  requireAuthorization,
  visibleInvocations,
  summaryLimits
}: AuditOpsDeps) {
  return async function handleAuditOpsManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, query, sendResponse, parts, resource, resourceId, subAction, actor } = ctx;

    // GET /manage/invocations/summary (Phase 6): the same records the list
    // serves, aggregated by API, consumer and outcome. Declared before the
    // record list because `summary` is parsed as the resource id.
    if (resource === "invocations" && resourceId === "summary" && req.method === "GET") {
      requireAuthorization(actor, "invocations.read");
      const summary = await invocationSummary(visibleInvocations, actor, query, summaryLimits);
      sendJson(res, 200, summary);
      return true;
    }

    // GET /manage/invocations (A2, A3)
    if (resource === "invocations" && !resourceId && req.method === "GET") {
      requireAuthorization(actor, "invocations.read");
      const list = await visibleInvocations(actor, { ...query });
      sendJson(res, 200, list);
      return true;
    }

    // G5: audit chain verification (review-07 §2, ADR-0033). Only an
    // administrator or the read-only auditor may read the chain, and the
    // verification never mutates it.
    if (resource === "audit" && resourceId && ["verify", "export", "checkpoint"].includes(resourceId)) {
      requireAuthorization(actor, "audit.chain.verify");
      if (!store.auditChain || typeof store.auditEvents.chain !== "function") {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          "The audit chain is not available: this store has no audit chain key configured"
        );
      }
      let chainLimit = 20000;
      if (query.limit !== undefined) {
        if (!/^\d+$/.test(String(query.limit)) || Number(query.limit) <= 0 || Number(query.limit) > 200000) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "audit chain 'limit' must be between 1 and 200000");
        }
        chainLimit = Number(query.limit);
      }
      const rows: any[] = await store.auditEvents.chain({ limit: chainLimit });
      // The signed retention boundary is the trusted anchor when a
      // controlled purge has removed a prefix (R207-05). A caller-supplied
      // start is only accepted when it agrees with it, so a caller cannot
      // silently re-anchor the chain to hide a gap.
      const storedStart =
        typeof store.auditEvents.getChainStart === "function" ? await store.auditEvents.getChainStart() : null;
      const requestedStart = decodeChainStart(query.start);
      if (storedStart && requestedStart) {
        const sameStart =
          storedStart.sequence === requestedStart.sequence && storedStart.prevHash === requestedStart.prevHash;
        if (!sameStart) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            "audit chain 'start' does not match this store's signed retention boundary"
          );
        }
      }
      const start = storedStart || requestedStart;
      const head =
        typeof store.auditEvents.chainHead === "function"
          ? await store.auditEvents.chainHead()
          : {
              headSequence: rows.length > 0 ? rows[rows.length - 1].sequence : start ? start.sequence : 0,
              headHash: null,
              count: rows.length
            };
      const startSequence = start && Number.isInteger(start.sequence) ? start.sequence : 0;
      const lastFetched = rows.length > 0 ? rows[rows.length - 1].sequence : startSequence;
      // A bounded prefix is NOT the whole chain. `complete` is true only
      // when the fetched window reaches the real chained head.
      const complete = lastFetched >= head.headSequence;

      if (resourceId === "verify" && req.method === "GET") {
        const result = store.auditChain.verify(rows, { start });
        const baseValid = result.valid && complete;
        if (query.checkpoint) {
          const externalCheckpoint = decodeCheckpoint(query.checkpoint);
          const checkpointValid = store.auditChain.verifyCheckpoint(externalCheckpoint).valid;
          // The stored chain must still contain the exact row the operator
          // recorded outside the database. Matching only the sequence
          // number is not enough: the hash at that position must agree.
          const matchingRow = rows.find((row: any) => row.sequence === externalCheckpoint.sequence);
          const headMatches = matchingRow ? matchingRow.hmac === externalCheckpoint.hash : null;
          // The checkpoint head is only "beyond the window" when the read
          // itself was bounded. When the whole chain was read and the
          // checkpoint still names a higher sequence, the tail is missing.
          const beyondWindow = !matchingRow && !complete && Number(externalCheckpoint.sequence) > lastFetched;
          const tailDeleted = checkpointValid && !beyondWindow && Number(externalCheckpoint.sequence) > head.headSequence;
          let valid = baseValid && checkpointValid && !tailDeleted;
          let reason = result.reason || (complete ? null : "incomplete");
          if (!checkpointValid) {
            valid = false;
            reason = "checkpoint-invalid";
          } else if (tailDeleted) {
            valid = false;
            reason = "tail-deleted";
          } else if (headMatches === false) {
            valid = false;
            reason = "checkpoint-mismatch";
          } else if (beyondWindow) {
            valid = false;
            reason = "incomplete";
          }
          sendResponse(200, {
            ...result,
            valid,
            reason,
            rows: rows.length,
            chainStart: rows.length > 0 ? rows[0].sequence : null,
            headSequence: head.headSequence,
            checkedThrough: rows.length > 0 ? lastFetched : null,
            complete,
            checkpoint: {
              provided: true,
              valid: checkpointValid,
              sequence: externalCheckpoint.sequence,
              count: externalCheckpoint.count
            },
            checkpointHeadMatches: headMatches,
            tailDeletionVerifiable: checkpointValid && complete,
            checkedAgainstCheckpoint: true
          });
          return true;
        }
        sendResponse(200, {
          ...result,
          valid: baseValid,
          reason: result.reason || (complete ? null : "incomplete"),
          rows: rows.length,
          chainStart: rows.length > 0 ? rows[0].sequence : null,
          headSequence: head.headSequence,
          checkedThrough: rows.length > 0 ? lastFetched : null,
          complete,
          retentionBoundary: start && start.prunedRanges ? true : false,
          tailDeletionVerifiable: false,
          note: complete
            ? "The whole stored chain was read and verified. A database-internal head cannot prove a tail deletion without an external checkpoint."
            : "Only a bounded prefix of the chain was read; this result does NOT verify the whole chain. Raise 'limit' or page with afterSequence."
        });
        return true;
      }

      if (resourceId === "checkpoint" && req.method === "POST") {
        if (!complete) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            "refusing to sign a checkpoint for a partial chain; raise 'limit' until the whole stored chain is covered"
          );
        }
        const checkpoint = store.auditChain.checkpoint(rows, { start });
        if (store.auditEvents && typeof store.auditEvents.create === "function") {
          await recordAudit(store, actor, "audit.checkpoint", "audit", String(checkpoint.sequence), "Created an audit chain checkpoint", {
            headSequence: checkpoint.sequence,
            count: checkpoint.count
          });
        }
        sendResponse(200, { checkpoint, chainStart: rows.length > 0 ? rows[0].sequence : null, complete });
        return true;
      }

      if (resourceId === "export" && req.method === "GET") {
        const verification = store.auditChain.verify(rows, { start });
        const verified = verification.valid && complete;
        const checkpoint = verified ? store.auditChain.checkpoint(rows, { start }) : null;
        sendResponse(200, {
          chainStart: rows.length > 0 ? rows[0].sequence : null,
          count: rows.length,
          headSequence: head.headSequence,
          complete,
          verified,
          verification: { ...verification, valid: verified, reason: verification.reason || (complete ? null : "incomplete") },
          checkpoint,
          rows
        });
        return true;
      }
    }

    // S8: Audit Log Query Endpoint (/manage/audit)
    if (resource === "audit" && !resourceId && req.method === "GET") {
      requireAuthorization(actor, "audit.read");
      const allowedAuditFilters = new Set(["action", "targetId", "actorId", "limit"]);
      for (const key of Object.keys(query)) {
        if (!allowedAuditFilters.has(key)) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unknown audit query parameter: '${key}'`);
        }
      }
      for (const field of ["action", "targetId", "actorId"]) {
        if (query[field] !== undefined && String(query[field]).length > 256) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `audit '${field}' is too long`);
        }
      }
      let auditLimit = 100;
      if (query.limit !== undefined) {
        if (!/^\d+$/.test(String(query.limit))) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "audit 'limit' must be a positive integer");
        }
        auditLimit = Number(query.limit);
        if (!Number.isInteger(auditLimit) || auditLimit <= 0 || auditLimit > 1000) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "audit 'limit' must be between 1 and 1000");
        }
      }
      const filter: Record<string, unknown> = {};
      if (query.action) filter.action = query.action;
      if (query.targetId) filter.targetId = query.targetId;
      if (query.actorId) filter.actorId = query.actorId;
      filter.limit = auditLimit; // the store contract takes a number
      const logs = await store.auditEvents.list(filter);
      sendJson(res, 200, logs);
      return true;
    }

    // G5: encryption key ring status and rotation (review-07 §3, ADR-0034).
    // Notification outbox read surface (review-06 §3): status counts and the
    // dead-letter list. Bodies are bounded and never contain a credential.
    if (resource === "notifications" && req.method === "GET") {
      requireAuthorization(actor, "notifications.read");
      if (typeof store.notifications?.stats !== "function") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "The notification outbox is not available on this instance");
      }
      const stats = await store.notifications.stats();
      const deadLetters = await store.notifications.list({ status: "dead", limit: 50 });
      const recent = await store.notifications.list({ limit: 50 });
      sendResponse(200, { stats, deadLetters, recent });
      return true;
    }
    // Only versions, counts and ids are ever returned: no key material and
    // no ciphertext.
    if (resource === "keys") {
      if (!resourceId && req.method === "GET") {
        requireAuthorization(actor, "keys.read");
        const keys = typeof store.describeKeys === "function" ? store.describeKeys() : { configured: false };
        const versions: any[] =
          typeof store.datasourceKeyVersions?.list === "function" ? await store.datasourceKeyVersions.list() : [];
        const byVersion: Record<string, number> = {};
        for (const entry of versions) {
          const key = entry.keyVersion === null || entry.keyVersion === undefined ? "unknown" : String(entry.keyVersion);
          byVersion[key] = (byVersion[key] || 0) + 1;
        }
        sendResponse(200, {
          ...keys,
          datasources: { total: versions.length, byVersion },
          residualOldVersions: versions
            .filter((entry) => keys.configured && entry.keyVersion !== keys.activeVersion)
            .map((entry) => ({ id: entry.id, keyVersion: entry.keyVersion }))
        });
        return true;
      }
      if (resourceId === "rotate" && req.method === "POST") {
        requireAuthorization(actor, "keys.rotate");
        if (typeof keysRotate !== "function") {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Key rotation is not available on this instance");
        }
        const summary = await keysRotate(actor);
        await recordAudit(
          store,
          actor,
          "key.rotate",
          "keyring",
          String(summary.activeVersion),
          "Rotated data source secrets",
          {
            activeVersion: summary.activeVersion,
            rotatedCount: summary.rotated.length,
            failedCount: summary.failed.length
          }
        );
        sendJson(res, 200, summary);
        return true;
      }
    }

    // S6: Platform Settings (Read-only effective values)
    if (resource === "settings" && req.method === "GET") {
      requireAuthorization(actor, "settings.read");
      sendJson(res, 200, {
        environment: config?.environment || "prod",
        role: config?.role || "all",
        agentic: {
          consumerMcpEnabled: (config?.role || "all") !== "control",
          consumerMcpPath: "/mcp",
          authoringMcpEnabled: (config?.role || "all") !== "data",
          authoringMcpPath: "/mcp-author",
          progressiveDiscovery: true,
          guardrails: {
            loopBreaker: true,
            payloadBudget: true,
            oboDelegation: true
          },
          supportedKinds: ["sql-read", "sql-write", "http-upstream", "python-transform"]
        },
        storeType: store.kind || "memory",
        // Real store facts, never a hostname or connection detail.
        storeSchemaVersion: typeof store.schemaVersion === "number" ? store.schemaVersion : null,
        storeSchema: typeof store.schema === "string" ? store.schema : null,
        // The real coordination mode of this instance, including the pool
        // budget and the effective scheduling intervals. Single-instance
        // stores report that truthfully instead of implying shared state.
        cluster:
          typeof clusterStatus === "function"
            ? clusterStatus()
            : { enabled: false, mode: "single-instance", reason: "not-configured" },
        configSource: configSource || "default",
        // Read-only effective approval policy (review-06 §2): version, hash
        // and source only, so an operator can confirm which policy is live.
        approvalPolicy:
          typeof policyStatus === "function"
            ? policyStatus()
            : { version: null, hash: null, source: null, ruleCount: 0 },
        // R207-09: the workbench shows the ENFORCED policy, including which
        // role and how many distinct approvers each rule needs. These are
        // rule ids/roles/counts only - never a secret.
        approvalPolicyRules: typeof policyDetail === "function" ? policyDetail() : [],
        environments: ["dev", "test", "prod"],
        // The capability table itself, so UI text derives from the
        // authorization contract instead of inventing it (R207-18).
        authorization: describeActions(),
        serviceTokens:
          identity && typeof identity.describeServiceTokenPolicy === "function"
            ? identity.describeServiceTokenPolicy()
            : null,
        listen: {
          host: config?.listen?.host ?? "127.0.0.1",
          port: config?.listen?.port ?? 4174,
          tls: Boolean(config?.listen?.tls),
          allowInsecureHttp: Boolean(config?.listen?.allowInsecureHttp)
        },
        behindTls: Boolean(config?.behindTls),
        trustProxy: Boolean(config?.trustProxy),
        trustedProxies: Array.isArray(config?.trustedProxies) ? [...config.trustedProxies] : [],
        limits: {
          defaultMaxRows: config?.limits?.defaultMaxRows ?? 100,
          maxMaxRows: config?.limits?.maxMaxRows ?? 1000,
          defaultTimeoutMs: config?.limits?.defaultTimeoutMs ?? 3000,
          maxTimeoutMs: config?.limits?.maxTimeoutMs ?? 5000,
          defaultRateLimitPerMin: config?.limits?.defaultRateLimitPerMin ?? 100,
          authFailureLimitPerMin: config?.limits?.authFailureLimitPerMin ?? 20,
          authFailureMaxBuckets: config?.limits?.authFailureMaxBuckets ?? 1000
        },
        secrets: {
          secretKeyEnv: config?.secrets?.secretKeyEnv || "DATAAPI_SECRET_KEY",
          paramHashKeyEnv: config?.secrets?.paramHashKeyEnv || "DATAAPI_PARAM_HASH_KEY",
          secretKeyConfigured: Boolean(secretConfigured?.secretKey),
          paramHashKeyConfigured: Boolean(secretConfigured?.paramHashKey)
        },
        retention: {
          invocationsDays: config?.retention?.invocationsDays ?? 0,
          auditEventsDays: config?.retention?.auditEventsDays ?? 0,
          status: typeof retentionStatus === "function" ? retentionStatus() : null
        },
        cors: {
          enabled: !!config?.cors?.enabled,
          allowedOrigins: config?.cors?.allowedOrigins || []
        },
        allowedHosts: config?.allowedHosts || []
      });
      return true;
    }

    // G2: Scheduled job state (platform administrators only). Auditors are
    // not wired yet (G3), so no read-only role is invented here.
    if (resource === "system" && resourceId === "jobs" && !subAction && req.method === "GET") {
      requireAuthorization(actor, "jobs.read");
      const cluster = typeof clusterStatus === "function" ? clusterStatus() : { enabled: false, mode: "single-instance" };
      const jobs = typeof jobsStatus === "function" ? await jobsStatus() : null;
      sendJson(res, 200, { cluster, jobs });
      return true;
    }

    // G2/G3: Run one scheduled job now (platform administrators only).
    // review-05 §3 requires an operator-triggered identity sync; the same
    // entry point covers every registered job, and a job that is not
    // configured is refused rather than reported as something it did not do.
    if (resource === "system" && resourceId === "jobs" && subAction && parts[4] === "run" && req.method === "POST") {
      requireAuthorization(actor, "jobs.run");
      if (typeof jobsRun !== "function") {
        sendJson(res, 404, { message: "Job triggering is not available in this deployment" });
        return true;
      }
      const outcome = await jobsRun(subAction, { actor: { id: actor.id, roles: actor.roles, team: actor.team } });
      sendJson(res, 200, { job: subAction, outcome });
      return true;
    }

    // G2: Job run history for one job (platform administrators only).
    if (resource === "system" && resourceId === "jobs" && subAction && parts[4] === "history" && req.method === "GET") {
      requireAuthorization(actor, "jobs.read");
      if (typeof jobHistory !== "function") {
        sendJson(res, 404, { message: "Job history is not available in single-instance mode" });
        return true;
      }
      let limit = 20;
      if (query.limit !== undefined) {
        if (!/^\d+$/.test(String(query.limit))) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "job history 'limit' must be a positive integer");
        }
        limit = Number(query.limit);
        if (!Number.isInteger(limit) || limit <= 0 || limit > 200) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "job history 'limit' must be between 1 and 200");
        }
      }
      const history = await jobHistory(subAction, limit);
      sendJson(res, 200, { job: subAction, history });
      return true;
    }

    // G2: Last known data source health (platform administrators only).
    if (resource === "system" && resourceId === "health" && !subAction && req.method === "GET") {
      requireAuthorization(actor, "system.health.read");
      const health = typeof datasourceHealth === "function" ? await datasourceHealth() : null;
      sendJson(res, 200, { health });
      return true;
    }

    // ADR-0035: what the trace seam actually does. `exporting: false` with
    // the default adapter is the honest answer, so no screen or document can
    // imply spans are being collected when none are.
    if (resource === "system" && resourceId === "tracing" && !subAction && req.method === "GET") {
      requireAuthorization(actor, "tracing.read");
      const trace = tracing && typeof tracing.describe === "function" ? tracing.describe() : null;
      sendJson(res, 200, { tracing: trace, available: traceAdapterNames() });
      return true;
    }

    return false;
  };
}

module.exports = { createAuditOpsManageHandler };
