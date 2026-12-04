"use strict";

// Migration 0008: notification outbox (review-06 §3).
//
// A durable, idempotent queue: an idempotency key makes a re-run of a reminder
// scan a no-op, `attempts`/`max_attempts` bound the retries, and a row that
// exhausts them is marked `dead` rather than being retried forever.

const NAME = "notification-outbox";

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

async function up(client, context) {
  const notifications = qualify(context.schema, "notifications");
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${notifications} (
      id text PRIMARY KEY,
      idempotency_key text NOT NULL UNIQUE,
      kind text NOT NULL,
      channel text NOT NULL,
      destination text,
      payload text NOT NULL,
      status text NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      max_attempts integer NOT NULL,
      next_attempt_at_ms bigint NOT NULL,
      last_error text,
      created_at_ms bigint NOT NULL,
      updated_at_ms bigint NOT NULL,
      delivered_at_ms bigint
    );
    CREATE INDEX IF NOT EXISTS notifications_due_idx ON ${notifications} (status, next_attempt_at_ms);
  `);
}

module.exports = { version: 8, name: NAME, up };
