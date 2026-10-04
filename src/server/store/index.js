const crypto = require("node:crypto");

function createMemoryStore() {
  const apis = new Map();
  const candidates = new Map();
  const approvals = [];
  const releases = new Map(); // key: `${apiId}:${releaseNo}`
  const activations = [];
  const consumers = new Map();
  const credentials = new Map(); // key: credentialId
  const bindings = new Map();
  const invocations = [];
  const datasources = new Map();
  const accounts = new Map(); // local user accounts
  const authorTokens = new Map(); // tokenHash -> tokenInfo

  return {
    kind: "memory",
    apis: {
      async get(id) {
        return apis.get(id) ? { ...apis.get(id) } : null;
      },
      async upsert(api) {
        const existing = apis.get(api.id) || {};
        const merged = { ...existing, ...api, updatedAt: new Date().toISOString() };
        apis.set(api.id, merged);
        return { ...merged };
      },
      async list() {
        return Array.from(apis.values()).map((a) => ({ ...a }));
      }
    },

    candidates: {
      async create(candidate) {
        const id = candidate.id || `cand_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...candidate, id, createdAt: candidate.createdAt || new Date().toISOString() };
        candidates.set(id, item);
        return { ...item };
      },
      async get(id) {
        return candidates.get(id) ? { ...candidates.get(id) } : null;
      },
      async update(id, patch) {
        const item = candidates.get(id);
        if (!item) return null;
        const updated = { ...item, ...patch };
        candidates.set(id, updated);
        return { ...updated };
      },
      async list(filter = {}) {
        let list = Array.from(candidates.values());
        if (filter.apiId) list = list.filter((c) => c.apiId === filter.apiId);
        if (filter.state) list = list.filter((c) => c.state === filter.state);
        return list.map((c) => ({ ...c }));
      },
      async findOpenByHash(apiId, hash) {
        for (const c of candidates.values()) {
          if (c.apiId === apiId && c.definitionHash === hash && ["Proposed", "Ready", "AwaitingApproval"].includes(c.state)) {
            return { ...c };
          }
        }
        return null;
      }
    },

    approvals: {
      async create(record) {
        const item = { ...record, id: record.id || `appr_${crypto.randomBytes(6).toString("hex")}`, at: record.at || new Date().toISOString() };
        approvals.push(item);
        return { ...item };
      },
      async listForCandidate(candidateId) {
        return approvals.filter((a) => a.candidateId === candidateId).map((a) => ({ ...a }));
      }
    },

    releases: {
      async create(release) {
        const key = `${release.apiId}:${release.releaseNo}`;
        const item = { ...release, activatedAt: release.activatedAt || new Date().toISOString() };
        releases.set(key, item);
        return { ...item };
      },
      async get(apiId, releaseNo) {
        const key = `${apiId}:${releaseNo}`;
        return releases.get(key) ? { ...releases.get(key) } : null;
      },
      async getActive(apiId) {
        const api = apis.get(apiId);
        if (!api || !api.activeReleaseNo) return null;
        return this.get(apiId, api.activeReleaseNo);
      },
      async list(apiId) {
        const prefix = `${apiId}:`;
        const list = [];
        for (const [k, v] of releases.entries()) {
          if (k.startsWith(prefix)) list.push({ ...v });
        }
        list.sort((a, b) => b.releaseNo - a.releaseNo);
        return list;
      }
    },

    activations: {
      async create(event) {
        const item = { ...event, id: event.id || `act_${crypto.randomBytes(6).toString("hex")}`, at: event.at || new Date().toISOString() };
        activations.push(item);
        return { ...item };
      },
      async list(apiId) {
        return activations.filter((a) => a.apiId === apiId).map((a) => ({ ...a }));
      }
    },

    consumers: {
      async create(consumer) {
        const id = consumer.id || `cons_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...consumer, id, createdAt: new Date().toISOString() };
        consumers.set(id, item);
        return { ...item };
      },
      async get(id) {
        return consumers.get(id) ? { ...consumers.get(id) } : null;
      },
      async list() {
        return Array.from(consumers.values()).map((c) => ({ ...c }));
      },
      async update(id, patch) {
        const item = consumers.get(id);
        if (!item) return null;
        Object.assign(item, patch);
        return { ...item };
      },
      async delete(id) {
        return consumers.delete(id);
      }
    },

    credentials: {
      async create(cred) {
        const id = cred.id || `cred_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...cred, id, createdAt: new Date().toISOString() };
        credentials.set(id, item);
        return { ...item };
      },
      async getByHash(hash) {
        for (const c of credentials.values()) {
          if (c.tokenHash === hash && !c.revokedAt) return { ...c };
        }
        return null;
      },
      async listForConsumer(consumerId) {
        return Array.from(credentials.values())
          .filter((c) => c.consumerId === consumerId)
          .map((c) => ({ ...c }));
      },
      async revoke(id) {
        const item = credentials.get(id);
        if (!item) return false;
        item.revokedAt = new Date().toISOString();
        return true;
      },
      async update(id, patch) {
        const item = credentials.get(id);
        if (!item) return null;
        Object.assign(item, patch);
        return { ...item };
      }
    },

    bindings: {
      async create(binding) {
        const id = binding.id || `bind_${crypto.randomBytes(6).toString("hex")}`;
        const item = { ...binding, id, createdAt: new Date().toISOString() };
        bindings.set(id, item);
        return { ...item };
      },
      async get(id) {
        return bindings.get(id) ? { ...bindings.get(id) } : null;
      },
      async list(filter = {}) {
        let list = Array.from(bindings.values());
        if (filter.consumerId) list = list.filter((b) => b.consumerId === filter.consumerId);
        if (filter.apiId) list = list.filter((b) => b.apiId === filter.apiId);
        if (filter.environment) list = list.filter((b) => b.environment === filter.environment);
        return list.map((b) => ({ ...b }));
      },
      async update(id, patch) {
        const item = bindings.get(id);
        if (!item) return null;
        const updated = { ...item, ...patch };
        bindings.set(id, updated);
        return { ...updated };
      },
      async delete(id) {
        return bindings.delete(id);
      }
    },

    invocations: {
      async create(record) {
        const id = record.id || `inv_${crypto.randomBytes(8).toString("hex")}`;
        const item = { ...record, id, at: record.at || new Date().toISOString() };
        invocations.push(item);
        return { ...item };
      },
      async list(filter = {}) {
        let list = [...invocations];
        if (filter.apiId) list = list.filter((i) => i.apiId === filter.apiId);
        if (filter.consumerId) list = list.filter((i) => i.consumerId === filter.consumerId);
        if (filter.outcome) list = list.filter((i) => i.outcome === filter.outcome);
        return list.map((i) => ({ ...i }));
      },
      async purgeOlderThan(days) {
        const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
        const before = invocations.length;
        for (let i = invocations.length - 1; i >= 0; i--) {
          if (new Date(invocations[i].at).getTime() < cutoff) {
            invocations.splice(i, 1);
          }
        }
        return before - invocations.length;
      }
    },

    datasources: {
      async create(ds) {
        const id = ds.id || `ds_${crypto.randomBytes(6).toString("hex")}`;
        const encConn = ds.connection ? encryptSecret(JSON.stringify(ds.connection)) : null;
        const item = { ...ds, id, connectionEnc: encConn, createdAt: new Date().toISOString() };
        delete item.connection;
        datasources.set(id, item);
        return { id: item.id, name: item.name, dialect: item.dialect, status: item.status };
      },
      async get(id) {
        const item = datasources.get(id);
        if (!item) return null;
        let connection = {};
        if (item.connectionEnc) {
          try {
            connection = JSON.parse(decryptSecret(item.connectionEnc));
          } catch {}
        }
        return { ...item, connection };
      },
      async update(id, patch) {
        const item = datasources.get(id);
        if (!item) return null;
        let encConn = item.connectionEnc;
        if (patch.connection) {
          encConn = encryptSecret(JSON.stringify(patch.connection));
        }
        const newName = patch.name !== undefined ? patch.name : item.name;
        const newStatus = patch.status !== undefined ? patch.status : item.status;
        const updated = { ...item, name: newName, status: newStatus, connectionEnc: encConn };
        delete updated.connection;
        datasources.set(id, updated);
        return { id: updated.id, name: updated.name, dialect: updated.dialect, status: updated.status };
      },
      async list() {
        return Array.from(datasources.values()).map((d) => ({
          id: d.id,
          name: d.name,
          dialect: d.dialect,
          status: d.status,
          createdAt: d.createdAt
        }));
      },
      async delete(id) {
        return datasources.delete(id);
      }
    },

    accounts: {
      async create(acc) {
        const item = { ...acc, status: acc.status || "active", createdAt: new Date().toISOString() };
        accounts.set(acc.id, item);
        return { ...item };
      },
      async get(id) {
        return accounts.get(id) ? { ...accounts.get(id) } : null;
      },
      async list() {
        return Array.from(accounts.values()).map((a) => ({ ...a }));
      },
      async update(id, patch) {
        const item = accounts.get(id);
        if (!item) return null;
        const updated = { ...item, ...patch };
        accounts.set(id, updated);
        return { ...updated };
      }
    },

    authorTokens: {
      async create(tokenInfo) {
        const id = tokenInfo.id || `tok_${crypto.randomBytes(8).toString("hex")}`;
        const item = { ...tokenInfo, id, createdAt: tokenInfo.createdAt || new Date().toISOString() };
        authorTokens.set(tokenInfo.tokenHash, item);
        return { ...item };
      },
      async getByHash(tokenHash) {
        return authorTokens.get(tokenHash) ? { ...authorTokens.get(tokenHash) } : null;
      },
      async getById(id) {
        for (const item of authorTokens.values()) {
          if (item.id === id) return { ...item };
        }
        return null;
      },
      async list(filter = {}) {
        let list = Array.from(authorTokens.values());
        if (filter.accountId) list = list.filter((t) => t.accountId === filter.accountId);
        return list.map((t) => ({ ...t }));
      },
      async update(tokenHash, patch) {
        const item = authorTokens.get(tokenHash);
        if (!item) return null;
        Object.assign(item, patch);
        return { ...item };
      },
      async revoke(idOrHash) {
        for (const [hash, item] of authorTokens.entries()) {
          if (item.id === idOrHash || hash === idOrHash) {
            item.revokedAt = new Date().toISOString();
            return true;
          }
        }
        return false;
      }
    },

    auditEvents: {
      async create(event) {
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
        this._events = this._events || [];
        this._events.unshift(item);
        return { ...item };
      },
      async list(filter = {}) {
        this._events = this._events || [];
        let list = [...this._events];
        if (filter.action) list = list.filter((e) => e.action === filter.action);
        if (filter.targetId) list = list.filter((e) => e.targetId === filter.targetId);
        if (filter.actorId) list = list.filter((e) => e.actorId === filter.actorId);
        return list.slice(0, filter.limit || 100).map((e) => ({ ...e }));
      },
      async purgeOlderThan(days) {
        const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
        this._events = this._events || [];
        const before = this._events.length;
        this._events = this._events.filter((e) => new Date(e.at).getTime() >= cutoff);
        return before - this._events.length;
      }
    }
  };
}

const { createSqliteStore } = require("./sqlite");
const { encryptSecret, decryptSecret } = require("./crypto");

module.exports = { createMemoryStore, createSqliteStore, encryptSecret, decryptSecret };
