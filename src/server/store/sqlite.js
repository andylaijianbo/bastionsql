const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { encryptSecret, decryptSecret } = require("./crypto");
const { CODES, KernelError } = require("../../kernel/errors");

const CURRENT_SCHEMA_VERSION = 1;

function createSqliteStore(dbPath = ":memory:") {
  const db = new DatabaseSync(dbPath);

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

  // Initialize schema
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

  try { db.exec("ALTER TABLE accounts ADD COLUMN status TEXT DEFAULT 'active'"); } catch {}
  try { db.exec("ALTER TABLE author_tokens ADD COLUMN id TEXT"); } catch {}
  try { db.exec("ALTER TABLE author_tokens ADD COLUMN token_prefix TEXT"); } catch {}
  try { db.exec("ALTER TABLE author_tokens ADD COLUMN last_used_at TEXT"); } catch {}

  if (currentDbVersion < CURRENT_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
  }

  return {
    kind: "sqlite",
    db,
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
        const rows = db.prepare("SELECT * FROM apis").all();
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
        const updated = { ...item, ...patch };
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
      async getActive(apiId) {
        const api = db.prepare("SELECT active_release_no FROM apis WHERE id = ?").get(apiId);
        if (!api || api.active_release_no === null) return null;
        return this.get(apiId, api.active_release_no);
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
          `INSERT INTO activations (id, api_id, from_release_no, to_release_no, kind, actor, at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.apiId,
          item.fromReleaseNo !== undefined ? item.fromReleaseNo : null,
          item.toReleaseNo !== undefined ? item.toReleaseNo : null,
          item.kind || "publish",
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
          `INSERT INTO invocations (id, trace_id, consumer_id, binding_id, api_id, release_no, channel, param_hash, fields_returned, row_count, truncated, outcome, duration_ms, request_id, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          item.traceId || null,
          item.consumerId || null,
          item.bindingId || null,
          item.apiId || null,
          item.releaseNo !== undefined ? item.releaseNo : null,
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
        const rows = db.prepare(query + " ORDER BY at DESC").all(...params);
        return rows.map((r) => ({
          id: r.id,
          traceId: r.trace_id,
          consumerId: r.consumer_id,
          bindingId: r.binding_id,
          apiId: r.api_id,
          releaseNo: r.release_no,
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
        const encConn = ds.connection ? encryptSecret(JSON.stringify(ds.connection)) : null;
        const item = { ...ds, id, createdAt: new Date().toISOString() };
        db.prepare(
          `INSERT INTO datasources (id, name, dialect, status, connection_enc, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(id, item.name || id, item.dialect || "postgresql", item.status || "connected", encConn, item.createdAt);
        return { id: item.id, name: item.name, dialect: item.dialect, status: item.status };
      },
      async get(id) {
        const row = db.prepare("SELECT * FROM datasources WHERE id = ?").get(id);
        if (!row) return null;
        let connection = {};
        if (row.connection_enc) {
          try {
            connection = JSON.parse(decryptSecret(row.connection_enc));
          } catch {}
        }
        return {
          id: row.id,
          name: row.name,
          dialect: row.dialect,
          status: row.status,
          connection,
          createdAt: row.created_at
        };
      },
      async update(id, patch) {
        const row = db.prepare("SELECT * FROM datasources WHERE id = ?").get(id);
        if (!row) return null;
        let encConn = row.connection_enc;
        if (patch.connection) {
          encConn = encryptSecret(JSON.stringify(patch.connection));
        }
        const newName = patch.name !== undefined ? patch.name : row.name;
        const newStatus = patch.status !== undefined ? patch.status : row.status;
        db.prepare(
          `UPDATE datasources SET name = ?, status = ?, connection_enc = ? WHERE id = ?`
        ).run(
          newName,
          newStatus,
          encConn,
          id
        );
        return { id: row.id, name: newName, dialect: row.dialect, status: newStatus };
      },
      async list() {
        const rows = db.prepare("SELECT id, name, dialect, status, created_at FROM datasources").all();
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          dialect: r.dialect,
          status: r.status,
          createdAt: r.created_at
        }));
      },
      async delete(id) {
        const res = db.prepare("DELETE FROM datasources WHERE id = ?").run(id);
        return res.changes > 0;
      }
    },

    accounts: {
      async create(acc) {
        db.prepare(
          `INSERT INTO accounts (id, name, roles, team, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(acc.id, acc.name || acc.id, JSON.stringify(acc.roles || []), acc.team || "default", acc.status || "active", new Date().toISOString());
        return { ...acc, status: acc.status || "active" };
      },
      async get(id) {
        const row = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
        if (!row) return null;
        return {
          id: row.id,
          name: row.name,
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
          roles: row.roles ? JSON.parse(row.roles) : [],
          team: row.team,
          status: row.status || "active",
          createdAt: row.created_at
        }));
      },
      async update(id, patch) {
        const existing = await this.get(id);
        if (!existing) return null;
        const updated = { ...existing, ...patch };
        db.prepare(
          `UPDATE accounts SET name = ?, roles = ?, team = ?, status = ? WHERE id = ?`
        ).run(
          updated.name,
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
          `INSERT INTO author_tokens (id, token_hash, account_id, roles, team, scope, name, token_prefix, last_used_at, expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          tok.tokenHash,
          tok.accountId,
          JSON.stringify(tok.roles || []),
          tok.team || "default",
          tok.scope || "author",
          tok.name || "author-token",
          tok.tokenPrefix || null,
          tok.lastUsedAt || null,
          tok.expiresAt || null,
          tok.revokedAt || null,
          tok.createdAt || new Date().toISOString()
        );
        return { ...tok, id };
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
        db.prepare(`
          INSERT INTO audit_events (id, trace_id, actor_id, actor_roles, actor_team, action, target_type, target_id, summary, details, at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          event.traceId || null,
          actorId,
          JSON.stringify(actorRoles),
          actorTeam,
          event.action || "UNKNOWN",
          event.targetType || null,
          event.targetId || null,
          event.summary || "",
          typeof event.details === "object" ? JSON.stringify(event.details) : String(event.details || ""),
          at
        );
        return { ...event, id, at };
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
        query += " ORDER BY at DESC LIMIT ?";
        params.push(filter.limit || 100);
        const rows = db.prepare(query).all(...params);
        return rows.map((r) => ({
          id: r.id,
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
      async purgeOlderThan(days) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const res = db.prepare("DELETE FROM audit_events WHERE at < ?").run(cutoff);
        return res ? Number(res.changes) : 0;
      }
    },
    close() {
      db.close();
    }
  };
}

module.exports = { createSqliteStore };
