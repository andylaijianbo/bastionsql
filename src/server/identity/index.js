const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES, VALID_ROLES } = require("../../kernel/roles");

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function createIdentityService(store) {
  return {
    async createAccount({ id, name, roles = [ROLES.DEVELOPER_OWNER], team = "default", status = "active" }) {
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
      return store.accounts.create({ id, name, roles, team, status });
    },

    async listAccounts() {
      return store.accounts.list();
    },

    async updateAccount(id, patch, actor = null) {
      const account = await store.accounts.get(id);
      if (!account) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${id}' not found`);
      }

      const allowedPatch = {};
      if (patch.name !== undefined) allowedPatch.name = patch.name;
      if (patch.team !== undefined) allowedPatch.team = patch.team;

      if (patch.roles !== undefined) {
        if (!Array.isArray(patch.roles) || patch.roles.length === 0) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account must have at least one role");
        }
        for (const r of patch.roles) {
          if (!VALID_ROLES.includes(r)) {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid role '${r}'. Allowed roles: ${VALID_ROLES.join(", ")}`);
          }
        }
        allowedPatch.roles = patch.roles;
      }

      if (patch.status !== undefined) {
        if (!["active", "disabled"].includes(patch.status)) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Status must be 'active' or 'disabled'");
        }
        allowedPatch.status = patch.status;
      }

      // Check protection: at least one active platform-admin must remain (O1 & Test 14)
      const isCurrentlyPlatformAdmin = (account.roles || []).includes(ROLES.PLATFORM_ADMIN) && account.status === "active";
      const willBePlatformAdmin =
        (allowedPatch.roles ? allowedPatch.roles.includes(ROLES.PLATFORM_ADMIN) : (account.roles || []).includes(ROLES.PLATFORM_ADMIN)) &&
        (allowedPatch.status ? allowedPatch.status === "active" : account.status === "active");

      if (isCurrentlyPlatformAdmin && !willBePlatformAdmin) {
        const allAccounts = await store.accounts.list();
        const otherActiveAdmins = allAccounts.filter(
          (a) => a.id !== id && a.status === "active" && (a.roles || []).includes(ROLES.PLATFORM_ADMIN)
        );
        if (otherActiveAdmins.length === 0) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            "Cannot demote or disable the last active platform-admin"
          );
        }
        if (actor && actor.id === id) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            "Operators cannot demote their own platform-admin permissions"
          );
        }
      }

      // If disabling account, revoke all its author tokens immediately (O1)
      if (allowedPatch.status === "disabled") {
        const tokens = await store.authorTokens.list({ accountId: id });
        for (const tok of tokens) {
          if (!tok.revokedAt) {
            await store.authorTokens.revoke(tok.id);
          }
        }
      }

      return store.accounts.update(id, allowedPatch);
    },

    async issueAuthorToken({ accountId, name = "CLI author token", expiresAt = null, ttlDays = 30 }) {
      const account = await store.accounts.get(accountId);
      if (!account) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${accountId}' not found`);
      }
      if (account.status === "disabled") {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Account '${accountId}' is disabled`);
      }
      const rawToken = `dpat_${crypto.randomBytes(24).toString("hex")}`;
      const tokenHash = sha256(rawToken);
      const tokenPrefix = rawToken.slice(0, 10);
      const computedExpiresAt = expiresAt || new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();

      const created = await store.authorTokens.create({
        tokenHash,
        accountId: account.id,
        roles: account.roles,
        team: account.team,
        scope: "author",
        name,
        tokenPrefix,
        expiresAt: computedExpiresAt,
        revokedAt: null,
        createdAt: new Date().toISOString()
      });
      return {
        id: created.id,
        rawToken,
        token: rawToken,
        tokenPrefix,
        accountId: account.id,
        roles: account.roles,
        expiresAt: computedExpiresAt
      };
    },

    async listAuthorTokens(filter = {}) {
      return store.authorTokens.list(filter);
    },

    async revokeAuthorToken(idOrRawToken) {
      if (!idOrRawToken) return false;
      let tok = await store.authorTokens.getById(idOrRawToken);
      if (!tok) {
        const tokenHash = sha256(idOrRawToken);
        tok = await store.authorTokens.getByHash(tokenHash);
      }
      if (!tok || tok.revokedAt) return false;
      return store.authorTokens.revoke(tok.id);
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
      // Check if user account is disabled (Requirement 8)
      const account = await store.accounts.get(tokenInfo.accountId);
      if (!account || account.status === "disabled") {
        return null;
      }
      // Update lastUsedAt (Requirement 9)
      await store.authorTokens.update(tokenHash, { lastUsedAt: new Date().toISOString() });

      return {
        id: tokenInfo.accountId,
        tokenId: tokenInfo.id,
        roles: account.roles || [],
        team: account.team || "default",
        scope: tokenInfo.scope
      };
    },

    async bootstrapAdmin({ id = "admin", name = "Platform Administrator" } = {}) {
      const existing = await store.accounts.list();
      if (existing && existing.length > 0) {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, "Bootstrap can only be performed when store has no accounts");
      }
      const account = await store.accounts.create({
        id,
        name,
        roles: [ROLES.PLATFORM_ADMIN],
        team: "platform",
        status: "active"
      });
      const token = await this.issueAuthorToken({
        accountId: account.id,
        name: "Bootstrap admin token",
        ttlDays: 365
      });
      return {
        account,
        rawToken: token.rawToken,
        token: token.rawToken,
        tokenPrefix: token.tokenPrefix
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
        token: rawSecret,
        consumerId,
        expiresAt
      };
    },

    async issueConsumerToken(consumerId, options) {
      return this.issueConsumerCredential(consumerId, options);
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
