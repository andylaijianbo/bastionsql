"use strict";

const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { readStoredConnection } = require("./snapshot");

const META_MAX_BYTES = 64 * 1024;

function randomId(prefix: string, bytes = 6): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`;
}

type AnyRecord = Record<string, any>;

export interface SqlMapperHelpers {
  toIso: (value: unknown) => string | null;
  toNum: (value: unknown) => number | null;
  jsonOut: <T>(value: unknown, fallback: T) => T;
}

export interface SqlRepositoryDialect extends SqlMapperHelpers {
  query: (sql: string, params?: unknown[]) => Promise<Record<string, any>[]>;
  execute: (sql: string, params?: unknown[]) => Promise<number>;
  ph: (index: number) => string;
  table: (name: string) => string;
  boolIn: (value: boolean) => unknown;
  snapshot: <T>(value: T) => T;
  secretBox: any;
  auditChain: any;
  withWriteTx: <T>(fn: () => Promise<T>) => Promise<T>;
  withAuditTx: <T>(fn: () => Promise<T>) => Promise<T>;
  isUniqueViolation?: (error: unknown) => boolean;
  forUpdateSql?: string;
  strictReleaseGuard?: boolean;
  resolveAuditLimit: (value: unknown, defaultValue?: number) => number;
  beforeRetentionDelete?: () => Promise<void>;
  deleteAuditByIds?: (ids: string[]) => Promise<number>;
  boundedRead?: (sql: string, params: unknown[], deadline: unknown, label: string) => Promise<{ rows: Record<string, any>[] }>;
  onRouteChange?: () => void;
}

function mapCredentialRow(row: Record<string, any>, helpers: Pick<SqlMapperHelpers, "toIso">) {
  return {
    id: row.id,
    consumerId: row.consumer_id,
    name: row.name,
    tokenHash: row.token_hash,
    tokenPrefix: row.token_prefix,
    expiresAt: helpers.toIso(row.expires_at),
    lastUsedAt: helpers.toIso(row.last_used_at),
    revokedAt: helpers.toIso(row.revoked_at),
    createdAt: helpers.toIso(row.created_at)
  };
}

function mapBindingRow(row: Record<string, any>, helpers: SqlMapperHelpers) {
  return {
    id: row.id,
    consumerId: row.consumer_id,
    apiId: row.api_id,
    environment: row.environment,
    allowedFields: helpers.jsonOut<string[]>(row.allowed_fields, []),
    rateLimitPerMin: helpers.toNum(row.rate_limit_per_min),
    expiresAt: helpers.toIso(row.expires_at),
    approvedBy: row.approved_by,
    revokedAt: helpers.toIso(row.revoked_at),
    createdAt: helpers.toIso(row.created_at)
  };
}

function mapAccountRow(row: Record<string, any>, helpers: Pick<SqlMapperHelpers, "toIso" | "jsonOut">) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind === "service" ? "service" : "person",
    roles: helpers.jsonOut<string[]>(row.roles, []),
    team: row.team,
    status: row.status || "active",
    createdAt: helpers.toIso(row.created_at)
  };
}

function mapAuthorTokenRow(row: Record<string, any>, helpers: Pick<SqlMapperHelpers, "toIso" | "jsonOut">) {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    accountId: row.account_id,
    roles: helpers.jsonOut<string[]>(row.roles, []),
    team: row.team,
    scope: row.scope,
    tokenKind: row.token_kind || null,
    ipAllowlist: helpers.jsonOut<string[]>(row.ip_allowlist, []),
    name: row.name,
    tokenPrefix: row.token_prefix,
    lastUsedAt: helpers.toIso(row.last_used_at),
    expiresAt: helpers.toIso(row.expires_at),
    revokedAt: helpers.toIso(row.revoked_at),
    createdAt: helpers.toIso(row.created_at)
  };
}

function mapAuditRow(row: Record<string, any>, helpers: Pick<SqlMapperHelpers, "toIso" | "jsonOut">, includeSeq: boolean) {
  const mapped: Record<string, any> = {
    id: row.id,
    traceId: row.trace_id,
    actorId: row.actor_id,
    actorRoles: helpers.jsonOut<string[]>(row.actor_roles, []),
    actorTeam: row.actor_team,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    summary: row.summary,
    details: helpers.jsonOut<Record<string, unknown>>(row.details, {}),
    at: helpers.toIso(row.at)
  };
  if (includeSeq) {
    mapped.sequence = row.sequence === null || row.sequence === undefined ? null : Number(row.sequence);
    mapped.prevHash = row.prev_hash === undefined ? null : row.prev_hash;
    mapped.hmac = row.hmac === undefined ? null : row.hmac;
  }
  return mapped;
}

function createSqlRepositories(dialect: SqlRepositoryDialect) {
  const {
    query,
    execute,
    ph,
    table: t,
    toIso,
    toNum,
    boolIn,
    jsonOut,
    snapshot,
    secretBox,
    auditChain,
    withWriteTx,
    withAuditTx,
    isUniqueViolation = () => false,
    forUpdateSql = "",
    strictReleaseGuard = false,
    resolveAuditLimit,
    beforeRetentionDelete,
    deleteAuditByIds,
    boundedRead,
    onRouteChange
  } = dialect;

  const mapperHelpers: SqlMapperHelpers = { toIso, toNum, jsonOut };

  function mapApiRow(row: Record<string, any>) {
    const data = jsonOut<Record<string, any>>(row.data, {});
    return {
      id: row.id,
      name: row.name,
      ownerTeam: row.owner_team,
      activeReleaseNo: toNum(row.active_release_no),
      updatedAt: toIso(row.updated_at),
      ...data
    };
  }

  function mapConsumerRow(row: Record<string, any>) {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      team: row.team,
      responsiblePerson: row.responsible_person,
      revokedAt: toIso(row.revoked_at),
      createdAt: toIso(row.created_at)
    };
  }

  function mapDatasourceRecord(row: Record<string, any>) {
    return {
      id: row.id,
      name: row.name,
      dialect: row.dialect,
      status: row.status,
      environment: row.environment || "prod",
      connection: readStoredConnection(secretBox, row.connection_enc, row.id),
      createdAt: toIso(row.created_at)
    };
  }

  function readMetaJson(key: string, raw: unknown) {
    try {
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      throw new KernelError(CODES.SQLAPI_STATE_CORRUPT, `store metadata '${key}' is not valid JSON`);
    }
  }

  async function writeMetaRow(key: string, encoded: string) {
    await execute(
      `INSERT INTO ${t("store_meta")} (key, value, updated_at) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)})
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, encoded, new Date().toISOString()]
    );
  }

  const apis = {
    async get(id: string) {
      const rows = await query(
        `SELECT id, name, owner_team, active_release_no, updated_at, data FROM ${t("apis")} WHERE id = ${ph(1)}`,
        [id]
      );
      return rows.length === 0 ? null : mapApiRow(rows[0]);
    },
    async upsert(api: Record<string, any>) {
      const input = snapshot(api);
      const existing = await apis.get(input.id);
      const merged: AnyRecord = { ...(existing || {}), ...input, updatedAt: new Date().toISOString() };
      const { id, name, ownerTeam, activeReleaseNo, updatedAt, ...rest } = merged;
      await execute(
        `INSERT INTO ${t("apis")} (id, name, owner_team, active_release_no, updated_at, data)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)})
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           owner_team = excluded.owner_team,
           active_release_no = excluded.active_release_no,
           updated_at = excluded.updated_at,
           data = excluded.data`,
        [id, name || id, ownerTeam || "default", toNum(activeReleaseNo), updatedAt, JSON.stringify(rest)]
      );
      if (onRouteChange) onRouteChange();
      return merged;
    },
    async list() {
      const rows = await query(
        `SELECT id, name, owner_team, active_release_no, updated_at, data FROM ${t("apis")} ORDER BY id ASC`,
        []
      );
      return rows.map(mapApiRow);
    }
  };

  const candidates = {
    async create(candidate: Record<string, any>) {
      const input = snapshot(candidate);
      const id = input.id || randomId("cand");
      const item: AnyRecord = { ...input, id, createdAt: input.createdAt || new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("candidates")} (id, api_id, definition_hash, state, base_release_no, proposed_by, created_at, data)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)})`,
        [
          id,
          item.apiId,
          item.definitionHash,
          item.state,
          toNum(item.baseReleaseNo),
          item.proposedBy === undefined || item.proposedBy === null ? null : String(item.proposedBy),
          item.createdAt,
          JSON.stringify(item)
        ]
      );
      return item;
    },
    async get(id: string) {
      const rows = await query(`SELECT data FROM ${t("candidates")} WHERE id = ${ph(1)}`, [id]);
      return rows.length > 0 ? jsonOut<Record<string, any> | null>(rows[0].data, null) : null;
    },
    async update(id: string, patch: Record<string, any>) {
      const item = await candidates.get(id);
      if (!item) return null;
      const safePatch = { ...snapshot(patch) };
      delete safePatch.id;
      delete safePatch.apiId;
      const updated: AnyRecord = { ...item, ...safePatch, id };
      await execute(
        `UPDATE ${t("candidates")}
         SET definition_hash = ${ph(1)}, state = ${ph(2)}, base_release_no = ${ph(3)}, data = ${ph(4)}
         WHERE id = ${ph(5)}`,
        [updated.definitionHash, updated.state, toNum(updated.baseReleaseNo), JSON.stringify(updated), id]
      );
      return updated;
    },
    async list(filter: Record<string, any> = {}) {
      const params: unknown[] = [];
      let where = "WHERE 1=1";
      if (filter.apiId) {
        params.push(filter.apiId);
        where += ` AND api_id = ${ph(params.length)}`;
      }
      if (filter.state) {
        params.push(filter.state);
        where += ` AND state = ${ph(params.length)}`;
      }
      const rows = await query(`SELECT data FROM ${t("candidates")} ${where} ORDER BY created_at ASC, id ASC`, params);
      return rows.map((row) => jsonOut(row.data, null));
    },
    async findOpenByHash(apiId: string, hash: string) {
      const rows = await query(
        `SELECT data FROM ${t("candidates")}
         WHERE api_id = ${ph(1)} AND definition_hash = ${ph(2)} AND state IN ('Proposed', 'Ready', 'AwaitingApproval')
         ORDER BY created_at ASC, id ASC LIMIT 1`,
        [apiId, hash]
      );
      return rows.length > 0 ? jsonOut(rows[0].data, null) : null;
    }
  };

  const approvals = {
    async create(approval: Record<string, any>) {
      const input = snapshot(approval);
      const id = input.id || randomId("appr");
      const item: AnyRecord = { ...input, id, at: input.at || new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("approvals")} (id, candidate_id, definition_hash, reviewer, role, decision, comment, at, data)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)})`,
        [
          id,
          item.candidateId,
          item.definitionHash || null,
          item.reviewer === undefined || item.reviewer === null ? null : String(item.reviewer),
          item.role,
          item.decision,
          item.comment === undefined || item.comment === null ? "" : String(item.comment),
          item.at,
          JSON.stringify(item)
        ]
      );
      return item;
    },
    async listForCandidate(candidateId: string) {
      const rows = await query(
        `SELECT data FROM ${t("approvals")} WHERE candidate_id = ${ph(1)} ORDER BY at ASC, id ASC`,
        [candidateId]
      );
      return rows.map((row) => jsonOut(row.data, null));
    }
  };

  const releases = {
    async create(release: Record<string, any>) {
      const input = snapshot(release);
      if (!strictReleaseGuard) {
        const existing = await releases.get(input.apiId, input.releaseNo);
        if (existing) {
          throw new Error(`Release ${input.releaseNo} already exists for '${input.apiId}' - releases are append-only`);
        }
        await execute(
          `INSERT INTO ${t("releases")} (api_id, release_no, candidate_id, definition_hash, activated_by, activated_at, data)
           VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)})`,
          [
            input.apiId,
            input.releaseNo,
            input.candidateId || null,
            input.definitionHash || null,
            input.activatedBy || "unknown",
            input.activatedAt || new Date().toISOString(),
            JSON.stringify(input)
          ]
        );
        if (onRouteChange) onRouteChange();
        return input;
      }

      const item = await withWriteTx(async () => {
        const apiId = input.apiId;
        if (!apiId) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "release.apiId is required");
        }
        const releaseNo = Number(input.releaseNo);
        if (!Number.isInteger(releaseNo) || releaseNo <= 0) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "release.releaseNo must be a positive integer");
        }
        const record: AnyRecord = { ...input, apiId, releaseNo, activatedAt: input.activatedAt || new Date().toISOString() };
        const bounds = await query(
          `SELECT COALESCE(MAX(release_no), 0) AS max_no,
                  COALESCE((SELECT active_release_no FROM ${t("apis")} WHERE id = ${ph(1)}), 0) AS active_no
           FROM ${t("releases")} WHERE api_id = ${ph(1)}`,
          [apiId]
        );
        const maxNo = Number(bounds[0]?.max_no) || 0;
        const activeNo = Number(bounds[0]?.active_no) || 0;
        if (releaseNo <= maxNo) {
          throw new KernelError(
            CODES.SQLAPI_RELEASE_BASE_STALE,
            `Release ${releaseNo} already exists for '${apiId}'; releases are append-only`
          );
        }
        if (input.candidateId) {
          const candRows = await query(
            `SELECT base_release_no FROM ${t("candidates")} WHERE id = ${ph(1)}`,
            [input.candidateId]
          );
          if (candRows.length > 0) {
            const base = toNum(candRows[0].base_release_no) || 0;
            if (base !== activeNo) {
              throw new KernelError(
                CODES.SQLAPI_RELEASE_BASE_STALE,
                `Candidate base release ${base} is stale; current active release is ${activeNo}`
              );
            }
          }
        }
        await execute(
          `INSERT INTO ${t("releases")} (api_id, release_no, candidate_id, definition_hash, activated_by, activated_at, data)
           VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)})`,
          [
            apiId,
            releaseNo,
            record.candidateId || null,
            record.definitionHash || null,
            record.activatedBy || "unknown",
            record.activatedAt,
            JSON.stringify(record)
          ]
        );
        return record;
      });
      if (onRouteChange) onRouteChange();
      return item;
    },
    async get(apiId: string, releaseNo: unknown) {
      const rows = await query(
        `SELECT data FROM ${t("releases")} WHERE api_id = ${ph(1)} AND release_no = ${ph(2)}`,
        [apiId, toNum(releaseNo)]
      );
      return rows.length > 0 ? jsonOut(rows[0].data, null) : null;
    },
    /** Active release for one API and one environment (review-06 §1). */
    async getActive(apiId: string, environment = "prod") {
      const rows = await query(`SELECT active_release_no, data FROM ${t("apis")} WHERE id = ${ph(1)}`, [apiId]);
      if (rows.length === 0) return null;
      const row = rows[0];
      const data = jsonOut<Record<string, any>>(row.data, {});
      const pointers = data.activeReleases && typeof data.activeReleases === "object" ? data.activeReleases : null;
      let releaseNo: unknown = pointers && pointers[environment] !== undefined ? pointers[environment] : null;
      if (releaseNo === null || releaseNo === undefined) {
        if (environment !== "prod") return null;
        releaseNo = toNum(row.active_release_no);
      }
      if (releaseNo === null || releaseNo === undefined) return null;
      return releases.get(apiId, releaseNo);
    },
    async list(apiId: string) {
      const rows = await query(
        `SELECT data FROM ${t("releases")} WHERE api_id = ${ph(1)} ORDER BY release_no ASC`,
        [apiId]
      );
      return rows.map((row) => jsonOut(row.data, null));
    },
    async listActive(environment = "prod") {
      const apiRows = await query(
        `SELECT id, name, owner_team, active_release_no, updated_at, data FROM ${t("apis")} ORDER BY id ASC`,
        []
      );
      const targets: Array<{ api: AnyRecord; releaseNo: number }> = [];
      for (const row of apiRows) {
        const api = mapApiRow(row) as AnyRecord;
        if (!api) continue;
        const pointers = api.activeReleases && typeof api.activeReleases === "object" ? api.activeReleases : null;
        let releaseNo: unknown = pointers && pointers[environment] !== undefined ? pointers[environment] : null;
        if (releaseNo === null || releaseNo === undefined) {
          if (environment !== "prod") continue;
          releaseNo = api.activeReleaseNo;
        }
        const parsedNo = toNum(releaseNo);
        if (parsedNo === null || parsedNo === undefined) continue;
        targets.push({ api, releaseNo: parsedNo });
      }
      if (targets.length === 0) return [];

      const byKey = new Map<string, AnyRecord>();
      const CHUNK_SIZE = 100;
      for (let offset = 0; offset < targets.length; offset += CHUNK_SIZE) {
        const chunk = targets.slice(offset, offset + CHUNK_SIZE);
        const conditions: string[] = [];
        const params: unknown[] = [];
        for (const item of chunk) {
          const p1 = ph(params.length + 1);
          const p2 = ph(params.length + 2);
          conditions.push(`(api_id = ${p1} AND release_no = ${p2})`);
          params.push(item.api.id, item.releaseNo);
        }
        const relRows = await query(
          `SELECT api_id, release_no, data FROM ${t("releases")} WHERE ${conditions.join(" OR ")}`,
          params
        );
        for (const relRow of relRows) {
          const parsed = jsonOut<AnyRecord | null>(relRow.data, null);
          if (parsed) {
            byKey.set(`${String(relRow.api_id)}:${toNum(relRow.release_no)}`, parsed);
          }
        }
      }

      const result: Array<{ api: AnyRecord; release: AnyRecord }> = [];
      for (const item of targets) {
        const rel = byKey.get(`${item.api.id}:${item.releaseNo}`);
        if (rel) {
          result.push({ api: item.api, release: rel });
        }
      }
      return result;
    }
  };

  const activations = {
    async create(activation: Record<string, any>) {
      const input = snapshot(activation);
      const id = input.id || randomId("act");
      const item: AnyRecord = { ...input, id, at: input.at || new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("activations")} (id, api_id, from_release_no, to_release_no, kind, environment, actor, at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)})`,
        [
          id,
          item.apiId,
          toNum(item.fromReleaseNo),
          toNum(item.toReleaseNo),
          item.kind || "publish",
          item.environment || "prod",
          item.actor || "unknown",
          item.at
        ]
      );
      if (onRouteChange) onRouteChange();
      return item;
    },
    async list(apiId: string) {
      const rows = await query(
        `SELECT id, api_id, from_release_no, to_release_no, kind, environment, actor, at
         FROM ${t("activations")} WHERE api_id = ${ph(1)} ORDER BY at ASC, id ASC`,
        [apiId]
      );
      return rows.map((row) => ({
        id: row.id,
        apiId: row.api_id,
        fromReleaseNo: toNum(row.from_release_no),
        toReleaseNo: toNum(row.to_release_no),
        kind: row.kind,
        environment: row.environment || "prod",
        actor: row.actor,
        at: toIso(row.at)
      }));
    }
  };

  const consumers = {
    async create(consumer: Record<string, any>) {
      const input = snapshot(consumer);
      const id = input.id || randomId("cons");
      const item: AnyRecord = { ...input, id, createdAt: new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("consumers")} (id, name, kind, team, responsible_person, revoked_at, created_at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)})`,
        [
          id,
          item.name,
          item.kind || "system",
          item.team || null,
          item.responsiblePerson || null,
          item.revokedAt || null,
          item.createdAt
        ]
      );
      return item;
    },
    async get(id: string) {
      const rows = await query(`SELECT * FROM ${t("consumers")} WHERE id = ${ph(1)}`, [id]);
      return rows.length === 0 ? null : mapConsumerRow(rows[0]);
    },
    async list() {
      const rows = await query(`SELECT * FROM ${t("consumers")} ORDER BY created_at ASC, id ASC`, []);
      return rows.map(mapConsumerRow);
    },
    async update(id: string, patch: Record<string, any>) {
      const item = await consumers.get(id);
      if (!item) return null;
      const safePatch = { ...snapshot(patch) };
      delete safePatch.id;
      const updated = { ...item, ...safePatch };
      await execute(
        `UPDATE ${t("consumers")} SET name = ${ph(1)}, kind = ${ph(2)}, team = ${ph(3)}, responsible_person = ${ph(4)}, revoked_at = ${ph(5)} WHERE id = ${ph(6)}`,
        [updated.name, updated.kind, updated.team, updated.responsiblePerson, updated.revokedAt, id]
      );
      return updated;
    },
    async delete(id: string) {
      return (await execute(`DELETE FROM ${t("consumers")} WHERE id = ${ph(1)}`, [id])) > 0;
    }
  };

  const credentials = {
    async create(credential: Record<string, any>) {
      const input = snapshot(credential);
      const id = input.id || randomId("cred");
      const item: AnyRecord = { ...input, id, createdAt: new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("credentials")}
           (id, consumer_id, name, token_hash, token_prefix, expires_at, last_used_at, revoked_at, created_at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)})`,
        [
          id,
          item.consumerId || null,
          item.name || null,
          item.tokenHash || null,
          item.tokenPrefix || null,
          item.expiresAt || null,
          item.lastUsedAt || null,
          item.revokedAt || null,
          item.createdAt
        ]
      );
      return item;
    },
    async getByHash(tokenHash: string) {
      const rows = await query(
        `SELECT * FROM ${t("credentials")} WHERE token_hash = ${ph(1)} AND revoked_at IS NULL`,
        [tokenHash]
      );
      return rows.length === 0 ? null : mapCredentialRow(rows[0], mapperHelpers);
    },
    async listForConsumer(consumerId: string) {
      const rows = await query(
        `SELECT * FROM ${t("credentials")} WHERE consumer_id = ${ph(1)} ORDER BY created_at ASC, id ASC`,
        [consumerId]
      );
      return rows.map((row) => mapCredentialRow(row, mapperHelpers));
    },
    async revoke(id: string) {
      return (
        (await execute(`UPDATE ${t("credentials")} SET revoked_at = ${ph(1)} WHERE id = ${ph(2)}`, [
          new Date().toISOString(),
          id
        ])) > 0
      );
    },
    async update(id: string, patch: Record<string, any>) {
      const rows = await query(`SELECT * FROM ${t("credentials")} WHERE id = ${ph(1)}`, [id]);
      if (rows.length === 0) return null;
      const row = rows[0];
      const safePatch = { ...snapshot(patch) };
      const lastUsedAt = safePatch.lastUsedAt !== undefined ? safePatch.lastUsedAt : toIso(row.last_used_at);
      const revokedAt = safePatch.revokedAt !== undefined ? safePatch.revokedAt : toIso(row.revoked_at);
      await execute(`UPDATE ${t("credentials")} SET last_used_at = ${ph(1)}, revoked_at = ${ph(2)} WHERE id = ${ph(3)}`, [
        lastUsedAt,
        revokedAt,
        id
      ]);
      return { ...mapCredentialRow(row, mapperHelpers), lastUsedAt, revokedAt };
    }
  };

  const bindings = {
    async create(binding: Record<string, any>) {
      const input = snapshot(binding);
      const id = input.id || randomId("bind");
      const item: AnyRecord = { ...input, id, createdAt: new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("bindings")}
           (id, consumer_id, api_id, environment, allowed_fields, rate_limit_per_min, expires_at, approved_by, revoked_at, created_at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)})`,
        [
          id,
          item.consumerId,
          item.apiId,
          item.environment || "prod",
          JSON.stringify(item.allowedFields || []),
          toNum(item.rateLimitPerMin) || 100,
          item.expiresAt || null,
          item.approvedBy || null,
          item.revokedAt || null,
          item.createdAt
        ]
      );
      return item;
    },
    async get(id: string) {
      const rows = await query(`SELECT * FROM ${t("bindings")} WHERE id = ${ph(1)}`, [id]);
      return rows.length > 0 ? mapBindingRow(rows[0], mapperHelpers) : null;
    },
    async list(filter: Record<string, any> = {}) {
      const params: unknown[] = [];
      let where = "WHERE 1=1";
      if (filter.consumerId) {
        params.push(filter.consumerId);
        where += ` AND consumer_id = ${ph(params.length)}`;
      }
      if (filter.apiId) {
        params.push(filter.apiId);
        where += ` AND api_id = ${ph(params.length)}`;
      }
      if (filter.environment) {
        params.push(filter.environment);
        where += ` AND environment = ${ph(params.length)}`;
      }
      const rows = await query(`SELECT * FROM ${t("bindings")} ${where} ORDER BY created_at ASC, id ASC`, params);
      return rows.map((row) => mapBindingRow(row, mapperHelpers));
    },
    async update(id: string, patch: Record<string, any>) {
      const item = await bindings.get(id);
      if (!item) return null;
      const safePatch = { ...snapshot(patch) };
      delete safePatch.id;
      delete safePatch.consumerId;
      delete safePatch.apiId;
      delete safePatch.environment;
      const updated = { ...item, ...safePatch };
      await execute(
        `UPDATE ${t("bindings")} SET allowed_fields = ${ph(1)}, rate_limit_per_min = ${ph(2)}, expires_at = ${ph(3)}, revoked_at = ${ph(4)} WHERE id = ${ph(5)}`,
        [JSON.stringify(updated.allowedFields || []), toNum(updated.rateLimitPerMin), updated.expiresAt, updated.revokedAt, id]
      );
      return updated;
    },
    async delete(id: string) {
      return (await execute(`DELETE FROM ${t("bindings")} WHERE id = ${ph(1)}`, [id])) > 0;
    }
  };

  const invocations = {
    async create(record: Record<string, any>) {
      const input = snapshot(record);
      const id = input.id || randomId("inv", 8);
      const item: AnyRecord = { ...input, id, at: input.at || new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("invocations")}
           (id, trace_id, consumer_id, binding_id, api_id, release_no, environment, channel, param_hash, fields_returned, row_count, truncated, outcome, duration_ms, request_id, at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)}, ${ph(11)}, ${ph(12)}, ${ph(13)}, ${ph(14)}, ${ph(15)}, ${ph(16)})`,
        [
          id,
          item.traceId || null,
          item.consumerId || null,
          item.bindingId || null,
          item.apiId || null,
          toNum(item.releaseNo),
          item.environment || "prod",
          item.channel || "http",
          item.paramHash || "none",
          JSON.stringify(item.fieldsReturned || []),
          toNum(item.rowCount) || 0,
          boolIn(Boolean(item.truncated)),
          item.outcome || "OK",
          toNum(item.durationMs) || 0,
          item.requestId || null,
          item.at
        ]
      );
      return item;
    },
    async list(filter: Record<string, any> = {}) {
      const params: unknown[] = [];
      let where = "WHERE 1=1";
      if (filter.apiId) {
        params.push(filter.apiId);
        where += ` AND api_id = ${ph(params.length)}`;
      }
      if (filter.consumerId) {
        params.push(filter.consumerId);
        where += ` AND consumer_id = ${ph(params.length)}`;
      }
      if (filter.outcome) {
        params.push(filter.outcome);
        where += ` AND outcome = ${ph(params.length)}`;
      }
      const rows = await query(`SELECT * FROM ${t("invocations")} ${where} ORDER BY at DESC, id DESC`, params);
      return rows.map((row) => ({
        id: row.id,
        traceId: row.trace_id,
        consumerId: row.consumer_id,
        bindingId: row.binding_id,
        apiId: row.api_id,
        releaseNo: toNum(row.release_no),
        environment: row.environment || "prod",
        channel: row.channel,
        paramHash: row.param_hash,
        fieldsReturned: jsonOut<string[]>(row.fields_returned, []),
        rowCount: toNum(row.row_count),
        truncated: Boolean(row.truncated),
        outcome: row.outcome,
        durationMs: toNum(row.duration_ms),
        requestId: row.request_id,
        at: toIso(row.at)
      }));
    },
    async purgeOlderThan(days: number) {
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      return withWriteTx(async () => {
        if (beforeRetentionDelete) await beforeRetentionDelete();
        return execute(`DELETE FROM ${t("invocations")} WHERE at < ${ph(1)}`, [cutoff]);
      });
    }
  };

  const datasources: Record<string, any> = {
    async create(datasource: Record<string, any>) {
      const input = snapshot(datasource);
      const id = input.id || randomId("ds");
      const encrypted = input.connection ? secretBox.encryptSecret(JSON.stringify(input.connection)) : null;
      const item: AnyRecord = { ...input, id, createdAt: new Date().toISOString() };
      await execute(
        `INSERT INTO ${t("datasources")} (id, name, dialect, status, environment, connection_enc, created_at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)})`,
        [id, item.name || id, item.dialect || "postgresql", item.status || "connected", item.environment || "prod", encrypted, item.createdAt]
      );
      return { id: item.id, name: item.name, dialect: item.dialect, status: item.status, environment: item.environment || "prod" };
    },
    async get(id: string) {
      const rows = await query(`SELECT * FROM ${t("datasources")} WHERE id = ${ph(1)}`, [id]);
      return rows.length === 0 ? null : mapDatasourceRecord(rows[0]);
    },
    async update(id: string, patch: Record<string, any>) {
      const rows = await query(`SELECT * FROM ${t("datasources")} WHERE id = ${ph(1)}`, [id]);
      if (rows.length === 0) return null;
      const row = rows[0];
      const safePatch = { ...snapshot(patch) };
      delete safePatch.id;
      delete safePatch.dialect;
      let encrypted = row.connection_enc;
      if (safePatch.connection) {
        encrypted = secretBox.encryptSecret(JSON.stringify(safePatch.connection));
      }
      const name = safePatch.name !== undefined ? safePatch.name : row.name;
      const status = safePatch.status !== undefined ? safePatch.status : row.status;
      const environment = safePatch.environment !== undefined ? safePatch.environment : row.environment || "prod";
      await execute(
        `UPDATE ${t("datasources")} SET name = ${ph(1)}, status = ${ph(2)}, environment = ${ph(3)}, connection_enc = ${ph(4)} WHERE id = ${ph(5)}`,
        [name, status, environment, encrypted, id]
      );
      return { id: row.id, name, dialect: row.dialect, status, environment };
    },
    async list() {
      const rows = await query(
        `SELECT id, name, dialect, status, environment, created_at FROM ${t("datasources")} ORDER BY created_at ASC, id ASC`,
        []
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        dialect: row.dialect,
        status: row.status,
        environment: row.environment || "prod",
        createdAt: toIso(row.created_at)
      }));
    },
    async delete(id: string) {
      return (await execute(`DELETE FROM ${t("datasources")} WHERE id = ${ph(1)}`, [id])) > 0;
    },
    async reencryptIfFingerprint(id: string, expectedFingerprint: string | null | undefined) {
      return withWriteTx(async () => {
        const rows = await query(
          `SELECT id, connection_enc FROM ${t("datasources")} WHERE id = ${ph(1)}${forUpdateSql}`,
          [id]
        );
        if (rows.length === 0) return { ok: false, reason: "missing" };
        const row = rows[0];
        if (row.connection_enc === null || row.connection_enc === undefined) {
          return { ok: false, reason: "missing-connection" };
        }
        const fingerprint = crypto.createHash("sha256").update(String(row.connection_enc)).digest("hex").slice(0, 16);
        if (expectedFingerprint !== undefined && expectedFingerprint !== null && fingerprint !== expectedFingerprint) {
          return { ok: false, reason: "concurrent" };
        }
        const connection = readStoredConnection(secretBox, row.connection_enc, row.id);
        const reencrypted = secretBox.encryptSecret(JSON.stringify(connection));
        await execute(
          `UPDATE ${t("datasources")} SET connection_enc = ${ph(1)} WHERE id = ${ph(2)} AND connection_enc = ${ph(3)}`,
          [reencrypted, id, row.connection_enc]
        );
        return {
          ok: true,
          keyVersion: typeof secretBox.keyVersionOf === "function" ? secretBox.keyVersionOf(reencrypted) : null
        };
      });
    }
  };

  if (boundedRead) {
    datasources.getWithin = async function getWithin(id: string, deadline: any) {
      if (typeof id !== "string" || id.length === 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "A data source id is required");
      }
      const result = await boundedRead(`SELECT * FROM ${t("datasources")} WHERE id = ${ph(1)}`, [id], deadline, "datasource-read");
      if (result.rows.length === 0) return null;
      const mapped = mapDatasourceRecord(result.rows[0]);
      if (deadline && typeof deadline.assertAlive === "function") {
        deadline.assertAlive("datasource-read");
      }
      return mapped;
    };
  }

  const datasourceKeyVersions = {
    async list() {
      const rows = await query(`SELECT id, connection_enc FROM ${t("datasources")}`, []);
      return rows.map((row) => ({
        id: row.id,
        keyVersion: typeof secretBox.keyVersionOf === "function" ? secretBox.keyVersionOf(row.connection_enc) : null,
        ciphertextFingerprint:
          row.connection_enc === null || row.connection_enc === undefined
            ? null
            : crypto.createHash("sha256").update(String(row.connection_enc)).digest("hex").slice(0, 16)
      }));
    }
  };

  const accounts = {
    async create(account: Record<string, any>) {
      const input = snapshot(account);
      const kind = input.kind === "service" ? "service" : "person";
      const status = input.status || "active";
      await execute(
        `INSERT INTO ${t("accounts")} (id, name, kind, roles, team, status, created_at) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)})`,
        [input.id, input.name || input.id, kind, JSON.stringify(input.roles || []), input.team || "default", status, new Date().toISOString()]
      );
      return { ...input, kind, status };
    },
    async get(id: string) {
      const rows = await query(`SELECT * FROM ${t("accounts")} WHERE id = ${ph(1)}`, [id]);
      return rows.length > 0 ? mapAccountRow(rows[0], mapperHelpers) : null;
    },
    async list() {
      const rows = await query(`SELECT * FROM ${t("accounts")} ORDER BY created_at ASC, id ASC`, []);
      return rows.map((row) => mapAccountRow(row, mapperHelpers));
    },
    async update(id: string, patch: Record<string, any>) {
      const existing = await accounts.get(id);
      if (!existing) return null;
      const safePatch = { ...snapshot(patch) };
      delete safePatch.id;
      const updated = { ...existing, ...safePatch, id };
      await execute(
        `UPDATE ${t("accounts")} SET name = ${ph(1)}, kind = ${ph(2)}, roles = ${ph(3)}, team = ${ph(4)}, status = ${ph(5)} WHERE id = ${ph(6)}`,
        [updated.name, updated.kind === "service" ? "service" : "person", JSON.stringify(updated.roles || []), updated.team, updated.status, id]
      );
      return updated;
    }
  };

  const authorTokens = {
    async create(token: Record<string, any>) {
      const input = snapshot(token);
      const id = input.id || randomId("tok", 8);
      const ipAllowlist = Array.isArray(input.ipAllowlist) ? input.ipAllowlist : [];
      await execute(
        `INSERT INTO ${t("author_tokens")}
           (id, token_hash, account_id, roles, team, scope, token_kind, ip_allowlist, name, token_prefix, last_used_at, expires_at, revoked_at, created_at)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)}, ${ph(11)}, ${ph(12)}, ${ph(13)}, ${ph(14)})`,
        [
          id,
          input.tokenHash,
          input.accountId,
          JSON.stringify(input.roles || []),
          input.team || "default",
          input.scope || "author",
          input.tokenKind || null,
          JSON.stringify(ipAllowlist),
          input.name || "author-token",
          input.tokenPrefix || null,
          input.lastUsedAt || null,
          input.expiresAt || null,
          input.revokedAt || null,
          input.createdAt || new Date().toISOString()
        ]
      );
      return { ...input, id, ipAllowlist };
    },
    async getByHash(tokenHash: string) {
      const rows = await query(`SELECT * FROM ${t("author_tokens")} WHERE token_hash = ${ph(1)}`, [tokenHash]);
      return rows.length > 0 ? mapAuthorTokenRow(rows[0], mapperHelpers) : null;
    },
    async getById(id: string) {
      const rows = await query(`SELECT * FROM ${t("author_tokens")} WHERE id = ${ph(1)}`, [id]);
      return rows.length > 0 ? mapAuthorTokenRow(rows[0], mapperHelpers) : null;
    },
    async list(filter: Record<string, any> = {}) {
      const params: unknown[] = [];
      let where = "WHERE 1=1";
      if (filter.accountId) {
        params.push(filter.accountId);
        where += ` AND account_id = ${ph(params.length)}`;
      }
      const rows = await query(`SELECT * FROM ${t("author_tokens")} ${where} ORDER BY created_at DESC, id DESC`, params);
      return rows.map((row) => {
        const mapped = mapAuthorTokenRow(row, mapperHelpers) as Record<string, any>;
        delete mapped.tokenHash;
        return mapped;
      });
    },
    async update(tokenHash: string, patch: Record<string, any>) {
      const item = await authorTokens.getByHash(tokenHash);
      if (!item) return null;
      const safePatch = { ...snapshot(patch) };
      delete safePatch.id;
      delete safePatch.tokenHash;
      delete safePatch.accountId;
      const updated = { ...item, ...safePatch };
      await execute(
        `UPDATE ${t("author_tokens")} SET revoked_at = ${ph(1)}, last_used_at = ${ph(2)} WHERE token_hash = ${ph(3)}`,
        [updated.revokedAt, updated.lastUsedAt, tokenHash]
      );
      return updated;
    },
    async revoke(idOrHash: string) {
      return (
        (await execute(
          `UPDATE ${t("author_tokens")} SET revoked_at = ${ph(1)} WHERE (id = ${ph(2)} OR token_hash = ${ph(3)}) AND revoked_at IS NULL`,
          [new Date().toISOString(), idOrHash, idOrHash]
        )) > 0
      );
    }
  };

  const auditEvents = {
    async create(event: Record<string, any>) {
      const input = snapshot(event);
      const id = input.id || randomId("aud", 8);
      const at = input.at || new Date().toISOString();
      const actor = input.actor && typeof input.actor === "object" ? input.actor : null;
      const actorId = input.actorId || (actor ? actor.id : String(input.actor || "")) || null;
      const actorRoles = input.actorRoles || (actor ? actor.roles : []) || [];
      const actorTeam = input.actorTeam || (actor ? actor.team : null) || null;
      const details = input.details && typeof input.details === "object" ? input.details : {};
      const chainRow = {
        id,
        traceId: input.traceId || null,
        actorId,
        actorRoles,
        actorTeam,
        action: input.action || "UNKNOWN",
        targetType: input.targetType || null,
        targetId: input.targetId || null,
        summary: input.summary || "",
        details,
        at
      };
      const attemptInsert = () =>
        withAuditTx(async () => {
          const head = auditChain
            ? await query(
                `SELECT sequence, hmac FROM ${t("audit_events")} WHERE sequence IS NOT NULL ORDER BY sequence DESC LIMIT 1`,
                []
              )
            : [];
          const previous = head[0] ? { sequence: Number(head[0].sequence), hmac: head[0].hmac } : null;
          const link = auditChain ? auditChain.link(previous, chainRow) : { sequence: null, prevHash: null, hmac: null };
          await execute(
            `INSERT INTO ${t("audit_events")}
               (id, sequence, prev_hash, hmac, trace_id, actor_id, actor_roles, actor_team, action, target_type, target_id, summary, details, at)
             VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)}, ${ph(11)}, ${ph(12)}, ${ph(13)}, ${ph(14)})`,
            [
              id,
              link.sequence,
              link.prevHash,
              link.hmac,
              chainRow.traceId,
              actorId,
              JSON.stringify(actorRoles),
              actorTeam,
              chainRow.action,
              chainRow.targetType,
              chainRow.targetId,
              chainRow.summary,
              JSON.stringify(details),
              at
            ]
          );
          return link;
        });

      let link: { sequence: number | null; prevHash: string | null; hmac: string | null };
      for (let attempt = 0; ; attempt += 1) {
        try {
          link = await attemptInsert();
          break;
        } catch (error) {
          if (auditChain && isUniqueViolation(error) && attempt < 3) continue;
          throw error;
        }
      }
      return link.sequence === null
        ? { ...input, id, at, sequence: null, prevHash: null, hmac: null }
        : { ...input, id, at, sequence: link.sequence, prevHash: link.prevHash, hmac: link.hmac };
    },
    async list(filter: Record<string, any> = {}) {
      const limit = resolveAuditLimit(filter.limit, 100);
      const params: unknown[] = [];
      let where = "WHERE 1=1";
      if (filter.action) {
        params.push(filter.action);
        where += ` AND action = ${ph(params.length)}`;
      }
      if (filter.targetId) {
        params.push(filter.targetId);
        where += ` AND target_id = ${ph(params.length)}`;
      }
      if (filter.actorId) {
        params.push(filter.actorId);
        where += ` AND actor_id = ${ph(params.length)}`;
      }
      params.push(limit);
      const rows = await query(
        `SELECT * FROM ${t("audit_events")} ${where} ORDER BY at DESC, id DESC LIMIT ${ph(params.length)}`,
        params
      );
      return rows.map((row) => mapAuditRow(row, mapperHelpers, true));
    },
    async chain(filter: Record<string, any> = {}) {
      const limit = resolveAuditLimit(filter.limit, 1000);
      const after = Number.isInteger(filter.afterSequence) ? filter.afterSequence : -1;
      const rows = await query(
        `SELECT * FROM ${t("audit_events")} WHERE sequence IS NOT NULL AND sequence > ${ph(1)} ORDER BY sequence ASC LIMIT ${ph(2)}`,
        [after, limit]
      );
      return rows.map((row) => ({ ...mapAuditRow(row, mapperHelpers, true), sequence: Number(row.sequence) }));
    },
    async chainHead() {
      const rows = await query(
        `SELECT sequence, hmac, (SELECT COUNT(*) FROM ${t("audit_events")} WHERE sequence IS NOT NULL) AS total
         FROM ${t("audit_events")} WHERE sequence IS NOT NULL ORDER BY sequence DESC LIMIT 1`,
        []
      );
      return rows[0]
        ? { headSequence: Number(rows[0].sequence), headHash: rows[0].hmac, count: Number(rows[0].total) }
        : { headSequence: 0, headHash: null, count: 0 };
    },
    async getChainStart() {
      const rows = await query(`SELECT value FROM ${t("store_meta")} WHERE key = 'audit.chainStart'`, []);
      return rows.length === 0 ? null : JSON.parse(rows[0].value);
    },
    async purgeOlderThan(days: number) {
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      return withWriteTx(async () => {
        if (beforeRetentionDelete) await beforeRetentionDelete();
        if (!auditChain) {
          return execute(`DELETE FROM ${t("audit_events")} WHERE at < ${ph(1)}`, [cutoff]);
        }
        const rows = (
          await query(`SELECT * FROM ${t("audit_events")} WHERE sequence IS NOT NULL ORDER BY sequence ASC`, [])
        ).map((row) => ({ ...mapAuditRow(row, mapperHelpers, true), sequence: Number(row.sequence) }));
        const boundaryRows = await query(`SELECT value FROM ${t("store_meta")} WHERE key = 'audit.chainStart'`, []);
        const existingBoundary = boundaryRows[0] ? JSON.parse(boundaryRows[0].value) : null;
        const plan = auditChain.planPurge({ rows, boundary: existingBoundary, cutoffMs: Date.parse(cutoff) });
        if (plan.prunedIds.length === 0) return 0;
        await writeMetaRow("audit.chainStart", JSON.stringify(plan.boundary));
        if (deleteAuditByIds) return deleteAuditByIds(plan.prunedIds);
        let removed = 0;
        for (const id of plan.prunedIds) {
          removed += await execute(`DELETE FROM ${t("audit_events")} WHERE id = ${ph(1)}`, [id]);
        }
        return removed;
      });
    }
  };

  const meta = {
    async get(key: string) {
      const rows = await query(`SELECT value FROM ${t("store_meta")} WHERE key = ${ph(1)}`, [key]);
      return rows.length === 0 ? null : readMetaJson(key, rows[0].value);
    },
    async set(key: string, value: unknown) {
      const encoded = JSON.stringify(value === undefined ? null : value);
      if (Buffer.byteLength(encoded, "utf8") > META_MAX_BYTES) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `store metadata '${key}' exceeds the ${META_MAX_BYTES}-byte limit`);
      }
      await writeMetaRow(key, encoded);
      return value;
    },
    async delete(key: string) {
      return (await execute(`DELETE FROM ${t("store_meta")} WHERE key = ${ph(1)}`, [key])) > 0;
    },
    async list(prefix: string | null = null) {
      const rows = await query(`SELECT key, value FROM ${t("store_meta")} ORDER BY key ASC`, []);
      return rows
        .filter((row) => prefix === null || String(row.key).startsWith(prefix))
        .map((row) => ({ key: row.key, value: readMetaJson(String(row.key), row.value) }));
    }
  };

  return {
    apis,
    candidates,
    approvals,
    releases,
    activations,
    consumers,
    credentials,
    bindings,
    invocations,
    datasources,
    datasourceKeyVersions,
    accounts,
    authorTokens,
    auditEvents,
    meta
  };
}

module.exports = {
  createSqlRepositories,
  mapAccountRow,
  mapAuthorTokenRow,
  mapBindingRow,
  mapCredentialRow
};
