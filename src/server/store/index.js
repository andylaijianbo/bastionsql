const crypto = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { encryptSecret, decryptSecret, createSecretBox } = require("./crypto");
const { createSqliteStore } = require("./sqlite");
const { createPostgresStore } = require("./postgres");
const { deepClone, snapshotWriteArgs } = require("./clone");
const { createMemorySessionNamespaces } = require("./memory-session");
const { createAuditStoreChain, deriveAuditChainKey } = require("../operations/audit-store-chain");
const { CODES, KernelError } = require("../../kernel/errors");
const {
  COLLECTIONS,
  SNAPSHOT_VERSION,
  assertEmptyImportAllowed,
  assertNoCryptoOverride,
  assertSnapshotCiphertexts,
  countSnapshotRecords,
  createExportCounter,
  decryptConnectionObject,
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

function duplicateError(kind, id) {
  return new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${kind} '${id}' already exists`);
}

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

function createMemoryState() {
  return {
    apis: new Map(),
    candidates: new Map(),
    approvals: [],
    releases: new Map(), // key: `${apiId}:${releaseNo}`
    activations: [],
    consumers: new Map(),
    credentials: new Map(), // key: credentialId
    bindings: new Map(),
    invocations: [],
    datasources: new Map(),
    accounts: new Map(), // local user accounts
    authorTokens: new Map(), // tokenHash -> tokenInfo
    auditEvents: [],
    // Signed retention boundary for the audit chain (R207-05): the sequence
    // intervals a controlled purge removed. Null until the first purge.
    auditChainStart: null,
    // Generic store-local metadata (identity links, operational anchors). Not
    // part of the portable snapshot: it is rebuildable operational state.
    meta: new Map(),
    // Person sessions and one-time login-flow records (review-05/50). These are
    // short-lived security state, deliberately NOT part of the export/import
    // snapshot: a data migration must not resurrect a live session.
    sessions: new Map(), // sessionId -> record
    oneTime: new Map() // `${kind}\u0000${digest}` -> { kind, digest, scope, record }
  };
}

function cloneState(state) {
  const clone = {};
  for (const [key, container] of Object.entries(state)) {
    if (container instanceof Map) {
      clone[key] = new Map(container);
    } else if (Array.isArray(container)) {
      clone[key] = container.slice();
    } else {
      clone[key] = deepClone(container);
    }
  }
  return clone;
}

function createMemoryStore(options = {}) {
  // A caller may inject a versioned provider; otherwise the single-key secret
  // box is used.
  const secretBox =
    options.crypto ||
    createSecretBox({
      secretKey: options.secretKey,
      devInsecure: options.devInsecure,
      nodeEnv: options.nodeEnv
    });
  const asyncLocal = new AsyncLocalStorage();
  // Tamper-evident chain over the stored audit rows (ADR-0033). The key is
  // derived from the instance secret and never stored in the audit table.
  const auditKeySource =
    options.auditKeyMaterial !== undefined
      ? options.auditKeyMaterial
      : typeof secretBox.getSecretKey === "function"
        ? secretBox.getSecretKey()
        : null;
  const auditChain = auditKeySource === null ? null : createAuditStoreChain({ hmacKey: deriveAuditChainKey(auditKeySource) });
  let committed = createMemoryState();
  let tail = Promise.resolve();
  let routeVersion = 1;

  function enqueue(fn) {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Queue wait is itself bounded by the caller's total budget. The queued work
   * still re-checks the deadline when (and if) it is finally dequeued, so a
   * predecessor that never returns cannot both stall the caller forever and
   * later mutate committed state behind a timeout.
   */
  function enqueueBounded(fn, deadline, phase) {
    const run = enqueue(fn);
    return raceDeadline(run, deadline, phase || "queue");
  }

  function activeContext() {
    const ctx = asyncLocal.getStore();
    return ctx && !ctx.finished ? ctx : null;
  }

  function currentState() {
    const ctx = activeContext();
    return ctx ? ctx.state : committed;
  }

  function inTransaction() {
    return Boolean(activeContext());
  }

  // Serializes every write against a shallow CoW snapshot of the store so that
  // concurrent requests never clobber each other without deep-cloning untouched collections.
  async function mutate(fn, deadline) {
    if (inTransaction()) return fn(currentState());
    if (!deadline) {
      return enqueue(async () => {
        const draft = cloneState(committed);
        const ctx = { state: draft, finished: false };
        let result;
        try {
          result = await asyncLocal.run(ctx, () => fn(draft));
        } finally {
          ctx.finished = true;
        }
        committed = draft;
        return result;
      });
    }
    return enqueueBounded(async () => {
      const draft = cloneState(committed);
      const ctx = { state: draft, finished: false };
      let result;
      try {
        result = await asyncLocal.run(ctx, () => fn(draft));
      } finally {
        ctx.finished = true;
      }
      // The final deadline check sits directly before the committed state is
      // swapped in. Building, cloning or mapping beforehand is not enough: an
      // expired budget must never publish a partial import.
      if (deadline) deadline.assertAlive("commit");
      committed = draft;
      return result;
    }, deadline, "queue");
  }

  async function transaction(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("store.transaction(fn) requires a function");
    }
    if (inTransaction()) return fn();
    return enqueue(async () => {
      const draft = cloneState(committed);
      const ctx = { state: draft, finished: false };
      let result;
      try {
        result = await asyncLocal.run(ctx, () => fn());
      } finally {
        // Once the transaction settles, its async context must not be able to
        // keep mutating the state that is about to be promoted to committed.
        ctx.finished = true;
      }
      committed = draft;
      return result;
    });
  }

  const store = {
    kind: "memory",
    transaction,
    getRouteVersion() {
      return routeVersion;
    },

    apis: {
      async get(id) {
        const item = currentState().apis.get(id);
        return item ? deepClone(item) : null;
      },
      async upsert(api) {
        return mutate((state) => {
          const existing = state.apis.get(api.id) || {};
          const merged = { ...existing, ...api, updatedAt: new Date().toISOString() };
          state.apis.set(api.id, merged);
          routeVersion += 1;
          return deepClone(merged);
        });
      },
      async list() {
        return Array.from(currentState().apis.values())
          .sort((a, b) => String(a.id).localeCompare(String(b.id)))
          .map(deepClone);
      }
    },

    candidates: {
      async create(candidate) {
        return mutate((state) => {
          const id = candidate.id || `cand_${crypto.randomBytes(6).toString("hex")}`;
          if (state.candidates.has(id)) throw duplicateError("Candidate", id);
          const item = { ...candidate, id, createdAt: candidate.createdAt || new Date().toISOString() };
          state.candidates.set(id, item);
          return deepClone(item);
        });
      },
      async get(id) {
        const item = currentState().candidates.get(id);
        return item ? deepClone(item) : null;
      },
      async update(id, patch) {
        return mutate((state) => {
          const item = state.candidates.get(id);
          if (!item) return null;
          const clean = { ...patch };
          delete clean.id;
          const updated = { ...item, ...clean, id };
          state.candidates.set(id, updated);
          return deepClone(updated);
        });
      },
      async list(filter = {}) {
        let list = Array.from(currentState().candidates.values());
        if (filter.apiId) list = list.filter((c) => c.apiId === filter.apiId);
        if (filter.state) list = list.filter((c) => c.state === filter.state);
        list.sort((a, b) => {
          const at = String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
          return at !== 0 ? at : String(a.id).localeCompare(String(b.id));
        });
        return list.map(deepClone);
      },
      async findOpenByHash(apiId, hash) {
        for (const c of currentState().candidates.values()) {
          if (
            c.apiId === apiId &&
            c.definitionHash === hash &&
            ["Proposed", "Ready", "AwaitingApproval"].includes(c.state)
          ) {
            return deepClone(c);
          }
        }
        return null;
      }
    },

    approvals: {
      async create(record) {
        return mutate((state) => {
          const requestedId = record.id;
          if (requestedId && state.approvals.some((a) => a.id === requestedId)) {
            throw duplicateError("Approval", requestedId);
          }
          const item = {
            ...record,
            id: record.id || `appr_${crypto.randomBytes(6).toString("hex")}`,
            at: record.at || new Date().toISOString()
          };
          state.approvals.push(item);
          return deepClone(item);
        });
      },
      async listForCandidate(candidateId) {
        return currentState()
          .approvals.filter((a) => a.candidateId === candidateId)
          .map(deepClone);
      }
    },

    releases: {
      async create(release) {
        return mutate((state) => {
          const key = `${release.apiId}:${release.releaseNo}`;
          if (state.releases.has(key)) {
            throw new Error(
              `Release ${release.releaseNo} already exists for '${release.apiId}' - releases are append-only`
            );
          }
          const item = { ...release, activatedAt: release.activatedAt || new Date().toISOString() };
          state.releases.set(key, item);
          routeVersion += 1;
          return deepClone(item);
        });
      },
      async get(apiId, releaseNo) {
        const item = currentState().releases.get(`${apiId}:${releaseNo}`);
        return item ? deepClone(item) : null;
      },
      /**
       * The active release for one API *and one environment* (review-06 §1).
       * Legacy data has no map: the single `activeReleaseNo` is the prod
       * pointer and never resolves for another environment.
       */
      async getActive(apiId, environment = "prod") {
        const state = currentState();
        const api = state.apis.get(apiId);
        if (!api) return null;
        const pointers = api.activeReleases && typeof api.activeReleases === "object" ? api.activeReleases : null;
        let releaseNo = pointers && pointers[environment] !== undefined ? pointers[environment] : null;
        if (releaseNo === null || releaseNo === undefined) {
          if (environment !== "prod") return null;
          releaseNo = api.activeReleaseNo;
        }
        if (releaseNo === null || releaseNo === undefined) return null;
        const item = state.releases.get(`${apiId}:${releaseNo}`);
        return item ? deepClone(item) : null;
      },
      async list(apiId) {
        const prefix = `${apiId}:`;
        const list = [];
        for (const [key, value] of currentState().releases.entries()) {
          if (key.startsWith(prefix)) list.push(deepClone(value));
        }
        list.sort((a, b) => a.releaseNo - b.releaseNo);
        return list;
      },
      async listActive(environment = "prod") {
        const state = currentState();
        const result = [];
        const apisList = Array.from(state.apis.values()).sort((a, b) => String(a.id).localeCompare(String(b.id)));
        for (const api of apisList) {
          const pointers = api.activeReleases && typeof api.activeReleases === "object" ? api.activeReleases : null;
          let releaseNo = pointers && pointers[environment] !== undefined ? pointers[environment] : null;
          if (releaseNo === null || releaseNo === undefined) {
            if (environment !== "prod") continue;
            releaseNo = api.activeReleaseNo;
          }
          if (releaseNo === null || releaseNo === undefined) continue;
          const rel = state.releases.get(`${api.id}:${releaseNo}`);
          if (rel) {
            result.push({ api: deepClone(api), release: deepClone(rel) });
          }
        }
        return result;
      }
    },

    activations: {
      async create(event) {
        return mutate((state) => {
          const item = {
            ...event,
            id: event.id || `act_${crypto.randomBytes(6).toString("hex")}`,
            at: event.at || new Date().toISOString()
          };
          state.activations.push(item);
          routeVersion += 1;
          return deepClone(item);
        });
      },
      async list(apiId) {
        return currentState()
          .activations.filter((a) => a.apiId === apiId)
          .map(deepClone);
      }
    },

    consumers: {
      async create(consumer) {
        return mutate((state) => {
          const id = consumer.id || `cons_${crypto.randomBytes(6).toString("hex")}`;
          if (state.consumers.has(id)) throw duplicateError("Consumer", id);
          const item = { ...consumer, id, createdAt: new Date().toISOString() };
          state.consumers.set(id, item);
          return deepClone(item);
        });
      },
      async get(id) {
        const item = currentState().consumers.get(id);
        return item ? deepClone(item) : null;
      },
      async list() {
        return Array.from(currentState().consumers.values()).map(deepClone);
      },
      async update(id, patch) {
        return mutate((state) => {
          const item = state.consumers.get(id);
          if (!item) return null;
          const updated = { ...item, ...patch };
          state.consumers.set(id, updated);
          return deepClone(updated);
        });
      },
      async delete(id) {
        return mutate((state) => state.consumers.delete(id));
      }
    },

    credentials: {
      async create(cred) {
        return mutate((state) => {
          const id = cred.id || `cred_${crypto.randomBytes(6).toString("hex")}`;
          if (state.credentials.has(id)) throw duplicateError("Credential", id);
          const item = { ...cred, id, createdAt: new Date().toISOString() };
          state.credentials.set(id, item);
          return deepClone(item);
        });
      },
      async getByHash(hash) {
        for (const c of currentState().credentials.values()) {
          if (c.tokenHash === hash && !c.revokedAt) return deepClone(c);
        }
        return null;
      },
      async listForConsumer(consumerId) {
        return Array.from(currentState().credentials.values())
          .filter((c) => c.consumerId === consumerId)
          .map(deepClone);
      },
      async revoke(id) {
        return mutate((state) => {
          const item = state.credentials.get(id);
          if (!item) return false;
          state.credentials.set(id, { ...item, revokedAt: new Date().toISOString() });
          return true;
        });
      },
      async update(id, patch) {
        return mutate((state) => {
          const item = state.credentials.get(id);
          if (!item) return null;
          const updated = { ...item, ...patch };
          state.credentials.set(id, updated);
          return deepClone(updated);
        });
      }
    },

    bindings: {
      async create(binding) {
        return mutate((state) => {
          const id = binding.id || `bind_${crypto.randomBytes(6).toString("hex")}`;
          if (state.bindings.has(id)) throw duplicateError("Binding", id);
          const item = { ...binding, id, createdAt: new Date().toISOString() };
          state.bindings.set(id, item);
          return deepClone(item);
        });
      },
      async get(id) {
        const item = currentState().bindings.get(id);
        return item ? deepClone(item) : null;
      },
      async list(filter = {}) {
        let list = Array.from(currentState().bindings.values());
        if (filter.consumerId) list = list.filter((b) => b.consumerId === filter.consumerId);
        if (filter.apiId) list = list.filter((b) => b.apiId === filter.apiId);
        if (filter.environment) list = list.filter((b) => b.environment === filter.environment);
        return list.map(deepClone);
      },
      async update(id, patch) {
        return mutate((state) => {
          const item = state.bindings.get(id);
          if (!item) return null;
          const updated = { ...item, ...patch };
          state.bindings.set(id, updated);
          return deepClone(updated);
        });
      },
      async delete(id) {
        return mutate((state) => state.bindings.delete(id));
      }
    },

    invocations: {
      async create(record) {
        if (inTransaction()) {
          return mutate((state) => {
            const id = record.id || `inv_${crypto.randomBytes(8).toString("hex")}`;
            const item = { ...record, id, at: record.at || new Date().toISOString() };
            state.invocations.push(item);
            return deepClone(item);
          });
        }
        return enqueue(() => {
          const id = record.id || `inv_${crypto.randomBytes(8).toString("hex")}`;
          const item = { ...record, id, at: record.at || new Date().toISOString() };
          committed.invocations.push(item);
          return deepClone(item);
        });
      },
      async list(filter = {}) {
        let list = [...currentState().invocations];
        if (filter.apiId) list = list.filter((i) => i.apiId === filter.apiId);
        if (filter.consumerId) list = list.filter((i) => i.consumerId === filter.consumerId);
        if (filter.outcome) list = list.filter((i) => i.outcome === filter.outcome);
        list.sort((a, b) => {
          const at = String(a.at || "").localeCompare(String(b.at || ""));
          return at !== 0 ? -at : String(b.id).localeCompare(String(a.id));
        });
        return list.map(deepClone);
      },
      async purgeOlderThan(days) {
        return mutate((state) => {
          const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
          const before = state.invocations.length;
          state.invocations = state.invocations.filter((i) => new Date(i.at).getTime() >= cutoff);
          return before - state.invocations.length;
        });
      }
    },

    datasources: {
      async create(ds) {
        return mutate((state) => {
          const id = ds.id || `ds_${crypto.randomBytes(6).toString("hex")}`;
          if (state.datasources.has(id)) throw duplicateError("Data source", id);
          const encConn = ds.connection ? secretBox.encryptSecret(JSON.stringify(ds.connection)) : null;
          const item = { ...ds, id, connectionEnc: encConn, createdAt: new Date().toISOString() };
          delete item.connection;
          state.datasources.set(id, item);
          return {
            id: item.id,
            name: item.name,
            dialect: item.dialect,
            status: item.status,
            environment: item.environment || "prod"
          };
        });
      },
      async get(id) {
        const item = currentState().datasources.get(id);
        if (!item) return null;
        const connection = readStoredConnection(secretBox, item.connectionEnc, item.id);
        return { ...deepClone(item), environment: item.environment || "prod", connection };
      },
      async update(id, patch) {
        return mutate((state) => {
          const item = state.datasources.get(id);
          if (!item) return null;
          let encConn = item.connectionEnc;
          if (patch.connection) {
            encConn = secretBox.encryptSecret(JSON.stringify(patch.connection));
          }
          const newName = patch.name !== undefined ? patch.name : item.name;
          const newStatus = patch.status !== undefined ? patch.status : item.status;
          const newEnvironment = patch.environment !== undefined ? patch.environment : item.environment || "prod";
          const updated = { ...item, name: newName, status: newStatus, environment: newEnvironment, connectionEnc: encConn };
          delete updated.connection;
          state.datasources.set(id, updated);
          return {
            id: updated.id,
            name: updated.name,
            dialect: updated.dialect,
            status: updated.status,
            environment: newEnvironment
          };
        });
      },
      async list() {
        return Array.from(currentState().datasources.values()).map((d) => ({
          id: d.id,
          name: d.name,
          dialect: d.dialect,
          status: d.status,
          environment: d.environment || "prod",
          createdAt: d.createdAt
        }));
      },
      async delete(id) {
        return mutate((state) => state.datasources.delete(id));
      },
      /**
       * Atomic conditional re-encryption (R207-14): the stored ciphertext is
       * re-read, its fingerprint re-compared and the row rewritten inside ONE
       * mutation. A concurrent PATCH that changed the row since the caller's
       * scan makes the fingerprint differ, and this pass refuses to clobber it.
       */
      async reencryptIfFingerprint(id, expectedFingerprint) {
        return mutate((state) => {
          const item = state.datasources.get(id);
          if (!item) return { ok: false, reason: "missing" };
          if (item.connectionEnc === null || item.connectionEnc === undefined) {
            return { ok: false, reason: "missing-connection" };
          }
          const fingerprint = crypto.createHash("sha256").update(String(item.connectionEnc)).digest("hex").slice(0, 16);
          if (expectedFingerprint !== undefined && expectedFingerprint !== null && fingerprint !== expectedFingerprint) {
            return { ok: false, reason: "concurrent" };
          }
          const connection = readStoredConnection(secretBox, item.connectionEnc, item.id);
          const reencrypted = secretBox.encryptSecret(JSON.stringify(connection));
          state.datasources.set(id, { ...item, connectionEnc: reencrypted });
          return {
            ok: true,
            keyVersion: typeof secretBox.keyVersionOf === "function" ? secretBox.keyVersionOf(reencrypted) : null
          };
        });
      }
    },

    accounts: {
      async create(acc) {
        return mutate((state) => {
          if (state.accounts.has(acc.id)) throw duplicateError("Account", acc.id);
          const item = { ...acc, status: acc.status || "active", createdAt: new Date().toISOString() };
          state.accounts.set(acc.id, item);
          return deepClone(item);
        });
      },
      async get(id) {
        const item = currentState().accounts.get(id);
        return item ? deepClone(item) : null;
      },
      async list() {
        return Array.from(currentState().accounts.values()).map(deepClone);
      },
      async update(id, patch) {
        return mutate((state) => {
          const item = state.accounts.get(id);
          if (!item) return null;
          const clean = { ...patch };
          delete clean.id;
          const updated = { ...item, ...clean, id };
          state.accounts.set(id, updated);
          return deepClone(updated);
        });
      }
    },

    authorTokens: {
      async create(tokenInfo) {
        return mutate((state) => {
          const id = tokenInfo.id || `tok_${crypto.randomBytes(8).toString("hex")}`;
          if (state.authorTokens.has(tokenInfo.tokenHash)) {
            throw duplicateError("Author token", tokenInfo.tokenHash);
          }
          const item = { ...tokenInfo, id, createdAt: tokenInfo.createdAt || new Date().toISOString() };
          state.authorTokens.set(tokenInfo.tokenHash, item);
          return deepClone(item);
        });
      },
      async getByHash(tokenHash) {
        const item = currentState().authorTokens.get(tokenHash);
        return item ? deepClone(item) : null;
      },
      async getById(id) {
        for (const item of currentState().authorTokens.values()) {
          if (item.id === id) return deepClone(item);
        }
        return null;
      },
      async list(filter = {}) {
        let list = Array.from(currentState().authorTokens.values());
        if (filter.accountId) list = list.filter((t) => t.accountId === filter.accountId);
        list.sort((a, b) => {
          const at = String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
          return at !== 0 ? -at : String(b.id).localeCompare(String(a.id));
        });
        return list.map(deepClone);
      },
      async update(tokenHash, patch) {
        return mutate((state) => {
          const item = state.authorTokens.get(tokenHash);
          if (!item) return null;
          const updated = { ...item, ...patch };
          state.authorTokens.set(tokenHash, updated);
          return deepClone(updated);
        });
      },
      async revoke(idOrHash) {
        return mutate((state) => {
          for (const [hash, item] of state.authorTokens.entries()) {
            if (item.id === idOrHash || hash === idOrHash) {
              state.authorTokens.set(hash, { ...item, revokedAt: new Date().toISOString() });
              return true;
            }
          }
          return false;
        });
      }
    },

    auditEvents: {
      async create(event) {
        return mutate((state) => {
          const id = event.id || `aud_${crypto.randomBytes(8).toString("hex")}`;
          const item = { ...event, id, at: event.at || new Date().toISOString() };
          if (!item.actorId && item.actor) {
            item.actorId = typeof item.actor === "object" ? item.actor.id : String(item.actor);
          }
          if (!item.actorRoles && item.actor && typeof item.actor === "object") {
            item.actorRoles = item.actor.roles || [];
          }
          if (!item.actorTeam && item.actor && typeof item.actor === "object") {
            item.actorTeam = item.actor.team || null;
          }
          if (item.details === undefined || item.details === null || typeof item.details !== "object") {
            item.details = {};
          }
          // Link the row to the current head before it is stored, so a stored
          // row can never exist without its chain link.
          let previous = null;
          for (const existing of state.auditEvents) {
            if (!previous || (Number.isInteger(existing.sequence) && existing.sequence > previous.sequence)) previous = existing;
          }
          if (auditChain) Object.assign(item, auditChain.link(previous, item));
          state.auditEvents.unshift(item);
          return deepClone(item);
        });
      },
      /** Rows in ascending sequence order, for chain verification. */
      async chain(filter = {}) {
        const limit = listLimit(filter && filter.limit, 1000);
        return [...currentState().auditEvents]
          .filter((e) => Number.isInteger(e.sequence) && (filter.afterSequence === undefined || e.sequence > filter.afterSequence))
          .sort((a, b) => a.sequence - b.sequence)
          .slice(0, limit)
          .map(deepClone);
      },
      /** The current chained head, so a caller can tell a bounded prefix from the whole chain. */
      async chainHead() {
        const chained = currentState().auditEvents.filter((e) => Number.isInteger(e.sequence));
        let head = null;
        for (const event of chained) {
          if (!head || event.sequence > head.sequence) head = event;
        }
        return { headSequence: head ? head.sequence : 0, headHash: head ? head.hmac : null, count: chained.length };
      },
      /** The signed retention boundary, or null when nothing has been pruned. */
      async getChainStart() {
        const boundary = currentState().auditChainStart;
        return boundary ? deepClone(boundary) : null;
      },
      async list(filter = {}) {
        let list = [...currentState().auditEvents];
        if (filter.action) list = list.filter((e) => e.action === filter.action);
        if (filter.targetId) list = list.filter((e) => e.targetId === filter.targetId);
        if (filter.actorId) list = list.filter((e) => e.actorId === filter.actorId);
        list.sort((a, b) => {
          const at = String(a.at || "").localeCompare(String(b.at || ""));
          return at !== 0 ? -at : String(b.id).localeCompare(String(a.id));
        });
        return list.slice(0, listLimit(filter.limit)).map(deepClone);
      },
      /**
       * Controlled retention (R207-05). When the chain is available the purge
       * removes the expired rows and records their sequence intervals in a
       * signed boundary, so the surviving chain still verifies. The whole
       * operation is one state mutation: a failure leaves the chain untouched.
       */
      async purgeOlderThan(days) {
        return mutate((state) => {
          const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
          if (!auditChain) {
            const before = state.auditEvents.length;
            state.auditEvents = state.auditEvents.filter((e) => new Date(e.at).getTime() >= cutoff);
            return before - state.auditEvents.length;
          }
          const rows = [...state.auditEvents]
            .filter((e) => Number.isInteger(e.sequence))
            .sort((a, b) => a.sequence - b.sequence);
          const plan = auditChain.planPurge({ rows, boundary: state.auditChainStart, cutoffMs: cutoff });
          if (plan.boundary !== state.auditChainStart) {
            state.auditChainStart = plan.boundary;
          }
          if (plan.prunedIds.length === 0) return 0;
          const pruned = new Set(plan.prunedIds);
          state.auditEvents = state.auditEvents.filter((e) => !pruned.has(e.id));
          return plan.prunedIds.length;
        });
      }
    }
  };

  // Generic store-local metadata (R207-01/R207-05): identity links and the
  // audit retention boundary are operational state, not portable snapshot data.
  store.meta = {
    async get(key) {
      const entry = currentState().meta.get(key);
      if (!entry) return null;
      return deepClone(entry.value);
    },
    async set(key, value) {
      return mutate((state) => {
        state.meta.set(key, { key, value: deepClone(value), updatedAt: new Date().toISOString() });
        return deepClone(value);
      });
    },
    async delete(key) {
      return mutate((state) => state.meta.delete(key));
    },
    async list(prefix = null) {
      const entries = [...currentState().meta.values()].filter(
        (entry) => prefix === null || entry.key.startsWith(prefix)
      );
      return entries.map((entry) => ({ key: entry.key, value: deepClone(entry.value) }));
    }
  };

  // Person sessions and one-time login-flow records (review-05 §2). They share
  // the same serialized `mutate`, so a compare-and-set, a one-time consume or a
  // bounded capacity reservation is atomic inside this process.
  const sessionNamespaces = createMemorySessionNamespaces({
    getState: () => currentState(),
    mutate: (fn) => mutate(fn)
  });
  store.sessions = sessionNamespaces.sessions;
  store.oneTime = sessionNamespaces.oneTime;
  // Trusted verification helper: the chain key lives only in the store process.
  store.auditChain = auditChain;
  /** Key-ring facts only: versions, the active version and where the material
   *  came from — never key material. */
  store.describeKeys = () => {
    const ring = secretBox.keyRing || null;
    return {
      configured: Boolean(ring),
      activeVersion: ring ? ring.activeVersion : null,
      versions: ring ? ring.versions() : [],
      legacyVersion: ring ? ring.legacyVersion || null : null,
      source: secretBox.keySource || null
    };
  };
  // Which key version each stored connection ciphertext uses (review-07 §3).
  // Only the id, the version and a short ciphertext fingerprint leave this
  // call: never the ciphertext and never the connection.
  store.datasourceKeyVersions = {
    async list() {
      return Array.from(currentState().datasources.values()).map((d) => ({
        id: d.id,
        keyVersion: typeof secretBox.keyVersionOf === "function" ? secretBox.keyVersionOf(d.connectionEnc) : null,
        ciphertextFingerprint:
          d.connectionEnc === null || d.connectionEnc === undefined
            ? null
            : crypto.createHash("sha256").update(String(d.connectionEnc)).digest("hex").slice(0, 16)
      }));
    }
  };
  // Notification outbox (review-06 §3). Same semantics as the SQL stores:
  // unique idempotency key, bounded attempts and an explicit dead-letter state.
  store.notifications = {
    async enqueue(record) {
      return mutate((state) => {
        if (!state.notifications) state.notifications = new Map();
        for (const existing of state.notifications.values()) {
          if (existing.idempotencyKey === record.idempotencyKey) return { created: false, id: null };
        }
        const item = {
          id: record.id,
          idempotencyKey: record.idempotencyKey,
          kind: record.kind,
          channel: record.channel,
          destination: record.destination === undefined ? null : record.destination,
          payload: record.payload === undefined ? null : record.payload,
          status: record.status || "pending",
          attempts: Number(record.attempts || 0),
          maxAttempts: Number(record.maxAttempts),
          nextAttemptAtMs: Number(record.nextAttemptAtMs),
          lastError: record.lastError === undefined ? null : record.lastError,
          createdAtMs: Number(record.createdAtMs),
          updatedAtMs: Number(record.createdAtMs),
          deliveredAtMs: null
        };
        state.notifications.set(item.id, item);
        return { created: true, id: item.id };
      });
    },
    async due({ nowMs, limit } = {}) {
      const max = Number.isInteger(limit) && limit > 0 ? limit : 50;
      return [...(currentState().notifications || new Map()).values()]
        .filter((row) => row.status === "pending" && row.nextAttemptAtMs <= Number(nowMs))
        .sort((a, b) => a.nextAttemptAtMs - b.nextAttemptAtMs)
        .slice(0, max)
        .map(deepClone);
    },
    async markDelivered({ id, atMs }) {
      return mutate((state) => {
        const row = (state.notifications || new Map()).get(id);
        if (!row) return null;
        const updated = { ...row, status: "delivered", deliveredAtMs: Number(atMs), updatedAtMs: Number(atMs) };
        state.notifications.set(id, updated);
        return deepClone(updated);
      });
    },
    async markFailed({ id, atMs, errorCode, nextAttemptAtMs, attempts, maxAttempts }) {
      return mutate((state) => {
        const row = (state.notifications || new Map()).get(id);
        if (!row) return null;
        const dead = Number(attempts) >= Number(maxAttempts);
        const updated = {
          ...row,
          status: dead ? "dead" : "pending",
          attempts: Number(attempts),
          nextAttemptAtMs: Number(nextAttemptAtMs),
          lastError: errorCode || "error",
          updatedAtMs: Number(atMs)
        };
        state.notifications.set(id, updated);
        return deepClone(updated);
      });
    },
    async list(filter = {}) {
      const max = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : 50;
      return [...(currentState().notifications || new Map()).values()]
        .filter((row) => !filter.status || row.status === filter.status)
        .sort((a, b) => b.createdAtMs - a.createdAtMs || String(b.id).localeCompare(String(a.id)))
        .slice(0, max)
        .map(deepClone);
    },
    async stats() {
      const byStatus = {};
      for (const row of (currentState().notifications || new Map()).values()) {
        byStatus[row.status] = (byStatus[row.status] || 0) + 1;
      }
      return { byStatus, total: Object.values(byStatus).reduce((sum, value) => sum + value, 0) };
    }
  };

  // Snapshot caller-owned write arguments before they are queued, and keep
  // returning defensive copies on reads.
  for (const namespace of Object.values(store)) {
    if (!namespace || typeof namespace !== "object") continue;
    for (const methodName of Object.keys(namespace)) {
      if (typeof namespace[methodName] !== "function") continue;
      const original = namespace[methodName];
      namespace[methodName] = function wrapped(...args) {
        return original.apply(namespace, snapshotWriteArgs(methodName, args));
      };
    }
  }

  /** Consistent memory snapshot: one captured committed state, no list() limits. */
  store.exportSnapshot = function exportSnapshot(exportOptions = {}) {
    const options = readOptions(exportOptions, EXPORT_OPTION_KEYS, "snapshot export options");
    // Every export budget goes through the same strict normalisation as the
    // import path: null / Infinity / unsafe integers / hard-limit values are a
    // validation error, never a silent fallback to a default.
    const budgets = normalizeBudgets(options);
    const deadline = createSnapshotDeadline(budgets.totalTimeoutMs, "snapshot export");
    const counter = createExportCounter(budgets, deadline);
    return enqueueBounded(async () => {
      deadline.assertAlive("queue");
      const state = committed;
      const collections = {};
      for (const name of COLLECTIONS) {
        deadline.assertAlive("read");
        const container = state[name];
        // Count and copy one record at a time: a tiny budget must abort during
        // the walk, never after materialising the whole collection first.
        const rows = [];
        const source = container instanceof Map ? container.values() : container;
        for (const item of source) {
          rows.push(counter.add(deepClone(item)));
        }
        collections[name] = rows;
      }
      deadline.assertAlive("commit");
      return { snapshotVersion: SNAPSHOT_VERSION, exportedAt: new Date().toISOString(), collections };
    }, deadline, "queue");
  };

  /** Atomic import into an empty target; the empty condition cannot be bypassed. */
  store.importSnapshot = async function importSnapshot(snapshot, importOptions) {
    // Capture options and a private copy of the input synchronously: a later
    // mutation of the caller's object can no longer change the import.
    const prepared = prepareSnapshotInput(snapshot, importOptions, IMPORT_OPTION_KEYS, "snapshot import");
    const options = prepared.options;
    assertEmptyImportAllowed(options);
    assertNoCryptoOverride(options);
    // The target key is always this store instance's key; a caller can never
    // substitute a provider that would accept ciphertext the store cannot use.
    const targetCrypto = secretBox;
    if (options.reencrypt) reencryptConnections(prepared.collections, options.sourceCrypto, targetCrypto);
    else assertSnapshotCiphertexts(prepared.collections, targetCrypto);
    const payload = prepared.snapshot;
    const deadline = prepared.deadline;
    return mutate((state) => {
      deadline.assertAlive("queue");
      for (const name of COLLECTIONS) {
        const container = state[name];
        const empty = container instanceof Map ? container.size === 0 : container.length === 0;
        if (!empty) {
          const error = snapshotError("target is not empty; snapshot import requires an empty target");
          error.emptyTargetRequired = true;
          throw error;
        }
      }
      const clone = JSON.parse(JSON.stringify(payload.collections));
      deadline.assertAlive("insert");
      state.apis = new Map(clone.apis.map((item) => [item.id, item]));
      state.candidates = new Map(clone.candidates.map((item) => [item.id, item]));
      state.approvals = clone.approvals;
      state.releases = new Map(clone.releases.map((item) => [`${item.apiId}:${item.releaseNo}`, item]));
      state.activations = clone.activations;
      state.consumers = new Map(clone.consumers.map((item) => [item.id, item]));
      state.credentials = new Map(clone.credentials.map((item) => [item.id, item]));
      state.bindings = new Map(clone.bindings.map((item) => [item.id, item]));
      state.invocations = clone.invocations;
      state.datasources = new Map(clone.datasources.map((item) => [item.id, item]));
      state.accounts = new Map(clone.accounts.map((item) => [item.id, item]));
      state.authorTokens = new Map(clone.authorTokens.map((item) => [item.tokenHash, item]));
      state.auditEvents = clone.auditEvents;
      routeVersion += 1;
      return { imported: countSnapshotRecords(payload) };
    }, deadline);
  };

  return store;
}

module.exports = {
  createMemoryStore,
  createSqliteStore,
  createPostgresStore,
  createSecretBox,
  encryptSecret,
  decryptSecret,
  deepClone
};
