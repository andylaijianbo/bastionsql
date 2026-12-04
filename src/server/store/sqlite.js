const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { AsyncLocalStorage } = require("node:async_hooks");
const { encryptSecret, decryptSecret, createSecretBox } = require("./crypto");
const { snapshotWriteArgs } = require("./clone");
const { createSqlSessionNamespaces } = require("./sql-session");
const { createSqlOutbox } = require("./sql-outbox");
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

  // Store-local metadata helpers (identity links, the audit retention
  // boundary). Bounded, JSON-encoded, and never part of the portable snapshot.
  const META_MAX_BYTES = 64 * 1024;
  function readMetaValue(key) {
    const row = db.prepare("SELECT value FROM store_meta WHERE key = ?").get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      throw new KernelError(CODES.SQLAPI_STATE_CORRUPT, `store metadata '${key}' is not valid JSON`);
    }
  }
  function writeMetaValue(key, value) {
    const encoded = JSON.stringify(value === undefined ? null : value);
    if (Buffer.byteLength(encoded, "utf8") > META_MAX_BYTES) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `store metadata '${key}' exceeds the ${META_MAX_BYTES}-byte limit`);
    }
    db.prepare(
      `INSERT INTO store_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(key, encoded, new Date().toISOString());
  }

  /**
   * Run `fn` inside its own write transaction, or reuse the caller's when one
   * is already open (a coordinated retention purge runs inside the store's
   * fenced task transaction, so it must not open a second one).
   */
  function withImmediateTransaction(fn) {
    if (activeContext()) return fn();
    db.exec("BEGIN IMMEDIATE;");
    let committed = false;
    try {
      const result = fn();
      db.exec("COMMIT;");
      committed = true;
      return result;
    } finally {
      if (!committed) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          /* the transaction is already gone */
        }
      }
    }
  }

  const store = {
    kind: "sqlite",
    db,
    auditChain,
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

    apis: {
      async get(id) {
        const row = db.prepare("SELECT * FROM apis WHERE id = ?").get(id);
        if (!row) return null;
        const data = row.data ? JSON.parse(row.data) : {};
        return {
          id: row.id,
          name: row.name,
          ownerTeam: row.owner_team,
          activeReleaseNo: row.active_release_no,
          updatedAt: row.updated_at,
          ...data
        };
      },
      async upsert(api) {
        const existing = await this.get(api.id);
        const merged = { ...(existing || {}), ...api, updatedAt: new Date().toISOString() };
        const { id, name, ownerTeam, activeReleaseNo, updatedAt, ...rest } = merged;
        db.prepare(
          `INSERT INTO apis (id, name, owner_team, active_release_no, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             owner_team = excluded.owner_team,
             active_release_no = excluded.active_release_no,
             updated_at = excluded.updated_at,
             data = excluded.data`
        ).run(
          id,
          name || id,
          ownerTeam || "default",
          activeReleaseNo !== undefined ? activeReleaseNo : (existing?.activeReleaseNo ?? null),
          updatedAt,
          JSON.stringify(rest)
        );
        return merged;
      },
      async list() {
        const rows = db.prepare("SELECT * FROM apis ORDER BY id ASC").all();
        return rows.map((row) => {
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
      }
    },

    candidates: {
      async create(candidate) {
        const id = candidate.id || `cand_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...candidate, id, createdAt: candidate.createdAt || new Date().toISOString() };
        db.prepare(
          `INSERT INTO candidates (id, api_id, definition_hash, state, base_release_no, proposed_by, created_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.apiId,
          item.definitionHash,
          item.state,
          item.baseReleaseNo !== undefined ? item.baseReleaseNo : null,
          item.proposedBy || null,
          item.createdAt,
          JSON.stringify(item)
        );
        return item;
      },
      async get(id) {
        const row = db.prepare("SELECT data FROM candidates WHERE id = ?").get(id);
        return row ? JSON.parse(row.data) : null;
      },
      async update(id, patch) {
        const item = await this.get(id);
        if (!item) return null;
        const clean = { ...patch };
        delete clean.id;
        const updated = { ...item, ...clean, id };
        db.prepare(
          `UPDATE candidates SET
             definition_hash = ?,
             state = ?,
             base_release_no = ?,
             data = ?
           WHERE id = ?`
        ).run(
          updated.definitionHash,
          updated.state,
          updated.baseReleaseNo !== undefined ? updated.baseReleaseNo : null,
          JSON.stringify(updated),
          id
        );
        return updated;
      },
      async list(filter = {}) {
        let query = "SELECT data FROM candidates WHERE 1=1";
        const params = [];
        if (filter.apiId) {
          query += " AND api_id = ?";
          params.push(filter.apiId);
        }
        if (filter.state) {
          query += " AND state = ?";
          params.push(filter.state);
        }
        query += " ORDER BY created_at ASC, id ASC";
        const rows = db.prepare(query).all(...params);
        return rows.map((r) => JSON.parse(r.data));
      },
      async findOpenByHash(apiId, hash) {
        const rows = db
          .prepare(
            `SELECT data FROM candidates
             WHERE api_id = ? AND definition_hash = ? AND state IN ('Proposed', 'Ready', 'AwaitingApproval')`
          )
          .all(apiId, hash);
        return rows.length > 0 ? JSON.parse(rows[0].data) : null;
      }
    },

    approvals: {
      async create(app) {
        const id = app.id || `appr_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...app, id, at: app.at || new Date().toISOString() };
        db.prepare(
          `INSERT INTO approvals (id, candidate_id, definition_hash, reviewer, role, decision, comment, at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.candidateId,
          item.definitionHash,
          item.reviewer,
          item.role,
          item.decision,
          item.comment || "",
          item.at,
          JSON.stringify(item)
        );
        return item;
      },
      async listForCandidate(candidateId) {
        const rows = db.prepare("SELECT data FROM approvals WHERE candidate_id = ?").all(candidateId);
        return rows.map((r) => JSON.parse(r.data));
      }
    },

    releases: {
      async create(rel) {
        const existing = await this.get(rel.apiId, rel.releaseNo);
        if (existing) {
          throw new Error(`Release ${rel.releaseNo} already exists for '${rel.apiId}' - releases are append-only`);
        }
        db.prepare(
          `INSERT INTO releases (api_id, release_no, candidate_id, definition_hash, activated_by, activated_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          rel.apiId,
          rel.releaseNo,
          rel.candidateId || null,
          rel.definitionHash || null,
          rel.activatedBy || "unknown",
          rel.activatedAt || new Date().toISOString(),
          JSON.stringify(rel)
        );
        return rel;
      },
      async get(apiId, releaseNo) {
        const row = db.prepare("SELECT data FROM releases WHERE api_id = ? AND release_no = ?").get(apiId, releaseNo);
        return row ? JSON.parse(row.data) : null;
      },
      /** Active release for one API and one environment (review-06 §1). */
      async getActive(apiId, environment = "prod") {
        const row = db.prepare("SELECT active_release_no, data FROM apis WHERE id = ?").get(apiId);
        if (!row) return null;
        const data = row.data ? JSON.parse(row.data) : {};
        const pointers = data.activeReleases && typeof data.activeReleases === "object" ? data.activeReleases : null;
        let releaseNo = pointers && pointers[environment] !== undefined ? pointers[environment] : null;
        if (releaseNo === null || releaseNo === undefined) {
          if (environment !== "prod") return null;
          releaseNo = row.active_release_no;
        }
        if (releaseNo === null || releaseNo === undefined) return null;
        return this.get(apiId, releaseNo);
      },
      async list(apiId) {
        const rows = db.prepare("SELECT data FROM releases WHERE api_id = ? ORDER BY release_no ASC").all(apiId);
        return rows.map((r) => JSON.parse(r.data));
      }
    },

    activations: {
      async create(act) {
        const id = act.id || `act_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...act, id, at: act.at || new Date().toISOString() };
        db.prepare(
          `INSERT INTO activations (id, api_id, from_release_no, to_release_no, kind, environment, actor, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.apiId,
          item.fromReleaseNo !== undefined ? item.fromReleaseNo : null,
          item.toReleaseNo !== undefined ? item.toReleaseNo : null,
          item.kind || "publish",
          item.environment || "prod",
          item.actor || "unknown",
          item.at
        );
        return item;
      },
      async list(apiId) {
        const rows = db.prepare("SELECT * FROM activations WHERE api_id = ? ORDER BY at ASC").all(apiId);
        return rows.map((r) => ({
          id: r.id,
          apiId: r.api_id,
          fromReleaseNo: r.from_release_no,
          toReleaseNo: r.to_release_no,
          kind: r.kind,
          environment: r.environment || "prod",
          actor: r.actor,
          at: r.at
        }));
      }
    },

    consumers: {
      async create(consumer) {
        const id = consumer.id || `cons_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...consumer, id, createdAt: new Date().toISOString() };
        db.prepare(
          `INSERT INTO consumers (id, name, kind, team, responsible_person, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.name,
          item.kind || "system",
          item.team || null,
          item.responsiblePerson || null,
          item.revokedAt || null,
          item.createdAt
        );
        return item;
      },
      async get(id) {
        const row = db.prepare("SELECT * FROM consumers WHERE id = ?").get(id);
        if (!row) return null;
        return {
          id: row.id,
          name: row.name,
          kind: row.kind,
          team: row.team,
          responsiblePerson: row.responsible_person,
          revokedAt: row.revoked_at,
          createdAt: row.created_at
        };
      },
      async list() {
        const rows = db.prepare("SELECT * FROM consumers").all();
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          kind: r.kind,
          team: r.team,
          responsiblePerson: r.responsible_person,
          revokedAt: r.revoked_at,
          createdAt: r.created_at
        }));
      },
      async update(id, patch) {
        const item = await this.get(id);
        if (!item) return null;
        const updated = { ...item, ...patch };
        db.prepare(
          `UPDATE consumers SET
             name = ?,
             kind = ?,
             team = ?,
             responsible_person = ?,
             revoked_at = ?
           WHERE id = ?`
        ).run(
          updated.name,
          updated.kind,
          updated.team,
          updated.responsiblePerson,
          updated.revokedAt,
          id
        );
        return updated;
      }
    },

    credentials: {
      async create(cred) {
        const id = cred.id || `cred_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...cred, id, createdAt: new Date().toISOString() };
        db.prepare(
          `INSERT INTO credentials (id, consumer_id, name, token_hash, token_prefix, expires_at, last_used_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.consumerId || null,
          item.name || null,
          item.tokenHash || null,
          item.tokenPrefix || null,
          item.expiresAt || null,
          item.lastUsedAt || null,
          item.revokedAt || null,
          item.createdAt
        );
        return item;
      },
      async getByHash(tokenHash) {
        const row = db.prepare("SELECT * FROM credentials WHERE token_hash = ? AND revoked_at IS NULL").get(tokenHash);
        if (!row) return null;
        return {
          id: row.id,
          consumerId: row.consumer_id,
          name: row.name,
          tokenHash: row.token_hash,
          tokenPrefix: row.token_prefix,
          expiresAt: row.expires_at,
          lastUsedAt: row.last_used_at,
          revokedAt: row.revoked_at,
          createdAt: row.created_at
        };
      },
      async listForConsumer(consumerId) {
        const rows = db.prepare("SELECT * FROM credentials WHERE consumer_id = ?").all(consumerId);
        return rows.map((r) => ({
          id: r.id,
          consumerId: r.consumer_id,
          name: r.name,
          tokenHash: r.token_hash,
          tokenPrefix: r.token_prefix,
          expiresAt: r.expires_at,
          lastUsedAt: r.last_used_at,
          revokedAt: r.revoked_at,
          createdAt: r.created_at
        }));
      },
      async revoke(id) {
        const res = db.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
        return res.changes > 0;
      },
      async update(id, patch) {
        const row = db.prepare("SELECT * FROM credentials WHERE id = ?").get(id);
        if (!row) return null;
        const lastUsedAt = patch.lastUsedAt !== undefined ? patch.lastUsedAt : row.last_used_at;
        const revokedAt = patch.revokedAt !== undefined ? patch.revokedAt : row.revoked_at;
        db.prepare("UPDATE credentials SET last_used_at = ?, revoked_at = ? WHERE id = ?").run(lastUsedAt, revokedAt, id);
        return {
          id: row.id,
          consumerId: row.consumer_id,
          name: row.name,
          tokenHash: row.token_hash,
          tokenPrefix: row.token_prefix,
          expiresAt: row.expires_at,
          lastUsedAt,
          revokedAt,
          createdAt: row.created_at
        };
      }
    },

    bindings: {
      async create(binding) {
        const id = binding.id || `bind_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...binding, id, createdAt: new Date().toISOString() };
        db.prepare(
          `INSERT INTO bindings (id, consumer_id, api_id, environment, allowed_fields, rate_limit_per_min, expires_at, approved_by, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.consumerId,
          item.apiId,
          item.environment || "prod",
          JSON.stringify(item.allowedFields || []),
          item.rateLimitPerMin || 100,
          item.expiresAt || null,
          item.approvedBy || null,
          item.revokedAt || null,
          item.createdAt
        );
        return item;
      },
      async get(id) {
        const row = db.prepare("SELECT * FROM bindings WHERE id = ?").get(id);
        if (!row) return null;
        return {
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
        };
      },
      async list(filter = {}) {
        let query = "SELECT * FROM bindings WHERE 1=1";
        const params = [];
        if (filter.consumerId) {
          query += " AND consumer_id = ?";
          params.push(filter.consumerId);
        }
        if (filter.apiId) {
          query += " AND api_id = ?";
          params.push(filter.apiId);
        }
        if (filter.environment) {
          query += " AND environment = ?";
          params.push(filter.environment);
        }
        const rows = db.prepare(query).all(...params);
        return rows.map((row) => ({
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
      },
      async update(id, patch) {
        const item = await this.get(id);
        if (!item) return null;
        const updated = { ...item, ...patch };
        db.prepare(
          `UPDATE bindings SET
             allowed_fields = ?,
             rate_limit_per_min = ?,
             expires_at = ?,
             revoked_at = ?
           WHERE id = ?`
        ).run(
          JSON.stringify(updated.allowedFields || []),
          updated.rateLimitPerMin,
          updated.expiresAt,
          updated.revokedAt,
          id
        );
        return updated;
      },
      async delete(id) {
        const res = db.prepare("DELETE FROM bindings WHERE id = ?").run(id);
        return res.changes > 0;
      }
    },

    invocations: {
      async create(rec) {
        const id = rec.id || `inv_${crypto.randomBytes(8).toString("hex")}`;
        const item = { ...rec, id, at: rec.at || new Date().toISOString() };
        db.prepare(
          `INSERT INTO invocations (id, trace_id, consumer_id, binding_id, api_id, release_no, environment, channel, param_hash, fields_returned, row_count, truncated, outcome, duration_ms, request_id, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.traceId || null,
          item.consumerId || null,
          item.bindingId || null,
          item.apiId || null,
          item.releaseNo !== undefined ? item.releaseNo : null,
          item.environment || "prod",
          item.channel || "http",
          item.paramHash || "none",
          JSON.stringify(item.fieldsReturned || []),
          item.rowCount || 0,
          item.truncated ? 1 : 0,
          item.outcome || "OK",
          item.durationMs || 0,
          item.requestId || null,
          item.at
        );
        return item;
      },
      async list(filter = {}) {
        let query = "SELECT * FROM invocations WHERE 1=1";
        const params = [];
        if (filter.apiId) {
          query += " AND api_id = ?";
          params.push(filter.apiId);
        }
        if (filter.consumerId) {
          query += " AND consumer_id = ?";
          params.push(filter.consumerId);
        }
        if (filter.outcome) {
          query += " AND outcome = ?";
          params.push(filter.outcome);
        }
        const rows = db.prepare(query + " ORDER BY at DESC, id DESC").all(...params);
        return rows.map((r) => ({
          id: r.id,
          traceId: r.trace_id,
          consumerId: r.consumer_id,
          bindingId: r.binding_id,
          apiId: r.api_id,
          releaseNo: r.release_no,
          environment: r.environment || "prod",
          channel: r.channel,
          paramHash: r.param_hash,
          fieldsReturned: r.fields_returned ? JSON.parse(r.fields_returned) : [],
          rowCount: r.row_count,
          truncated: Boolean(r.truncated),
          outcome: r.outcome,
          durationMs: r.duration_ms,
          requestId: r.request_id,
          at: r.at
        }));
      },
      async purgeOlderThan(days) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const res = db.prepare("DELETE FROM invocations WHERE at < ?").run(cutoff);
        return res ? Number(res.changes) : 0;
      }
    },

    datasources: {
      async create(ds) {
        const id = ds.id || `ds_${crypto.randomBytes(6).toString("hex")}`;
        const encConn = ds.connection ? secretBox.encryptSecret(JSON.stringify(ds.connection)) : null;
        const item = { ...ds, id, createdAt: new Date().toISOString() };
        db.prepare(
          `INSERT INTO datasources (id, name, dialect, status, environment, connection_enc, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.name || id,
          item.dialect || "postgresql",
          item.status || "connected",
          item.environment || "prod",
          encConn,
          item.createdAt
        );
        return { id: item.id, name: item.name, dialect: item.dialect, status: item.status, environment: item.environment || "prod" };
      },
      async get(id) {
        const row = db.prepare("SELECT * FROM datasources WHERE id = ?").get(id);
        if (!row) return null;
        const connection = readStoredConnection(secretBox, row.connection_enc, row.id);
        return {
          id: row.id,
          name: row.name,
          dialect: row.dialect,
          status: row.status,
          environment: row.environment || "prod",
          connection,
          createdAt: row.created_at
        };
      },
      async update(id, patch) {
        const row = db.prepare("SELECT * FROM datasources WHERE id = ?").get(id);
        if (!row) return null;
        let encConn = row.connection_enc;
        if (patch.connection) {
          encConn = secretBox.encryptSecret(JSON.stringify(patch.connection));
        }
        const newName = patch.name !== undefined ? patch.name : row.name;
        const newStatus = patch.status !== undefined ? patch.status : row.status;
        const newEnvironment = patch.environment !== undefined ? patch.environment : (row.environment || "prod");
        db.prepare(
          `UPDATE datasources SET name = ?, status = ?, environment = ?, connection_enc = ? WHERE id = ?`
        ).run(
          newName,
          newStatus,
          newEnvironment,
          encConn,
          id
        );
        return { id: row.id, name: newName, dialect: row.dialect, status: newStatus, environment: newEnvironment };
      },
      async list() {
        const rows = db.prepare("SELECT id, name, dialect, status, environment, created_at FROM datasources").all();
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          dialect: r.dialect,
          status: r.status,
          environment: r.environment || "prod",
          createdAt: r.created_at
        }));
      },
      async delete(id) {
        const res = db.prepare("DELETE FROM datasources WHERE id = ?").run(id);
        return res.changes > 0;
      },
      /**
       * Atomic conditional re-encryption (R207-14). The current ciphertext is
       * re-read, its fingerprint re-compared and the row rewritten inside one
       * write transaction; a concurrent PATCH is refused, never overwritten.
       */
      async reencryptIfFingerprint(id, expectedFingerprint) {
        return withImmediateTransaction(() => {
          const row = db.prepare("SELECT id, connection_enc FROM datasources WHERE id = ?").get(id);
          if (!row) return { ok: false, reason: "missing" };
          if (row.connection_enc === null || row.connection_enc === undefined) {
            return { ok: false, reason: "missing-connection" };
          }
          const fingerprint = crypto.createHash("sha256").update(String(row.connection_enc)).digest("hex").slice(0, 16);
          if (expectedFingerprint !== undefined && expectedFingerprint !== null && fingerprint !== expectedFingerprint) {
            return { ok: false, reason: "concurrent" };
          }
          const connection = readStoredConnection(secretBox, row.connection_enc, row.id);
          const reencrypted = secretBox.encryptSecret(JSON.stringify(connection));
          db.prepare("UPDATE datasources SET connection_enc = ? WHERE id = ? AND connection_enc = ?").run(
            reencrypted,
            id,
            row.connection_enc
          );
          return {
            ok: true,
            keyVersion: typeof secretBox.keyVersionOf === "function" ? secretBox.keyVersionOf(reencrypted) : null
          };
        });
      }
    },

    datasourceKeyVersions: {
      /** Which key version each stored connection ciphertext uses. */
      async list() {
        const rows = db.prepare("SELECT id, connection_enc FROM datasources").all();
        return rows.map((row) => ({
          id: row.id,
          keyVersion: typeof secretBox.keyVersionOf === "function" ? secretBox.keyVersionOf(row.connection_enc) : null,
          ciphertextFingerprint:
            row.connection_enc === null || row.connection_enc === undefined
              ? null
              : crypto.createHash("sha256").update(String(row.connection_enc)).digest("hex").slice(0, 16)
        }));
      }
    },

    accounts: {
      async create(acc) {
        db.prepare(
          `INSERT INTO accounts (id, name, kind, roles, team, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          acc.id,
          acc.name || acc.id,
          acc.kind === "service" ? "service" : "person",
          JSON.stringify(acc.roles || []),
          acc.team || "default",
          acc.status || "active",
          new Date().toISOString()
        );
        return { ...acc, kind: acc.kind === "service" ? "service" : "person", status: acc.status || "active" };
      },
      async get(id) {
        const row = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
        if (!row) return null;
        return {
          id: row.id,
          name: row.name,
          kind: row.kind === "service" ? "service" : "person",
          roles: row.roles ? JSON.parse(row.roles) : [],
          team: row.team,
          status: row.status || "active",
          createdAt: row.created_at
        };
      },
      async list() {
        const rows = db.prepare("SELECT * FROM accounts ORDER BY created_at ASC").all();
        return rows.map((row) => ({
          id: row.id,
          name: row.name,
          kind: row.kind === "service" ? "service" : "person",
          roles: row.roles ? JSON.parse(row.roles) : [],
          team: row.team,
          status: row.status || "active",
          createdAt: row.created_at
        }));
      },
      async update(id, patch) {
        const existing = await this.get(id);
        if (!existing) return null;
        const clean = { ...patch };
        delete clean.id;
        const updated = { ...existing, ...clean, id };
        db.prepare(
          `UPDATE accounts SET name = ?, kind = ?, roles = ?, team = ?, status = ? WHERE id = ?`
        ).run(
          updated.name,
          updated.kind === "service" ? "service" : "person",
          JSON.stringify(updated.roles || []),
          updated.team,
          updated.status,
          id
        );
        return updated;
      }
    },

    authorTokens: {
      async create(tok) {
        const id = tok.id || `tok_${crypto.randomBytes(8).toString("hex")}`;
        db.prepare(
          `INSERT INTO author_tokens (id, token_hash, account_id, roles, team, scope, token_kind, ip_allowlist, name, token_prefix, last_used_at, expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          tok.tokenHash,
          tok.accountId,
          JSON.stringify(tok.roles || []),
          tok.team || "default",
          tok.scope || "author",
          tok.tokenKind || null,
          JSON.stringify(Array.isArray(tok.ipAllowlist) ? tok.ipAllowlist : []),
          tok.name || "author-token",
          tok.tokenPrefix || null,
          tok.lastUsedAt || null,
          tok.expiresAt || null,
          tok.revokedAt || null,
          tok.createdAt || new Date().toISOString()
        );
        return { ...tok, id, ipAllowlist: Array.isArray(tok.ipAllowlist) ? tok.ipAllowlist : [] };
      },
      async getByHash(tokenHash) {
        const row = db.prepare("SELECT * FROM author_tokens WHERE token_hash = ?").get(tokenHash);
        if (!row) return null;
        return {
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
        };
      },
      async getById(id) {
        const row = db.prepare("SELECT * FROM author_tokens WHERE id = ?").get(id);
        if (!row) return null;
        return {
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
        };
      },
      async list(filter = {}) {
        let query = "SELECT * FROM author_tokens WHERE 1=1";
        const params = [];
        if (filter.accountId) {
          query += " AND account_id = ?";
          params.push(filter.accountId);
        }
        const rows = db.prepare(query + " ORDER BY created_at DESC").all(...params);
        return rows.map((r) => ({
          id: r.id,
          accountId: r.account_id,
          roles: r.roles ? JSON.parse(r.roles) : [],
          team: r.team,
          scope: r.scope,
          tokenKind: r.token_kind || null,
          ipAllowlist: r.ip_allowlist ? JSON.parse(r.ip_allowlist) : [],
          name: r.name,
          tokenPrefix: r.token_prefix,
          lastUsedAt: r.last_used_at,
          expiresAt: r.expires_at,
          revokedAt: r.revoked_at,
          createdAt: r.created_at
        }));
      },
      async update(tokenHash, patch) {
        const item = await this.getByHash(tokenHash);
        if (!item) return null;
        const updated = { ...item, ...patch };
        db.prepare("UPDATE author_tokens SET revoked_at = ?, last_used_at = ? WHERE token_hash = ?").run(
          updated.revokedAt,
          updated.lastUsedAt,
          tokenHash
        );
        return updated;
      },
      async revoke(idOrHash) {
        const res = db.prepare(
          "UPDATE author_tokens SET revoked_at = ? WHERE (id = ? OR token_hash = ?) AND revoked_at IS NULL"
        ).run(new Date().toISOString(), idOrHash, idOrHash);
        return res.changes > 0;
      }
    },

    auditEvents: {
      async create(event) {
        const id = event.id || `aud_${crypto.randomBytes(8).toString("hex")}`;
        const at = event.at || new Date().toISOString();
        const actorId = event.actorId || (typeof event.actor === "object" ? event.actor?.id : String(event.actor || ""));
        const actorRoles = event.actorRoles || (typeof event.actor === "object" ? event.actor?.roles : []) || [];
        const actorTeam = event.actorTeam || (typeof event.actor === "object" ? event.actor?.team : null) || null;
        const details = typeof event.details === "object" && event.details !== null ? event.details : {};
        // Link the row to the current head before it is stored, so no stored
        // row can exist without its chain link (ADR-0033).
        const previousRow = db
          .prepare("SELECT sequence, hmac FROM audit_events WHERE sequence IS NOT NULL ORDER BY sequence DESC LIMIT 1")
          .get();
        const previous = previousRow ? { sequence: Number(previousRow.sequence), hmac: previousRow.hmac } : null;
        const link = auditChain
          ? auditChain.link(previous, {
              id,
              traceId: event.traceId || null,
              actorId,
              actorRoles,
              actorTeam,
              action: event.action || "UNKNOWN",
              targetType: event.targetType || null,
              targetId: event.targetId || null,
              summary: event.summary || "",
              details,
              at
            })
          : { sequence: null, prevHash: null, hmac: null };
        db.prepare(`
          INSERT INTO audit_events (id, sequence, prev_hash, hmac, trace_id, actor_id, actor_roles, actor_team, action, target_type, target_id, summary, details, at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          link.sequence,
          link.prevHash,
          link.hmac,
          event.traceId || null,
          actorId,
          JSON.stringify(actorRoles),
          actorTeam,
          event.action || "UNKNOWN",
          event.targetType || null,
          event.targetId || null,
          event.summary || "",
          JSON.stringify(details),
          at
        );
        return { ...event, id, at, sequence: link.sequence, prevHash: link.prevHash, hmac: link.hmac };
      },
      async list(filter = {}) {
        let query = "SELECT * FROM audit_events WHERE 1=1";
        const params = [];
        if (filter.action) {
          query += " AND action = ?";
          params.push(filter.action);
        }
        if (filter.targetId) {
          query += " AND target_id = ?";
          params.push(filter.targetId);
        }
        if (filter.actorId) {
          query += " AND actor_id = ?";
          params.push(filter.actorId);
        }
        query += " ORDER BY at DESC, id DESC LIMIT ?";
        params.push(listLimit(filter.limit));
        const rows = db.prepare(query).all(...params);
        return rows.map((r) => ({
          id: r.id,
          sequence: r.sequence === null || r.sequence === undefined ? null : Number(r.sequence),
          prevHash: r.prev_hash === undefined ? null : r.prev_hash,
          hmac: r.hmac === undefined ? null : r.hmac,
          traceId: r.trace_id,
          actorId: r.actor_id,
          actorRoles: r.actor_roles ? JSON.parse(r.actor_roles) : [],
          actorTeam: r.actor_team,
          action: r.action,
          targetType: r.target_type,
          targetId: r.target_id,
          summary: r.summary,
          details: r.details ? JSON.parse(r.details) : {},
          at: r.at
        }));
      },
      /** Rows in ascending sequence order, for chain verification. */
      async chain(filter = {}) {
        const limit = listLimit(filter && filter.limit, 1000);
        const after = filter && Number.isInteger(filter.afterSequence) ? filter.afterSequence : -1;
        const rows = db
          .prepare("SELECT * FROM audit_events WHERE sequence IS NOT NULL AND sequence > ? ORDER BY sequence ASC LIMIT ?")
          .all(after, limit);
        return rows.map((r) => ({
          id: r.id,
          sequence: Number(r.sequence),
          prevHash: r.prev_hash,
          hmac: r.hmac,
          traceId: r.trace_id,
          actorId: r.actor_id,
          actorRoles: r.actor_roles ? JSON.parse(r.actor_roles) : [],
          actorTeam: r.actor_team,
          action: r.action,
          targetType: r.target_type,
          targetId: r.target_id,
          summary: r.summary,
          details: r.details ? JSON.parse(r.details) : {},
          at: r.at
        }));
      },
      async chainHead() {
        const row = db
          .prepare(
            "SELECT sequence, hmac, (SELECT COUNT(*) FROM audit_events WHERE sequence IS NOT NULL) AS total FROM audit_events WHERE sequence IS NOT NULL ORDER BY sequence DESC LIMIT 1"
          )
          .get();
        return row
          ? { headSequence: Number(row.sequence), headHash: row.hmac, count: Number(row.total) }
          : { headSequence: 0, headHash: null, count: 0 };
      },
      async getChainStart() {
        return readMetaValue("audit.chainStart");
      },
      /**
       * Controlled retention (R207-05): the expired chained rows are removed
       * and their sequence intervals are recorded in a signed boundary inside
       * ONE transaction. A failure rolls the delete and the boundary back
       * together, so the chain is never left in a state that does not verify.
       */
      async purgeOlderThan(days) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        return withImmediateTransaction(() => {
          if (!auditChain) {
            const res = db.prepare("DELETE FROM audit_events WHERE at < ?").run(cutoff);
            return res ? Number(res.changes) : 0;
          }
          const rows = db
            .prepare("SELECT * FROM audit_events WHERE sequence IS NOT NULL ORDER BY sequence ASC")
            .all()
            .map((r) => ({
              id: r.id,
              sequence: Number(r.sequence),
              prevHash: r.prev_hash,
              hmac: r.hmac,
              traceId: r.trace_id,
              actorId: r.actor_id,
              actorRoles: r.actor_roles ? JSON.parse(r.actor_roles) : [],
              actorTeam: r.actor_team,
              action: r.action,
              targetType: r.target_type,
              targetId: r.target_id,
              summary: r.summary,
              details: r.details ? JSON.parse(r.details) : {},
              at: r.at
            }));
          const plan = auditChain.planPurge({
            rows,
            boundary: readMetaValue("audit.chainStart"),
            cutoffMs: Date.parse(cutoff)
          });
          if (plan.prunedIds.length === 0) return 0;
          writeMetaValue("audit.chainStart", plan.boundary);
          const statement = db.prepare("DELETE FROM audit_events WHERE id = ?");
          for (const id of plan.prunedIds) statement.run(id);
          return plan.prunedIds.length;
        });
      }
    },
    close() {
      db.close();
    }
  };

  // Generic store-local metadata (R207-01/R207-05).
  store.meta = {
    async get(key) {
      return enqueue(() => readMetaValue(key));
    },
    async set(key, value) {
      return enqueue(() => {
        writeMetaValue(key, value);
        return value;
      });
    },
    async delete(key) {
      return enqueue(() => db.prepare("DELETE FROM store_meta WHERE key = ?").run(key).changes > 0);
    },
    async list(prefix = null) {
      return enqueue(() =>
        db
          .prepare("SELECT key, value FROM store_meta ORDER BY key ASC")
          .all()
          .filter((row) => prefix === null || row.key.startsWith(prefix))
          .map((row) => ({ key: row.key, value: JSON.parse(row.value) }))
      );
    }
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
