import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { BastionClient, BastionError, createClient } from "./bastionsql.ts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

let server: http.Server;
let baseUrl: string;
let handler: Handler;
let recordedRequests: Array<{
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}>;

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
    ...headers,
  });
  res.end(data);
}

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      recordedRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

beforeEach(() => {
  recordedRequests = [];
  handler = (_req, res) => sendJson(res, 404, { error: { code: "BASTION_NOT_FOUND", message: "unhandled" } });
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

describe("BastionClient", () => {
  it("validates constructor options and strips trailing slashes", () => {
    assert.throws(() => new BastionClient({ baseUrl: "", token: "tok" }), /baseUrl/);
    assert.throws(() => new BastionClient({ baseUrl: "http://127.0.0.1", token: "" }), /token/);
    const client = createClient({ baseUrl: `${baseUrl}///`, token: "bsql_c_test" });
    assert.equal(client.baseUrl, baseUrl);
    assert.equal(client.token, "bsql_c_test");
  });

  it("invokes governed APIs with auth, query params, projection, and parses X-RateLimit-* headers", async () => {
    handler = (_req, res) => {
      sendJson(
        res,
        200,
        {
          data: [{ id: 1, order_no: "ORD-1" }],
          meta: { api: "commerce/orders", release: 3, environment: "prod", rowCount: 1, traceId: "tr-1" },
        },
        {
          "X-RateLimit-Limit": "120",
          "X-RateLimit-Remaining": "117",
          "X-RateLimit-Reset": "1760000000",
        },
      );
    };

    const client = new BastionClient({ baseUrl, token: "bsql_c_default" });
    const res = await client.invoke<{ id: number; order_no: string }>("commerce/orders", {
      params: { env: "prod", status: ["paid", "shipped"], ignored: undefined, skipped: null, amount_gte: 100 },
      fields: ["id", "order_no"],
      pageSize: 25,
      cursor: "cur_0",
      maxResponseBytes: 4096,
      token: "bsql_c_override",
      headers: { "X-Delegated-User-Token": "obo_123" },
    });

    assert.equal(recordedRequests.length, 1);
    const req = recordedRequests[0];
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, "Bearer bsql_c_override");
    assert.equal(req.headers.accept, "application/json");
    assert.equal(req.headers["x-delegated-user-token"], "obo_123");

    const parsed = new URL(req.url, baseUrl);
    assert.equal(parsed.pathname, "/svc/commerce/orders");
    assert.equal(parsed.searchParams.get("env"), "prod");
    assert.deepEqual(parsed.searchParams.getAll("status"), ["paid", "shipped"]);
    assert.equal(parsed.searchParams.has("ignored"), false);
    assert.equal(parsed.searchParams.has("skipped"), false);
    assert.equal(parsed.searchParams.get("amount_gte"), "100");
    assert.equal(parsed.searchParams.get("fields"), "id,order_no");
    assert.equal(parsed.searchParams.get("pageSize"), "25");
    assert.equal(parsed.searchParams.get("cursor"), "cur_0");
    assert.equal(parsed.searchParams.get("maxResponseBytes"), "4096");

    assert.deepEqual(res.data, [{ id: 1, order_no: "ORD-1" }]);
    assert.equal(res.meta.release, 3);
    assert.equal(res.meta.traceId, "tr-1");
    assert.deepEqual(res.rateLimit, {
      limit: 120,
      remaining: 117,
      resetUnix: 1760000000,
    });
  });

  it("handles leading slash and already-prefixed /svc/ paths", async () => {
    handler = (_req, res) => sendJson(res, 200, { data: [], meta: {} });
    const client = new BastionClient({ baseUrl, token: "bsql_c_test" });

    await client.invoke("/commerce/orders");
    await client.invoke("/svc/commerce/orders");

    assert.equal(recordedRequests[0].url, "/svc/commerce/orders");
    assert.equal(recordedRequests[1].url, "/svc/commerce/orders");
  });

  it("sends JSON body and custom headers via request()", async () => {
    handler = (_req, res) =>
      sendJson(res, 200, { data: [{ ok: true }], meta: { rowCount: 1 } });

    const client = new BastionClient({ baseUrl, token: "bsql_c_writer" });
    const res = await client.request("post", "/inventory/restock", {
      params: { env: "prod", skip: null },
      headers: { "Idempotency-Key": "idem-abc" },
      body: { sku: "SKU-1", delta: 5 },
    });

    assert.equal(recordedRequests.length, 1);
    const req = recordedRequests[0];
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/svc/inventory/restock?env=prod");
    assert.equal(req.headers.authorization, "Bearer bsql_c_writer");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers["idempotency-key"], "idem-abc");
    assert.deepEqual(JSON.parse(req.body), { sku: "SKU-1", delta: 5 });
    assert.deepEqual(res.data, [{ ok: true }]);
  });

  it("iterates all pages via paginate() keyset cursor loop", async () => {
    const pages: Record<string, unknown> = {
      start: { data: [{ id: 1 }], meta: { rowCount: 1, nextCursor: "c2" } },
      c2: { data: [{ id: 2 }], meta: { rowCount: 1, nextCursor: "c3" } },
      c3: { data: [{ id: 3 }], meta: { rowCount: 1 } },
    };

    handler = (req, res) => {
      const cursor = new URL(req.url ?? "", baseUrl).searchParams.get("cursor") ?? "start";
      sendJson(res, 200, pages[cursor]);
    };

    const client = new BastionClient({ baseUrl, token: "bsql_c_test" });
    const ids: number[] = [];
    for await (const page of client.paginate<{ id: number }>("commerce/orders", {
      params: { env: "prod" },
      pageSize: 1,
    })) {
      ids.push(...page.data.map((row) => row.id));
    }

    assert.deepEqual(ids, [1, 2, 3]);
    assert.deepEqual(
      recordedRequests.map((r) => new URL(r.url, baseUrl).searchParams.get("cursor")),
      [null, "c2", "c3"],
    );
  });

  it("fetches authorized OpenAPI document and surfaces BastionError on failure", async () => {
    handler = (req, res) => {
      if (req.headers.authorization === "Bearer bsql_c_ok") {
        sendJson(res, 200, { openapi: "3.1.0", info: { title: "BastionSQL Catalog" }, paths: {} });
        return;
      }
      sendJson(res, 403, {
        error: {
          code: "BASTION_FORBIDDEN",
          message: "insufficient scope",
          traceId: "tr-oa",
        },
      });
    };

    const okClient = new BastionClient({ baseUrl, token: "bsql_c_ok" });
    const doc = await okClient.getOpenAPI();
    assert.equal(doc.openapi, "3.1.0");
    assert.equal(recordedRequests[0].url, "/svc/_openapi?env=prod");
    assert.equal(recordedRequests[0].headers.authorization, "Bearer bsql_c_ok");

    const deniedClient = new BastionClient({ baseUrl, token: "bsql_c_denied" });
    await assert.rejects(
      () => deniedClient.getOpenAPI(),
      (err: unknown) => {
        assert.ok(err instanceof BastionError);
        assert.equal(err.status, 403);
        assert.equal(err.code, "BASTION_FORBIDDEN");
        assert.equal(err.traceId, "tr-oa");
        return true;
      },
    );
  });

  it("parses BASTION_* error payloads without retrying non-retryable 4xx errors", async () => {
    handler = (_req, res) => {
      sendJson(res, 403, {
        error: {
          code: "BASTION_FIELD_DENIED",
          message: "field ssn is denied",
          details: { field: "ssn" },
          retryable: false,
          action: "remove_field",
          remediationHint: "drop ssn from fields",
          traceId: "tr-err-1",
        },
      });
    };

    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 3 });
    await assert.rejects(
      () => client.invoke("hr/employees", { fields: ["ssn"] }),
      (err: unknown) => {
        assert.ok(err instanceof BastionError);
        assert.equal(err.name, "BastionError");
        assert.equal(err.status, 403);
        assert.equal(err.code, "BASTION_FIELD_DENIED");
        assert.equal(err.message, "field ssn is denied");
        assert.deepEqual(err.details, { field: "ssn" });
        assert.equal(err.action, "remove_field");
        assert.equal(err.remediationHint, "drop ssn from fields");
        assert.equal(err.remediation.action, "remove_field");
        assert.equal(err.remediation.hint, "drop ssn from fields");
        assert.equal(err.traceId, "tr-err-1");
        assert.equal(err.retryable, false);
        assert.equal(err.retryAfterSec, undefined);
        return true;
      },
    );
    assert.equal(recordedRequests.length, 1);
  });

  it("retries 429 and 5xx honoring Retry-After and succeeds", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls++;
      if (calls === 1) {
        sendJson(
          res,
          429,
          { error: { code: "BASTION_RATE_LIMITED", message: "too many requests" } },
          { "Retry-After": "0.05" },
        );
        return;
      }
      if (calls === 2) {
        sendJson(
          res,
          503,
          { error: { code: "BASTION_UPSTREAM_ERROR", message: "temporary outage" } },
          { "Retry-After": "0" },
        );
        return;
      }
      sendJson(res, 200, { data: [{ ok: true }], meta: { rowCount: 1 } });
    };

    const started = Date.now();
    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 3 });
    const res = await client.invoke("commerce/orders");
    const elapsedMs = Date.now() - started;

    assert.equal(calls, 3);
    assert.equal(recordedRequests.length, 3);
    assert.deepEqual(res.data, [{ ok: true }]);
    assert.ok(elapsedMs >= 35, `expected Retry-After delay >= 35ms, got ${elapsedMs}ms`);
  });

  it("raises BastionError with retryAfterSec when retries are exhausted", async () => {
    handler = (_req, res) => {
      sendJson(
        res,
        429,
        { error: { code: "BASTION_RATE_LIMITED", message: "quota hit" } },
        { "Retry-After": "0" },
      );
    };

    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 2 });
    await assert.rejects(
      () => client.invoke("commerce/orders"),
      (err: unknown) => {
        assert.ok(err instanceof BastionError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "BASTION_RATE_LIMITED");
        assert.equal(err.retryable, true);
        assert.equal(err.retryAfterSec, 0);
        return true;
      },
    );
    assert.equal(recordedRequests.length, 3);
  });

  it("falls back to HTTP_<status> on non-JSON error responses", async () => {
    handler = (_req, res) => {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad gateway text");
    };

    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 0 });
    await assert.rejects(
      () => client.invoke("commerce/orders"),
      (err: unknown) => {
        assert.ok(err instanceof BastionError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "HTTP_400");
        return true;
      },
    );
  });

  it("treats 202 write-approval-required as an error, not an empty success", async () => {
    handler = (_req, res) => {
      sendJson(res, 202, {
        error: {
          code: "BASTION_WRITE_APPROVAL_REQUIRED",
          message: "write needs an approval ticket",
          retryable: false,
          action: "request_approval",
        },
      });
    };
    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 3 });
    await assert.rejects(
      () => client.request("POST", "inventory/restock", { body: { sku: "a" }, headers: { "Idempotency-Key": "k1" } }),
      (err: unknown) => {
        assert.ok(err instanceof BastionError);
        assert.equal(err.status, 202);
        assert.equal(err.code, "BASTION_WRITE_APPROVAL_REQUIRED");
        assert.equal(err.action, "request_approval");
        assert.equal(err.retryable, false);
        return true;
      },
    );
    assert.equal(recordedRequests.length, 1);
  });

  it("does not retry a write without an Idempotency-Key, but retries one with it", async () => {
    handler = (_req, res) => {
      sendJson(res, 503, { error: { code: "BASTION_DATASOURCE_UNAVAILABLE", message: "down" } }, { "Retry-After": "0" });
    };
    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 2 });
    await assert.rejects(() => client.request("POST", "inventory/restock", { body: { sku: "a" } }));
    assert.equal(recordedRequests.length, 1, "unkeyed POST must not be retried");

    recordedRequests = [];
    await assert.rejects(() =>
      client.request("POST", "inventory/restock", { body: { sku: "a" }, headers: { "Idempotency-Key": "k2" } }),
    );
    assert.equal(recordedRequests.length, 3, "keyed POST is safe to retry");
  });

  it("parses RFC 9457 problem details without the legacy error envelope", async () => {
    handler = (_req, res) => {
      sendJson(res, 404, {
        type: "https://github.com/andylaijianbo/bastionsql/blob/main/docs/errors.md#bastion_not_found",
        title: "Not Found", status: 404, detail: "API not found", code: "BASTION_NOT_FOUND", retryable: false, traceId: "tr-p",
      });
    };
    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 0 });
    await assert.rejects(
      () => client.invoke("missing"),
      (err: unknown) => {
        assert.ok(err instanceof BastionError);
        assert.equal(err.code, "BASTION_NOT_FOUND");
        assert.equal(err.message, "API not found");
        assert.equal(err.traceId, "tr-p");
        return true;
      },
    );
  });
  it("request() forwards fields, pageSize, cursor, maxResponseBytes and repeats array params like invoke()", async () => {
    handler = (_req, res) => sendJson(res, 200, { data: [], meta: {} });
    const client = new BastionClient({ baseUrl, token: "bsql_c_test" });
    const opts = {
      params: { status: ["paid", "shipped"], env: "prod" },
      fields: ["id", "order_no"],
      pageSize: 10,
      cursor: "cur_1",
      maxResponseBytes: 2048,
    };
    await client.request("GET", "commerce/orders", opts);
    await client.invoke("commerce/orders", opts);
    assert.equal(recordedRequests.length, 2);
    const viaRequest = new URL(recordedRequests[0].url, baseUrl);
    assert.deepEqual(viaRequest.searchParams.getAll("status"), ["paid", "shipped"]);
    assert.equal(viaRequest.searchParams.get("fields"), "id,order_no");
    assert.equal(viaRequest.searchParams.get("pageSize"), "10");
    assert.equal(viaRequest.searchParams.get("cursor"), "cur_1");
    assert.equal(viaRequest.searchParams.get("maxResponseBytes"), "2048");
    assert.equal(recordedRequests[0].url, recordedRequests[1].url);
  });

  it("getOpenAPI() retries transient failures", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls++;
      if (calls === 1) {
        sendJson(res, 503, { code: "BASTION_UPSTREAM_ERROR", detail: "unavailable" }, { "Retry-After": "0" });
        return;
      }
      sendJson(res, 200, { openapi: "3.1.0", paths: {} });
    };
    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 2 });
    const doc = await client.getOpenAPI("staging");
    assert.deepEqual(doc, { openapi: "3.1.0", paths: {} });
    assert.equal(calls, 2);
    assert.equal(recordedRequests[1].url, "/svc/_openapi?env=staging");
  });

  it("getOpenAPI() honours timeoutMs", async () => {
    handler = () => {
      // Never respond; the client must abort on its own.
    };
    const client = new BastionClient({ baseUrl, token: "bsql_c_test", maxRetries: 0, timeoutMs: 50 });
    const started = Date.now();
    await assert.rejects(() => client.getOpenAPI());
    assert.ok(Date.now() - started < 5_000);
  });
});
