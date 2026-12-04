"use strict";

// Independent G5 operations module: versioned key ring, audit chain, and the
// metrics/logging helpers. It is not wired into the running service yet;
// store, HTTP, and CLI integration happen in a later review with their own
// tests. Do not treat this module as a completed G5 phase.

const { OPERATIONS_CODES, OperationsError } = require("./errors");
const keyRing = require("./key-ring");
const audit = require("./audit-chain");
const metrics = require("./metrics");
const servingMetrics = require("./serving-metrics");
const logging = require("./logging");
const tracing = require("./tracing");

module.exports = {
  OPERATIONS_CODES,
  OperationsError,

  createKeyRing: keyRing.createKeyRing,
  ENVELOPE_PREFIX: keyRing.ENVELOPE_PREFIX,
  LEGACY_PREFIX: keyRing.LEGACY_PREFIX,

  GENESIS_HASH: audit.GENESIS_HASH,
  canonicalJson: audit.canonicalJson,
  redactBody: audit.redactBody,
  hashBody: audit.hashBody,
  computeHmac: audit.computeHmac,
  eventHash: audit.eventHash,
  buildEvent: audit.buildEvent,
  verifyChain: audit.verifyChain,
  verifyChainStream: audit.verifyChainStream,
  createChainVerifier: audit.createChainVerifier,
  AUDIT_CANONICAL_LIMITS: audit.CANONICAL_LIMITS,
  verifyCheckpoint: audit.verifyCheckpoint,
  createCheckpoint: audit.createCheckpoint,
  createMigrationBoundary: audit.createMigrationBoundary,
  planRetention: audit.planRetention,

  createMetricsRegistry: metrics.createMetricsRegistry,
  REQUEST_OUTCOMES: metrics.REQUEST_OUTCOMES,
  METRICS_LABEL_KEY_ALLOWLIST: metrics.LABEL_KEY_ALLOWLIST,
  MAX_METRIC_DEFINITIONS: metrics.MAX_METRIC_DEFINITIONS,
  MAX_SERIES_PER_METRIC: metrics.MAX_SERIES_PER_METRIC,
  MAX_TOTAL_SERIES: metrics.MAX_TOTAL_SERIES,

  createServingMetrics: servingMetrics.createServingMetrics,
  METRICS_ROUTE_BUCKETS: servingMetrics.ROUTE_BUCKETS,
  METRICS_METHOD_BUCKETS: servingMetrics.METHOD_BUCKETS,
  METRICS_STATUS_CLASSES: servingMetrics.STATUS_CLASSES,

  createStructuredLogger: logging.createStructuredLogger,
  generateTraceId: logging.generateTraceId,
  isTraceId: logging.isTraceId,
  redactSecrets: logging.redactSecrets,
  REDACT_SECRETS_NOTE: logging.REDACT_SECRETS_NOTE,
  CONTROLLED_LOG_FIELDS: logging.CONTROLLED_LOG_FIELDS,

  createTraceAdapter: tracing.createTraceAdapter,
  createNoopTraceAdapter: tracing.createNoopTraceAdapter,
  registerTraceAdapter: tracing.registerTraceAdapter,
  assertTraceAdapter: tracing.assertTraceAdapter,
  traceAdapterNames: tracing.traceAdapterNames,
  TRACE_ADAPTER_MEMBERS: tracing.TRACE_ADAPTER_MEMBERS
};
