"use strict";

// Regression tests for review 52: real stream deadlines and cleanup, route and
// field-rule hardening, signed retention continuation, and atomic request
// metrics.

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");

const {
  OperationsError,
  createStructuredLogger,
  createMetricsRegistry,
  buildEvent,
  eventHash,
  verifyChain,
  verifyChainStream,
  createCheckpoint,
  verifyCheckpoint,
  planRetention,
  GENESIS_HASH
} = require("../../src/server/operations");

const HMAC_KEYS = { 1: "hmac-key-version-1" };
const KEY_VERSION = 1;
const ROUTES = ["/x", "/y", "/z"];
const OUTCOMES = ["success", "failure", "abort"];

function codeOf(err) {
  return err instanceof OperationsError ? err.code : null;
}

function at(sequence) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString();
}

function makeEvent(sequence, prevHash, payload = { status: 200 }) {
  return buildEvent({
    sequence,
    prevHash,
    kind: "candidate.propose",
    payload,
    at: at(sequence),
    keyVersion: KEY_VERSION,
    hmacKey: HMAC_KEYS[KEY_VERSION]
  });
}

function makeChain(count) {
  const events = [];
  let prevHash = GENESIS_HASH;
  for (let index = 1; index <= count; index += 1) {
    const event = makeEvent(index, prevHash);
    events.push(event);
    prevHash = eventHash(event);
  }
  return events;
}

function defer() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// -- 1. stream deadlines ---------------------------------------------------

test("review52: a never-resolving next() returns at the configured deadline and calls return", async () => {
  let returnCalled = false;
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return new Promise(() => {});
    },
    return() {
      returnCalled = true;
      return Promise.resolve({ done: true });
    }
  };

  const startedAt = Date.now();
  const result = await verifyChainStream(source, { hmacKeys: HMAC_KEYS, maxDurationMs: 20 });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.valid, false);
  assert.equal(result.reason, "timeout");
  assert.equal(result.checked, 0);
  assert.equal(returnCalled, true);
  assert.ok(elapsed < 90, `stream should return inside the bound, took ${elapsed}ms`);
});

test("review52: a return() that never settles cannot hang the verifier", { timeout: 5000 }, async () => {
  // A real-clock run first proves the verifier ends on its own; wall-clock
  // timing cannot then be used to check the bound (a late timer under parallel
  // load is indistinguishable from a broken bound), so the exact budgets and
  // their ordering are proven on a controlled clock instead.
  let returnCalled = false;
  const realSource = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return new Promise(() => {});
    },
    return() {
      returnCalled = true;
      return new Promise(() => {});
    }
  };
  const realResult = await verifyChainStream(realSource, { hmacKeys: HMAC_KEYS, maxDurationMs: 10 });
  assert.equal(returnCalled, true);
  assert.equal(realResult.valid, false);
  assert.equal(realResult.reason, "timeout");
  assert.equal(realResult.checked, 0);

  const order = [];
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const source = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        order.push({ phase: "next", at: Date.now() });
        return new Promise(() => {});
      },
      return() {
        order.push({ phase: "return", at: Date.now() });
        return new Promise(() => {});
      }
    };

    const pending = verifyChainStream(source, { hmacKeys: HMAC_KEYS, maxDurationMs: 10 });
    let settledAt = null;
    pending.then(() => {
      settledAt = Date.now();
    });

    const flush = () => new Promise((resolve) => setImmediate(resolve));
    await flush();
    mock.timers.tick(10);
    await flush();
    mock.timers.tick(50);
    await flush();

    const result = await pending;

    assert.deepEqual(order.map((entry) => entry.phase), ["next", "return"]);
    const stepBudget = order[1].at - order[0].at;
    const cleanupBudget = settledAt - order[1].at;
    const totalBudget = settledAt - order[0].at;
    assert.equal(stepBudget, 10, "a pending next() must be bounded by maxDurationMs");
    assert.equal(cleanupBudget, 50, "return() must be bounded by the cleanup budget");
    assert.ok(totalBudget <= 95, `total budget ${totalBudget}ms must stay inside the 95ms bound`);
    assert.equal(result.valid, false);
    assert.equal(result.reason, "timeout");
    assert.equal(result.checked, 0);
  } finally {
    mock.timers.reset();
  }
});

test("review52: events arriving after the deadline are not accepted", async () => {
  const pending = defer();
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      const call = pending.promise.then(() => ({ done: false, value: makeEvent(1, GENESIS_HASH) }));
      return call;
    },
    return() {
      return Promise.resolve({ done: true });
    }
  };

  const result = await verifyChainStream(source, { hmacKeys: HMAC_KEYS, maxDurationMs: 20 });
  assert.equal(result.reason, "timeout");
  assert.equal(result.checked, 0);
  pending.resolve();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(result.checked, 0);
});

test("review52: a delayed event still verifies when it lands inside the deadline", async () => {
  const events = makeChain(2);
  let index = 0;
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (index >= events.length) return { done: true };
      const value = events[index];
      index += 1;
      return { done: false, value };
    },
    return() {
      return Promise.resolve({ done: true });
    }
  };
  const result = await verifyChainStream(source, { hmacKeys: HMAC_KEYS, maxDurationMs: 500 });
  assert.equal(result.valid, true);
  assert.equal(result.checked, 2);
});

test("review52: a throwing source is a stable failure", async () => {
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return Promise.reject(new Error("raw upstream boom"));
    },
    return() {
      return Promise.resolve({ done: true });
    }
  };
  const result = await verifyChainStream(source, { hmacKeys: HMAC_KEYS, maxDurationMs: 500 });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "source");
  assert.ok(!JSON.stringify(result).includes("boom"));
});

test("review52: an abort signal stops the stream", async () => {
  const controller = new AbortController();
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return new Promise(() => {});
    },
    return() {
      return Promise.resolve({ done: true });
    }
  };
  const pending = verifyChainStream(source, { hmacKeys: HMAC_KEYS, maxDurationMs: 5000, signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.reason, "aborted");

  const preAborted = new AbortController();
  preAborted.abort();
  const immediate = await verifyChainStream(
    { [Symbol.asyncIterator]() { return this; }, next() { return new Promise(() => {}); }, return() { return Promise.resolve({ done: true }); } },
    { hmacKeys: HMAC_KEYS, maxDurationMs: 5000, signal: preAborted.signal }
  );
  assert.equal(immediate.reason, "aborted");
});

test("review52: a naturally finished async source verifies and invalid deadlines are rejected", async () => {
  const events = makeChain(2);
  async function* source() {
    for (const event of events) yield event;
  }
  const result = await verifyChainStream(source(), { hmacKeys: HMAC_KEYS, maxDurationMs: 500 });
  assert.equal(result.valid, true);
  assert.equal(result.checked, 2);

  for (const value of [0, -1, 1.5, 1000000, "20"]) {
    await assert.rejects(
      () => verifyChainStream(makeChain(1), { hmacKeys: HMAC_KEYS, maxDurationMs: value }),
      (err) => codeOf(err) === "AUDIT_EVENT_INVALID"
    );
  }
});

// -- 2. logger route and field rule hardening -------------------------------

test("review52: logger.route accepts a path template but rejects URLs, userinfo, query, and fragment", () => {
  const lines = [];
  const logger = createStructuredLogger({
    service: "dataapi",
    allowFields: ["code", "route"],
    sink: (line) => lines.push(line),
    now: () => new Date("2026-01-01T00:00:00.000Z")
  });

  logger.log({ level: "info", code: "request.complete", route: "/svc/customers/{id}" });
  assert.ok(lines[0].includes('"route":"/svc/customers/{id}"'));

  const bad = [
    "https://user:token@example.com/cb?token=abc#frag",
    "https://example.com/svc",
    "/svc/customers?token=abc",
    "/svc/customers#frag",
    "svc/customers",
    "//example.com/svc",
    "/svc/../secret"
  ];
  for (const route of bad) {
    lines.length = 0;
    const entry = { level: "info", code: "request.complete", route };
    logger.log(entry);
    assert.ok(!lines[0].includes(route), `route must be rejected: ${route}`);
    assert.ok(!lines[0].includes("token=abc"));
    assert.equal(Object.isFrozen(entry), false);
    assert.equal(entry.route, route);
  }
});

test("review52: unknown audit kinds share a bounded default field set", () => {
  const { redactBody } = require("../../src/server/operations");
  for (let index = 0; index < 500; index += 1) {
    const body = redactBody(`unknown.kind.${index}`, { status: 200, token: "leak", actor: "a" });
    assert.equal(body.data.status, 200);
    assert.equal(body.data.actor, "a");
    assert.equal(body.data.token, undefined);
    assert.ok(!JSON.stringify(body).includes("leak"));
  }
});

test("review52: accessor input is rejected without invoking the getter", () => {
  const lines = [];
  const logger = createStructuredLogger({
    service: "dataapi",
    allowFields: ["code", "phase"],
    sink: (line) => lines.push(line)
  });
  let invoked = false;
  const entry = { level: "info", code: "request.complete" };
  Object.defineProperty(entry, "phase", {
    enumerable: true,
    get() {
      invoked = true;
      return "http";
    }
  });
  assert.throws(() => logger.log(entry), (err) => codeOf(err) === "LOG_FIELD_INVALID");
  assert.equal(invoked, false);
  assert.equal(lines.length, 0);
});

test("review52: public fieldSpecs are frozen copies and cannot change validation", () => {
  const lines = [];
  const sink = (line) => lines.push(line);
  const first = createStructuredLogger({ service: "dataapi", allowFields: ["code", "phase"], sink });
  const second = createStructuredLogger({ service: "dataapi", allowFields: ["code", "phase"], sink });

  assert.equal(Object.isFrozen(first.fieldSpecs), true);
  assert.equal(Object.isFrozen(first.fieldSpecs.phase), true);
  assert.equal(Object.isFrozen(first.fieldSpecs.phase.values), true);
  assert.throws(() => first.fieldSpecs.phase.values.push("not-a-phase"), TypeError);

  for (const instance of [first, second]) {
    lines.length = 0;
    instance.log({ level: "info", code: "ok.code", phase: "not-a-phase" });
    assert.ok(!lines[0].includes("not-a-phase"));
  }
  const observer = createStructuredLogger({ service: "dataapi", allowFields: ["code", "phase"], sink: (line) => lines.push(line) });
  lines.length = 0;
  observer.log({ level: "info", code: "ok.code", phase: "http" });
  assert.ok(lines[0].includes('"phase":"http"'));
});

// -- 3. signed retention continuation ---------------------------------------

test("review52: retention continues from a signed boundary across passes", () => {
  const events = makeChain(6);
  const checkpoint = createCheckpoint({
    events: events.slice(0, 4),
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9),
    hmacKeys: HMAC_KEYS
  });

  const plan1 = planRetention({
    events,
    checkpoint,
    hmacKeys: HMAC_KEYS,
    retainThrough: 3,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(10)
  });
  assert.equal(plan1.pruneUpTo, 3);
  assert.equal(verifyCheckpoint(plan1.boundary, { hmacKeys: HMAC_KEYS }).valid, true);
  assert.equal(plan1.boundary.sequence, 3);
  assert.equal(plan1.boundary.count, 3);

  // The same signed boundary cannot re-authorize an already pruned range.
  const repeat = planRetention({
    events,
    start: plan1.boundary,
    checkpoint: plan1.boundary,
    hmacKeys: HMAC_KEYS,
    retainThrough: 3,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(10)
  });
  assert.equal(repeat.pruneCount, 0);
  assert.equal(repeat.pruneUpTo, 3);

  // After the first cleanup, the retained chain plus new events continues.
  const kept = events.filter((event) => event.sequence > 3);
  const tail = [...kept];
  let prevHash = eventHash(kept[kept.length - 1]);
  for (let sequence = 7; sequence <= 8; sequence += 1) {
    const event = makeEvent(sequence, prevHash);
    tail.push(event);
    prevHash = eventHash(event);
  }

  const continued = verifyChain(tail, { hmacKeys: HMAC_KEYS, checkpoint: plan1.boundary });
  assert.equal(continued.valid, true);

  const checkpoint2 = createCheckpoint({
    events: tail,
    start: plan1.boundary,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(11),
    hmacKeys: HMAC_KEYS
  });
  assert.equal(checkpoint2.sequence, 8);
  assert.equal(checkpoint2.count, 8);

  const plan2 = planRetention({
    events: tail,
    start: plan1.boundary,
    checkpoint: checkpoint2,
    hmacKeys: HMAC_KEYS,
    retainThrough: 6,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(12)
  });
  assert.equal(plan2.pruneUpTo, 6);
  assert.equal(plan2.pruneCount, 3);
  assert.equal(verifyCheckpoint(plan2.boundary, { hmacKeys: HMAC_KEYS }).valid, true);
  assert.equal(plan2.boundary.sequence, 6);
  assert.match(plan2.note, /signed|stored|external/i);
});

test("review52: a modified boundary, wrong key, or missing event is rejected", () => {
  const events = makeChain(5);
  const checkpoint = createCheckpoint({
    events: events.slice(0, 3),
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9),
    hmacKeys: HMAC_KEYS
  });
  const plan = planRetention({
    events,
    checkpoint,
    hmacKeys: HMAC_KEYS,
    retainThrough: 2,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(10)
  });

  const modified = { ...plan.boundary, sequence: 4 };
  assert.throws(
    () =>
      planRetention({
        events,
        start: modified,
        checkpoint,
        hmacKeys: HMAC_KEYS,
        retainThrough: 2,
        hmacKey: HMAC_KEYS[KEY_VERSION],
        keyVersion: KEY_VERSION,
        at: at(10)
      }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );

  const unsigned = { ...checkpoint };
  delete unsigned.hmac;
  assert.throws(
    () =>
      planRetention({
        events,
        checkpoint: unsigned,
        hmacKeys: HMAC_KEYS,
        retainThrough: 2,
        hmacKey: HMAC_KEYS[KEY_VERSION],
        keyVersion: KEY_VERSION,
        at: at(10)
      }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );

  const missingEvents = events.filter((event) => event.sequence !== 4);
  const checkpoint5 = createCheckpoint({
    events,
    hmacKey: HMAC_KEYS[KEY_VERSION],
    keyVersion: KEY_VERSION,
    at: at(9),
    hmacKeys: HMAC_KEYS
  });
  assert.throws(
    () =>
      planRetention({
        events: missingEvents,
        start: plan.boundary,
        checkpoint: checkpoint5,
        hmacKeys: HMAC_KEYS,
        retainThrough: 4,
        hmacKey: HMAC_KEYS[KEY_VERSION],
        keyVersion: KEY_VERSION,
        at: at(10)
      }),
    (err) => codeOf(err) === "AUDIT_CHECKPOINT_INVALID"
  );
});

// -- 4. atomic request metrics ----------------------------------------------

function standardMetrics(overrides = {}) {
  const metrics = createMetricsRegistry({ namespace: "dataapi", ...overrides });
  metrics.defineCounter("requests_total", { labels: { route: ROUTES, outcome: OUTCOMES } });
  metrics.defineGauge("in_flight", { labels: { route: ROUTES } });
  metrics.defineHistogram("request_duration_ms", { labels: { route: ROUTES }, buckets: [10, 50, 100] });
  return metrics;
}

test("review52: beginRequest rejects metrics whose label value sets differ", () => {
  const metrics = createMetricsRegistry({ namespace: "dataapi" });
  metrics.defineCounter("requests_total", { labels: { route: ["/x"], outcome: OUTCOMES } });
  metrics.defineGauge("in_flight", { labels: { route: ["/x", "/y"] } });
  metrics.defineHistogram("request_duration_ms", { labels: { route: ["/x"] }, buckets: [10] });
  assert.throws(() => metrics.beginRequest({ route: "/x" }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
});

test("review52: a failed finish leaves no half update and can be retried", () => {
  let clock = 0;
  const metrics = standardMetrics({ now: () => clock });
  metrics.histogram("request_duration_ms", { route: "/x" }).observe(Number.MAX_VALUE);

  const done = metrics.beginRequest({ route: "/x" });
  assert.equal(metrics.value("in_flight", { route: "/x" }), 1);
  const before = metrics.histogramSnapshot("request_duration_ms", { route: "/x" });

  clock = Number.MAX_VALUE;
  assert.throws(() => done.success(), (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED");
  assert.equal(metrics.value("in_flight", { route: "/x" }), 1, "in-flight must not be decremented on failure");
  assert.equal(done.ended(), false);
  assert.deepEqual(metrics.histogramSnapshot("request_duration_ms", { route: "/x" }), before);
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "success" }), null);

  clock = 100;
  assert.equal(done.failure(), true);
  assert.equal(metrics.value("in_flight", { route: "/x" }), 0);
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "failure" }), 1);
});

test("review52: an invalid clock fails before any request state changes", () => {
  const metrics = standardMetrics({ now: () => Number.NaN });
  assert.throws(() => metrics.beginRequest({ route: "/x" }), (err) => codeOf(err) === "METRICS_LABEL_INVALID");
  assert.equal(metrics.value("in_flight", { route: "/x" }), null);

  let clock = 100;
  const negative = standardMetrics({ now: () => clock });
  const done = negative.beginRequest({ route: "/x" });
  clock = 50;
  assert.equal(done.success(), true);
  assert.equal(negative.histogramSnapshot("request_duration_ms", { route: "/x" }).sum, 0);
});

test("review52: concurrent duplicate outcomes count exactly once", () => {
  const metrics = standardMetrics();
  const done = metrics.beginRequest({ route: "/x" });
  assert.equal(done.success(), true);
  assert.equal(done.failure(), false);
  assert.equal(done.abort(), false);
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "success" }), 1);
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "failure" }), null);
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "abort" }), null);
  assert.equal(metrics.value("in_flight", { route: "/x" }), 0);
});
