"use strict";

// Migration 0010: explicit account kinds, service-token binding and generic
// store-local metadata (R207-01/R207-02/R207-05).
//
//   * `accounts.kind` distinguishes a person from a machine service account.
//     Existing accounts migrate as `person`, which is the conservative
//     default: every pre-existing account keeps exactly the behaviour it had.
//   * `author_tokens.token_kind` / `ip_allowlist` record the credential class
//     and the optional source-address binding of a static token.
//   * `store_meta` is a bounded key/value table for operational state that is
//     deliberately not part of the portable snapshot: identity links used by
//     the sync job, and the signed audit retention boundary.

const NAME = "identity-and-store-meta";

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

async function up(client, context) {
  const accounts = qualify(context.schema, "accounts");
  const authorTokens = qualify(context.schema, "author_tokens");
  const storeMeta = qualify(context.schema, "store_meta");
  await client.query(`
    ALTER TABLE ${accounts} ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'person';
    ALTER TABLE ${authorTokens} ADD COLUMN IF NOT EXISTS token_kind text;
    ALTER TABLE ${authorTokens} ADD COLUMN IF NOT EXISTS ip_allowlist jsonb NOT NULL DEFAULT '[]'::jsonb;
    CREATE TABLE IF NOT EXISTS ${storeMeta} (
      key text PRIMARY KEY,
      value text NOT NULL,
      updated_at timestamptz
    );
  `);
}

module.exports = { version: 10, name: NAME, up };
