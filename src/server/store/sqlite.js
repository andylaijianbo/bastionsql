const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { AsyncLocalStorage } = require("node:async_hooks");
const { encryptSecret, decryptSecret, createSecretBox } = require("./crypto");
const { snapshotWriteArgs } = require("./clone");
const { createSqlSessionNamespaces } = require("./sql-session");
const { createSqlOutbox } = require("./sql-outbox");
const { createSqlRepositories } = require("./sql-repositories.ts");
const { createAuditStoreChain, deriveAuditChainKey } = require("../operations/audit-store-chain");
const { CODES, KernelError } = require("../../kernel/errors");
const {
  COLLECTIONS,
  SNAPSHOT_VERSION,
  assertEmptyImportAllowed,
  assertNoCryptoOverride,
  assertSnapshotCiphertexts,
  createExportCounter,
  countSnapshotRecords,
  EXPORT_OPTION_KEYS,
  IMPORT_OPTION_KEYS,
  normalizeBudgets,
  prepareSnapshotInput,
  readStoredConnection,
  readOptions,
  raceDeadline,
  reencryptConnections,
  snapshotError,
  createSnapshotDeadline
} = require("./snapshot");

// Ordered, versioned SQLite migrations (R207-15). Version 1 is the original
// released schema; every later structural change is an explicit, append-only
// step that runs inside its own transaction. A failure rolls the step back and
// refuses to open the store, and a database whose recorded version is higher
// than this build refuses to start instead of being silently downgraded.
const CURRENT_SCHEMA_VERSION = 2;

function sqliteHasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

function sqliteAddColumn(db, table, column, declaration) {
  if (!sqliteHasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
}

/** Version 1: the original released schema. Never edited after release. */
function sqliteMigrationInitial(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS apis (
      id TEXT PRIMARY KEY,
      name TEXT,
      owner_team TEXT,
      active_release_no INTEGER,
      updated_at TEXT,
      data TEXT
    );

    CREATE TABLE IF NOT EXISTS candidates (
      id TEXT PRIMARY KEY,
      api_id TEXT,
      definition_hash TEXT,
      state TEXT,
      base_release_no INTEGER,
      proposed_by TEXT,
      created_at TEXT,
      data TEXT
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      candidate_id TEXT,
      definition_hash TEXT,
      reviewer TEXT,
      role TEXT,
      decision TEXT,
      comment TEXT,
      at TEXT,
      data TEXT
    );

    CREATE TABLE IF NOT EXISTS releases (
      api_id TEXT,
      release_no INTEGER,
      candidate_id TEXT,
      definition_hash TEXT,
      activated_by TEXT,
      activated_at TEXT,
      data TEXT,
      PRIMARY KEY (api_id, release_no)
    );

    CREATE TABLE IF NOT EXISTS activations (
      id TEXT PRIMARY KEY,
      api_id TEXT,
      from_release_no INTEGER,
      to_release_no INTEGER,
      kind TEXT,
      environment TEXT,
      actor TEXT,
      at TEXT
    );

    CREATE TABLE IF NOT EXISTS consumers (
      id TEXT PRIMARY KEY,
      name TEXT,
      kind TEXT,
      team TEXT,
      responsible_person TEXT,
      revoked_at TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS credentials (
      id TEXT PRIMARY KEY,
      consumer_id TEXT,
      name TEXT,
      token_hash TEXT,
      token_prefix TEXT,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS bindings (
      id TEXT PRIMARY KEY,
      consumer_id TEXT,
      api_id TEXT,
      environment TEXT,
      allowed_fields TEXT,
      rate_limit_per_min INTEGER,
      expires_at TEXT,
      approved_by TEXT,
      revoked_at TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS invocations (
      id TEXT PRIMARY KEY,
      trace_id TEXT,
      consumer_id TEXT,
      binding_id TEXT,
      api_id TEXT,
      release_no INTEGER,
      environment TEXT DEFAULT 'prod',
      channel TEXT,
      param_hash TEXT,
      fields_returned TEXT,
      row_count INTEGER,
      truncated INTEGER,
      outcome TEXT,
      duration_ms INTEGER,
      request_id TEXT,
      at TEXT
    );

    CREATE TABLE IF NOT EXISTS datasources (
      id TEXT PRIMARY KEY,
      name TEXT,
      dialect TEXT,
      status TEXT,
      environment TEXT DEFAULT 'prod',
      connection_enc TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT,
      roles TEXT,
      team TEXT,
      status TEXT DEFAULT 'active',
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS author_tokens (
      id TEXT,
      token_hash TEXT PRIMARY KEY,
      account_id TEXT,
      roles TEXT,
      team TEXT,
      scope TEXT,
      name TEXT,
      token_prefix TEXT,
      last_used_at TEXT,
      expires_at TEXT,
      revoked_at TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY,
      sequence INTEGER,
      prev_hash TEXT,
      hmac TEXT,
      trace_id TEXT,
      actor_id TEXT,
      actor_roles TEXT,
      actor_team TEXT,
      action TEXT,
      target_type TEXT,
      target_id TEXT,
      summary TEXT,
      details TEXT,
      at TEXT
    );

    CREATE TRIGGER IF NOT EXISTS trg_releases_immutable
    BEFORE UPDATE OF definition_hash, data ON releases
    BEGIN
      SELECT RAISE(ABORT, 'Releases are immutable and cannot be updated');
    END;
  `);
  // Older version-1 databases were created before several columns existed;
  // each add is guarded by an explicit column probe rather than a swallowed
  // error, so a genuine failure is not hidden.
  sqliteAddColumn(db, "accounts", "status", "TEXT DEFAULT 'active'");
  sqliteAddColumn(db, "author_tokens", "id", "TEXT");
  sqliteAddColumn(db, "author_tokens", "token_prefix", "TEXT");
  sqliteAddColumn(db, "author_tokens", "last_used_at", "TEXT");
  sqliteAddColumn(db, "audit_events", "sequence", "INTEGER");
  sqliteAddColumn(db, "audit_events", "prev_hash", "TEXT");
  sqliteAddColumn(db, "audit_events", "hmac", "TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS audit_events_sequence_idx ON audit_events(sequence)");
  sqliteAddColumn(db, "activations", "environment", "TEXT DEFAULT 'prod'");
  sqliteAddColumn(db, "datasources", "environment", "TEXT DEFAULT 'prod'");
  sqliteAddColumn(db, "invocations", "environment", "TEXT DEFAULT 'prod'");
}

/**
 * Version 2: person sessions and one-time login-flow records, the notification
 * outbox, the paid identity columns (account kind, static-token binding) and
 * the generic store_meta key/value table used for identity links and the audit
 * retention boundary. Existing rows migrate as `person` accounts and prod
 * environment.
 */
function sqliteMigrationIdentityAndOutbox(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      csrf_token_hash TEXT NOT NULL,
      account_id TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      idle_expires_at TEXT NOT NULL,
      absolute_expires_at TEXT NOT NULL,
      revoked_at TEXT,
      consumed_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(idle_expires_at, absolute_expires_at);

    CREATE TABLE IF NOT EXISTS one_time_records (
      kind TEXT NOT NULL,
      digest TEXT NOT NULL,
      scope TEXT,
      purpose TEXT,
      status TEXT,
      binding TEXT,
      expires_at_ms INTEGER NOT NULL,
      consumed_at_ms INTEGER,
      polls INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_poll_at_ms INTEGER,
      data TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (kind, digest)
    );
    CREATE INDEX IF NOT EXISTS one_time_kind_scope_idx ON one_time_records(kind, scope);
    CREATE INDEX IF NOT EXISTS one_time_expiry_idx ON one_time_records(expires_at_ms);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      channel TEXT NOT NULL,
      destination TEXT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL,
      next_attempt_at_ms INTEGER NOT NULL,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      delivered_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS notifications_due_idx ON notifications(status, next_attempt_at_ms);

    CREATE TABLE IF NOT EXISTS store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT
    );
  `);
  sqliteAddColumn(db, "accounts", "kind", "TEXT NOT NULL DEFAULT 'person'");
  sqliteAddColumn(db, "author_tokens", "token_kind", "TEXT");
  sqliteAddColumn(db, "author_tokens", "ip_allowlist", "TEXT");
}

const SQLITE_MIGRATIONS = Object.freeze([
  Object.freeze({ version: 1, name: "initial", up: sqliteMigrationInitial }),
  Object.freeze({ version: 2, name: "identity-and-outbox", up: sqliteMigrationIdentityAndOutbox })
]);

function applySqliteMigrations(db, fromVersion) {
  for (const migration of SQLITE_MIGRATIONS) {
    if (migration.version <= fromVersion) continue;
    db.exec("BEGIN IMMEDIATE;");
    try {
      migration.up(db);
      // PRAGMA user_version is part of the same transaction, so a rolled-back
      // step never records itself as applied.
      db.exec(`PRAGMA user_version = ${migration.version};`);
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        /* the transaction is already gone; the original error is reported */
      }
      throw new KernelError(
        CODES.SQLAPI_STATE_CORRUPT,
        `SQLite migration ${migration.version} (${migration.name}) failed and was rolled back`
      );
    }
  }
}

// Epoch milliseconds from the database clock, used for commit-time deadline
// checks so a queued write cannot accept an already-expired record.
const SQLITE_CLOCK_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
// The same instant in the exact text form toISOString() writes, so deadline
// columns that store ISO text compare as text with text and never cross the
// SQLite storage-class ordering (INTEGER always sorts before TEXT).
const SQLITE_CLOCK_TEXT = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

function listLimit(value, defaultValue = 100) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `List limit must be a positive integer, got ${JSON.stringify(value)}`
    );
  }
  return value;
}

/**
 * Reads every collection of a SQLite store from ONE connection/transaction, in
 * the shared logical shape (complete rows, never the 100-item list output).
 * `db` may be a read-only connection: the helper only issues SELECTs.
 */
function readAllCollections(db, hooks = {}) {
  const add = typeof hooks.add === "function" ? hooks.add : (row) => row;
  const assertAlive = typeof hooks.assertAlive === "function" ? hooks.assertAlive : () => {};
  const out = {};
  // Each table is read, mapped and counted in one step: a shared byte/record
  // budget stops the read before later tables are materialized, instead of
  // reading the whole store and only then counting it.
  const collectIter = (name, sql, mapRow) => {
    assertAlive(name);
    const rows = [];
    // StatementSync.iterate() streams rows, so `add` (which enforces the shared
    // budget) runs while reading — not after the whole table was materialized.
    for (const row of db.prepare(sql).iterate()) {
      rows.push(add(mapRow(row)));
    }
    out[name] = rows;
  };
  const readData = (sql) =>
    db
      .prepare(sql)
      .all()
      .map((row) => (row.data ? JSON.parse(row.data) : null))
      .filter(Boolean);
  collectIter("apis", "SELECT * FROM apis", (row) => {
    const data = row.data ? JSON.parse(row.data) : {};
    return {
      id: row.id,
      name: row.name,
      ownerTeam: row.owner_team,
      activeReleaseNo: row.active_release_no,
      updatedAt: row.updated_at,
      ...data
    };
  });
  collectIter("candidates", "SELECT data FROM candidates", (row) => (row.data ? JSON.parse(row.data) : null));
  collectIter("approvals", "SELECT data FROM approvals", (row) => (row.data ? JSON.parse(row.data) : null));
  collectIter("releases", "SELECT data FROM releases", (row) => (row.data ? JSON.parse(row.data) : null));
  collectIter("activations", "SELECT * FROM activations", (row) => ({
    id: row.id,
    apiId: row.api_id,
    fromReleaseNo: row.from_release_no,
    toReleaseNo: row.to_release_no,
    kind: row.kind,
    environment: row.environment || "prod",
    actor: row.actor,
    at: row.at
  }));
  collectIter("consumers", "SELECT * FROM consumers", (row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    team: row.team,
    responsiblePerson: row.responsible_person,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  }));
  collectIter("credentials", "SELECT * FROM credentials", (row) => ({
    id: row.id,
    consumerId: row.consumer_id,
    name: row.name,
    tokenHash: row.token_hash,
    tokenPrefix: row.token_prefix,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  }));
  collectIter("bindings", "SELECT * FROM bindings", (row) => ({
    id: row.id,
    consumerId: row.consumer_id,
    apiId: row.api_id,
    environment: row.environment,
    allowedFields: row.allowed_fields ? JSON.parse(row.allowed_fields) : [],
    rateLimitPerMin: row.rate_limit_per_min,
    expiresAt: row.expires_at,
    approvedBy: row.approved_by,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  }));
  collectIter("invocations", "SELECT * FROM invocations", (row) => ({
    id: row.id,
    traceId: row.trace_id,
    consumerId: row.consumer_id,
    bindingId: row.binding_id,
    apiId: row.api_id,
    releaseNo: row.release_no,
    environment: row.environment || "prod",
    channel: row.channel,
    paramHash: row.param_hash,
    fieldsReturned: row.fields_returned ? JSON.parse(row.fields_returned) : [],
    rowCount: row.row_count,
    truncated: Boolean(row.truncated),
    outcome: row.outcome,
    durationMs: row.duration_ms,
    requestId: row.request_id,
    at: row.at
  }));
  collectIter("datasources", "SELECT * FROM datasources", (row) => ({
    id: row.id,
    name: row.name,
    dialect: row.dialect,
    status: row.status,
    environment: row.environment || "prod",
    connectionEnc: row.connection_enc,
    createdAt: row.created_at
  }));
  collectIter("accounts", "SELECT * FROM accounts", (row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind === "service" ? "service" : "person",
    roles: row.roles ? JSON.parse(row.roles) : [],
    team: row.team,
    status: row.status || "active",
    createdAt: row.created_at
  }));
  collectIter("authorTokens", "SELECT * FROM author_tokens", (row) => ({
    id: row.id,
    tokenHash: row.token_hash,
    accountId: row.account_id,
    roles: row.roles ? JSON.parse(row.roles) : [],
    team: row.team,
    scope: row.scope,
    tokenKind: row.token_kind || null,
    ipAllowlist: row.ip_allowlist ? JSON.parse(row.ip_allowlist) : [],
    name: row.name,
    tokenPrefix: row.token_prefix,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  }));
  collectIter("auditEvents", "SELECT * FROM audit_events", (row) => ({
    id: row.id,
    traceId: row.trace_id,
    actorId: row.actor_id,
    actorRoles: row.actor_roles ? JSON.parse(row.actor_roles) : [],
    actorTeam: row.actor_team,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    summary: row.summary,
    details: row.details ? JSON.parse(row.details) : {},
    at: row.at
  }));
  return out;
}

/**
 * Inserts a validated snapshot into an EMPTY SQLite store, in one transaction.
 * Every row re-checks the caller's total deadline, so an expired budget aborts
 * before COMMIT and the transaction rolls back instead of publishing a
 * partially-filled target.
 */
function insertSnapshotRows(db, snapshot, deadline) {
  const insert = (sql, params) => {
    if (deadline) deadline.assertAlive("insert");
    return db.prepare(sql).run(...params);
  };
  const json = (value) => JSON.stringify(value === undefined ? null : value);
  for (const item of snapshot.collections.apis) {
    const { id, name, ownerTeam, activeReleaseNo, updatedAt, ...rest } = item;
    insert("INSERT INTO apis (id, name, owner_team, active_release_no, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)", [
      id,
      name || id,
      ownerTeam || "default",
      activeReleaseNo ?? null,
      updatedAt || null,
      JSON.stringify(rest)
    ]);
  }
  for (const item of snapshot.collections.candidates) {
    insert(
      "INSERT INTO candidates (id, api_id, definition_hash, state, base_release_no, proposed_by, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [item.id, item.apiId, item.definitionHash, item.state, item.baseReleaseNo ?? null, item.proposedBy ?? null, item.createdAt ?? null, json(item)]
    );
  }
  for (const item of snapshot.collections.approvals) {
    insert(
      "INSERT INTO approvals (id, candidate_id, definition_hash, reviewer, role, decision, comment, at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id,
        item.candidateId,
        item.definitionHash ?? null,
        item.reviewer ?? null,
        item.role ?? null,
        item.decision ?? null,
        item.comment ?? "",
        item.at ?? null,
        json(item)
      ]
    );
  }
  for (const item of snapshot.collections.releases) {
    insert(
      "INSERT INTO releases (api_id, release_no, candidate_id, definition_hash, activated_by, activated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        item.apiId,
        item.releaseNo,
        item.candidateId ?? null,
        item.definitionHash ?? null,
        item.activatedBy ?? "unknown",
        item.activatedAt ?? null,
        json(item)
      ]
    );
  }
  for (const item of snapshot.collections.activations) {
    insert(
      "INSERT INTO activations (id, api_id, from_release_no, to_release_no, kind, environment, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id,
        item.apiId,
        item.fromReleaseNo ?? null,
        item.toReleaseNo ?? null,
        item.kind ?? "publish",
        item.environment ?? "prod",
        item.actor ?? "unknown",
        item.at ?? null
      ]
    );
  }
  for (const item of snapshot.collections.consumers) {
    insert(
      "INSERT INTO consumers (id, name, kind, team, responsible_person, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [item.id, item.name, item.kind ?? "system", item.team ?? null, item.responsiblePerson ?? null, item.revokedAt ?? null, item.createdAt ?? null]
    );
  }
  for (const item of snapshot.collections.credentials) {
    insert(
      "INSERT INTO credentials (id, consumer_id, name, token_hash, token_prefix, expires_at, last_used_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id,
        item.consumerId ?? null,
        item.name ?? null,
        item.tokenHash ?? null,
        item.tokenPrefix ?? null,
        item.expiresAt ?? null,
        item.lastUsedAt ?? null,
        item.revokedAt ?? null,
        item.createdAt ?? null
      ]
    );
  }
  for (const item of snapshot.collections.bindings) {
    insert(
      "INSERT INTO bindings (id, consumer_id, api_id, environment, allowed_fields, rate_limit_per_min, expires_at, approved_by, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id,
        item.consumerId,
        item.apiId,
        item.environment ?? "prod",
        JSON.stringify(item.allowedFields || []),
        item.rateLimitPerMin ?? 100,
        item.expiresAt ?? null,
        item.approvedBy ?? null,
        item.revokedAt ?? null,
        item.createdAt ?? null
      ]
    );
  }
  for (const item of snapshot.collections.invocations) {
    insert(
      "INSERT INTO invocations (id, trace_id, consumer_id, binding_id, api_id, release_no, environment, channel, param_hash, fields_returned, row_count, truncated, outcome, duration_ms, request_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id,
        item.traceId ?? null,
        item.consumerId ?? null,
        item.bindingId ?? null,
        item.apiId ?? null,
        item.releaseNo ?? null,
        item.environment ?? "prod",
        item.channel ?? "http",
        item.paramHash ?? "none",
        JSON.stringify(item.fieldsReturned || []),
        item.rowCount ?? 0,
        item.truncated ? 1 : 0,
        item.outcome ?? "OK",
        item.durationMs ?? 0,
        item.requestId ?? null,
        item.at ?? null
      ]
    );
  }
  for (const item of snapshot.collections.datasources) {
    insert("INSERT INTO datasources (id, name, dialect, status, environment, connection_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      item.id,
      item.name ?? item.id,
      item.dialect ?? "postgresql",
      item.status ?? "connected",
      item.environment ?? "prod",
      item.connectionEnc ?? null,
      item.createdAt ?? null
    ]);
  }
  for (const item of snapshot.collections.accounts) {
    insert("INSERT INTO accounts (id, name, kind, roles, team, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      item.id,
      item.name ?? item.id,
      item.kind === "service" ? "service" : "person",
      JSON.stringify(item.roles || []),
      item.team ?? "default",
      item.status ?? "active",
      item.createdAt ?? null
    ]);
  }
  for (const item of snapshot.collections.authorTokens) {
    insert(
      "INSERT INTO author_tokens (id, token_hash, account_id, roles, team, scope, token_kind, ip_allowlist, name, token_prefix, last_used_at, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id ?? null,
        item.tokenHash,
        item.accountId,
        JSON.stringify(item.roles || []),
        item.team ?? "default",
        item.scope ?? "author",
        item.tokenKind ?? null,
        JSON.stringify(item.ipAllowlist || []),
        item.name ?? "author-token",
        item.tokenPrefix ?? null,
        item.lastUsedAt ?? null,
        item.expiresAt ?? null,
        item.revokedAt ?? null,
        item.createdAt ?? null
      ]
    );
  }
  for (const item of snapshot.collections.auditEvents) {
    insert(
      "INSERT INTO audit_events (id, trace_id, actor_id, actor_roles, actor_team, action, target_type, target_id, summary, details, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        item.id,
        item.traceId ?? null,
        item.actorId ?? null,
        JSON.stringify(item.actorRoles || []),
        item.actorTeam ?? null,
        item.action ?? "UNKNOWN",
        item.targetType ?? null,
        item.targetId ?? null,
        item.summary ?? "",
        typeof item.details === "object" ? JSON.stringify(item.details) : String(item.details ?? ""),
        item.at ?? null
      ]
    );
  }
}

/**
 * Read-only SQLite export (review-75 §6): opens the file with `readOnly: true`,
 * verifies the recorded schema WITHOUT upgrading or writing WAL, reads every
 * collection in one read transaction, and returns the in-memory snapshot object
 * only (no files, no stdout). The caller can hash the source before/after.
 *
 * review-126: this is a public entry, so the budgets are strict here, not
 * defaulted with `??`. Illegal/unknown options are refused BEFORE the source is
 * opened; the shared record/byte counter and the single total deadline run
 * inside `readAllCollections`, so the whole read is bounded while it happens
 * instead of being counted afterwards.
 */
function exportSqliteSnapshotReadOnly(filePath, options = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw snapshotError("filePath is required for a read-only SQLite export");
  }
  // Strict capture + normalisation first: null / 0 / non-integer / Infinity /
  // above-hard-limit values and any unknown key are refused before the source
  // file is touched.
  const readOptionsValue = readOptions(options, EXPORT_OPTION_KEYS, "read-only SQLite export options");
  const budgets = normalizeBudgets(readOptionsValue);
  const deadline = createSnapshotDeadline(budgets.totalTimeoutMs, "read-only SQLite export");
  deadline.assertAlive("open");
  const counter = createExportCounter(budgets, deadline);
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    // Belt and braces: even a bug in this helper cannot write to the source.
    try {
      database.exec("PRAGMA query_only = ON");
    } catch {
      /* the option is not universally available */
    }
    // A read-only connection still must not wait forever on a writer holding an
    // exclusive lock: the internal busy wait is derived from the remaining total
    // budget (a small margin keeps it strictly inside the caller budget).
    // `deadline.remaining()` is a monotonic float, but SQLite stores
    // busy_timeout as whole milliseconds and truncates on the way in, so the
    // derived value is floored to an integer first: that tightens the wait
    // (never widens it) and lets the read-back compare the exact value SQLite
    // applied. The applied value is read back, so a connection that could not
    // hold this bound fails explicitly instead of pretending its wait is bounded.
    const busyBudget = Math.max(1, Math.min(5000, Math.floor(deadline.remaining() - 20)));
    try {
      database.exec(`PRAGMA busy_timeout = ${busyBudget}`);
    } catch (error) {
      throw snapshotError(
        `read-only SQLite export could not bound its lock wait: busy_timeout ${busyBudget} ms was rejected (${
          error && error.message ? error.message : "unknown error"
        })`
      );
    }
    const busyRow = database.prepare("PRAGMA busy_timeout").get();
    const busyApplied = busyRow ? Number(Object.values(busyRow)[0]) : NaN;
    if (busyApplied !== busyBudget) {
      throw snapshotError(
        `read-only SQLite export could not bound its lock wait: busy_timeout ${busyBudget} ms was not applied (read back ${
          Number.isFinite(busyApplied) ? busyApplied : "unknown"
        })`
      );
    }
    deadline.assertAlive("open");
    let inTransaction = false;
    try {
      database.exec("BEGIN");
      inTransaction = true;
      // The schema version is verified inside the SAME read transaction that
      // reads the rows: the version and the row set are one consistent view, so
      // a concurrent migration can never pair a checked version with different
      // data.
      const versionRow = database.prepare("PRAGMA user_version").get();
      const version = versionRow ? Number(Object.values(versionRow)[0]) : 0;
      if (version !== CURRENT_SCHEMA_VERSION) {
        throw snapshotError(`sqlite schema version ${version} is not supported by this build`);
      }
      deadline.assertAlive("schema");
      // One shared record/byte counter and one total deadline are applied while
      // the rows stream in: an over-budget read stops immediately and never
      // returns a snapshot.
      const collections = readAllCollections(database, {
        add: (row) => counter.add(row),
        assertAlive: (phase) => deadline.assertAlive(phase || "read")
      });
      for (const name of COLLECTIONS) {
        if (!Array.isArray(collections[name])) {
          throw snapshotError(`snapshot export did not read collection '${name}'`);
        }
      }
      // An expired budget must roll the read back, not publish a truncated
      // snapshot; the check is the same total deadline used while reading.
      deadline.assertAlive("commit");
      database.exec("COMMIT");
      inTransaction = false;
      return { snapshotVersion: SNAPSHOT_VERSION, exportedAt: new Date().toISOString(), collections };
    } catch (error) {
      if (inTransaction) {
        try {
          database.exec("ROLLBACK");
        } catch {
          /* read-only transaction */
        }
      }
      // A genuine lock/busy failure is a bounded-wait timeout; every other
      // failure (schema version, record/byte budget, malformed row) is kept
      // as-is instead of being mislabelled a timeout.
      if (error && !error.timedOut) {
        if (error.code === "SQLITE_BUSY" || /database is locked/i.test(String(error.message || ""))) {
          throw deadline.lockError("lock");
        }
      }
      throw error;
    }
  } finally {
    database.close();
  }
}

function createSqliteStore(dbPath = ":memory:", options = {}) {
  const db = new DatabaseSync(dbPath);
  // A caller may inject a versioned provider; otherwise the single-key secret
  // box is used.
  const secretBox =
    options.crypto ||
    createSecretBox({
      secretKey: options.secretKey,
      devInsecure: options.devInsecure,
      nodeEnv: options.nodeEnv
    });
  // Tamper-evident chain over the stored audit rows (review-07 §2, ADR-0033).
  const auditKeySource =
    options.auditKeyMaterial !== undefined
      ? options.auditKeyMaterial
      : typeof secretBox.getSecretKey === "function"
        ? secretBox.getSecretKey()
        : null;
  const auditChain = auditKeySource === null ? null : createAuditStoreChain({ hmacKey: deriveAuditChainKey(auditKeySource) });

  // Configure pragmas per ADR-0025 & Review N8
  if (dbPath !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
    } catch {}
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  // Migration & schema version check
  const userVersionRow = db.prepare("PRAGMA user_version").get();
  const currentDbVersion = userVersionRow ? Number(Object.values(userVersionRow)[0]) : 0;
  if (currentDbVersion > CURRENT_SCHEMA_VERSION) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Database schema version (${currentDbVersion}) is higher than supported code version (${CURRENT_SCHEMA_VERSION})`
    );
  }

  // Apply every pending, ordered migration. Each step is transactional and a
  // failure refuses to open the store rather than leaving a half-migrated file.
  applySqliteMigrations(db, currentDbVersion);

  let routeVersion = 0;

  function toSqliteNumber(value) {
    if (value === undefined || value === null || value === "") return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  async function withSqliteWriteTx(fn) {
    const ctx = activeContext();
    if (ctx && ctx.inTransaction) return fn();
    db.exec("BEGIN IMMEDIATE;");
    if (ctx) ctx.inTransaction = true;
    let committed = false;
    try {
      const result = await fn();
      db.exec("COMMIT;");
      committed = true;
      return result;
    } finally {
      if (ctx) ctx.inTransaction = false;
      if (!committed) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          /* the transaction is already gone */
        }
      }
    }
  }

  const sqlRepositories = createSqlRepositories({
    query: async (sql, params = []) => db.prepare(sql).all(...params),
    execute: async (sql, params = []) => Number(db.prepare(sql).run(...params).changes || 0),
    ph: () => "?",
    table: (name) => name,
    toIso: (value) => (value === null || value === undefined ? null : String(value)),
    toNum: toSqliteNumber,
    boolIn: (value) => (value ? 1 : 0),
    jsonOut: (value, fallback) => (typeof value === "string" && value.length > 0 ? JSON.parse(value) : value ?? fallback),
    snapshot: (value) => value,
    secretBox,
    auditChain,
    withWriteTx: withSqliteWriteTx,
    withAuditTx: (fn) => fn(),
    strictReleaseGuard: false,
    resolveAuditLimit: listLimit,
    onRouteChange: () => {
      routeVersion += 1;
    }
  });

  const store = {
    kind: "sqlite",
    db,
    auditChain,
    getRouteVersion() {
      return routeVersion;
    },
    /** Key-ring facts only: versions, the active version and where the material
     *  came from — never key material. */
    describeKeys() {
      const ring = secretBox.keyRing || null;
      return {
        configured: Boolean(ring),
        activeVersion: ring ? ring.activeVersion : null,
        versions: ring ? ring.versions() : [],
        legacyVersion: ring ? ring.legacyVersion || null : null,
        source: secretBox.keySource || null
      };
    },
    schemaVersion: CURRENT_SCHEMA_VERSION,
    isMigrated() {
      try {
        const row = db.prepare("PRAGMA user_version").get();
        const v = row ? Number(Object.values(row)[0]) : 0;
        return v === CURRENT_SCHEMA_VERSION;
      } catch {
        return false;
      }
    },

    close() {
      db.close();
    },

    ...sqlRepositories
  };

  // All store access shares one synchronous SQLite connection. Calls are
  // serialized behind a single queue so an open transaction can never be
  // interleaved with another request's statements.
  const asyncLocal = new AsyncLocalStorage();
  let tail = Promise.resolve();
  let pendingOps = 0;
  let closed = false;

  function enqueue(fn) {
    pendingOps++;
    const run = tail.then(fn, fn);
    tail = run.then(
      () => {
        pendingOps--;
      },
      () => {
        pendingOps--;
      }
    );
    return run;
  }

  /**
   * Queue wait is itself bounded by the caller's total budget; the queued work
   * re-checks the same deadline when it is finally dequeued, so a stuck
   * predecessor cannot stall the caller forever and then commit behind it.
   */
  function enqueueBounded(fn, deadline, phase) {
    const run = enqueue(fn);
    return deadline ? raceDeadline(run, deadline, phase || "queue") : run;
  }

  function activeContext() {
    const ctx = asyncLocal.getStore();
    return ctx && !ctx.finished ? ctx : null;
  }

  function runLocked(fn) {
    if (activeContext()) return fn();
    return enqueue(async () => {
      const ctx = { finished: false, inTransaction: false };
      try {
        return await asyncLocal.run(ctx, () => fn());
      } finally {
        ctx.finished = true;
      }
    });
  }

  // Person sessions and one-time login-flow records (review-05 §2). They share
  // the store's single connection and queue, so a compare-and-set, a one-time
  // consume or a bounded capacity reservation is serialized with every other
  // store write on this process.
  const sqlSessionNamespaces = createSqlSessionNamespaces({
    tx: (fn) => store.transaction(fn),
    query: async (sql, params) => db.prepare(sql).all(...params),
    ph: () => "?",
    jsonParam: () => "?",
    clock: SQLITE_CLOCK_MS,
    clockText: SQLITE_CLOCK_TEXT,
    parseJson: (value) => (typeof value === "string" ? JSON.parse(value) : value),
    table: (name) => name
  });
  store.sessions = sqlSessionNamespaces.sessions;
  store.oneTime = sqlSessionNamespaces.oneTime;
  store.notifications = createSqlOutbox({
    query: async (sql, params) => db.prepare(sql).all(...params),
    ph: () => "?",
    parseJson: (value) => (typeof value === "string" ? JSON.parse(value) : value),
    table: (name) => name
  });

  const STORE_NAMESPACES = [
    "apis",
    "candidates",
    "approvals",
    "releases",
    "activations",
    "consumers",
    "credentials",
    "bindings",
    "invocations",
    "datasources",
    "datasourceKeyVersions",
    "accounts",
    "authorTokens",
    "auditEvents",
    "meta",
    "sessions",
    "oneTime",
    "notifications"
  ];
  for (const namespace of STORE_NAMESPACES) {
    const target = store[namespace];
    for (const methodName of Object.keys(target)) {
      const original = target[methodName];
      if (typeof original !== "function") continue;
      target[methodName] = function wrapped(...args) {
        // Snapshot caller-owned arguments now, before the call is queued.
        const snapshot = snapshotWriteArgs(methodName, args);
        return runLocked(() => original.apply(target, snapshot));
      };
    }
  }

  const rawClose = store.close.bind(store);
  store.close = function close() {
    if (closed) return undefined;
    closed = true;
    // Preserve the previous synchronous close() contract for callers that are
    // not inside (or waiting on) any queued operation.
    if (pendingOps === 0 && !activeContext()) {
      rawClose();
      return undefined;
    }
    return runLocked(() => rawClose());
  };

  store.transaction = async function transaction(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("store.transaction(fn) requires a function");
    }
    if (activeContext()) return fn();
    return enqueue(async () => {
      const ctx = { finished: false, inTransaction: true };
      try {
        return await asyncLocal.run(ctx, async () => {
          db.exec("BEGIN IMMEDIATE");
          let didCommit = false;
          try {
            const result = await fn();
            db.exec("COMMIT");
            didCommit = true;
            return result;
          } finally {
            if (!didCommit) {
              try {
                db.exec("ROLLBACK");
              } catch {}
            }
          }
        });
      } finally {
        ctx.finished = true;
      }
    });
  };

  const SQLITE_TABLES = [
    "apis",
    "candidates",
    "approvals",
    "releases",
    "activations",
    "consumers",
    "credentials",
    "bindings",
    "invocations",
    "datasources",
    "accounts",
    "author_tokens",
    "audit_events"
  ];

  /** Consistent point-in-time export in one read transaction (never list()). */
  store.exportSnapshot = function exportSnapshot(exportOptions = {}) {
    const options = readOptions(exportOptions, EXPORT_OPTION_KEYS, "snapshot export options");
    // Strict normalisation at the real entry: null / Infinity / unsafe values
    // and values above the hard limit are refused, never defaulted.
    const budgets = normalizeBudgets(options);
    const deadline = createSnapshotDeadline(budgets.totalTimeoutMs, "snapshot export");
    const counter = createExportCounter(budgets, deadline);
    return enqueueBounded(async () => {
      deadline.assertAlive("queue");
      // The lock wait must obey the caller's total budget, not the store's 5s
      // busy_timeout: a 200ms export may not block for five seconds on a writer.
      // A small margin keeps the internal lock wait strictly tighter than the
      // caller-facing budget, so a queued caller can never observe a timeout
      // while this operation still goes on to commit.
      const busyBudget = Math.max(1, Math.min(5000, deadline.remaining() - 20));
      db.exec(`PRAGMA busy_timeout = ${busyBudget}`);
      try {
        db.exec("BEGIN");
        // Read and count one table at a time against the same shared budget.
        const collections = readAllCollections(db, {
          add: (row) => counter.add(row),
          assertAlive: (phase) => deadline.assertAlive(phase || "read")
        });
        for (const name of COLLECTIONS) {
          if (!Array.isArray(collections[name])) {
            throw snapshotError(`snapshot export did not read collection '${name}'`);
          }
        }
        // The deadline is checked directly before COMMIT: an expired budget must
        // roll the read transaction back, not publish a truncated snapshot.
        deadline.assertAlive("commit");
        db.exec("COMMIT");
        return { snapshotVersion: SNAPSHOT_VERSION, exportedAt: new Date().toISOString(), collections };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* the transaction may already be closed */
        }
        if (error && !error.timedOut) {
          if (error.code === "SQLITE_BUSY" || /database is locked/i.test(String(error.message || ""))) {
            throw deadline.lockError("lock");
          }
          if (deadline.remaining() <= 0) throw deadline.expiredError("lock");
        }
        throw error;
      } finally {
        db.exec("PRAGMA busy_timeout = 5000");
      }
    }, deadline, "queue");
  };

  /** Atomic import into an empty target; the empty condition cannot be bypassed. */
  store.importSnapshot = async function importSnapshot(snapshot, importOptions = {}) {
    const prepared = prepareSnapshotInput(snapshot, importOptions, IMPORT_OPTION_KEYS, "snapshot import");
    const options = prepared.options;
    assertEmptyImportAllowed(options);
    assertNoCryptoOverride(options);
    // The target key is always this store instance's key.
    const targetCrypto = secretBox;
    if (options.reencrypt) reencryptConnections(prepared.collections, options.sourceCrypto, targetCrypto);
    else assertSnapshotCiphertexts(prepared.collections, targetCrypto);
    const payload = prepared.snapshot;
    const deadline = prepared.deadline;
    return enqueueBounded(async () => {
      deadline.assertAlive("queue");
      const busyBudget = Math.max(1, Math.min(5000, deadline.remaining() - 20));
      db.exec(`PRAGMA busy_timeout = ${busyBudget}`);
      try {
        db.exec("BEGIN IMMEDIATE");
        for (const table of SQLITE_TABLES) {
          deadline.assertAlive("empty-check");
          const row = db.prepare(`SELECT count(*) AS total FROM ${table}`).get();
          if (Number(row.total) > 0) {
            const error = snapshotError("target is not empty; snapshot import requires an empty target");
            error.emptyTargetRequired = true;
            throw error;
          }
        }
        insertSnapshotRows(db, payload, deadline);
        deadline.assertAlive("commit");
        db.exec("COMMIT");
        routeVersion += 1;
        return { imported: countSnapshotRecords(payload) };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* transaction may already be closed */
        }
        if (error && !error.timedOut) {
          if (error.code === "SQLITE_BUSY" || /database is locked/i.test(String(error.message || ""))) {
            throw deadline.lockError("lock");
          }
          if (deadline.remaining() <= 0) throw deadline.expiredError("lock");
        }
        throw error;
      } finally {
        db.exec("PRAGMA busy_timeout = 5000");
      }
    }, deadline, "queue");
  };

  return store;
}

module.exports = { createSqliteStore, exportSqliteSnapshotReadOnly };
