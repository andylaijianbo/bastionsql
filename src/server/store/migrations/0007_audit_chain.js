"use strict";

// Migration 0007: Tamper-evident chain columns on audit_events (ADR-0033).
//
// A row carries its position (`sequence`), the previous row's `hmac` and its
// own `hmac`, so a modified, reordered or removed row breaks verification from
// that point on. The unique index makes a concurrent duplicate sequence a
// retryable conflict instead of a hole in the chain.
//
// Rows written before this migration keep NULL chain columns: they are a
// documented pre-chain prefix, never retroactively claimed as verified.

const NAME = "audit-event-chain";

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

async function up(client, context) {
  const audit = qualify(context.schema, "audit_events");
  await client.query(`
    ALTER TABLE ${audit} ADD COLUMN IF NOT EXISTS sequence integer;
    ALTER TABLE ${audit} ADD COLUMN IF NOT EXISTS prev_hash text;
    ALTER TABLE ${audit} ADD COLUMN IF NOT EXISTS hmac text;
    CREATE UNIQUE INDEX IF NOT EXISTS audit_events_sequence_idx ON ${audit} (sequence);
  `);
}

module.exports = { version: 7, name: NAME, up };
