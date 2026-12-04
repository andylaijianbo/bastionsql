"use strict";

// Ordered, immutable migration registry. Append new versions; never edit an
// already released migration's version or name, and never renumber a migration
// that may already be recorded in a deployed database.

const initial = require("./0001_initial");
const sessions = require("./0006_sessions");
const auditChain = require("./0007_audit_chain");
const notifications = require("./0008_notifications");
const environmentDimension = require("./0009_environment_dimension");
const identityAndStoreMeta = require("./0010_identity_and_store_meta");
const { createClusterMigrations } = require("../../cluster/migrations");
const {
  MIGRATION_LOCK_NAMESPACE,
  checksumOf,
  migrationLockKeys,
  normalizeMigrations,
  readSchemaVersion,
  runMigrations,
  schemaLockKey
} = require("./runner");

// The cluster coordination tables (shared rate limiting, single-run jobs,
// authentication-failure counters, data source health) are appended to the one
// store registry, so production migrations create them with everything else and
// nothing creates tables while serving a request (ADR-0027, review-184). The
// versions continue after the initial migration and the isolated
// applyClusterMigrations() helper is never replayed on a store schema.
const clusterMigrations = createClusterMigrations(initial.version + 1);

// Person sessions and one-time login-flow records (review-05 §2) follow the
// cluster coordination tables, so the version sequence stays contiguous.
const sessionMigration = { ...sessions, version: clusterMigrations[clusterMigrations.length - 1].version + 1 };

// The audit hash chain columns follow the session tables (ADR-0033).
const auditChainMigration = { ...auditChain, version: sessionMigration.version + 1 };

// The notification outbox follows the audit chain columns (review-06 §3).
const notificationsMigration = { ...notifications, version: auditChainMigration.version + 1 };

// The environment dimension follows the notification outbox (review-06 §1).
const environmentMigration = { ...environmentDimension, version: notificationsMigration.version + 1 };

// Explicit account kinds, service-token binding and store-local metadata
// (R207-01/R207-02/R207-05) follow the environment dimension.
const identityAndMetaMigration = { ...identityAndStoreMeta, version: environmentMigration.version + 1 };

// Validated and checksummed at load time: duplicate, non-contiguous or
// descriptor-invalid registries fail fast instead of silently migrating.
const MIGRATIONS = normalizeMigrations(
  [
    initial,
    ...clusterMigrations,
    sessionMigration,
    auditChainMigration,
    notificationsMigration,
    environmentMigration,
    identityAndMetaMigration
  ],
  identityAndMetaMigration.version
);
const CODE_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

module.exports = {
  MIGRATIONS,
  CODE_SCHEMA_VERSION,
  MIGRATION_LOCK_NAMESPACE,
  checksumOf,
  migrationLockKeys,
  normalizeMigrations,
  readSchemaVersion,
  runMigrations,
  schemaLockKey
};
