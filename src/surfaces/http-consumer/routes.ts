"use strict";

import type { RequestContext } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { canonicalMethod, compileRoute, matchRoute, routeSpecificity } = require("../../server/route");
const { createConsumerCatalogService } = require("../../server/catalog/service-from-store");
const { createOpenApiValidator } = require("../../server/catalog/validator");
const { bindingIsExpired } = require("../../server/support");
const {
  readBody,
  extractBearer,
  extractAgentSessionId,
  extractMaxResponseBytes,
  matchRouteTemplate
} = require("../http-common/transport.ts");
const { resolveVerifiedDelegatedUser } = require("../http-common/obo-auth.ts");

type HttpConsumerDeps = {
  store: any;
  identity: any;
  execution: any;
  config: any;
  openApiValidator: any;
  auth?: any;
  cookieSessionTransportAllowed?: ((req: any) => boolean) | null;
  eventBus?: any;
};

type SvcRouteMatch = {
  api: any;
  release: any;
  params: Record<string, string>;
  specificity: number;
};

type CompiledRouteEntry = {
  api: any;
  release: any;
  apiPath: string;
  method: string;
  specificity: number;
  compiled: { regex: RegExp; paramNames: string[] } | null;
  hasParams: boolean;
};

function matchCompiledRoute(
  entry: CompiledRouteEntry,
  pathname: string
): { matched: boolean; params: Record<string, string>; invalidEncoding?: boolean; invalidParam?: boolean; invalidRoute?: boolean } {
  const compiled = entry.compiled || compileRoute(entry.apiPath);
  if (!compiled) return { matched: false, params: {}, invalidRoute: true };
  if (compiled.paramNames.length === 0) {
    return pathname === entry.apiPath ? { matched: true, params: {} } : { matched: false, params: {} };
  }
  return matchRoute(entry.apiPath, pathname);
}

function createHttpConsumerHandler({
  store,
  identity,
  execution,
  config,
  openApiValidator,
  auth = null,
  cookieSessionTransportAllowed = null,
  eventBus = null
}: HttpConsumerDeps) {
  // Real OpenAPI validator (R207-08). It is created lazily and only loaded when
  // the /svc/.../_openapi endpoint is actually used, so a deployment that never
  // serves documents does not pay for it.
  const openApiValidatorInstance = openApiValidator || createOpenApiValidator({});
  let cachedRouteVersion = -1;
  let routeCacheEpoch = 0;
  let cachedEventEpoch = -1;
  let cachedByEnv = new Map<string, Map<string, { exact: Map<string, CompiledRouteEntry>; param: CompiledRouteEntry[] }>>();

  if (eventBus && typeof eventBus.subscribe === "function") {
    Promise.resolve(
      eventBus.subscribe((evt: any) => {
        if (evt && (evt.type === "release.activated" || evt.type === "tools.changed")) {
          routeCacheEpoch += 1;
        }
      })
    ).catch(() => {});
  }

  function buildMethodTable(entries: Array<{ api: any; release: any }>) {
    const byMethod = new Map<string, { exact: Map<string, CompiledRouteEntry>; param: CompiledRouteEntry[] }>();
    for (const pair of entries) {
      const api = pair?.api;
      const rel = pair?.release;
      const apiDef = rel?.definition?.api;
      if (!apiDef?.path) continue;
      const apiPath = apiDef.path;
      const apiMethod = canonicalMethod(apiDef.method || "GET");
      const compiled = compileRoute(apiPath);
      const entry: CompiledRouteEntry = {
        api,
        release: rel,
        apiPath,
        method: apiMethod,
        specificity: routeSpecificity(apiPath),
        compiled,
        hasParams: Boolean(compiled && compiled.paramNames.length > 0)
      };
      let bucket = byMethod.get(apiMethod);
      if (!bucket) {
        bucket = { exact: new Map(), param: [] };
        byMethod.set(apiMethod, bucket);
      }
      if (!entry.hasParams && compiled) {
        if (!bucket.exact.has(apiPath)) bucket.exact.set(apiPath, entry);
      } else {
        bucket.param.push(entry);
      }
    }
    for (const bucket of byMethod.values()) {
      bucket.param.sort((left, right) => {
        if (right.specificity !== left.specificity) return right.specificity - left.specificity;
        return String(left.api.id).localeCompare(String(right.api.id));
      });
    }
    return byMethod;
  }

  async function loadActiveEntries(environment: string): Promise<Array<{ api: any; release: any }>> {
    if (typeof store?.releases?.listActive === "function") {
      return store.releases.listActive(environment);
    }
    const allApis: any[] = await store.apis.list();
    const releases = await Promise.all(allApis.map((a) => store.releases.getActive(a.id, environment)));
    const pairs: Array<{ api: any; release: any }> = [];
    for (let i = 0; i < allApis.length; i++) {
      if (releases[i]) pairs.push({ api: allApis[i], release: releases[i] });
    }
    return pairs;
  }

  async function getEnvMethodTable(environment: string, method: string, forceRefresh = false) {
    const hasStoreVersion = typeof store?.getRouteVersion === "function";
    if (hasStoreVersion) {
      const version = store.getRouteVersion();
      if (version >= 0 && version !== cachedRouteVersion) {
        cachedRouteVersion = version;
        cachedByEnv = new Map();
      }
      if (version >= 0) {
        let byMethod = forceRefresh ? undefined : cachedByEnv.get(environment);
        const fromCache = Boolean(byMethod);
        if (!byMethod) {
          byMethod = buildMethodTable(await loadActiveEntries(environment));
          cachedByEnv.set(environment, byMethod);
        }
        return { bucket: byMethod.get(method) || null, fromCache };
      }
      return { bucket: null, fromCache: false };
    }

    if (cachedEventEpoch !== routeCacheEpoch) {
      cachedEventEpoch = routeCacheEpoch;
      cachedByEnv = new Map();
    }
    let byMethod = forceRefresh ? undefined : cachedByEnv.get(environment);
    const fromCache = Boolean(byMethod);
    if (!byMethod) {
      byMethod = buildMethodTable(await loadActiveEntries(environment));
      cachedByEnv.set(environment, byMethod);
    }
    return { bucket: byMethod.get(method) || null, fromCache };
  }

  return async function handleHttpConsumerRequest(ctx: RequestContext): Promise<boolean> {
    const { req, reqUrl, pathname, query, sendResponse } = ctx;
    if (!pathname.startsWith("/svc")) return false;

    const token = extractBearer(req);
    const requestId = req.headers["x-request-id"] || null;
    // The environment is fixed by the PATH, never by the caller's body or
    // query: `/svc/...` is prod (legacy compatibility) and
    // `/svc/{dev|test|prod}/...` is that environment explicitly
    // (review-06 §1). The explicit form is only used when it resolves to an
    // active release, so an API whose own path starts with `/dev` keeps
    // working through the legacy form.
    const svcSegments = pathname.split("/").filter(Boolean);
    const explicitEnvironment = ["dev", "test", "prod"].includes(svcSegments[1]) ? svcSegments[1] : null;
    const explicitTargetPath = explicitEnvironment ? "/" + svcSegments.slice(2).join("/") : null;
    const catalogEnvironment =
      explicitEnvironment && pathname === `/svc/${explicitEnvironment}/_catalog` ? explicitEnvironment : "prod";

    if (
      (pathname === "/svc/_catalog" || (explicitEnvironment && pathname === `/svc/${explicitEnvironment}/_catalog`)) &&
      req.method === "GET"
    ) {
      const consumer = await identity.authenticateConsumer(token);
      if (!consumer) {
        throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
      }
      const bindings = await store.bindings.list({ consumerId: consumer.consumerId, environment: catalogEnvironment });
      const catalog: Array<Record<string, unknown>> = [];
      for (const b of bindings) {
        if (b.revokedAt) continue;
        // R207-08: a binding is only usable while it is active. An expired
        // binding must not expose an API, and the advertised fields are the
        // intersection of the binding's allow-list with the release's own
        // Allowed fields, so a Denied field can never leak through the
        // catalog.
        if (bindingIsExpired(b)) continue;
        const release = await store.releases.getActive(b.apiId, catalogEnvironment);
        if (release) {
          const releaseFields: any[] = (release.definition && release.definition.fields) || [];
          const allowedByRelease = new Set(
            releaseFields.filter((field) => field.permission === "Allowed").map((field) => field.name)
          );
          const effectiveFields = (Array.isArray(b.allowedFields) ? b.allowedFields : []).filter((name: string) =>
            allowedByRelease.has(name)
          );
          catalog.push({
            apiId: b.apiId,
            name: release.definition.api.name,
            description: release.definition.api.description,
            path: release.definition.api.path,
            method: release.definition.api.method,
            allowedFields: effectiveFields,
            freshness: release.definition.api.freshness
          });
        }
      }
      sendResponse(200, { catalog }, { allowCors: true });
      return true;
    }

    // Consumer-scoped OpenAPI 3.1 document (R207-08). The document is built
    // from the REAL store for this consumer and environment, then checked by
    // the pinned external validator before it is returned. A document that
    // does not validate is reported as a server error, never as a success.
    if (
      (pathname === "/svc/_openapi" || (explicitEnvironment && pathname === `/svc/${explicitEnvironment}/_openapi`)) &&
      req.method === "GET"
    ) {
      const consumer = await identity.authenticateConsumer(token);
      if (!consumer) {
        throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
      }
      const openApiService = createConsumerCatalogService({
        store,
        consumerId: consumer.consumerId,
        environment: catalogEnvironment,
        info: {
          title: "DataAPI Studio",
          version: String(config.environment || "1"),
          description: "Consumer-scoped API document"
        },
        servers: [],
        limits: {
          defaultMaxRows: config.limits?.defaultMaxRows,
          maxMaxRows: config.limits?.maxMaxRows,
          defaultTimeoutMs: config.limits?.defaultTimeoutMs,
          maxTimeoutMs: config.limits?.maxTimeoutMs
        }
      });
      const document = await openApiService.getDocument({
        consumer: consumer.consumerId,
        credential: consumer.credentialId,
        environment: catalogEnvironment
      });
      const validation = await openApiValidatorInstance.validate(document);
      if (!validation.valid) {
        throw new KernelError(
          CODES.SQLAPI_STATE_CORRUPT,
          "The generated OpenAPI document did not pass validation",
          { findings: validation.errors }
        );
      }
      sendResponse(200, document, {
        allowCors: true,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "x-openapi-validator-version": openApiValidatorInstance.version()
        }
      });
      return true;
    }

    // Match published route path to active API release with URL template
    // matching (H1). Uses compiled O(1)/pre-sorted per-env tables when the
    // store exposes monotonic getRouteVersion(), falling back to live scan for
    // custom stores.
    let allApisCache: any[] | null = null;
    async function collectSvcMatches(environment: string, targetPath: string): Promise<SvcRouteMatch[]> {
      const reqMethod = canonicalMethod(req.method || "GET");
      function matchInBucket(table: { exact: Map<string, CompiledRouteEntry>; param: CompiledRouteEntry[] } | null): SvcRouteMatch[] | null {
        if (!table) return null;
        const exactHit = table.exact.get(targetPath);
        if (exactHit) {
          return [{
            api: exactHit.api,
            release: exactHit.release,
            params: {},
            specificity: exactHit.specificity
          }];
        }
        for (const entry of table.param) {
          const routeMatch = matchCompiledRoute(entry, targetPath);
          if (routeMatch.invalidEncoding || routeMatch.invalidParam) {
            throw new KernelError(
              CODES.SQLAPI_VALIDATION_FAILED,
              "Request path contains an invalid or encoded path separator"
            );
          }
          if (routeMatch.matched) {
            return [{
              api: entry.api,
              release: entry.release,
              params: routeMatch.params,
              specificity: entry.specificity
            }];
          }
        }
        return null;
      }

      if (typeof store?.getRouteVersion === "function" || typeof store?.releases?.listActive === "function") {
        const first = await getEnvMethodTable(environment, reqMethod, false);
        const firstMatches = matchInBucket(first.bucket);
        if (firstMatches) return firstMatches;
        if (first.fromCache && typeof store?.getRouteVersion !== "function") {
          const refreshed = await getEnvMethodTable(environment, reqMethod, true);
          const refreshedMatches = matchInBucket(refreshed.bucket);
          if (refreshedMatches) return refreshedMatches;
        }
        return [];
      }

      const apis = allApisCache || (allApisCache = await store.apis.list());
      const found: SvcRouteMatch[] = [];
      for (const a of apis) {
        const rel = await store.releases.getActive(a.id, environment);
        if (rel && rel.definition && rel.definition.api) {
          const apiPath = rel.definition.api.path;
          const apiMethod = String(rel.definition.api.method || "GET").toUpperCase();
          if (req.method === apiMethod) {
            const routeMatch = matchRouteTemplate(apiPath, targetPath);
            if (routeMatch.invalidEncoding || routeMatch.invalidParam) {
              throw new KernelError(
                CODES.SQLAPI_VALIDATION_FAILED,
                "Request path contains an invalid or encoded path separator"
              );
            }
            if (routeMatch.matched) {
              found.push({
                api: a,
                release: rel,
                params: routeMatch.params,
                specificity: routeSpecificity(apiPath)
              });
            }
          }
        }
      }
      return found;
    }

    let svcEnvironment = "prod";
    let targetPath = pathname.slice(4); // remove /svc (legacy = prod)
    let matches = await collectSvcMatches("prod", targetPath);
    if (matches.length === 0 && explicitEnvironment && explicitTargetPath !== null) {
      const explicitMatches = await collectSvcMatches(explicitEnvironment, explicitTargetPath);
      if (explicitMatches.length > 0) {
        matches = explicitMatches;
        svcEnvironment = explicitEnvironment;
        targetPath = explicitTargetPath;
      }
    }
    matches.sort((left, right) => {
      if (right.specificity !== left.specificity) return right.specificity - left.specificity;
      return String(left.api.id).localeCompare(String(right.api.id));
    });

    const matchedRelease = matches.length > 0 ? matches[0].release : null;
    const pathParams = matches.length > 0 ? matches[0].params : {};

    if (!matchedRelease) {
      throw new KernelError(CODES.SQLAPI_NOT_FOUND, `No active SQL API found matching ${req.method} ${targetPath}`);
    }

    let inputParams: Record<string, any> = {};
    if (req.method === "GET") {
      const hasBody = Number(req.headers["content-length"] || 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      if (hasBody) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "GET requests must not carry a body");
      }
      inputParams = { ...query };
    } else {
      const parsedBody = await readBody(req);
      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Request body must be a JSON object");
      }
      inputParams = { ...parsedBody };
    }

    // Path parameters never silently override query or conflicting body fields of the same name.
    for (const key of Object.keys(pathParams)) {
      if (Object.prototype.hasOwnProperty.call(query, key) && req.method === "GET") {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `Path parameter '${key}' must not also be supplied in the query string`
        );
      }
      if (
        req.method !== "GET" &&
        Object.prototype.hasOwnProperty.call(inputParams, key) &&
        String(inputParams[key]) !== String(pathParams[key])
      ) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `Path parameter '${key}' conflicts with body parameter '${key}'`
        );
      }
    }

    // Merge path parameters (H1)
    inputParams = { ...inputParams, ...pathParams };

    let requestedFields: string[] | null = null;
    if (query.fields) {
      requestedFields = String(query.fields).split(",").map((s) => s.trim());
    } else if (inputParams.fields && Array.isArray(inputParams.fields)) {
      requestedFields = inputParams.fields;
    }
    delete inputParams.fields;

    const declaredParamNames = new Set(
      Array.isArray(matchedRelease.definition?.params)
        ? matchedRelease.definition.params.map((p: any) => p?.name).filter(Boolean)
        : []
    );
    let execMode: "consume" | "dry-run" = "consume";
    if (query.mode === "dry-run" && !declaredParamNames.has("mode")) {
      execMode = "dry-run";
      delete inputParams.mode;
    }

    const rawIdemHeader = req.headers["idempotency-key"];
    const headerIdem = typeof rawIdemHeader === "string" && rawIdemHeader.trim() ? rawIdemHeader.trim() : undefined;
    const rawTicketHeader = req.headers["x-approval-ticket"];
    const headerTicket =
      typeof rawTicketHeader === "string" && rawTicketHeader.trim() ? rawTicketHeader.trim() : undefined;

    const agentSessionId = extractAgentSessionId(req);
    const maxResponseBytes = extractMaxResponseBytes(req);
    const urlCursor = reqUrl ? reqUrl.searchParams.get("cursor") : null;
    const bodyCursor = typeof inputParams.cursor === "string" ? inputParams.cursor : null;
    const cursor = urlCursor !== null ? urlCursor : bodyCursor;
    if (!declaredParamNames.has("cursor")) {
      delete inputParams.cursor;
    }

    let pageSize: number | undefined;
    if (!declaredParamNames.has("pageSize")) {
      const rawUrlPageSize = reqUrl ? reqUrl.searchParams.get("pageSize") : null;
      const rawPageSize = rawUrlPageSize !== null ? rawUrlPageSize : inputParams.pageSize;
      delete inputParams.pageSize;
      if (rawPageSize !== undefined && rawPageSize !== null && rawPageSize !== "") {
        const parsedPageSize =
          typeof rawPageSize === "number"
            ? rawPageSize
            : typeof rawPageSize === "string" && /^\d+$/.test(rawPageSize.trim())
              ? Number(rawPageSize.trim())
              : Number.NaN;
        if (!Number.isInteger(parsedPageSize) || parsedPageSize < 1) {
          throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Parameter 'pageSize' must be a positive integer", {
            field: "pageSize"
          });
        }
        pageSize = parsedPageSize;
      }
    }

    const delegatedUser = await resolveVerifiedDelegatedUser({
      req,
      auth,
      identity,
      store,
      cookieSessionTransportAllowed
    });

    const execResult = await execution.execute({
      credentialToken: token,
      apiId: matchedRelease.apiId,
      requestedFields,
      params: inputParams,
      environment: svcEnvironment,
      channel: "http",
      requestId,
      mode: execMode,
      ...(headerIdem !== undefined ? { idempotencyKey: headerIdem } : {}),
      ...(headerTicket !== undefined ? { approvalTicketId: headerTicket } : {}),
      ...(agentSessionId !== undefined ? { agentSessionId } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(cursor !== null ? { cursor } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
      ...(delegatedUser ? { delegatedUser } : {})
    });

    sendResponse(200, execResult, { allowCors: true });
    return true;
  };
}

module.exports = { createHttpConsumerHandler };
