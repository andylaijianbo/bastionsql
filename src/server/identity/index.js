const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES, VALID_ROLES } = require("../../kernel/roles");

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function createIdentityService(store) {
  return {
    async createAccount({ id, name, roles = [ROLES.DEVELOPER_OWNER], team = "default" }) {
      if (!id) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account id is required");
      }
      if (!Array.isArray(roles) || roles.length === 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account must have at least one role");
      }
      for (const r of roles) {
        if (!VALID_ROLES.includes(r)) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid role '${r}'. Allowed roles: ${VALID_ROLES.join(", ")}`);
        }
      }
      return store.accounts.create({ id, name, roles, team });
    },

    async issueAuthorToken({ accountId, name = "CLI author token", expiresAt = null }) {
      const account = await store.accounts.get(accountId);
      if (!account) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${accountId}' not found`);
      }
      const rawToken = `dpat_${crypto.randomBytes(24).toString("hex")}`;
      const tokenHash = sha256(rawToken);
      await store.authorTokens.create({
        tokenHash,
        accountId: account.id,
        roles: account.roles,
        team: account.team,
        scope: "author",
        name,
        expiresAt,
        revokedAt: null,
        createdAt: new Date().toISOString()
      });
      return { rawToken, accountId: account.id, roles: account.roles, expiresAt };
    },

    async revokeAuthorToken(rawToken) {
      if (!rawToken) return false;
      const tokenHash = sha256(rawToken);
      await store.authorTokens.update(tokenHash, { revokedAt: new Date().toISOString() });
      return true;
    },

    async authenticateAuthor(rawToken) {
      if (!rawToken) return null;
      const tokenHash = sha256(rawToken);
      const tokenInfo = await store.authorTokens.getByHash(tokenHash);
      if (!tokenInfo) return null;
      if (tokenInfo.revokedAt) return null;
      if (tokenInfo.expiresAt && Date.parse(tokenInfo.expiresAt) < Date.now()) {
        return null;
      }
      return {
        id: tokenInfo.accountId,
        roles: tokenInfo.roles || [],
        team: tokenInfo.team,
        scope: tokenInfo.scope
      };
    },

    async createConsumer({ id, name, kind = "system", team, responsiblePerson }) {
      if (!["system", "agent", "person"].includes(kind)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid consumer kind: ${kind}`);
      }
      return store.consumers.create({ id, name, kind, team, responsiblePerson });
    },

    async issueConsumerCredential(consumerId, { name = "Default Key", expiresAt = null } = {}) {
      const consumer = await store.consumers.get(consumerId);
      if (!consumer) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${consumerId}' not found`);
      }
      const rawSecret = `dapi_${crypto.randomBytes(24).toString("hex")}`;
      const tokenHash = sha256(rawSecret);
      const cred = await store.credentials.create({
        consumerId,
        name,
        tokenHash,
        tokenPrefix: rawSecret.slice(0, 10),
        expiresAt,
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        revokedAt: null
      });
      return {
        credentialId: cred.id,
        rawSecret, // shown once!
        consumerId,
        expiresAt
      };
    },

    async revokeConsumerCredential(credentialId) {
      return store.credentials.revoke(credentialId);
    },

    async authenticateConsumer(rawSecret) {
      if (!rawSecret) return null;
      const tokenHash = sha256(rawSecret);
      const cred = await store.credentials.getByHash(tokenHash);
      if (!cred) return null;
      if (cred.revokedAt) return null;
      if (cred.expiresAt && Date.parse(cred.expiresAt) < Date.now()) {
        return null;
      }
      // Update lastUsedAt
      await store.credentials.update(cred.id, { lastUsedAt: new Date().toISOString() });
      const consumer = await store.consumers.get(cred.consumerId);
      if (!consumer) return null;
      return {
        consumerId: consumer.id,
        consumerName: consumer.name,
        consumerKind: consumer.kind,
        team: consumer.team,
        credentialId: cred.id
      };
    }
  };
}

module.exports = { createIdentityService, sha256, ROLES, VALID_ROLES };
