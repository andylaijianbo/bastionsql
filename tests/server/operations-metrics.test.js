"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  createMetricsRegistry,
  OperationsError,
  MAX_METRIC_DEFINITIONS,
  MAX_SERIES_PER_METRIC
} = require("../../src/server/operations");

const ROUTES = ["/svc/customers", "/svc/orders", "/x", "/y", "/never", "/svc/a\"b\\c"];
const OUTCOMES = ["success", "failure", "abort"];

function codeOf(err) {
  return err instanceof OperationsError ? err.code : null;
}

function registry(options = {}) {
  return createMetricsRegistry({ namespace: "dataapi", ...options });
}

function withStandard(registryInstance = registry()) {
  registryInstance.defineCounter("requests_total", { labels: { route: ROUTES, outcome: OUTCOMES } });
  registryInstance.defineGauge("in_flight", { labels: { route: ROUTES } });
  registryInstance.defineHistogram("request_duration_ms", { labels: { route: ROUTES }, buckets: [10, 50, 100] });
  return registryInstance;
}

test("metrics: counters accumulate and render with escaped labels", () => {
  const metrics = withStandard();
  metrics.counter("requests_total", { route: "/svc/customers", outcome: "success" }).inc();
  metrics.counter("requests_total", { route: "/svc/customers", outcome: "success" }).inc(2);
  metrics.counter("requests_total", { route: "/svc/customers", outcome: "failure" }).inc();

  assert.equal(metrics.value("requests_total", { route: "/svc/customers", outcome: "success" }), 3);
  const text = metrics.render();
  assert.match(text, /# TYPE dataapi_requests_total counter/);
  assert.match(text, /dataapi_requests_total\{outcome="success",route="\/svc\/customers"\} 3/);

  const weird = withStandard();
  weird.counter("requests_total", { route: "/svc/a\"b\\c", outcome: "success" }).inc();
  assert.match(weird.render(), /route="\/svc\/a\\"b\\\\c"/);
});

test("metrics: histograms keep cumulative buckets, sum, and count", () => {
  const metrics = withStandard();
  const histogram = metrics.histogram("request_duration_ms", { route: "/x" });
  histogram.observe(5);
  histogram.observe(25);
  histogram.observe(25);
  histogram.observe(250);

  const snapshot = metrics.histogramSnapshot("request_duration_ms", { route: "/x" });
  assert.equal(snapshot.count, 4);
  assert.equal(snapshot.sum, 305);
  assert.deepEqual(snapshot.buckets, [
    { le: 10, count: 1 },
    { le: 50, count: 3 },
    { le: 100, count: 3 },
    { le: "+Inf", count: 4 }
  ]);

  const text = metrics.render();
  assert.match(text, /dataapi_request_duration_ms_bucket\{le="10",route="\/x"\} 1/);
  assert.match(text, /dataapi_request_duration_ms_bucket\{le="\+Inf",route="\/x"\} 4/);
  assert.match(text, /dataapi_request_duration_ms_sum\{route="\/x"\} 305/);
  assert.match(text, /dataapi_request_duration_ms_count\{route="\/x"\} 4/);
});

test("metrics: gauges set, increase, and decrease", () => {
  const metrics = withStandard();
  const gauge = metrics.gauge("in_flight", { route: "/x" });
  gauge.set(2);
  gauge.inc();
  gauge.dec(2);
  assert.equal(metrics.value("in_flight", { route: "/x" }), 1);
  assert.match(metrics.render(), /dataapi_in_flight\{route="\/x"\} 1/);
});

test("metrics: a declared but unwritten series is null, not a fake zero", () => {
  const metrics = withStandard();
  assert.equal(metrics.value("requests_total", { route: "/never", outcome: "success" }), null);
  assert.equal(metrics.histogramSnapshot("request_duration_ms", { route: "/never" }), null);
  assert.ok(!metrics.render().includes("/never"));
});

test("review48: label keys come from a fixed allowlist, not the caller", () => {
  const metrics = registry();
  for (const key of ["token", "traceId", "url", "path", "unknown"]) {
    assert.throws(
      () => metrics.defineCounter(`m_${key.replace(/[^a-z]/gi, "").toLowerCase()}_total`, { labels: { [key]: ["a"] } }),
      (err) => codeOf(err) === "METRICS_NAME_INVALID",
      key
    );
  }
  assert.throws(() => metrics.defineCounter("m_total", { labels: { le: ["1"] } }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
  assert.throws(
    () => withStandard().counter("requests_total", { route: "/svc/customers", outcome: "success", token: "abc" }),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
});

test("review48: label values are a finite enumeration, so series cannot be generated freely", () => {
  const metrics = registry();
  metrics.defineCounter("requests_total", { labels: { outcome: OUTCOMES, route: ["/svc/customers"] } });
  assert.throws(
    () => metrics.counter("requests_total", { route: "/svc/customers", outcome: "timeout" }),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.counter("requests_total", { route: "/attack/" + "x".repeat(1000), outcome: "success" }),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.defineCounter("bad_total", { labels: { route: Array.from({ length: 1000 }, (_, i) => `/r/${i}`) } }),
    (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED"
  );
});

test("review48: metric definitions, per-metric series, and total series are capped", () => {
  const metrics = registry();
  for (let index = 0; index < MAX_METRIC_DEFINITIONS; index += 1) {
    metrics.defineCounter(`metric_${index}_total`, { labels: {} });
  }
  assert.throws(() => metrics.defineCounter("one_too_many_total", { labels: {} }), (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED");

  const seriesBound = registry();
  assert.throws(
    () =>
      seriesBound.defineCounter("big_total", {
        labels: { route: Array.from({ length: 64 }, (_, i) => `/r/${i}`), outcome: Array.from({ length: 64 }, (_, i) => `o${i}`) }
      }),
    (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED"
  );
  assert.ok(MAX_SERIES_PER_METRIC >= 64);
});

test("review48: generated histogram names and the reserved 'le' label cannot collide", () => {
  const metrics = registry();
  metrics.defineHistogram("dur_ms", { labels: { route: ROUTES }, buckets: [10, 50] });

  assert.throws(() => metrics.defineCounter("dur_ms_bucket", { labels: {} }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
  assert.throws(() => metrics.defineCounter("dur_ms_sum", { labels: {} }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
  assert.throws(() => metrics.defineCounter("other_count", { labels: {} }), (err) => codeOf(err) === "METRICS_NAME_INVALID");

  assert.throws(() => metrics.defineGauge("g", { labels: { le: ["1"] } }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
});

test("metrics: labels must match the declared enumeration and stay bounded", () => {
  const metrics = withStandard();
  assert.throws(
    () => metrics.counter("requests_total", { route: "/x" }),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.counter("requests_total", { route: "/x", outcome: { nested: true } }),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.defineCounter("bad_total", { labels: { route: [""] } }),
    (err) => codeOf(err) === "METRICS_NAME_INVALID"
  );
  assert.throws(
    () => metrics.defineCounter("bad_total2", { labels: { route: ["bad\nvalue"] } }),
    (err) => codeOf(err) === "METRICS_NAME_INVALID"
  );
});

test("metrics: metric names, duplicates, and bucket configuration are validated", () => {
  const metrics = registry();
  assert.throws(() => metrics.defineCounter("bad-name", { labels: {} }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
  assert.throws(() => metrics.defineCounter("Requests", { labels: {} }), (err) => codeOf(err) === "METRICS_NAME_INVALID");
  assert.throws(() => createMetricsRegistry({ namespace: "bad-ns" }), (err) => codeOf(err) === "METRICS_NAME_INVALID");

  metrics.defineCounter("ok_total", { labels: {} });
  assert.throws(() => metrics.defineCounter("ok_total", { labels: {} }), (err) => codeOf(err) === "METRICS_NAME_INVALID");

  for (const buckets of [[], [5, 5], [10, 5], [-1], ["x"]]) {
    assert.throws(
      () => metrics.defineHistogram("h_total", { labels: {}, buckets }),
      (err) => codeOf(err) === "METRICS_NAME_INVALID",
      JSON.stringify(buckets)
    );
  }
});

test("metrics: values must be finite and counters non-negative", () => {
  const metrics = withStandard();
  assert.throws(
    () => metrics.counter("requests_total", { route: "/x", outcome: "success" }).inc(Number.NaN),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.counter("requests_total", { route: "/x", outcome: "success" }).inc(-1),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.histogram("request_duration_ms", { route: "/x" }).observe(Number.POSITIVE_INFINITY),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.throws(
    () => metrics.gauge("in_flight", { route: "/x" }).set("3"),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
});

test("review48: accumulators reject overflow without a half count", () => {
  const metrics = withStandard();

  const counter = metrics.counter("requests_total", { route: "/x", outcome: "success" });
  counter.inc(Number.MAX_VALUE);
  assert.throws(() => counter.inc(Number.MAX_VALUE), (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED");
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "success" }), Number.MAX_VALUE);

  const gauge = metrics.gauge("in_flight", { route: "/x" });
  gauge.set(Number.MAX_VALUE);
  assert.throws(() => gauge.inc(Number.MAX_VALUE), (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED");
  assert.equal(metrics.value("in_flight", { route: "/x" }), Number.MAX_VALUE);

  const gaugeY = metrics.gauge("in_flight", { route: "/y" });
  gaugeY.set(-Number.MAX_VALUE);
  assert.throws(() => gaugeY.dec(Number.MAX_VALUE), (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED");
  assert.equal(metrics.value("in_flight", { route: "/y" }), -Number.MAX_VALUE);

  const histogram = metrics.histogram("request_duration_ms", { route: "/x" });
  histogram.observe(Number.MAX_VALUE);
  assert.throws(() => histogram.observe(Number.MAX_VALUE), (err) => codeOf(err) === "METRICS_LIMIT_EXCEEDED");
  const snapshot = metrics.histogramSnapshot("request_duration_ms", { route: "/x" });
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.sum, Number.MAX_VALUE);
  assert.deepEqual(snapshot.buckets, [
    { le: 10, count: 0 },
    { le: 50, count: 0 },
    { le: 100, count: 0 },
    { le: "+Inf", count: 1 }
  ]);
});

test("metrics: request tracking counts exactly one outcome and one in-flight change", () => {
  let clock = 0;
  const metrics = withStandard(registry({ now: () => clock }));
  const done = metrics.beginRequest({ route: "/x" });
  clock = 25;
  assert.equal(done.success(), true);
  assert.equal(done.success(), false);
  assert.equal(done.abort(), false);

  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "success" }), 1);
  assert.equal(metrics.value("requests_total", { route: "/x", outcome: "abort" }), null);
  assert.equal(metrics.value("in_flight", { route: "/x" }), 0);
  assert.equal(metrics.histogramSnapshot("request_duration_ms", { route: "/x" }).sum, 25);

  const aborted = metrics.beginRequest({ route: "/y" });
  clock = 40;
  assert.equal(aborted.abort(), true);
  assert.equal(aborted.failure(), false);
  assert.equal(metrics.value("requests_total", { route: "/y", outcome: "abort" }), 1);
  assert.equal(metrics.value("requests_total", { route: "/y", outcome: "failure" }), null);
});

test("metrics: registries are isolated and the caller's config object is not mutated", () => {
  const a = withStandard();
  const b = withStandard();
  a.counter("requests_total", { route: "/x", outcome: "success" }).inc();
  assert.equal(a.value("requests_total", { route: "/x", outcome: "success" }), 1);
  assert.equal(b.value("requests_total", { route: "/x", outcome: "success" }), null);

  const config = { labels: { route: ["/config"] } };
  const snapshot = JSON.stringify(config);
  const c = registry();
  c.defineCounter("config_total", config);
  assert.equal(JSON.stringify(config), snapshot);
  config.labels.route.push("/mutated");
  assert.throws(
    () => c.counter("config_total", { route: "/mutated" }),
    (err) => codeOf(err) === "METRICS_LABEL_INVALID"
  );
  assert.equal(c.counter("config_total", { route: "/config" }).inc(), 1);
});
