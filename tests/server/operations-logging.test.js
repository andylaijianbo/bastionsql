"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  createStructuredLogger,
  generateTraceId,
  isTraceId,
  redactSecrets,
  REDACT_SECRETS_NOTE,
  OperationsError
} = require("../../src/server/operations");

function codeOf(err) {
  return err instanceof OperationsError ? err.code : null;
}

function logger(overrides = {}) {
  const lines = [];
  const instance = createStructuredLogger({
    service: "dataapi",
    allowFields: ["code", "phase", "traceId", "route", "status", "durationMs"],
    sink: (line) => lines.push(line),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    ...overrides
  });
  return { instance, lines };
}

test("logging: emits one structured JSON line with only allowlisted fields", () => {
  const { instance, lines } = logger();
  const record = instance.log({
    level: "info",
    code: "request.complete",
    phase: "http",
    traceId: "abc12345",
    route: "/svc/customers",
    status: 200,
    durationMs: 12,
    message: "SELECT * FROM secrets",
    token: "token-value",
    connection: "postgres://user:pw@host/db"
  });

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(parsed, {
    ts: "2026-01-01T00:00:00.000Z",
    level: "info",
    service: "dataapi",
    code: "request.complete",
    phase: "http",
    traceId: "abc12345",
    route: "/svc/customers",
    status: 200,
    durationMs: 12
  });
  assert.deepEqual(Object.keys(record).sort(), Object.keys(parsed).sort());
  assert.ok(!lines[0].includes("SELECT"));
  assert.ok(!lines[0].includes("token-value"));
  assert.ok(!lines[0].includes("postgres://"));
});

test("logging: raw message is not forwarded and unsafe values are dropped", () => {
  const { instance, lines } = logger();
  instance.log({
    level: "warn",
    code: "candidate.rejected",
    message: "raw upstream error with sql",
    durationMs: Number.NaN,
    status: { nested: true },
    route: "line\nbreak"
  });
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.message, undefined);
  assert.equal(parsed.durationMs, undefined);
  assert.equal(parsed.status, undefined);
  assert.equal(parsed.route, undefined);
});

test("logging: level, code, and trace ids are strict", () => {
  const { instance } = logger();
  assert.throws(() => instance.log({ level: "verbose", code: "ok.code" }), (err) => codeOf(err) === "LOG_FIELD_INVALID");
  assert.throws(() => instance.log({ level: "info" }), (err) => codeOf(err) === "LOG_FIELD_INVALID");
  assert.throws(() => instance.log({ level: "info", code: "Bad Code" }), (err) => codeOf(err) === "LOG_FIELD_INVALID");
  assert.throws(
    () => instance.log({ level: "info", code: "ok.code", traceId: "bad\nvalue" }),
    (err) => codeOf(err) === "LOG_FIELD_INVALID"
  );
  assert.throws(
    () => instance.log({ level: "info", code: "ok.code", traceId: "x".repeat(65) }),
    (err) => codeOf(err) === "LOG_FIELD_INVALID"
  );
  assert.throws(
    () => instance.log({ level: "info", code: "ok.code", traceId: "short" }),
    (err) => codeOf(err) === "LOG_FIELD_INVALID"
  );
});

test("logging: secret-like allowlisted fields are rejected at construction", () => {
  assert.throws(
    () =>
      createStructuredLogger({
        service: "dataapi",
        allowFields: ["code", "token"],
        sink: () => {}
      }),
    (err) => codeOf(err) === "LOG_FIELD_INVALID"
  );
  assert.throws(
    () => createStructuredLogger({ service: "dataapi", allowFields: ["code"], sink: null }),
    (err) => codeOf(err) === "LOG_CONFIG_INVALID"
  );
});

test("logging: trace ids are generated with a bounded format", () => {
  const traceId = generateTraceId();
  assert.match(traceId, /^[0-9a-f]{32}$/);
  assert.equal(isTraceId(traceId), true);
  assert.equal(isTraceId("short"), false);
  assert.equal(isTraceId("a".repeat(65)), false);
  assert.equal(isTraceId("bad\nvalue"), false);
  assert.equal(isTraceId("has space"), false);
  assert.equal(isTraceId(123), false);
  assert.notEqual(generateTraceId(), generateTraceId());
});

test("logging: redactSecrets marks secret-shaped keys as zero", () => {
  const redacted = redactSecrets({
    token: "token-value",
    nested: { password: "hunter2", ok: 1 },
    list: [{ authorization: "abc", id: 2 }]
  });
  assert.equal(redacted.token, 0);
  assert.equal(redacted.nested.password, 0);
  assert.equal(redacted.nested.ok, 1);
  assert.equal(redacted.list[0].authorization, 0);
  assert.equal(redacted.list[0].id, 2);
  assert.ok(!JSON.stringify(redacted).includes("token-value"));
  assert.ok(!JSON.stringify(redacted).includes("hunter2"));
});

test("review48: the log field set is controlled, so raw message or hint cannot be allowlisted", () => {
  for (const field of ["message", "hint", "sql", "params", "connection", "token", "url"]) {
    assert.throws(
      () =>
        createStructuredLogger({
          service: "dataapi",
          allowFields: ["code", field],
          sink: () => {}
        }),
      (err) => codeOf(err) === "LOG_FIELD_INVALID",
      field
    );
  }
});

test("review48: controlled fields enforce type and range instead of copying arbitrary values", () => {
  const lines = [];
  const instance = createStructuredLogger({
    service: "dataapi",
    allowFields: ["code", "status", "method", "route", "phase", "durationMs", "count"],
    sink: (line) => lines.push(line),
    now: () => new Date("2026-01-01T00:00:00.000Z")
  });
  instance.log({ level: "info", code: "request.complete", status: 200, method: "POST" });
  assert.ok(lines[0].includes('"status":200'));
  assert.ok(lines[0].includes('"method":"POST"'));

  lines.length = 0;
  instance.log({
    level: "info",
    code: "request.complete",
    status: 99,
    method: "TRACE",
    route: 123,
    phase: "unknown-phase",
    durationMs: -5,
    count: 1.5
  });
  const parsed = JSON.parse(lines[0]);
  for (const field of ["status", "method", "route", "phase", "durationMs", "count"]) {
    assert.equal(parsed[field], undefined, `${field} should be rejected`);
  }
});

test("review48: logger errors do not echo the submitted value", () => {
  const { instance } = logger();
  const submitted = "super-secret-level-value";
  assert.throws(
    () => instance.log({ level: submitted, code: "ok.code" }),
    (err) => codeOf(err) === "LOG_FIELD_INVALID" && !err.message.includes(submitted)
  );
});

test("review48: redactSecrets does not invoke accessors, pollute prototypes, or over-claim", () => {
  let invoked = false;
  const withGetter = { ok: 1 };
  Object.defineProperty(withGetter, "token", {
    enumerable: true,
    get() {
      invoked = true;
      return "value";
    }
  });
  const result = redactSecrets(withGetter);
  assert.equal(invoked, false);
  assert.equal(result.token, 0);
  assert.equal(result.ok, 1);

  const polluted = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
  const cleaned = redactSecrets(polluted);
  assert.equal({}.polluted, undefined);
  assert.equal(cleaned.safe, 1);
  assert.ok(!Object.prototype.hasOwnProperty.call(cleaned, "__proto__"));

  const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
  const bounded = redactSecrets(deep);
  assert.equal(typeof REDACT_SECRETS_NOTE, "string");
  assert.ok(REDACT_SECRETS_NOTE.length > 0);
  assert.equal(bounded.a.b.c.d.e, 0);
});
