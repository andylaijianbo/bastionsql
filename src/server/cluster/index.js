"use strict";

// G2 cluster coordination modules (ADR-0027).
//
// Not wired into src/server/index.js, HTTP, execution or the CLI yet: this is
// an independent module set with its own migrations and real-PostgreSQL tests.
// Integrating it into serving paths is a separate reviewed change.

const { CLUSTER_MIGRATIONS, CLUSTER_MIGRATION_STEPS, applyClusterMigrations, createClusterMigrations } = require("./migrations");
const { createPgRateLimiter, rateLimitKey } = require("./rate-limit");
const { createPgJobCoordinator, jobLockKeys } = require("./jobs");
const {
  createDatasourceHealthStore,
  createHealthRoundDeadline,
  DISABLED_DATASOURCE_STATUSES,
  HEALTH_STATUSES
} = require("./health");
const { sanitizeErrorText } = require("./shared");

module.exports = {
  CLUSTER_MIGRATIONS,
  CLUSTER_MIGRATION_STEPS,
  DISABLED_DATASOURCE_STATUSES,
  HEALTH_STATUSES,
  applyClusterMigrations,
  createClusterMigrations,
  createDatasourceHealthStore,
  createHealthRoundDeadline,
  createPgJobCoordinator,
  createPgRateLimiter,
  jobLockKeys,
  rateLimitKey,
  sanitizeErrorText
};
