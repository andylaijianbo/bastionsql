"use strict";

// Migration 0006: person sessions and one-time login-flow records
// (review-05 §2, review-50).
//
// These tables hold short-lived security state: a server-side session
// (token digest only) and the one-time OAuth/CLI flow records. They are
// deliberately NOT part of the export/import snapshot, so they carry no
// foreign keys into the business tables and are never replayed by a data
// migration. Deadlines are stored as epoch milliseconds so every deadline
// comparison is numeric and evaluated against the database clock at commit
// time, never a caller timestamp captured before the statement.

const NAME = "sessions-and-one-time";

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

async function up(client, context) {
  const schema = context.schema;
  const sessions = qualify(schema, "sessions");
  const oneTime = qualify(schema, "one_time_records");

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${sessions} (
      id text PRIMARY KEY,
      token_hash text NOT NULL UNIQUE,
      csrf_token_hash text NOT NULL,
      account_id text NOT NULL,
      issued_at timestamptz NOT NULL,
      idle_expires_at timestamptz NOT NULL,
      absolute_expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      consumed_at timestamptz,
      revision integer NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS sessions_account_idx ON ${sessions} (account_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON ${sessions} (idle_expires_at, absolute_expires_at);

    CREATE TABLE IF NOT EXISTS ${oneTime} (
      kind text NOT NULL,
      digest text NOT NULL,
      scope text,
      purpose text,
      status text,
      binding text,
      expires_at_ms bigint NOT NULL,
      consumed_at_ms bigint,
      polls integer NOT NULL DEFAULT 0,
      attempts integer NOT NULL DEFAULT 0,
      next_poll_at_ms bigint,
      -- Stored as text, not jsonb: the login-flow scope separator is a NUL
      -- character, which jsonb refuses. The payload is opaque to the database
      -- and never indexed, so text is the correct type.
      data text NOT NULL,
      created_at_ms bigint NOT NULL,
      PRIMARY KEY (kind, digest)
    );
    CREATE INDEX IF NOT EXISTS one_time_kind_scope_idx ON ${oneTime} (kind, scope);
    CREATE INDEX IF NOT EXISTS one_time_expiry_idx ON ${oneTime} (expires_at_ms);
  `);
}

module.exports = { version: 6, name: NAME, up };
