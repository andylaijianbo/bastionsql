"use strict";

// G5 serving-path metrics (review-07 item 1).
//
// The metrics registry (review-48/52) is an independent, bounded foundation.
// This module is the *serving* seam on top of it: it declares the one metric
// family set the running service records, keeps every label value inside a
// finite enumeration (so a raw URL, token, trace id, data source id or consumer
// id can never become a label and blow up cardinality), and renders Prometheus
// text exposition format.

const { createMetricsRegistry } = require("./metrics");

const ROUTE_BUCKETS = Object.freeze([
  "/svc",
  "/manage",
  "/mcp",
  "/healthz",
  "/readyz",
  "/metrics",
  "other"
]);
const METHOD_BUCKETS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "other"]);
const STATUS_CLASSES = Object.freeze(["2xx", "3xx", "4xx", "5xx", "other"]);
const OUTCOMES = Object.freeze(["success", "failure", "abort"]);
// Every job the scheduler can register, so its outcome is attributable in
// metrics instead of collapsing into a shared "other" bucket (which would make
// "identity-sync is failing" indistinguishable from "notification-dispatch is
// failing"). "other" stays as the bounded fallback for an unregistered name.
const JOB_BUCKETS = Object.freeze([
  "retention-purge",
  "datasource-health",
  "cluster-janitor",
  "identity-sync",
  "notification-dispatch",
  "other"
]);
const JOB_RESULTS = Object.freeze(["ran", "failed", "skipped"]);
const POOL_KINDS = Object.freeze(["store", "coordination", "datasource"]);
const POOL_PHASES = Object.freeze(["max", "total", "idle", "waiting", "unconfirmed"]);
const RATE_LIMIT_RESULTS = Object.freeze(["allowed", "limited"]);
const AUTH_RESULTS = Object.freeze(["rejected", "limited"]);
const DURATION_BUCKETS = Object.freeze([5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]);

/** The bounded route label for one request path. */
function routeBucket(pathname) {
  const value = typeof pathname === "string" ? pathname : "";
  if (value === "/healthz" || value === "/readyz" || value === "/metrics") return value;
  if (value === "/svc" || value.startsWith("/svc/")) return "/svc";
  if (value === "/manage" || value.startsWith("/manage/")) return "/manage";
  if (value === "/mcp" || value.startsWith("/mcp/")) return "/mcp";
  return "other";
}

function methodBucket(method) {
  const value = typeof method === "string" ? method.toUpperCase() : "";
  return METHOD_BUCKETS.includes(value) ? value : "other";
}

function statusClass(status) {
  if (!Number.isInteger(status) || status < 100 || status > 599) return "other";
  return `${Math.floor(status / 100)}xx`;
}

function jobBucket(name) {
  return JOB_BUCKETS.includes(name) ? name : "other";
}

/**
 * One metrics instance for one server process. Every declared label is a finite
 * enumeration, so the series budget is fixed at construction time.
 */
function createServingMetrics(options = {}) {
  const registry = createMetricsRegistry({ namespace: options.namespace || "dataapi" });
  registry.defineCounter("requests_total", {
    labels: { route: ROUTE_BUCKETS, method: METHOD_BUCKETS, outcome: OUTCOMES }
  });
  registry.defineGauge("in_flight", { labels: { route: ROUTE_BUCKETS, method: METHOD_BUCKETS } });
  registry.defineHistogram("request_duration_ms", {
    labels: { route: ROUTE_BUCKETS, method: METHOD_BUCKETS },
    buckets: DURATION_BUCKETS
  });
  registry.defineCounter("responses_total", {
    // The outcome dimension lives on requests_total (the registry requires it
    // there); responses_total adds the status class for the same bounded
    // route/method pair without doubling the series product past its limit.
    labels: { route: ROUTE_BUCKETS, method: METHOD_BUCKETS, status: STATUS_CLASSES }
  });
  registry.defineCounter("rate_limit_hits_total", { labels: { result: RATE_LIMIT_RESULTS } });
  registry.defineCounter("auth_decisions_total", { labels: { result: AUTH_RESULTS } });
  registry.defineCounter("job_runs_total", { labels: { job: JOB_BUCKETS, result: JOB_RESULTS } });
  registry.defineGauge("jobs_active", { labels: { job: JOB_BUCKETS } });
  registry.defineGauge("pool_connections", { labels: { kind: POOL_KINDS, phase: POOL_PHASES } });

  /**
   * Begin one request observation. The returned handle must be ended exactly
   * once; a second call is ignored, so a request can never be counted twice.
   */
  function beginRequest({ pathname, method } = {}) {
    const route = routeBucket(pathname);
    const verb = methodBucket(method);
    const handle = registry.beginRequest({ route, method: verb });
    let ended = false;
    return Object.freeze({
      route,
      method: verb,
      /** `aborted` marks a request that never produced a response. */
      end({ status, aborted = false } = {}) {
        if (ended) return false;
        ended = true;
        const cls = statusClass(status);
        const outcome = aborted ? "abort" : cls === "5xx" || cls === "other" ? "failure" : "success";
        if (outcome === "success") handle.success();
        else if (outcome === "failure") handle.failure();
        else handle.abort();
        registry.counter("responses_total", { route, method: verb, status: cls }).inc();
        return true;
      }
    });
  }

  return Object.freeze({
    namespace: registry.namespace,
    registry,
    routeBucket,
    beginRequest,
    recordRateLimitHit(result) {
      registry.counter("rate_limit_hits_total", { result: result === "limited" ? "limited" : "allowed" }).inc();
    },
    recordAuthDecision(result) {
      registry.counter("auth_decisions_total", { result: result === "limited" ? "limited" : "rejected" }).inc();
    },
    recordJobRun(name, result) {
      const bucket = jobBucket(name);
      const outcome = JOB_RESULTS.includes(result) ? result : "failed";
      registry.counter("job_runs_total", { job: bucket, result: outcome }).inc();
    },
    setJobsActive(entries = {}) {
      for (const job of JOB_BUCKETS) {
        const value = Number.isInteger(entries[job]) && entries[job] >= 0 ? entries[job] : 0;
        registry.gauge("jobs_active", { job }).set(value);
      }
    },
    /**
     * Publish this process's own pool counters. `snapshot` carries the three
     * pool families; only counts are accepted, never a data source id.
     */
    observePools(snapshot = {}) {
      const publish = (kind, stats) => {
        if (!stats) return;
        const phases = {
          max: stats.max,
          total: stats.totalCount,
          idle: stats.idleCount,
          waiting: stats.waitingCount,
          unconfirmed: stats.unconfirmed
        };
        for (const phase of POOL_PHASES) {
          const value = phases[phase];
          if (Number.isInteger(value) && value >= 0) registry.gauge("pool_connections", { kind, phase }).set(value);
        }
      };
      publish("store", snapshot.store);
      publish("coordination", snapshot.coordination);
      publish("datasource", snapshot.datasource);
    },
    /** Safe, bounded read-back for tests and the /metrics root endpoint. */
    snapshot() {
      return {
        requests: registry.value("requests_total", { route: "/metrics", method: "GET" }),
        render: registry.render()
      };
    },
    render() {
      return registry.render();
    }
  });
}

module.exports = {
  AUTH_RESULTS,
  DURATION_BUCKETS,
  JOB_BUCKETS,
  JOB_RESULTS,
  METHOD_BUCKETS,
  OUTCOMES,
  POOL_KINDS,
  POOL_PHASES,
  RATE_LIMIT_RESULTS,
  ROUTE_BUCKETS,
  STATUS_CLASSES,
  createServingMetrics,
  methodBucket,
  routeBucket,
  statusClass
};
