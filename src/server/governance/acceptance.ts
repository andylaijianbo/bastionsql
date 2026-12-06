"use strict";

import type { IncomingMessage, ServerResponse } from "node:http";

const { Readable } = require("node:stream") as typeof import("node:stream");
const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { canonicalStringify } = require("../../kernel/hash");
const {
  recordAudit,
  auditActor,
  isApiVisibleToActor,
  authorizeApiAction,
  hasAnyRole
} = require("../support");
const { parseRoutePath } = require("../route");
const { parseQueryParams, statusFor } = require("../../surfaces/http-common/transport.ts");
const { createExecutionService } = require("../execution");
const { createMcpService } = require("../mcp");
const { createHttpConsumerHandler } = require("../../surfaces/http-consumer/routes.ts");

const MAX_ACCEPTANCE_CASES = 25;
const CASE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHANNEL_SET = new Set(["http", "mcp"]);
const IDENTITY_KIND_SET = new Set(["consumer", "unauthenticated"]);
const EXPECT_OUTCOME_SET = new Set(["allow", "deny"]);
const FORBIDDEN_IDENTITY_KEYS = new Set(["token", "secret", "password", "authorization", "rawSecret", "tokenHash"]);
const ACCEPTANCE_ROLES = [
  ROLES.DEVELOPER_OWNER,
  ROLES.REVIEWER,
  ROLES.API_ADMIN,
  ROLES.PLATFORM_ADMIN
];
const AUTHOR_ACCEPTANCE_ROLES = [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN];

export type AcceptanceChannel = "http" | "mcp";

export interface AcceptanceCaseIdentity {
  kind: "consumer" | "unauthenticated";
  consumerId: string | null;
  allowedFields: string[] | null;
}

export interface AcceptanceCaseRequest {
  params: Record<string, unknown>;
  fields: string[] | null;
  channels: AcceptanceChannel[];
}

export interface AcceptanceCaseExpect {
  outcome: "allow" | "deny";
  errorCode: string | null;
  minRows: number | null;
  maxRows: number | null;
  exactRowCount: number | null;
  requiredFields: string[];
  forbiddenFields: string[];
  maskedFields: string[];
  rowMatches: Record<string, unknown> | null;
}

export interface AcceptanceCase {
  id: string;
  name: string;
  description: string | null;
  identity: AcceptanceCaseIdentity;
  request: AcceptanceCaseRequest;
  expect: AcceptanceCaseExpect;
}

export interface AcceptanceChannelResult {
  channel: AcceptanceChannel;
  passed: boolean;
  ok: boolean;
  status: number;
  errorCode: string | null;
  errorMessage: string | null;
  rowCount: number;
  failures: string[];
  durationMs: number;
}

export interface AcceptanceCaseReport {
  caseId: string;
  name: string;
  passed: boolean;
  channels: Partial<Record<AcceptanceChannel, AcceptanceChannelResult>>;
}

export interface AcceptanceReport {
  apiId: string;
  candidateId: string | null;
  environment: string;
  definitionHash: string;
  casesHash: string;
  ranAt: string;
  ranBy: string;
  passed: boolean;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  results: AcceptanceCaseReport[];
}

function isPlainObject(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function failValidation(message: string, details: Record<string, unknown> = {}): never {
  throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, message, details);
}

function normalizeStringList(raw: unknown, label: string, { nullable = false }: { nullable?: boolean } = {}): string[] | null {
  if (raw === undefined || raw === null) return nullable ? null : [];
  if (!Array.isArray(raw)) failValidation(`${label} must be an array of strings`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      failValidation(`${label} entries must be non-empty strings`);
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeOptionalNonNegativeInt(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    failValidation(`${label} must be a non-negative integer`);
  }
  return value;
}

function normalizeAcceptanceCase(raw: unknown, index: number): AcceptanceCase {
  const label = `cases[${index}]`;
  if (!isPlainObject(raw)) failValidation(`${label} must be an object`);

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!CASE_ID_REGEX.test(id)) {
    failValidation(`${label}.id must match ${CASE_ID_REGEX}`);
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 120) {
    failValidation(`${label}.name must be a non-empty string (max 120 chars)`);
  }

  let description: string | null = null;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== "string" || raw.description.length > 500) {
      failValidation(`${label}.description must be a string (max 500 chars)`);
    }
    description = raw.description.trim() || null;
  }

  const rawIdentity = raw.identity === undefined ? { kind: "consumer" } : raw.identity;
  if (!isPlainObject(rawIdentity)) failValidation(`${label}.identity must be an object`);
  for (const key of Object.keys(rawIdentity)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      failValidation(`${label}.identity must not include secret field '${key}'`);
    }
    if (!["kind", "consumerId", "allowedFields"].includes(key)) {
      failValidation(`${label}.identity has unsupported key '${key}'`);
    }
  }
  const identityKind = rawIdentity.kind === undefined ? "consumer" : rawIdentity.kind;
  if (typeof identityKind !== "string" || !IDENTITY_KIND_SET.has(identityKind)) {
    failValidation(`${label}.identity.kind must be 'consumer' or 'unauthenticated'`);
  }
  const consumerId =
    typeof rawIdentity.consumerId === "string" && rawIdentity.consumerId.trim()
      ? rawIdentity.consumerId.trim()
      : null;
  const allowedFields = normalizeStringList(rawIdentity.allowedFields, `${label}.identity.allowedFields`, {
    nullable: true
  });
  if (identityKind === "unauthenticated" && (consumerId !== null || allowedFields !== null)) {
    failValidation(`${label}.identity cannot set consumerId or allowedFields when kind is 'unauthenticated'`);
  }

  const rawReq = raw.request === undefined ? {} : raw.request;
  if (!isPlainObject(rawReq)) failValidation(`${label}.request must be an object`);
  for (const key of Object.keys(rawReq)) {
    if (!["params", "fields", "channels"].includes(key)) {
      failValidation(`${label}.request has unsupported key '${key}'`);
    }
  }
  const params = rawReq.params === undefined || rawReq.params === null ? {} : rawReq.params;
  if (!isPlainObject(params)) failValidation(`${label}.request.params must be a plain object`);
  const reqFields = normalizeStringList(rawReq.fields, `${label}.request.fields`, { nullable: true });
  let channels: AcceptanceChannel[] = ["http", "mcp"];
  if (rawReq.channels !== undefined && rawReq.channels !== null) {
    const rawChannels = normalizeStringList(rawReq.channels, `${label}.request.channels`, { nullable: false }) || [];
    if (rawChannels.length === 0) failValidation(`${label}.request.channels must not be empty`);
    for (const ch of rawChannels) {
      if (!CHANNEL_SET.has(ch)) failValidation(`${label}.request.channels contains unsupported channel '${ch}'`);
    }
    channels = rawChannels as AcceptanceChannel[];
  }

  const rawExpect = raw.expect === undefined ? {} : raw.expect;
  if (!isPlainObject(rawExpect)) failValidation(`${label}.expect must be an object`);
  for (const key of Object.keys(rawExpect)) {
    if (
      ![
        "outcome",
        "errorCode",
        "minRows",
        "maxRows",
        "exactRowCount",
        "requiredFields",
        "forbiddenFields",
        "maskedFields",
        "rowMatches"
      ].includes(key)
    ) {
      failValidation(`${label}.expect has unsupported key '${key}'`);
    }
  }
  const outcome = rawExpect.outcome === undefined ? "allow" : rawExpect.outcome;
  if (typeof outcome !== "string" || !EXPECT_OUTCOME_SET.has(outcome)) {
    failValidation(`${label}.expect.outcome must be 'allow' or 'deny'`);
  }
  const errorCode =
    typeof rawExpect.errorCode === "string" && rawExpect.errorCode.trim() ? rawExpect.errorCode.trim() : null;
  if (outcome === "allow" && errorCode !== null) {
    failValidation(`${label}.expect.errorCode may only be set when outcome is 'deny'`);
  }
  const minRows = normalizeOptionalNonNegativeInt(rawExpect.minRows, `${label}.expect.minRows`);
  const maxRows = normalizeOptionalNonNegativeInt(rawExpect.maxRows, `${label}.expect.maxRows`);
  const exactRowCount = normalizeOptionalNonNegativeInt(rawExpect.exactRowCount, `${label}.expect.exactRowCount`);
  if (minRows !== null && maxRows !== null && minRows > maxRows) {
    failValidation(`${label}.expect.minRows cannot exceed maxRows`);
  }
  const requiredFields = normalizeStringList(rawExpect.requiredFields, `${label}.expect.requiredFields`) || [];
  const forbiddenFields = normalizeStringList(rawExpect.forbiddenFields, `${label}.expect.forbiddenFields`) || [];
  const maskedFields = normalizeStringList(rawExpect.maskedFields, `${label}.expect.maskedFields`) || [];
  let rowMatches: Record<string, unknown> | null = null;
  if (rawExpect.rowMatches !== undefined && rawExpect.rowMatches !== null) {
    if (!isPlainObject(rawExpect.rowMatches)) failValidation(`${label}.expect.rowMatches must be a plain object`);
    rowMatches = { ...rawExpect.rowMatches };
  }

  return {
    id,
    name,
    description,
    identity: {
      kind: identityKind as "consumer" | "unauthenticated",
      consumerId,
      allowedFields
    },
    request: {
      params: { ...params },
      fields: reqFields,
      channels
    },
    expect: {
      outcome: outcome as "allow" | "deny",
      errorCode,
      minRows,
      maxRows,
      exactRowCount,
      requiredFields,
      forbiddenFields,
      maskedFields,
      rowMatches
    }
  };
}

function normalizeAcceptanceCases(rawCases: unknown): AcceptanceCase[] {
  if (!Array.isArray(rawCases)) failValidation("acceptanceCases must be an array");
  if (rawCases.length > MAX_ACCEPTANCE_CASES) {
    failValidation(`At most ${MAX_ACCEPTANCE_CASES} acceptance cases are allowed per API`);
  }
  const seenIds = new Set<string>();
  const normalized: AcceptanceCase[] = [];
  for (let i = 0; i < rawCases.length; i++) {
    const item = normalizeAcceptanceCase(rawCases[i], i);
    if (seenIds.has(item.id)) {
      failValidation(`Duplicate acceptance case id '${item.id}'`);
    }
    seenIds.add(item.id);
    normalized.push(item);
  }
  return normalized;
}

function computeAcceptanceCasesHash(cases: AcceptanceCase[]): string {
  const canonical = canonicalStringify(Array.isArray(cases) ? cases : []);
  return "sha256:" + crypto.createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
}

function isMaskedFieldDefinition(field: Record<string, any> | undefined): boolean {
  if (!field) return false;
  const exposure = typeof field.exposure === "string" ? field.exposure.trim().toLowerCase() : "";
  if (exposure === "mask") return true;
  if (exposure === "allow" || exposure === "deny") return false;
  const permission = typeof field.permission === "string" ? field.permission.trim().toLowerCase() : "";
  return permission === "masked" || permission === "mask";
}

function isMaskedOutputValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value === "***" || value.includes("***") || /^sha256:[0-9a-f]{12}$/i.test(value);
}

function evaluateChannelAssertions(
  expect: AcceptanceCaseExpect,
  outcome: { ok: boolean; errorCode: string | null; errorMessage: string | null; rows: Record<string, unknown>[]; omittedFields?: string[] },
  definition: Record<string, any>
): string[] {
  const failures: string[] = [];

  if (expect.outcome === "deny") {
    if (outcome.ok) {
      failures.push("Expected request to be denied, but execution succeeded.");
      return failures;
    }
    if (expect.errorCode && outcome.errorCode !== expect.errorCode) {
      failures.push(`Expected errorCode '${expect.errorCode}', got '${outcome.errorCode || "unknown"}'.`);
    }
    return failures;
  }

  if (!outcome.ok) {
    failures.push(`Expected execution to succeed, but got '${outcome.errorCode || "ERROR"}': ${outcome.errorMessage || "failed"}.`);
    return failures;
  }

  const rows = Array.isArray(outcome.rows) ? outcome.rows : [];
  if (expect.exactRowCount !== null && rows.length !== expect.exactRowCount) {
    failures.push(`Expected exactRowCount ${expect.exactRowCount}, got ${rows.length}.`);
  }
  if (expect.minRows !== null && rows.length < expect.minRows) {
    failures.push(`Expected at least ${expect.minRows} row(s), got ${rows.length}.`);
  }
  if (expect.maxRows !== null && rows.length > expect.maxRows) {
    failures.push(`Expected at most ${expect.maxRows} row(s), got ${rows.length}.`);
  }

  if (rows.length > 0) {
    for (const reqField of expect.requiredFields) {
      const missingIdx = rows.findIndex((row) => !Object.prototype.hasOwnProperty.call(row, reqField));
      if (missingIdx >= 0) {
        failures.push(`Required field '${reqField}' is missing in returned row[${missingIdx}].`);
      }
    }
    for (const forbField of expect.forbiddenFields) {
      const presentIdx = rows.findIndex((row) => Object.prototype.hasOwnProperty.call(row, forbField));
      if (presentIdx >= 0) {
        failures.push(`Forbidden field '${forbField}' was exposed in returned row[${presentIdx}].`);
      }
    }
  } else if (expect.requiredFields.length > 0 && Array.isArray(outcome.omittedFields)) {
    for (const reqField of expect.requiredFields) {
      if (outcome.omittedFields.includes(reqField)) {
        failures.push(`Required field '${reqField}' is omitted by policy.`);
      }
    }
  }

  const defFields = new Map<string, Record<string, any>>(
    (Array.isArray(definition?.fields) ? definition.fields : [])
      .filter((f: any) => f && f.name)
      .map((f: any) => [String(f.name), f])
  );
  for (const maskedField of expect.maskedFields) {
    const fieldMeta = defFields.get(maskedField);
    if (!isMaskedFieldDefinition(fieldMeta)) {
      failures.push(`Expected field '${maskedField}' to declare masking in definition.`);
      continue;
    }
    for (let i = 0; i < rows.length; i++) {
      const val = rows[i][maskedField];
      if (val !== null && val !== undefined && !isMaskedOutputValue(val)) {
        failures.push(`Field '${maskedField}' in row[${i}] was not masked.`);
        break;
      }
    }
  }

  if (expect.rowMatches) {
    const entries = Object.entries(expect.rowMatches);
    const matched = rows.some((row) =>
      entries.every(([k, expected]) => {
        if (!Object.prototype.hasOwnProperty.call(row, k)) return false;
        const actual = row[k];
        if (actual === expected) return true;
        if (actual === null || actual === undefined || expected === null || expected === undefined) return false;
        return String(actual) === String(expected);
      })
    );
    if (!matched) {
      failures.push(`No returned row matched rowMatches ${JSON.stringify(expect.rowMatches)}.`);
    }
  }

  return failures;
}

function buildSyntheticHttpRequest(
  definition: Record<string, any>,
  targetEnv: string,
  caseDef: AcceptanceCase,
  token: string
): IncomingMessage {
  const apiMeta = definition.api || {};
  const method = String(apiMeta.method || "GET").toUpperCase();
  const routePath = String(apiMeta.path || "/");
  const parsedRoute = parseRoutePath(routePath);
  const pathParamNames = new Set<string>(parsedRoute.valid ? parsedRoute.paramNames : []);

  const inputParams = { ...(caseDef.request.params || {}) };
  let resolvedPath = routePath;
  for (const paramName of pathParamNames) {
    const rawVal = inputParams[paramName] === undefined ? "" : String(inputParams[paramName]);
    const encoded = encodeURIComponent(rawVal);
    resolvedPath = resolvedPath.replace(`{${paramName}}`, encoded).replace(`:${paramName}`, encoded);
    delete inputParams[paramName];
  }

  const search = new URLSearchParams();
  const bodyParams: Record<string, unknown> = {};
  const isQueryOnlyMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  for (const [key, val] of Object.entries(inputParams)) {
    if (isQueryOnlyMethod) {
      if (val !== undefined && val !== null) search.set(key, String(val));
    } else {
      bodyParams[key] = val;
    }
  }
  if (Array.isArray(caseDef.request.fields) && caseDef.request.fields.length > 0) {
    search.set("fields", caseDef.request.fields.join(","));
  }

  const prefix = targetEnv === "prod" ? "/svc" : `/svc/${targetEnv}`;
  const queryString = search.toString();
  const url = `${prefix}${resolvedPath}${queryString ? `?${queryString}` : ""}`;
  const bodyText = method === "GET" || method === "HEAD" || method === "OPTIONS" ? "" : JSON.stringify(bodyParams);
  const req = Readable.from(bodyText ? [Buffer.from(bodyText, "utf8")] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    host: "localhost",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(bodyText ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(bodyText, "utf8")) } : {})
  };
  return req;
}

function createAcceptanceService({ store, datasources, config = {}, env = process.env, paramHashKey = null }: Record<string, any>) {
  function requireActor(actorRef: unknown, allowedRoles: string[], action: string) {
    const actor = actorRef && typeof actorRef === "object" ? (actorRef as Record<string, any>) : null;
    if (!actor || !actor.id) {
      throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Missing authenticated actor to ${action}`);
    }
    if (!hasAnyRole(actor, allowedRoles)) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        `Actor '${actor.id}' lacks required role to ${action}; requires one of: ${allowedRoles.join(", ")}`
      );
    }
    return actor;
  }

  return {
    async listCases({ apiId, actor }: { apiId: string; actor: unknown }) {
      const authActor = requireActor(actor, ACCEPTANCE_ROLES, "view acceptance cases");
      const api = await store.apis.get(apiId);
      if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
      if (!isApiVisibleToActor(api, authActor)) {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${authActor.id}' is not authorized to view API '${apiId}'`);
      }
      return Array.isArray(api.acceptanceCases) ? api.acceptanceCases : [];
    },

    async saveCases({ apiId, cases, actor }: { apiId: string; cases: unknown; actor: unknown }) {
      const authActor = requireActor(actor, AUTHOR_ACCEPTANCE_ROLES, "save acceptance cases");
      const api = await store.apis.get(apiId);
      if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
      authorizeApiAction(authActor, api, "update acceptance cases");

      const normalized = normalizeAcceptanceCases(cases);
      const casesHash = computeAcceptanceCasesHash(normalized);
      await store.apis.upsert({ id: apiId, acceptanceCases: normalized });
      await recordAudit(
        store,
        auditActor(authActor, { id: authActor.id }),
        "api.acceptance_cases.update",
        "api",
        apiId,
        `Saved ${normalized.length} acceptance case(s) for API ${apiId}`,
        { count: normalized.length, casesHash }
      );
      return { apiId, cases: normalized, casesHash };
    },

    async runCases({
      apiId,
      candidateId = null,
      environment = null,
      caseIds = null,
      actor
    }: {
      apiId: string;
      candidateId?: string | null;
      environment?: string | null;
      caseIds?: string[] | null;
      actor: unknown;
    }): Promise<AcceptanceReport> {
      const authActor = requireActor(actor, ACCEPTANCE_ROLES, "run acceptance cases");
      const api = await store.apis.get(apiId);
      if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
      authorizeApiAction(authActor, api, "run acceptance cases");

      let candidate: Record<string, any> | null = null;
      let activeRelease: Record<string, any> | null = null;
      let definition: Record<string, any> | null = null;
      let definitionHash = "";
      let targetEnv = environment || "prod";

      if (candidateId) {
        candidate = await store.candidates.get(candidateId);
        if (!candidate || candidate.apiId !== apiId) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found for API '${apiId}'`);
        }
        definition = candidate.definition || null;
        definitionHash = candidate.definitionHash || "";
        targetEnv = candidate.environment || targetEnv;
      } else {
        const candidates = await store.candidates.list({ apiId });
        const openCand = [...candidates]
          .reverse()
          .find((c: any) => ["Proposed", "Ready", "AwaitingApproval", "ChangesRequested"].includes(c.state));
        if (openCand && openCand.definition) {
          candidate = openCand;
          definition = openCand.definition;
          definitionHash = openCand.definitionHash || "";
          targetEnv = openCand.environment || targetEnv;
        } else {
          activeRelease = await store.releases.getActive(apiId, targetEnv);
          if (activeRelease && activeRelease.definition) {
            definition = activeRelease.definition;
            definitionHash = activeRelease.definitionHash || "";
            targetEnv = activeRelease.environment || targetEnv;
          }
        }
      }

      if (!definition) {
        throw new KernelError(
          CODES.SQLAPI_NOT_FOUND,
          `No candidate or active release definition found for API '${apiId}'`
        );
      }

      const savedCases: AcceptanceCase[] = Array.isArray(api.acceptanceCases) ? api.acceptanceCases : [];
      const casesHash = computeAcceptanceCasesHash(savedCases);
      const selectedIds = Array.isArray(caseIds) && caseIds.length > 0 ? new Set(caseIds.map(String)) : null;
      const casesToRun = selectedIds ? savedCases.filter((c) => selectedIds.has(c.id)) : savedCases;

      if (selectedIds) {
        for (const id of selectedIds) {
          if (!casesToRun.some((c) => c.id === id)) {
            throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Acceptance case '${id}' not found on API '${apiId}'`);
          }
        }
      }

      const virtualRelease = {
        apiId,
        releaseNo: candidate ? (Number(candidate.baseReleaseNo) || 0) + 1 : activeRelease?.releaseNo || 1,
        candidateId: candidate ? candidate.id : null,
        definitionHash,
        definition,
        analysis: candidate ? candidate.analysis : activeRelease?.analysis,
        environment: targetEnv
      };

      const ephemeralTokens = new Map<string, { consumerId: string; consumerName: string; consumerKind: string }>();
      const virtualBindingsByConsumer = new Map<string, Record<string, any>[]>();
      const ephemeralInvocations: Record<string, any>[] = [];

      const overlayStore = {
        getRouteVersion: () => 1,
        apis: {
          get: (id: string) => store.apis.get(id),
          list: () => store.apis.list()
        },
        releases: {
          getActive: async (id: string, envName = "prod") => {
            if (id === apiId && (envName || "prod") === targetEnv) return virtualRelease;
            return store.releases.getActive(id, envName);
          }
        },
        bindings: {
          list: async (filter: Record<string, any> = {}) => {
            const cid = filter.consumerId;
            if (typeof cid === "string" && virtualBindingsByConsumer.has(cid)) {
              const list = virtualBindingsByConsumer.get(cid) || [];
              return list.filter(
                (b) =>
                  (!filter.apiId || b.apiId === filter.apiId) &&
                  (!filter.environment || b.environment === filter.environment)
              );
            }
            return store.bindings.list(filter);
          }
        },
        invocations: {
          create: async (record: Record<string, any>) => {
            ephemeralInvocations.push(record);
            return record;
          }
        },
        consumers: store.consumers
      };

      const overlayIdentity = {
        authenticateConsumer: async (token: string) => {
          if (!token) return null;
          return ephemeralTokens.get(token) || null;
        }
      };

      const overlayExecution = createExecutionService({
        store: overlayStore,
        identity: overlayIdentity,
        datasources,
        config,
        env,
        paramHashKey
      });
      const httpHandler = createHttpConsumerHandler({
        store: overlayStore,
        identity: overlayIdentity,
        execution: overlayExecution,
        config,
        openApiValidator: null
      });
      const mcpService = createMcpService({
        store: overlayStore,
        identity: overlayIdentity,
        execution: overlayExecution,
        config
      });

      const results: AcceptanceCaseReport[] = [];
      let passedCases = 0;

      for (const caseDef of casesToRun) {
        let token = "";
        if (caseDef.identity.kind === "consumer") {
          const minted = `acc_${crypto.randomBytes(12).toString("hex")}`;
          const requestedConsumerId = caseDef.identity.consumerId;
          if (requestedConsumerId) {
            const existingConsumer =
              typeof store.consumers?.get === "function" ? await store.consumers.get(requestedConsumerId) : null;
            if (existingConsumer) {
              if (!existingConsumer.revokedAt) {
                token = minted;
                ephemeralTokens.set(token, {
                  consumerId: existingConsumer.id,
                  consumerName: existingConsumer.name || existingConsumer.id,
                  consumerKind: existingConsumer.kind || "system"
                });
              } else {
                token = "revoked_ephemeral_token";
              }
            } else if (Array.isArray(caseDef.identity.allowedFields)) {
              const virtualConsumerId = `__acc_virtual_${caseDef.id}`;
              token = minted;
              ephemeralTokens.set(token, {
                consumerId: virtualConsumerId,
                consumerName: requestedConsumerId,
                consumerKind: "agent"
              });
              virtualBindingsByConsumer.set(virtualConsumerId, [
                {
                  id: `acc_bind_${caseDef.id}`,
                  consumerId: virtualConsumerId,
                  apiId,
                  environment: targetEnv,
                  allowedFields: caseDef.identity.allowedFields,
                  rateLimitPerMin: 10000,
                  revokedAt: null,
                  expiresAt: null
                }
              ]);
            } else {
              token = minted;
              ephemeralTokens.set(token, {
                consumerId: requestedConsumerId,
                consumerName: requestedConsumerId,
                consumerKind: "system"
              });
            }
          } else {
            const virtualConsumerId = `__acc_virtual_${caseDef.id}`;
            const defaultAllowed = Array.isArray(caseDef.identity.allowedFields)
              ? caseDef.identity.allowedFields
              : (Array.isArray(definition.fields) ? definition.fields : [])
                  .filter((f: any) => f && f.permission !== "Denied" && f.exposure !== "deny")
                  .map((f: any) => f.name);
            token = minted;
            ephemeralTokens.set(token, {
              consumerId: virtualConsumerId,
              consumerName: "Acceptance Virtual Consumer",
              consumerKind: "agent"
            });
            virtualBindingsByConsumer.set(virtualConsumerId, [
              {
                id: `acc_bind_${caseDef.id}`,
                consumerId: virtualConsumerId,
                apiId,
                environment: targetEnv,
                allowedFields: defaultAllowed,
                rateLimitPerMin: 10000,
                revokedAt: null,
                expiresAt: null
              }
            ]);
          }
        }

        const channelReports: Partial<Record<AcceptanceChannel, AcceptanceChannelResult>> = {};
        let casePassed = true;

        for (const ch of caseDef.request.channels) {
          const startedAt = Date.now();
          let chOutcome: {
            ok: boolean;
            status: number;
            errorCode: string | null;
            errorMessage: string | null;
            rows: Record<string, unknown>[];
            omittedFields?: string[];
          };

          if (ch === "http") {
            let capturedStatus = 200;
            let capturedPayload: any = null;
            const req = buildSyntheticHttpRequest(definition, targetEnv, caseDef, token);
            const reqUrl = new URL(req.url || "/", "http://localhost");
            try {
              await httpHandler({
                req,
                res: {} as ServerResponse,
                reqUrl,
                pathname: reqUrl.pathname || "/",
                query: parseQueryParams(reqUrl),
                requestTraceId: `acc-${caseDef.id}`,
                sendResponse: (status: number, payload: unknown) => {
                  capturedStatus = status;
                  capturedPayload = payload;
                }
              });
              const rows = Array.isArray(capturedPayload?.data) ? capturedPayload.data : [];
              chOutcome = {
                ok: capturedStatus >= 200 && capturedStatus < 300,
                status: capturedStatus,
                errorCode: null,
                errorMessage: null,
                rows,
                omittedFields: Array.isArray(capturedPayload?.meta?.omittedFields)
                  ? capturedPayload.meta.omittedFields
                  : []
              };
            } catch (err: any) {
              const errCode = typeof err?.code === "string" ? err.code : CODES.SQLAPI_EXECUTION_FAILED;
              chOutcome = {
                ok: false,
                status: statusFor(errCode),
                errorCode: errCode,
                errorMessage: typeof err?.message === "string" ? err.message : "HTTP execution failed",
                rows: []
              };
            }
          } else {
            const toolName = apiId.replace(/-/g, "_");
            const mcpArgs: Record<string, unknown> = { ...(caseDef.request.params || {}) };
            if (Array.isArray(caseDef.request.fields) && caseDef.request.fields.length > 0) {
              mcpArgs.fields = caseDef.request.fields;
            }
            try {
              const rpc = await mcpService.handleMessage({
                credentialToken: token,
                environment: targetEnv,
                message: {
                  jsonrpc: "2.0",
                  id: `acc-${caseDef.id}`,
                  method: "tools/call",
                  params: { name: toolName, arguments: mcpArgs }
                }
              });
              if (rpc?.error) {
                chOutcome = {
                  ok: false,
                  status: 401,
                  errorCode: rpc.error.code === -32001 ? CODES.SQLAPI_UNAUTHENTICATED : CODES.SQLAPI_EXECUTION_FAILED,
                  errorMessage: typeof rpc.error.message === "string" ? rpc.error.message : "MCP error",
                  rows: []
                };
              } else if (rpc?.result?.isError === true) {
                const errObj = rpc.result.error || {};
                chOutcome = {
                  ok: false,
                  status: 400,
                  errorCode: typeof errObj.code === "string" ? errObj.code : CODES.SQLAPI_EXECUTION_FAILED,
                  errorMessage: typeof errObj.message === "string" ? errObj.message : "MCP tool call failed",
                  rows: []
                };
              } else {
                const payload = rpc?.result?.structuredContent || {};
                const rows = Array.isArray(payload.data) ? payload.data : [];
                chOutcome = {
                  ok: true,
                  status: 200,
                  errorCode: null,
                  errorMessage: null,
                  rows,
                  omittedFields: Array.isArray(payload.meta?.omittedFields) ? payload.meta.omittedFields : []
                };
              }
            } catch (err: any) {
              chOutcome = {
                ok: false,
                status: 500,
                errorCode: typeof err?.code === "string" ? err.code : CODES.SQLAPI_EXECUTION_FAILED,
                errorMessage: typeof err?.message === "string" ? err.message : "MCP execution failed",
                rows: []
              };
            }
          }

          const failures = evaluateChannelAssertions(caseDef.expect, chOutcome, definition);
          const chPassed = failures.length === 0;
          if (!chPassed) casePassed = false;
          channelReports[ch] = {
            channel: ch,
            passed: chPassed,
            ok: chOutcome.ok,
            status: chOutcome.status,
            errorCode: chOutcome.errorCode,
            errorMessage: chOutcome.errorMessage,
            rowCount: chOutcome.rows.length,
            failures,
            durationMs: Date.now() - startedAt
          };
        }

        if (casePassed) passedCases += 1;
        results.push({
          caseId: caseDef.id,
          name: caseDef.name,
          passed: casePassed,
          channels: channelReports
        });
      }

      const totalCases = results.length;
      const report: AcceptanceReport = {
        apiId,
        candidateId: candidate ? candidate.id : null,
        environment: targetEnv,
        definitionHash,
        casesHash,
        ranAt: new Date().toISOString(),
        ranBy: String(authActor.id),
        passed: passedCases === totalCases,
        totalCases,
        passedCases,
        failedCases: totalCases - passedCases,
        results
      };

      if (candidate && !selectedIds) {
        await store.candidates.update(candidate.id, { acceptanceReport: report });
      }

      await recordAudit(
        store,
        auditActor(authActor, { id: authActor.id }),
        candidate ? "candidate.acceptance_run" : "api.acceptance_run",
        candidate ? "candidate" : "api",
        candidate ? candidate.id : apiId,
        `Acceptance verification ${report.passed ? "passed" : "failed"} (${passedCases}/${totalCases}) for ${apiId}`,
        { passed: report.passed, totalCases, failedCases: report.failedCases, definitionHash, partial: Boolean(selectedIds) }
      );

      return report;
    }
  };
}

module.exports = {
  MAX_ACCEPTANCE_CASES,
  normalizeAcceptanceCases,
  computeAcceptanceCasesHash,
  evaluateChannelAssertions,
  createAcceptanceService
};
