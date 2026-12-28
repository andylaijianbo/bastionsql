/**
 * BastionSQL consumer SDK for TypeScript / JavaScript runtimes with fetch.
 * Zero dependencies. Handles bearer auth, BASTION_* error parsing, retries for
 * 429/502/503/504 and server-flagged retryable errors (honouring Retry-After,
 * with jitter), keyset pagination and X-RateLimit-* headers. Non-idempotent
 * methods are retried only when the request carries an Idempotency-Key.
 */

/** Error body sent by the server inside `{"error": {...}}`. Fields are flat. */
export interface BastionErrorPayload {
  code: string;
  message: string;
  retryable?: boolean;
  action?: string;
  remediationHint?: string;
  details?: Record<string, unknown>;
  traceId?: string;
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export class BastionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  /** Server-suggested next step, e.g. "request_approval". */
  readonly action?: string;
  readonly remediationHint?: string;
  /** Compatibility view of action/remediationHint/retryable. */
  readonly remediation: { action?: string; hint?: string; retryable?: boolean };
  readonly traceId?: string;
  readonly retryAfterSec?: number;
  private readonly serverRetryable?: boolean;

  constructor(status: number, payload: BastionErrorPayload, retryAfterSec?: number) {
    super(payload.message || `BastionSQL request failed with HTTP ${status}`);
    this.name = "BastionError";
    this.status = status;
    this.code = payload.code || `HTTP_${status}`;
    this.details = payload.details || {};
    this.action = payload.action;
    this.remediationHint = payload.remediationHint;
    this.serverRetryable = payload.retryable;
    this.remediation = { action: payload.action, hint: payload.remediationHint, retryable: payload.retryable };
    this.traceId = payload.traceId;
    this.retryAfterSec = retryAfterSec;
  }

  /** True for transient failures. A 202 approval-required result is never retryable. */
  get retryable() {
    if (this.status === 202) return false;
    return RETRYABLE_STATUS.has(this.status) || this.serverRetryable === true;
  }
}

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  resetUnix?: number;
  retryAfterSec?: number;
}

export interface OpenAPIDocument extends Record<string, unknown> {}

export interface InvokeOptions {
  /** API parameters, including declared filters such as amount_gte. */
  params?: Record<string, unknown>;
  /** Requested response fields (subset projection). */
  fields?: string[];
  /** Keyset page size. */
  pageSize?: number;
  /** Keyset cursor returned in response.meta.nextCursor. */
  cursor?: string;
  /** Override the consumer token for this call. */
  token?: string;
  /** Extra headers such as X-Delegated-User-Token for OBO APIs. */
  headers?: Record<string, string>;
  /** Maximum response bytes; server truncates to fit. */
  maxResponseBytes?: number;
}

export interface InvokeResponse<T = Record<string, unknown>> {
  data: T[];
  meta: {
    api?: string;
    release?: number;
    environment?: string;
    rowCount?: number;
    truncated?: boolean;
    nextCursor?: string;
    byteLength?: number;
    traceId?: string;
    [key: string]: unknown;
  };
  rateLimit: RateLimitInfo;
  raw: unknown;
}

export interface RequestOptions extends InvokeOptions {
  method?: string;
  body?: unknown;
}

export interface BastionClientOptions {
  /** Control/data plane origin, e.g. https://bastion.example.com */
  baseUrl: string;
  /** Consumer token (bsql_c_*), consumer OAuth token (bsql_o_*), or API token. */
  token: string;
  /** Max retries for 429/5xx responses. Default 3. */
  maxRetries?: number;
  /** Per-request timeout in ms. Default 30_000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const API_PREFIX = "/svc";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with full jitter: random in [0, 250ms * 2^attempt]. */
function backoffMs(attempt: number) {
  return Math.random() * 250 * 2 ** attempt;
}

function parseNumber(value: string | null): number | undefined {
  if (value == null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export class BastionClient {
  readonly baseUrl: string;
  readonly token: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BastionClientOptions) {
    if (!options.baseUrl) throw new Error("BastionClient requires baseUrl");
    if (!options.token) throw new Error("BastionClient requires token");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** Invoke a governed API by its consumer path, e.g. "/commerce/orders". */
  async invoke<T = Record<string, unknown>>(path: string, options: InvokeOptions = {}): Promise<InvokeResponse<T>> {
    const url = new URL(this.fullPath(path), this.baseUrl);
    for (const [key, value] of Object.entries(options.params ?? {})) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    if (options.fields?.length) url.searchParams.set("fields", options.fields.join(","));
    if (options.pageSize) url.searchParams.set("pageSize", String(options.pageSize));
    if (options.cursor) url.searchParams.set("cursor", options.cursor);
    if (options.maxResponseBytes) url.searchParams.set("maxResponseBytes", String(options.maxResponseBytes));
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${options.token ?? this.token}`,
      ...options.headers,
    };
    return this.requestJson<T>("GET", url.toString(), headers);
  }

  /** Invoke any method with a JSON body (used for write APIs). */
  async request<T = Record<string, unknown>>(method: string, path: string, options: RequestOptions = {}): Promise<InvokeResponse<T>> {
    const url = new URL(this.fullPath(path), this.baseUrl);
    for (const [key, value] of Object.entries(options.params ?? {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${options.token ?? this.token}`,
      ...options.headers,
    };
    const httpMethod = (method || "GET").toUpperCase();
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    return this.requestJson<T>(httpMethod, url.toString(), headers, body);
  }

  /** Iterate every page of a keyset-paginated API. */
  async *paginate<T = Record<string, unknown>>(path: string, options: InvokeOptions = {}): AsyncGenerator<InvokeResponse<T>, void, void> {
    let cursor = options.cursor;
    for (;;) {
      const page = await this.invoke<T>(path, { ...options, cursor });
      yield page;
      cursor = page.meta.nextCursor;
      if (!cursor) return;
    }
  }

  /** Fetch the Data Plane OpenAPI 3.1 description of APIs this consumer may call. */
  async getOpenAPI(env = "prod"): Promise<OpenAPIDocument> {
    const url = `${this.baseUrl}${API_PREFIX}/_openapi?env=${encodeURIComponent(env)}`;
    const res = await this.fetchImpl(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw await this.toError(res);
    return (await res.json()) as OpenAPIDocument;
  }

  private fullPath(path: string) {
    if (path.startsWith(`${API_PREFIX}/`)) return path;
    return `${API_PREFIX}${path.startsWith("/") ? path : `/${path}`}`;
  }

  private async requestJson<T>(method: string, url: string, headers: Record<string, string>, body?: string): Promise<InvokeResponse<T>> {
    // Retrying a write without an idempotency key could apply it twice.
    const canRetry = SAFE_METHODS.has(method) || Object.keys(headers).some((h) => h.toLowerCase() === "idempotency-key");
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method, headers, body, signal: controller.signal });
      } catch (err) {
        clearTimeout(timer);
        if (canRetry && attempt < this.maxRetries) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw err;
      }
      clearTimeout(timer);
      // 202 carries BASTION_WRITE_APPROVAL_REQUIRED: the write did not run.
      if (res.status === 202) throw await this.toError(res);
      if (res.ok) {
        const raw = (await res.json()) as { data?: T[]; meta?: InvokeResponse<T>["meta"] };
        return {
          data: raw.data ?? [],
          meta: raw.meta ?? {},
          rateLimit: {
            limit: parseNumber(res.headers.get("X-RateLimit-Limit")),
            remaining: parseNumber(res.headers.get("X-RateLimit-Remaining")),
            resetUnix: parseNumber(res.headers.get("X-RateLimit-Reset")),
          },
          raw,
        };
      }
      const error = await this.toError(res);
      if (canRetry && error.retryable && attempt < this.maxRetries) {
        const waitMs = error.retryAfterSec != null ? error.retryAfterSec * 1000 : backoffMs(attempt);
        await sleep(waitMs);
        continue;
      }
      throw error;
    }
  }

  private async toError(res: Response): Promise<BastionError> {
    const retryAfter = parseNumber(res.headers.get("Retry-After"));
    let payload: BastionErrorPayload = { code: `HTTP_${res.status}`, message: res.statusText };
    try {
      // RFC 9457 problem details: BASTION_* members are top-level, and the
      // deprecated {"error": {...}} envelope repeats them.
      const body = (await res.json()) as Partial<BastionErrorPayload> & { detail?: string; error?: BastionErrorPayload };
      if (body?.code) {
        payload = { ...body, code: body.code, message: body.detail ?? body.error?.message ?? res.statusText };
      } else if (body?.error) {
        payload = body.error;
      }
    } catch {
      // Non-JSON error body; keep the HTTP-level fallback.
    }
    return new BastionError(res.status, payload, retryAfter);
  }
}

export function createClient(options: BastionClientOptions) {
  return new BastionClient(options);
}
