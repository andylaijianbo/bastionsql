"use strict";

import type { RequestContext } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { routeSpecificity } = require("../../server/route");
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

type HttpConsumerDeps = {
  store: any;
  identity: any;
  execution: any;
  config: any;
  openApiValidator: any;
};

type SvcRouteMatch = {
  api: any;
  release: any;
  params: Record<string, string>;
  specificity: number;
};

function createHttpConsumerHandler({ store, identity, execution, config, openApiValidator }: HttpConsumerDeps) {
  // Real OpenAPI validator (R207-08). It is created lazily and only loaded when
  // the /svc/.../_openapi endpoint is actually used, so a deployment that never
  // serves documents does not pay for it.
  const openApiValidatorInstance = openApiValidator || createOpenApiValidator({});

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
    // matching (H1). Routes are collected per environment: the legacy
    // interpretation is prod, and the explicit `/svc/{env}/...` form is
    // only accepted when that environment actually has a matching release.
    const allApis: any[] = await store.apis.list();
    async function collectSvcMatches(environment: string, targetPath: string): Promise<SvcRouteMatch[]> {
      const found: SvcRouteMatch[] = [];
      for (const a of allApis) {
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
      inputParams = await readBody(req);
    }

    // Path parameters never silently override query fields of the same name.
    for (const key of Object.keys(pathParams)) {
      if (Object.prototype.hasOwnProperty.call(query, key) && req.method === "GET") {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `Path parameter '${key}' must not also be supplied in the query string`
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

    const agentSessionId = extractAgentSessionId(req);
    const maxResponseBytes = extractMaxResponseBytes(req);
    const urlCursor = reqUrl ? reqUrl.searchParams.get("cursor") : null;
    const bodyCursor = typeof inputParams.cursor === "string" ? inputParams.cursor : null;
    const cursor = urlCursor !== null ? urlCursor : bodyCursor;
    delete inputParams.cursor;

    const execResult = await execution.execute({
      credentialToken: token,
      apiId: matchedRelease.apiId,
      requestedFields,
      params: inputParams,
      environment: svcEnvironment,
      channel: "http",
      requestId,
      ...(agentSessionId !== undefined ? { agentSessionId } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(cursor !== null ? { cursor } : {})
    });

    sendResponse(200, execResult, { allowCors: true });
    return true;
  };
}

module.exports = { createHttpConsumerHandler };
