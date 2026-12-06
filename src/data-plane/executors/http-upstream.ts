import type {
  CapabilityExecutor,
  ExecutionContext,
  ExecutionOutcome,
  HttpUpstreamExecutorOptions
} from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

interface HttpBackendConfig {
  baseUrl?: string;
  pathTemplate?: string;
  method?: string;
  headers?: Record<string, string>;
}

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { pinConnection } = require("../../server/datasource/net") as {
  pinConnection: (
    connConfig: { host: string },
    options?: {
      allowedHosts?: string[];
      isDevInsecure?: boolean;
      resolveTimeoutMs?: number;
    }
  ) => Promise<{
    config?: { host: string };
    pinned?: boolean;
    resolvedAddress?: string;
    resolvedHost?: string;
    error?: string;
  }>;
};

function resolveBackendConfig(context: ExecutionContext): HttpBackendConfig {
  const def = (context.definition || {}) as Record<string, unknown>;
  const api = (def.api && typeof def.api === "object" ? def.api : {}) as Record<string, unknown>;
  const metaBackend =
    context.metadata && typeof context.metadata.backend === "object" && context.metadata.backend !== null
      ? (context.metadata.backend as HttpBackendConfig)
      : null;
  const defBackend =
    def.backend && typeof def.backend === "object" && def.backend !== null
      ? (def.backend as HttpBackendConfig)
      : null;
  const apiBackend =
    api.backend && typeof api.backend === "object" && api.backend !== null
      ? (api.backend as HttpBackendConfig)
      : null;

  return {
    baseUrl: metaBackend?.baseUrl ?? defBackend?.baseUrl ?? apiBackend?.baseUrl ?? (api.baseUrl as string | undefined),
    pathTemplate:
      metaBackend?.pathTemplate ??
      defBackend?.pathTemplate ??
      apiBackend?.pathTemplate ??
      (api.pathTemplate as string | undefined) ??
      "",
    method:
      metaBackend?.method ??
      defBackend?.method ??
      apiBackend?.method ??
      (api.method as string | undefined) ??
      "GET",
    headers: metaBackend?.headers ?? defBackend?.headers ?? apiBackend?.headers
  };
}

function substitutePathTemplate(
  pathTemplate: string,
  params: Record<string, unknown>
): { path: string; consumedParams: Set<string> } {
  const consumedParams = new Set<string>();
  const replaceToken = (_match: string, name: string): string => {
    const val = params[name];
    if (val === undefined || val === null || val === "") {
      throw new KernelError(CODES.SQLAPI_PARAM_INVALID, `Missing required path parameter '${name}'`, {
        param: name,
        retry: false
      });
    }
    consumedParams.add(name);
    return encodeURIComponent(String(val));
  };

  let resolved = pathTemplate.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, replaceToken);
  resolved = resolved.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, replaceToken);
  return { path: resolved, consumedParams };
}

function buildTargetUrl(
  backend: HttpBackendConfig,
  params: Record<string, unknown>
): { url: URL; method: string; bodyParams: Record<string, unknown> | null } {
  if (!backend.baseUrl || typeof backend.baseUrl !== "string") {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "http-upstream backend requires 'baseUrl'", {
      retry: false
    });
  }

  let base: URL;
  try {
    base = new URL(backend.baseUrl);
  } catch {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Invalid http-upstream backend 'baseUrl'", {
      retry: false
    });
  }

  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Unsupported http-upstream protocol '${base.protocol}'; only http and https are allowed`,
      { retry: false }
    );
  }

  const rawTemplate = typeof backend.pathTemplate === "string" ? backend.pathTemplate.trim() : "";
  const { path: substitutedPath, consumedParams } = substitutePathTemplate(rawTemplate, params);

  const basePath = base.pathname.replace(/\/+$/, "");
  const tplPath = substitutedPath
    ? substitutedPath.startsWith("/")
      ? substitutedPath
      : `/${substitutedPath}`
    : "";
  const url = new URL(`${base.origin}${basePath}${tplPath}${base.search}`);

  const method = String(backend.method || "GET").trim().toUpperCase();
  const remainingParams: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (!consumedParams.has(key) && value !== undefined) {
      remainingParams[key] = value;
    }
  }

  if (method === "GET" || method === "HEAD") {
    for (const [key, value] of Object.entries(remainingParams)) {
      if (value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    return { url, method, bodyParams: null };
  }

  return { url, method, bodyParams: remainingParams };
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; cause?: { name?: string; code?: string } };
  return (
    e.name === "TimeoutError" ||
    e.name === "AbortError" ||
    e.code === "ABORT_ERR" ||
    e.cause?.name === "TimeoutError" ||
    e.cause?.name === "AbortError"
  );
}

/**
 * Create an SSRF-guarded HTTP upstream capability executor.
 */
function createHttpUpstreamExecutor(options: HttpUpstreamExecutorOptions = {}): CapabilityExecutor {
  const allowedHosts = Array.isArray(options.allowedHosts) ? options.allowedHosts.slice() : [];
  const allowPrivateNetworks = Boolean(options.allowPrivateNetworks);
  const fetchFn = options.fetchImpl || globalThis.fetch;

  return {
    kind: "http-upstream",

    async execute(context: ExecutionContext): Promise<ExecutionOutcome> {
      if (typeof fetchFn !== "function") {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "HTTP fetch implementation is unavailable", {
          retry: false
        });
      }

      const backend = resolveBackendConfig(context);
      const { url, method, bodyParams } = buildTargetUrl(backend, context.params || {});

      const pinned = await pinConnection(
        { host: url.hostname },
        {
          allowedHosts,
          isDevInsecure: allowPrivateNetworks
        }
      );
      if (pinned.error) {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Upstream host rejected: ${pinned.error}`, {
          retry: false
        });
      }

      const effectiveTimeoutMs = Math.max(1, Math.floor(Number(context.timeoutMs) || 3000));
      const effectiveMaxRows = Math.max(1, Math.floor(Number(context.maxRows) || 100));

      const headers: Record<string, string> = {
        Accept: "application/json",
        ...(backend.headers && typeof backend.headers === "object" ? backend.headers : {})
      };
      if (context.requestId) {
        headers["x-request-id"] = String(context.requestId);
      }
      if (context.traceId) {
        headers["x-trace-id"] = String(context.traceId);
      }
      if (!headers["traceparent"] && !headers["Traceparent"]) {
        const rawTrace = String(context.traceId || context.requestId || "").toLowerCase();
        const w3cTrace =
          /^[0-9a-f]{32}$/.test(rawTrace) && rawTrace !== "00000000000000000000000000000000"
            ? rawTrace
            : crypto.createHash("sha256").update(rawTrace || "dataapi").digest("hex").slice(0, 32);
        const childSpan = crypto.randomBytes(8).toString("hex");
        headers["traceparent"] = `00-${w3cTrace}-${childSpan === "0000000000000000" ? "0000000000000001" : childSpan}-01`;
      }

      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(effectiveTimeoutMs),
        redirect: "error"
      };
      if (bodyParams !== null) {
        if (!headers["Content-Type"] && !headers["content-type"]) {
          headers["Content-Type"] = "application/json";
        }
        init.body = JSON.stringify(bodyParams);
      }

      let response: Response;
      try {
        response = await fetchFn(url.toString(), init);
      } catch (err: unknown) {
        if (err instanceof KernelError) throw err;
        if (isTimeoutError(err)) {
          throw new KernelError(
            CODES.SQLAPI_TIMEOUT,
            `Upstream HTTP request timed out after ${effectiveTimeoutMs} ms`,
            { retry: true }
          );
        }
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Upstream HTTP request failed", {
          retry: true
        });
      }

      if (!response.ok) {
        if (response.status === 408 || response.status === 504) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Upstream HTTP request timed out (${response.status})`, {
            status: response.status,
            retry: true
          });
        }
        if (response.status >= 500) {
          throw new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            `Upstream HTTP returned status ${response.status}`,
            { status: response.status, retry: true }
          );
        }
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `Upstream HTTP returned status ${response.status}`, {
          status: response.status,
          retry: false
        });
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new KernelError(CODES.SQLAPI_CONTRACT_MISMATCH, "Upstream HTTP response is not valid JSON");
      }

      let rawList: unknown[];
      if (Array.isArray(payload)) {
        rawList = payload;
      } else if (
        payload &&
        typeof payload === "object" &&
        "data" in payload &&
        Array.isArray((payload as { data: unknown }).data)
      ) {
        rawList = (payload as { data: unknown[] }).data;
      } else {
        throw new KernelError(
          CODES.SQLAPI_CONTRACT_MISMATCH,
          "Upstream HTTP response must be a JSON array or { data: [...] }"
        );
      }

      for (const item of rawList) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          throw new KernelError(
            CODES.SQLAPI_CONTRACT_MISMATCH,
            "Upstream HTTP response rows must be JSON objects"
          );
        }
      }

      const allRows = rawList as Array<Record<string, unknown>>;
      const truncated = allRows.length > effectiveMaxRows;
      const rows = allRows.slice(0, effectiveMaxRows);

      return {
        rows,
        rowCount: rows.length,
        truncated,
        metadata: {
          status: response.status,
          url: `${url.origin}${url.pathname}`
        }
      };
    }
  };
}

module.exports = { createHttpUpstreamExecutor };
