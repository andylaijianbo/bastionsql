"use strict";

const { OPERATIONS_CODES, OperationsError } = require("./errors");

// Fixed label key allowlist. Callers cannot invent a label dimension, so a raw
// URL, token, or trace id can never become a label. Each declared label must
// also supply an explicit finite set of allowed values.
const LABEL_KEY_ALLOWLIST = Object.freeze([
  "route",
  "method",
  "status",
  "environment",
  "outcome",
  "operation",
  "team",
  "api_id",
  "consumer_id",
  "job",
  "phase",
  "code",
  "kind",
  "dialect",
  "result"
]);
const ALLOWED_LABEL_KEYS = new Set(LABEL_KEY_ALLOWLIST);
const RESERVED_LABEL_KEYS = new Set(["le"]);
const RESERVED_NAME_SUFFIXES = Object.freeze(["_bucket", "_sum", "_count"]);

const NAME_REGEX = /^[a-z_][a-z0-9_]*$/;
const MAX_LABEL_VALUE_LENGTH = 64;
const MAX_LABEL_VALUES = 64;
const MAX_METRIC_DEFINITIONS = 128;
const MAX_SERIES_PER_METRIC = 256;
const MAX_TOTAL_SERIES = 4096;
const CONTROL_REGEX = /[\u0000-\u001f\u007f]/;
const REQUEST_OUTCOMES = Object.freeze(["success", "failure", "abort"]);

function nameError(message, details) {
  return new OperationsError(OPERATIONS_CODES.METRICS_NAME_INVALID, message, details);
}

function labelError(message, details) {
  return new OperationsError(OPERATIONS_CODES.METRICS_LABEL_INVALID, message, details);
}

function limitError(message, details) {
  return new OperationsError(OPERATIONS_CODES.METRICS_LIMIT_EXCEEDED, message, details);
}

function escapeLabelValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLabels(labels) {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((key) => `${key}="${escapeLabelValue(labels[key])}"`).join(",")}}`;
}

function normalizeLabelValue(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  if (typeof value === "string") {
    if (value.length === 0 || value.length > MAX_LABEL_VALUE_LENGTH) return undefined;
    if (CONTROL_REGEX.test(value)) return undefined;
    return value;
  }
  return undefined;
}

function createMetricsRegistry(options = {}) {
  const namespace = options.namespace === undefined || options.namespace === null ? "" : String(options.namespace);
  if (namespace !== "" && !NAME_REGEX.test(namespace)) {
    throw nameError("Invalid metric namespace");
  }
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const definitions = new Map();
  const reservedNames = new Set();
  let totalSeriesBudget = 0;

  function fullName(name) {
    return namespace ? `${namespace}_${name}` : name;
  }

  function hasReservedSuffix(name) {
    return RESERVED_NAME_SUFFIXES.some((suffix) => name.endsWith(suffix));
  }

  function describeLabels(labels) {
    if (!labels || typeof labels !== "object" || Array.isArray(labels)) {
      throw nameError("Metric labels must be an object of allowed values");
    }
    const described = new Map();
    let seriesProduct = 1;
    for (const key of Object.keys(labels)) {
      if (RESERVED_LABEL_KEYS.has(key)) throw nameError(`Label '${key}' is reserved`);
      if (!ALLOWED_LABEL_KEYS.has(key)) throw nameError(`Label '${key}' is not in the fixed allowlist`);
      const values = labels[key];
      if (!Array.isArray(values) || values.length === 0) {
        throw nameError(`Label '${key}' needs a non-empty list of allowed values`);
      }
      if (values.length > MAX_LABEL_VALUES) {
        throw limitError(`Label '${key}' declares too many allowed values`);
      }
      const allowed = new Set();
      for (const value of values) {
        const normalized = normalizeLabelValue(value);
        if (normalized === undefined) throw nameError(`Label '${key}' has an invalid allowed value`);
        if (allowed.has(normalized)) throw nameError(`Label '${key}' has a duplicate allowed value`);
        allowed.add(normalized);
      }
      described.set(key, allowed);
      seriesProduct *= allowed.size;
    }
    if (seriesProduct > MAX_SERIES_PER_METRIC) {
      throw limitError("Metric would exceed the per-metric series limit");
    }
    return { described, seriesProduct };
  }

  function define(name, type, config = {}, buckets) {
    if (typeof name !== "string" || !NAME_REGEX.test(name)) throw nameError(`Invalid metric name '${name}'`);
    if (definitions.has(name)) throw nameError(`Metric '${name}' is already defined`);
    if (reservedNames.has(name)) throw nameError(`Metric name '${name}' collides with a generated metric name`);
    if (hasReservedSuffix(name)) throw nameError(`Metric name '${name}' uses a reserved suffix`);
    if (definitions.size >= MAX_METRIC_DEFINITIONS) throw limitError("Metric definition limit reached");

    const { described, seriesProduct } = describeLabels(config.labels || {});
    if (totalSeriesBudget + seriesProduct > MAX_TOTAL_SERIES) {
      throw limitError("Total metric series budget exceeded");
    }

    const derived = type === "histogram" ? RESERVED_NAME_SUFFIXES.map((suffix) => `${name}${suffix}`) : [];
    for (const derivedName of derived) {
      if (definitions.has(derivedName) || reservedNames.has(derivedName)) {
        throw nameError(`Histogram '${name}' collides with metric name '${derivedName}'`);
      }
    }

    let normalizedBuckets = null;
    if (type === "histogram") {
      if (!Array.isArray(buckets) || buckets.length === 0) {
        throw nameError(`Histogram '${name}' needs a non-empty bucket array`);
      }
      normalizedBuckets = [];
      let previous = 0;
      for (const bucket of buckets) {
        if (typeof bucket !== "number" || !Number.isFinite(bucket) || bucket <= previous) {
          throw nameError(`Histogram '${name}' buckets must be strictly increasing positive numbers`);
        }
        normalizedBuckets.push(bucket);
        previous = bucket;
      }
    }

    definitions.set(name, {
      name,
      full: fullName(name),
      type,
      labelKeys: [...described.keys()].sort(),
      allowed: described,
      buckets: normalizedBuckets,
      series: new Map()
    });
    for (const derivedName of derived) reservedNames.add(derivedName);
    totalSeriesBudget += seriesProduct;
  }

  function normalizeLabels(def, labels) {
    const source = labels === undefined || labels === null ? {} : labels;
    if (typeof source !== "object" || Array.isArray(source)) throw labelError("labels must be an object");
    for (const key of Object.keys(source)) {
      if (RESERVED_LABEL_KEYS.has(key)) throw labelError(`Label '${key}' is reserved`);
      if (!def.allowed.has(key)) throw labelError(`Label '${key}' is not declared for metric '${def.name}'`);
    }
    const normalized = {};
    for (const key of def.labelKeys) {
      const value = normalizeLabelValue(source[key]);
      if (value === undefined) throw labelError(`Label '${key}' is required for metric '${def.name}'`);
      if (!def.allowed.get(key).has(value)) {
        throw labelError(`Label '${key}' has a value outside the configured allowlist`);
      }
      normalized[key] = value;
    }
    return normalized;
  }

  function seriesKey(labels) {
    return JSON.stringify(Object.keys(labels).sort().map((key) => [key, labels[key]]));
  }

  function defFor(name, type) {
    const def = definitions.get(name);
    if (!def || (type && def.type !== type)) {
      throw nameError(`Metric '${name}' is not defined${type ? ` as a ${type}` : ""}`);
    }
    return def;
  }

  function liveSeriesCount() {
    let count = 0;
    for (const def of definitions.values()) count += def.series.size;
    return count;
  }

  function assertSeriesCapacity(def, key) {
    if (def.series.has(key)) return;
    if (def.series.size >= MAX_SERIES_PER_METRIC || liveSeriesCount() >= MAX_TOTAL_SERIES) {
      throw limitError("Metric series limit reached");
    }
  }

  function clockNow() {
    const value = now();
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw labelError("clock must return a finite number");
    }
    return value;
  }

  function seriesFor(def, labels, create) {
    const key = seriesKey(labels);
    let series = def.series.get(key);
    if (!series && create) {
      if (liveSeriesCount() >= MAX_TOTAL_SERIES || def.series.size >= MAX_SERIES_PER_METRIC) {
        throw limitError("Metric series limit reached");
      }
      series =
        def.type === "histogram"
          ? { labels, count: 0, sum: 0, buckets: def.buckets.map((le) => ({ le, count: 0 })) }
          : { labels, value: 0 };
      def.series.set(key, series);
    }
    return series;
  }

  function finiteNumber(value, { min = -Infinity, name = "value" } = {}) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
      throw labelError(`Metric ${name} must be a finite number >= ${min}`);
    }
    return value;
  }

  function counter(name, labels) {
    const def = defFor(name, "counter");
    const normalized = normalizeLabels(def, labels);
    return {
      inc(amount = 1) {
        const value = finiteNumber(amount, { min: 0 });
        const series = seriesFor(def, normalized, true);
        const next = series.value + value;
        if (!Number.isFinite(next)) throw limitError("Counter overflow");
        series.value = next;
        return series.value;
      }
    };
  }

  function gauge(name, labels) {
    const def = defFor(name, "gauge");
    const normalized = normalizeLabels(def, labels);
    return {
      set(value) {
        const series = seriesFor(def, normalized, true);
        const next = finiteNumber(value);
        if (!Number.isFinite(next)) throw limitError("Gauge overflow");
        series.value = next;
        return series.value;
      },
      inc(amount = 1) {
        const series = seriesFor(def, normalized, true);
        const next = series.value + finiteNumber(amount);
        if (!Number.isFinite(next)) throw limitError("Gauge overflow");
        series.value = next;
        return series.value;
      },
      dec(amount = 1) {
        const series = seriesFor(def, normalized, true);
        const next = series.value - finiteNumber(amount);
        if (!Number.isFinite(next)) throw limitError("Gauge overflow");
        series.value = next;
        return series.value;
      }
    };
  }

  function histogram(name, labels) {
    const def = defFor(name, "histogram");
    const normalized = normalizeLabels(def, labels);
    return {
      observe(value) {
        const observed = finiteNumber(value);
        const series = seriesFor(def, normalized, true);
        const nextCount = series.count + 1;
        const nextSum = series.sum + observed;
        if (!Number.isSafeInteger(nextCount) || !Number.isFinite(nextSum)) throw limitError("Histogram overflow");
        const nextBuckets = series.buckets.map((bucket) =>
          observed <= bucket.le ? { le: bucket.le, count: bucket.count + 1 } : bucket
        );
        series.count = nextCount;
        series.sum = nextSum;
        series.buckets = nextBuckets;
        const target = series.buckets.find((bucket) => observed <= bucket.le);
        return { le: target ? target.le : "+Inf", count: series.count };
      }
    };
  }

  function value(name, labels) {
    const def = defFor(name);
    if (def.type === "histogram") return null;
    const normalized = normalizeLabels(def, labels);
    const series = def.series.get(seriesKey(normalized));
    return series ? series.value : null;
  }

  function histogramSnapshot(name, labels) {
    const def = defFor(name, "histogram");
    const normalized = normalizeLabels(def, labels);
    const series = def.series.get(seriesKey(normalized));
    if (!series) return null;
    return {
      count: series.count,
      sum: series.sum,
      buckets: [
        ...series.buckets.map((bucket) => ({ le: bucket.le, count: bucket.count })),
        { le: "+Inf", count: series.count }
      ]
    };
  }

  function render() {
    const lines = [];
    const orderedDefs = [...definitions.values()].sort((a, b) => (a.full < b.full ? -1 : a.full > b.full ? 1 : 0));
    for (const def of orderedDefs) {
      lines.push(`# TYPE ${def.full} ${def.type}`);
      const orderedSeries = [...def.series.values()].sort((a, b) => (seriesKey(a.labels) < seriesKey(b.labels) ? -1 : 1));
      for (const series of orderedSeries) {
        if (def.type === "histogram") {
          for (const bucket of series.buckets) {
            lines.push(`${def.full}_bucket${formatLabels({ ...series.labels, le: String(bucket.le) })} ${bucket.count}`);
          }
          lines.push(`${def.full}_bucket${formatLabels({ ...series.labels, le: "+Inf" })} ${series.count}`);
          lines.push(`${def.full}_sum${formatLabels(series.labels)} ${series.sum}`);
          lines.push(`${def.full}_count${formatLabels(series.labels)} ${series.count}`);
        } else {
          lines.push(`${def.full}${formatLabels(series.labels)} ${series.value}`);
        }
      }
    }
    return `${lines.join("\n")}\n`;
  }

  function beginRequest(labels = {}) {
    const requests = defFor("requests_total", "counter");
    const inFlight = defFor("in_flight", "gauge");
    const duration = defFor("request_duration_ms", "histogram");
    if (!requests.allowed.has("outcome")) {
      throw nameError("requests_total must declare an 'outcome' label");
    }
    for (const outcome of REQUEST_OUTCOMES) {
      if (!requests.allowed.get("outcome").has(outcome)) {
        throw nameError("requests_total outcome values must include success, failure, and abort");
      }
    }
    const requestKeys = requests.labelKeys.filter((key) => key !== "outcome");
    const sameKeys = (a, b) => a.length === b.length && a.every((key) => b.includes(key));
    if (!sameKeys(requestKeys, inFlight.labelKeys) || !sameKeys(requestKeys, duration.labelKeys)) {
      throw nameError("requests_total, in_flight, and request_duration_ms must share the same label keys");
    }
    for (const key of requestKeys) {
      const allowed = requests.allowed.get(key);
      const sameValues = (other) =>
        allowed.size === other.allowed.get(key).size && [...allowed].every((value) => other.allowed.get(key).has(value));
      if (!sameValues(inFlight) || !sameValues(duration)) {
        throw nameError(`Label '${key}' must accept the same values across the three request metrics`);
      }
    }

    const normalized = normalizeLabels({ ...requests, labelKeys: requestKeys }, labels);
    normalizeLabels(inFlight, normalized);
    normalizeLabels(duration, normalized);

    // Reserve every series the request may touch before changing anything, so
    // finish cannot fail on a capacity limit after the in-flight counter moved.
    const baseKey = seriesKey(normalized);
    assertSeriesCapacity(inFlight, baseKey);
    assertSeriesCapacity(duration, baseKey);
    for (const outcome of REQUEST_OUTCOMES) {
      assertSeriesCapacity(requests, seriesKey({ ...normalized, outcome }));
    }

    const counterLabels = (outcome) => ({ ...normalized, outcome });
    const started = clockNow();
    const inFlightHandle = gauge("in_flight", normalized);
    inFlightHandle.inc();
    let ended = false;
    const finish = (outcome) => {
      if (ended) return false;
      if (!REQUEST_OUTCOMES.includes(outcome)) throw labelError("Invalid request outcome");
      const nowValue = clockNow();
      const durationMs = Math.max(0, nowValue - started);

      // Pre-check every accumulation before mutating any of the three metrics.
      const counterSeries = requests.series.get(seriesKey(counterLabels(outcome))) || { value: 0 };
      if (!Number.isFinite(counterSeries.value + 1)) throw limitError("Counter overflow");
      const histSeries = duration.series.get(baseKey) || { count: 0, sum: 0 };
      if (!Number.isFinite(histSeries.sum + durationMs) || !Number.isSafeInteger(histSeries.count + 1)) {
        throw limitError("Histogram overflow");
      }

      ended = true;
      inFlightHandle.dec();
      histogram("request_duration_ms", normalized).observe(durationMs);
      counter("requests_total", counterLabels(outcome)).inc();
      return true;
    };
    return {
      success: () => finish(REQUEST_OUTCOMES[0]),
      failure: () => finish(REQUEST_OUTCOMES[1]),
      abort: () => finish(REQUEST_OUTCOMES[2]),
      ended: () => ended
    };
  }

  return Object.freeze({
    namespace,
    LABEL_KEY_ALLOWLIST,
    defineCounter: (name, config) => define(name, "counter", config),
    defineGauge: (name, config) => define(name, "gauge", config),
    defineHistogram: (name, config = {}) => define(name, "histogram", config, config.buckets),
    counter,
    gauge,
    histogram,
    value,
    histogramSnapshot,
    beginRequest,
    render
  });
}

module.exports = {
  createMetricsRegistry,
  REQUEST_OUTCOMES,
  LABEL_KEY_ALLOWLIST,
  MAX_METRIC_DEFINITIONS,
  MAX_SERIES_PER_METRIC,
  MAX_TOTAL_SERIES
};
