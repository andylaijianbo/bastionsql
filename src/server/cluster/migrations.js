"use strict";

// Versioned schema for the cluster coordination tables (ADR-0027).
//
// The steps are exported so the unified store migration registry can import
// them instead of duplicating DDL. They follow the same runner contract as
// src/server/store/migrations (up(client, { schema }) with schema-qualified
// DDL) and are never applied while serving a request: the collaboration tables
// exist only after a deployment runs migrations.
//
// Version numbers are assigned by whoever builds the registry, because the
// store runner requires contiguous versions starting at 1. A deployment
// therefore imports createClusterMigrations({ startVersion: <next free> })
// into its single registry; the standalone CLUSTER_MIGRATIONS below numbers
// from 1 and exists for isolated schemas only (a test or local bootstrap that
// has no store registry). Never mix the two numbering schemes in one schema.

const { assertSchemaName, qualify, requirePool } = require("./shared");

const rateLimitWindows = {
  name: "cluster-rate-limit-windows",
  async up(client, context) {
    const schema = context.schema;
    const table = qualify(schema, "cluster_rate_limit_windows");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${table} (
        key text PRIMARY KEY,
        events jsonb NOT NULL DEFAULT '[]'::jsonb,
        expires_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT now();
      CREATE INDEX IF NOT EXISTS cluster_rate_limit_windows_expires_idx
        ON ${table} (expires_at);
    `);
  }
};

const jobState = {
  name: "cluster-jobs",
  async up(client, context) {
    const schema = context.schema;
    const jobs = qualify(schema, "cluster_jobs");
    const runs = qualify(schema, "cluster_job_runs");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${jobs} (
        name text PRIMARY KEY,
        last_status text,
        last_started_at timestamptz,
        last_finished_at timestamptz,
        last_error text,
        last_duration_ms bigint,
        run_count bigint NOT NULL DEFAULT 0,
        failure_count bigint NOT NULL DEFAULT 0,
        consecutive_failures integer NOT NULL DEFAULT 0,
        current_run_id bigint,
        next_run_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE ${jobs} ADD COLUMN IF NOT EXISTS current_run_id bigint;

      CREATE TABLE IF NOT EXISTS ${runs} (
        id bigserial PRIMARY KEY,
        name text NOT NULL,
        started_at timestamptz NOT NULL,
        finished_at timestamptz,
        status text NOT NULL,
        error text,
        duration_ms bigint
      );

      CREATE INDEX IF NOT EXISTS cluster_job_runs_name_started_idx
        ON ${runs} (name, started_at DESC);
      CREATE INDEX IF NOT EXISTS cluster_job_runs_finished_idx
        ON ${runs} (finished_at);
    `);
  }
};

// Authentication-failure counters (review-182 item 3). A source identifier is
// never stored: the trusted source is hashed into at most `maxBuckets` fixed
// buckets, so rotating identifiers can neither create unbounded state nor reset
// an existing window. The row keeps the window start, the count and the
// "already reported" marker so the first-denied audit semantics of the
// single-instance limiter survive the move to a shared counter.
const authFailureBuckets = {
  name: "cluster-auth-failure-buckets",
  async up(client, context) {
    const schema = context.schema;
    const table = qualify(schema, "cluster_auth_failure_buckets");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${table} (
        bucket integer PRIMARY KEY,
        window_start timestamptz NOT NULL,
        count integer NOT NULL DEFAULT 0,
        reported boolean NOT NULL DEFAULT false,
        expires_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS cluster_auth_failure_buckets_expires_idx
        ON ${table} (expires_at);
    `);
  }
};

// Last known health of one data source, tied to the version (fingerprint) of
// the connection the probe actually used (review-182 item 5). `run_id` fenced
// writes stop an older run from overwriting a newer result.
const datasourceHealth = {
  name: "cluster-datasource-health",
  async up(client, context) {
    const schema = context.schema;
    const table = qualify(schema, "cluster_datasource_health");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${table} (
        datasource_id text PRIMARY KEY,
        fingerprint text NOT NULL,
        status text NOT NULL,
        error_category text,
        consecutive_failures integer NOT NULL DEFAULT 0,
        run_id bigint NOT NULL DEFAULT 0,
        checked_at timestamptz NOT NULL,
        checked_by text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
  }
};

const CLUSTER_MIGRATION_STEPS = Object.freeze([
  rateLimitWindows,
  jobState,
  authFailureBuckets,
  datasourceHealth
]);

/** Assign contiguous versions to the cluster steps, starting at startVersion. */
function createClusterMigrations(startVersion = 1) {
  if (!Number.isSafeInteger(startVersion) || startVersion < 1) {
    throw new RangeError(`startVersion must be a positive integer, got ${JSON.stringify(startVersion)}`);
  }
  return CLUSTER_MIGRATION_STEPS.map((step, index) => ({
    version: startVersion + index,
    name: step.name,
    up: step.up
  }));
}

// Numbering for isolated schemas only; the unified store registry is expected
// to call createClusterMigrations with the store's next free version.
const CLUSTER_MIGRATIONS = Object.freeze(createClusterMigrations(1));

/**
 * Applies the cluster migrations to one schema on a dedicated connection.
 *
 * This exists for isolated schemas (integration tests, local bootstrap). The
 * production path is the store migration registry importing CLUSTER_MIGRATIONS;
 * serve-time code never creates tables.
 */
async function applyClusterMigrations(options = {}) {
  const pool = requirePool(options.pool, "cluster migration helper");
  const schema = assertSchemaName(options.schema === undefined ? "public" : options.schema);
  const migrations = options.migrations || createClusterMigrations(options.startVersion || 1);
  const codeVersion =
    options.codeVersion || migrations.reduce((max, migration) => Math.max(max, migration.version), 0);
  const runner = options.runner || require("../store/migrations/runner");

  const client = await pool.connect();
  try {
    return await runner.runMigrations(client, { schema, migrations, codeVersion });
  } catch (error) {
    try {
      client.release(error);
    } catch {
      // The original migration failure is what matters; the pool discards the
      // connection either way.
    }
    throw error;
  } finally {
    try {
      client.release();
    } catch {
      // Releasing twice is harmless for pg pools and must not mask a result.
    }
  }
}

module.exports = {
  CLUSTER_MIGRATIONS,
  CLUSTER_MIGRATION_STEPS,
  applyClusterMigrations,
  createClusterMigrations
};
