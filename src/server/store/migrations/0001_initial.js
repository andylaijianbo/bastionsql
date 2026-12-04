"use strict";

/**
 * Migration 0001: initial PostgreSQL schema for the DataAPI Studio store.
 *
 * The DDL mirrors the SQLite store's column set (ADR-0025) while making
 * identity/reference/filter/dedupe fields real database columns with
 * constraints and indexes. Free-form business structure lives in `jsonb`.
 *
 * Referential integrity (review-13 P01): identity and reference columns that
 * always point at a store-owned object carry real FOREIGN KEYs with
 * ON DELETE RESTRICT. History is never cascade-deleted. Append-only history
 * rows (`invocations`, `audit_events`) intentionally keep `api_id`,
 * `consumer_id` and actor fields without foreign keys: they must survive the
 * removal of a consumer or a future external actor and are written on the hot
 * path, so the reference is retained as an opaque identifier by contract.
 *
 * Immutability is enforced in the database, not only in the store:
 *   - `releases` is append-only (no UPDATE, no DELETE for any role).
 *   - `audit_events` and `invocations` reject UPDATE and DELETE unless the
 *     retention purge marker is set inside the controlling transaction.
 *
 * Only isolated test schemas may drop/truncate these tables; the triggers
 * travel with the table and disappear with `DROP SCHEMA ... CASCADE`.
 */

const NAME = "initial-schema";

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

async function up(client, context) {
  const schema = context.schema;
  const t = (table) => qualify(schema, table);

  const ddl = `
    CREATE TABLE IF NOT EXISTS ${t("apis")} (
      id text PRIMARY KEY,
      name text,
      owner_team text,
      active_release_no integer,
      updated_at timestamptz,
      data jsonb NOT NULL DEFAULT '{}'::jsonb
    );

    CREATE TABLE IF NOT EXISTS ${t("candidates")} (
      id text PRIMARY KEY,
      api_id text NOT NULL REFERENCES ${t("apis")} (id) ON DELETE RESTRICT,
      definition_hash text,
      state text NOT NULL,
      base_release_no integer,
      proposed_by text,
      created_at timestamptz,
      data jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX IF NOT EXISTS candidates_open_idx
      ON ${t("candidates")} (api_id, state, definition_hash);
    CREATE INDEX IF NOT EXISTS candidates_api_created_idx
      ON ${t("candidates")} (api_id, created_at, id);

    CREATE TABLE IF NOT EXISTS ${t("approvals")} (
      id text PRIMARY KEY,
      candidate_id text NOT NULL REFERENCES ${t("candidates")} (id) ON DELETE RESTRICT,
      definition_hash text,
      reviewer text,
      role text,
      decision text,
      comment text,
      at timestamptz,
      data jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX IF NOT EXISTS approvals_candidate_idx
      ON ${t("approvals")} (candidate_id, at, id);

    CREATE TABLE IF NOT EXISTS ${t("releases")} (
      api_id text NOT NULL REFERENCES ${t("apis")} (id) ON DELETE RESTRICT,
      release_no integer NOT NULL,
      candidate_id text REFERENCES ${t("candidates")} (id) ON DELETE RESTRICT,
      definition_hash text,
      activated_by text,
      activated_at timestamptz,
      data jsonb NOT NULL DEFAULT '{}'::jsonb,
      PRIMARY KEY (api_id, release_no)
    );
    CREATE INDEX IF NOT EXISTS releases_api_idx
      ON ${t("releases")} (api_id, release_no);

    CREATE TABLE IF NOT EXISTS ${t("activations")} (
      id text PRIMARY KEY,
      api_id text NOT NULL REFERENCES ${t("apis")} (id) ON DELETE RESTRICT,
      from_release_no integer,
      to_release_no integer,
      kind text,
      actor text,
      at timestamptz
    );
    CREATE INDEX IF NOT EXISTS activations_api_at_idx
      ON ${t("activations")} (api_id, at, id);

    CREATE TABLE IF NOT EXISTS ${t("consumers")} (
      id text PRIMARY KEY,
      name text,
      kind text,
      team text,
      responsible_person text,
      revoked_at timestamptz,
      created_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS consumers_created_idx
      ON ${t("consumers")} (created_at, id);

    CREATE TABLE IF NOT EXISTS ${t("credentials")} (
      id text PRIMARY KEY,
      consumer_id text REFERENCES ${t("consumers")} (id) ON DELETE RESTRICT,
      name text,
      token_hash text,
      token_prefix text,
      expires_at timestamptz,
      last_used_at timestamptz,
      revoked_at timestamptz,
      created_at timestamptz
    );
    CREATE UNIQUE INDEX IF NOT EXISTS credentials_token_hash_key
      ON ${t("credentials")} (token_hash) WHERE token_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS credentials_consumer_idx
      ON ${t("credentials")} (consumer_id, created_at, id);

    CREATE TABLE IF NOT EXISTS ${t("bindings")} (
      id text PRIMARY KEY,
      consumer_id text REFERENCES ${t("consumers")} (id) ON DELETE RESTRICT,
      api_id text REFERENCES ${t("apis")} (id) ON DELETE RESTRICT,
      environment text,
      allowed_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
      rate_limit_per_min integer,
      expires_at timestamptz,
      approved_by text,
      revoked_at timestamptz,
      created_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS bindings_filter_idx
      ON ${t("bindings")} (consumer_id, api_id, environment);

    CREATE TABLE IF NOT EXISTS ${t("invocations")} (
      id text PRIMARY KEY,
      trace_id text,
      consumer_id text,
      binding_id text,
      api_id text,
      release_no integer,
      channel text,
      param_hash text,
      fields_returned jsonb NOT NULL DEFAULT '[]'::jsonb,
      row_count integer,
      truncated boolean NOT NULL DEFAULT false,
      outcome text,
      duration_ms integer,
      request_id text,
      at timestamptz
    );
    CREATE INDEX IF NOT EXISTS invocations_at_idx
      ON ${t("invocations")} (at DESC, id);
    CREATE INDEX IF NOT EXISTS invocations_api_at_idx
      ON ${t("invocations")} (api_id, at DESC);
    CREATE INDEX IF NOT EXISTS invocations_consumer_at_idx
      ON ${t("invocations")} (consumer_id, at DESC);
    CREATE INDEX IF NOT EXISTS invocations_outcome_at_idx
      ON ${t("invocations")} (outcome, at DESC);

    CREATE TABLE IF NOT EXISTS ${t("datasources")} (
      id text PRIMARY KEY,
      name text,
      dialect text,
      status text,
      connection_enc text,
      created_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS datasources_created_idx
      ON ${t("datasources")} (created_at, id);

    CREATE TABLE IF NOT EXISTS ${t("accounts")} (
      id text PRIMARY KEY,
      name text,
      roles jsonb NOT NULL DEFAULT '[]'::jsonb,
      team text,
      status text NOT NULL DEFAULT 'active',
      created_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS accounts_created_idx
      ON ${t("accounts")} (created_at, id);

    CREATE TABLE IF NOT EXISTS ${t("author_tokens")} (
      token_hash text PRIMARY KEY,
      id text,
      account_id text REFERENCES ${t("accounts")} (id) ON DELETE RESTRICT,
      roles jsonb NOT NULL DEFAULT '[]'::jsonb,
      team text,
      scope text,
      name text,
      token_prefix text,
      last_used_at timestamptz,
      expires_at timestamptz,
      revoked_at timestamptz,
      created_at timestamptz
    );
    CREATE UNIQUE INDEX IF NOT EXISTS author_tokens_id_key
      ON ${t("author_tokens")} (id) WHERE id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS author_tokens_account_idx
      ON ${t("author_tokens")} (account_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS ${t("audit_events")} (
      id text PRIMARY KEY,
      trace_id text,
      actor_id text,
      actor_roles jsonb NOT NULL DEFAULT '[]'::jsonb,
      actor_team text,
      action text,
      target_type text,
      target_id text,
      summary text,
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      at timestamptz
    );
    CREATE INDEX IF NOT EXISTS audit_events_at_idx
      ON ${t("audit_events")} (at DESC, id);
    CREATE INDEX IF NOT EXISTS audit_events_action_idx
      ON ${t("audit_events")} (action, at DESC);
    CREATE INDEX IF NOT EXISTS audit_events_target_idx
      ON ${t("audit_events")} (target_id, at DESC);
    CREATE INDEX IF NOT EXISTS audit_events_actor_idx
      ON ${t("audit_events")} (actor_id, at DESC);
  `;

  await client.query(ddl);

  // Releases are append-only: every UPDATE and DELETE is refused in the database.
  await client.query(`
    CREATE OR REPLACE FUNCTION ${t("dataapi_reject_append_only_mutation")}()
      RETURNS trigger
      LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION '% is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
        USING ERRCODE = '55000';
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_releases_append_only ON ${t("releases")};
    CREATE TRIGGER trg_releases_append_only
      BEFORE UPDATE OR DELETE ON ${t("releases")}
      FOR EACH ROW EXECUTE FUNCTION ${t("dataapi_reject_append_only_mutation")}();
  `);

  // Audit and invocation history reject UPDATE always and DELETE outside the
  // retention purge marker. The marker is transaction-local, so it cannot be
  // left enabled; only the store's controlled retention path sets it.
  await client.query(`
    CREATE OR REPLACE FUNCTION ${t("dataapi_reject_history_mutation")}()
      RETURNS trigger
      LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('dataapi.retention_purge', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION '% is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
        USING ERRCODE = '55000';
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_audit_events_append_only ON ${t("audit_events")};
    CREATE TRIGGER trg_audit_events_append_only
      BEFORE UPDATE OR DELETE ON ${t("audit_events")}
      FOR EACH ROW EXECUTE FUNCTION ${t("dataapi_reject_history_mutation")}();

    DROP TRIGGER IF EXISTS trg_invocations_append_only ON ${t("invocations")};
    CREATE TRIGGER trg_invocations_append_only
      BEFORE UPDATE OR DELETE ON ${t("invocations")}
      FOR EACH ROW EXECUTE FUNCTION ${t("dataapi_reject_history_mutation")}();
  `);
}

module.exports = { version: 1, name: NAME, up };
